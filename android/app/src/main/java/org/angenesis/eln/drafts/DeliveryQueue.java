package org.angenesis.eln.drafts;

import android.os.SystemClock;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.angenesis.eln.drafts.DraftDatabase.Delivery;
import org.angenesis.eln.session.SessionFence;

/** One row per explicitly selected immutable revision. No network work inside a transaction. */
final class DeliveryQueue {
    private static final long DURATION = 120_000;
    private static final long MAX_TIMESTAMP = 9_007_199_254_740_991L;
    private final DraftStore store;
    private final DraftDatabase.Journal dao;
    private final String owner;
    private final SessionFence.Lease session;

    DeliveryQueue(DraftStore store, DraftDatabase.Journal dao, String owner, SessionFence.Lease session) {
        this.store = store;
        this.dao = dao;
        this.owner = owner;
        this.session = session;
    }

    static final class Ticket {
        final DeliveryPlan plan;
        final DeliveryJournal journal;
        final int checked;
        private final SendLease lease;
        private final String digest;

        private Ticket(DeliveryPlan plan, DeliveryJournal journal, int checked, SendLease lease, String digest) {
            this.plan = plan;
            this.journal = journal;
            this.checked = checked;
            this.lease = lease;
            this.digest = digest;
        }
    }

    private static IOException damaged() { return new IOException("DAMAGED_DELIVERY"); }
    private static IOException stale() { return new IOException("STALE_DELIVERY"); }

    private static String digest(Delivery row) {
        // The journal is the only variable-width free text, and is always last.
        String fixed = row.owner + ":" + row.operationId + ":" + row.attempt + ":" + row.generation +
            ":" + row.untilElapsedMs + ":" + row.notBefore + ":" + row.failures + ":" + row.automatic +
            ":" + row.consentAt + ":" + row.complete + ":";
        try {
            var hash = MessageDigest.getInstance("SHA-256");
            hash.update(fixed.getBytes(StandardCharsets.UTF_8));
            return OriginalFiles.hex(hash.digest(row.journal.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    private Delivery load(String key) throws IOException {
        var row = dao.delivery(owner, key);
        if (row == null) throw new IOException("NOT_QUEUED");
        if (!digest(row).equals(row.digest) || row.failures < 0 || row.consentAt < -1 ||
            row.consentAt > MAX_TIMESTAMP || row.notBefore < 0 || row.notBefore > MAX_TIMESTAMP) throw damaged();
        return row;
    }

    private void update(Delivery row) throws IOException {
        row.digest = digest(row);
        if (dao.progress(row) != 1) throw stale();
    }

    private SendLease lease(Delivery row) throws IOException {
        try {
            UUID generation = row.generation == null ? null : UUID.fromString(ReceiptJson.id(row.generation));
            return new SendLease(session.partition(), UUID.fromString(ReceiptJson.id(row.operationId)),
                row.attempt, generation, row.untilElapsedMs);
        } catch (IllegalArgumentException malformed) {
            throw damaged();
        }
    }

    private boolean active(Delivery row, long now) throws IOException {
        var ticket = lease(row);
        return ticket.owns(ticket, session, now, SystemClock.elapsedRealtime());
    }

    private static long deadline(Delivery row, long now) throws IOException {
        if (now < 0 || now > MAX_TIMESTAMP) throw damaged();
        return RetryPolicy.recoverRetryDeadline(row.notBefore, now);
    }

    boolean automatic(String key) throws IOException {
        return store.transaction(() -> {
            var row = load(key);
            return row.automatic && !row.complete;
        });
    }

    List<String> pending() throws IOException {
        return store.transaction(() -> dao.queued(owner));
    }

    record Status(String draftId, String operationId, long version, String state, String recordId, long notBefore) {
        @Override public String toString() { return "Status[redacted]"; }
    }

    record Page(List<Status> items, String next) {
        @Override public String toString() { return "Page[redacted]"; }
    }

    private DraftDatabase.Entry committed(String key) throws IOException {
        ReceiptJson.id(key);
        var entry = store.transaction(() -> dao.committed(owner, key));
        if (entry == null || entry.version == null || entry.version < 1 ||
            !key.equals(entry.operationId)) throw damaged();
        ReceiptJson.id(entry.draftId);
        return entry;
    }

    private record Evidence(Delivery row, DeliveryPlan plan, DeliveryJournal journal) {}

    private Evidence evidence(DraftDatabase.Entry entry) throws IOException {
        // Rebuild only to verify historical evidence, independent of today's limits.
        var plan = DeliveryPlan.prepare(store.deliveryMetadata(entry), 0, 9_007_199_254_740_991L, true);
        var row = store.transaction(() -> load(entry.operationId));
        var journal = DeliveryJournal.restore(plan, row.journal);
        if (row.complete != (journal.confirmed() != null)) throw damaged();
        return new Evidence(row, plan, journal);
    }

    DeliveryJournal confirmedJournal(String key) throws IOException {
        var found = evidence(committed(key));
        if (!found.row.complete) throw damaged();
        return found.journal;
    }

    void verifyEdits(String key, String record, org.json.JSONArray rows) throws IOException {
        store.bodyLedger().verifyHistory(key, record, rows);
    }

    Page history(String before) throws IOException {
        var keys = store.transaction(() -> {
            if (before != null && dao.delivery(owner, ReceiptJson.id(before)) == null) {
                throw new IOException("INVALID_INPUT");
            }
            return dao.deliveryPage(owner, before);
        });
        var items = new ArrayList<Status>();
        for (String key : keys.subList(0, Math.min(keys.size(), 10))) {
            var entry = committed(key);
            try {
                var found = evidence(entry);
                var draft = found.plan.draft;
                var row = found.row;
                var confirmed = found.journal.confirmed();
                long now = System.currentTimeMillis();
                boolean active = active(row, now);
                boolean eligible = row.automatic && draft.files().stream().allMatch(file ->
                    file.bytes() <= session.maxFileBytes() &&
                        (file.bytes() <= session.promptBytes() || row.consentAt == session.promptBytes()));
                String state = row.complete ? "confirmed" : active ? "sending" : eligible ? "waiting" : "paused";
                items.add(new Status(entry.draftId, key, entry.version, state,
                    confirmed == null ? null : confirmed.recordId(), deadline(row, now)));
            } catch (IOException failed) {
                if (!List.of("DAMAGED_DELIVERY", "DAMAGED_DRAFT", "DAMAGED_REPLAY", "INVALID_DRAFT")
                        .contains(String.valueOf(failed.getMessage()))) throw failed;
                items.add(new Status(entry.draftId, key, entry.version, "damaged", null, 0));
            }
        }
        return store.transaction(() -> new Page(List.copyOf(items), keys.size() > 10 ? keys.get(9) : null));
    }

    private DeliveryPlan prepare(String key, boolean consent) throws IOException {
        return DeliveryPlan.prepare(store.deliveryInput(key), session.promptBytes(), session.maxFileBytes(), consent);
    }

    // A lost local acknowledgment cannot mint replacement K2/K3 keys. A new
    // consent is scoped to this revision and the current prompt threshold.
    String outstanding(String draftId) throws IOException {
        return store.transaction(() -> dao.outstanding(owner, ReceiptJson.id(draftId)));
    }

    void pin(String key, boolean consent) throws IOException {
        pin(key, consent, null, 0);
    }

    NoteProof.Receipt pin(String key, boolean consent, String draftId, long version) throws IOException {
        // A retry after a lost local acknowledgement only reads durable proof.
        // No original is sent again, so today's upload policy cannot revoke it.
        boolean complete = store.transaction(() -> {
            var prior = dao.delivery(owner, key);
            return prior != null && prior.complete;
        });
        if (complete) {
            var saved = confirmedJournal(key);
            if (draftId != null && (!draftId.equals(saved.draftId()) || version != saved.version())) {
                throw new IOException("VERSION_CONFLICT");
            }
            return saved.confirmed();
        }
        var plan = prepare(key, consent);
        var journal = DeliveryJournal.start(plan).encode();
        return store.transaction(() -> {
            if (draftId != null) {
                if (!draftId.equals(plan.draft.draftId()) || version != plan.draft.expectedVersion() + 1) {
                    throw new IOException("VERSION_CONFLICT");
                }
                // Only replay a previous version if the user already selected that exact command.
                // A later save must never turn a retry into a second note.
                if (dao.delivery(owner, key) == null) {
                    if (dao.head(owner, draftId) != version || dao.outstanding(owner, draftId) != null) {
                        throw new IOException("VERSION_CONFLICT");
                    }
                    for (var row : dao.pending(owner)) {
                        if (draftId.equals(row.draftId) && store.deliveryMetadata(row).expectedVersion() >= version) {
                            throw new IOException("DRAFT_PENDING");
                        }
                    }
                }
            }
            if (dao.delivery(owner, key) != null) {
                var row = load(key);
                var existing = DeliveryJournal.restore(plan, row.journal);
                if ((existing.confirmed() != null) != row.complete) throw damaged();
                if (row.complete) return existing.confirmed();
                // Changing the digest underneath a live worker invalidates its
                // ticket and strands all subsequent acknowledgements.
                if (consent && row.consentAt != session.promptBytes() && !active(row, System.currentTimeMillis())) {
                    row.consentAt = session.promptBytes();
                    update(row);
                }
            } else {
                var row = new Delivery();
                row.operationId = key;
                row.owner = owner;
                row.journal = journal;
                row.automatic = true;
                if (consent) row.consentAt = session.promptBytes();
                row.digest = digest(row);
                dao.enqueue(row);
            }
            return null;
        });
    }

    Ticket acquire(String key, boolean manual) throws IOException {
        var before = store.transaction(() -> load(key));
        if (before.complete || !manual && !before.automatic) return null;
        // Avoid rehashing large originals while another worker owns the lease or
        // a server backoff is in force. The transaction rechecks after hashing.
        long checkedAt = System.currentTimeMillis();
        if (lease(before).acquire(session, checkedAt, SystemClock.elapsedRealtime(),
            deadline(before, checkedAt), DURATION) == null) return null;
        var plan = prepare(key, before.consentAt == session.promptBytes());
        var journal = DeliveryJournal.restore(plan, before.journal);
        if (journal.confirmed() != null) throw damaged();
        return store.transaction(() -> {
            var row = load(key);
            if (!row.digest.equals(before.digest)) return null;
            long now = System.currentTimeMillis();
            long notBefore = deadline(row, now);
            var hold = lease(row).acquire(session, now, SystemClock.elapsedRealtime(), notBefore, DURATION);
            if (hold == null) return null;
            // Persist legacy timer recovery only together with a successful claim.
            row.notBefore = notBefore;
            row.generation = hold.generation().toString();
            row.attempt = hold.attempt();
            row.untilElapsedMs = hold.untilElapsedMs();
            if (manual) row.failures = 0;
            row.automatic = true;
            update(row);
            return new Ticket(plan, journal, 0, hold, row.digest);
        });
    }

    private Delivery live(Ticket ticket) throws IOException {
        var row = load(ticket.lease.operation().toString());
        if (row.complete || !ticket.digest.equals(row.digest) ||
            !lease(row).owns(ticket.lease, session, System.currentTimeMillis(), SystemClock.elapsedRealtime())) {
            throw stale();
        }
        return row;
    }

    void guard(Ticket ticket) throws IOException {
        store.transaction(() -> live(ticket));
    }

    Ticket renew(Ticket ticket) throws IOException {
        return advance(ticket, ticket.journal, ticket.checked);
    }

    Ticket accept(Ticket ticket, String response, String uploadedLocalId) throws IOException {
        var next = ticket.journal.accept(ticket.checked, response, uploadedLocalId);
        return advance(ticket, next, ticket.checked);
    }

    private Ticket advance(Ticket ticket, DeliveryJournal next, int checked) throws IOException {
        var encoded = next.encode();
        return store.transaction(() -> {
            var row = live(ticket);
            row.journal = encoded;
            // Refresh only a live lease. Changing the row also fences any stale callback.
            row.untilElapsedMs = Math.max(row.untilElapsedMs + 1, SystemClock.elapsedRealtime() + DURATION);
            update(row);
            return new Ticket(ticket.plan, next, checked, lease(row), row.digest);
        });
    }

    // Remote proof is deliberately not durable. Every new lease must check all
    // remote sources again, even after uploading the last byte in an earlier run.
    Ticket inspect(Ticket ticket, String detail) throws IOException {
        int index = ticket.checked;
        if (index >= ticket.journal.receipts().size()) throw stale();
        SourceSnapshot.verify(ticket.plan.sources.get(index).request(), ticket.journal.receipts().get(index), detail);
        return advance(ticket, ticket.journal, index + 1);
    }

    void confirm(Ticket ticket, String creation, String history) throws IOException {
        if (ticket.checked != ticket.plan.sources.size()) throw new IOException("UNVERIFIED_SOURCE");
        var encoded = ticket.journal.confirm(creation, history).encode();
        store.transaction(() -> {
            var row = live(ticket);
            row.complete = true;
            row.journal = encoded;
            row.generation = null;
            row.untilElapsedMs = 0;
            row.automatic = false;
            update(row);
            return null;
        });
    }

    // Constraint loss is a pause, not a failed request. Preserve retry budget and receipts.
    void pause(Ticket ticket) throws IOException {
        store.transaction(() -> {
            var row = live(ticket);
            row.generation = null;
            row.untilElapsedMs = 0;
            update(row);
            return null;
        });
    }

    RetryPolicy.Decision fail(Ticket ticket, int status, String code, boolean retryable, String hint, int jitter)
            throws IOException {
        return store.transaction(() -> {
            var row = live(ticket);
            var decision = RetryPolicy.decide(status, code, retryable, hint, row.failures, jitter,
                System.currentTimeMillis());
            row.failures = Math.min(4, row.failures + 1);
            row.notBefore = decision.notBefore();
            row.automatic = decision.automatic();
            row.generation = null;
            row.untilElapsedMs = 0;
            update(row);
            return decision;
        });
    }
}
