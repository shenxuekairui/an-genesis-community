package org.angenesis.eln.drafts;

import android.os.SystemClock;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.SocketException;
import java.net.UnknownHostException;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;
import java.util.function.BooleanSupplier;
import org.angenesis.eln.session.DeliveryRemote;
import org.angenesis.eln.session.DeviceTransport.Reply;
import org.json.JSONObject;

/** One foreground or background attempt. Queue state is durable; this object has no retry loop. */
final class DeliverySender {
    private final DraftStore store;
    private final DeliveryQueue queue;
    private final DeliveryRemote remote;
    private final BooleanSupplier stopped;

    DeliverySender(DraftStore store, DeliveryRemote remote) {
        this(store, remote, () -> false);
    }

    DeliverySender(DraftStore store, DeliveryRemote remote, BooleanSupplier stopped) {
        this.stopped = stopped;
        this.store = store;
        this.queue = store.outbox();
        this.remote = remote;
    }

    private static final class Refused extends IOException {
        final int status;
        final boolean retryable;
        final String hint;

        Refused(int status, String code, boolean retryable, String hint) {
            super(code);
            this.status = status;
            this.retryable = retryable;
            this.hint = hint;
        }
    }

    private static String body(Reply reply, int required) throws IOException {
        int status = reply.status();
        if (status == required) return reply.body();
        if (status == 401 || status == 403) throw new IOException("SESSION_EXPIRED");
        String code = "INVALID_RESPONSE";
        boolean retryable = false;
        if (status == 429 || status == 503) {
            try {
                JSONObject error = ReceiptJson.parse(reply.body()).optJSONObject("error");
                String expected = status == 429 ? "RATE_LIMITED" : "TEMPORARY_FAILURE";
                if (error != null && expected.equals(error.opt("code"))) {
                    code = expected;
                    retryable = Boolean.TRUE.equals(error.opt("retryable"));
                }
            } catch (IOException malformed) {
                // Preserve the server minimum even on a malformed error; manual recovery only.
            }
        }
        throw new Refused(status, code, retryable, reply.retryAfter());
    }

    NoteProof.Receipt send(String operationId, boolean manual) throws IOException {
        if (stopped.getAsBoolean()) throw new InterruptedIOException();
        var ticket = queue.acquire(operationId, manual);
        if (ticket == null) return null;
        var attempt = new Attempt(ticket);
        try {
            return attempt.run();
        } catch (IOException failure) {
            if ("STALE_SESSION".equals(failure.getMessage()) || "SESSION_EXPIRED".equals(failure.getMessage()) ||
                "POLICY_CHANGED".equals(failure.getMessage()) ||
                "STALE_DELIVERY".equals(failure.getMessage())) throw failure;
            int jitter = ThreadLocalRandom.current().nextInt(1000);
            if (failure instanceof Refused refused) {
                queue.fail(attempt.ticket, refused.status, refused.getMessage(), refused.retryable, refused.hint, jitter);
                throw new IOException(refused.getMessage());
            }
            if (stopped.getAsBoolean() && failure instanceof InterruptedIOException) {
                queue.pause(attempt.ticket);
                throw new IOException("WORK_PAUSED");
            }
            // Only a transport interruption is eligible. A malformed reply, missing original
            // or changed policy must not cause repeated automated submissions.
            boolean network = failure instanceof SocketException || failure instanceof UnknownHostException ||
                failure instanceof InterruptedIOException ||
                failure instanceof java.io.EOFException;
            String code = network ? "NETWORK_INTERRUPTED" : "DELIVERY_UNCONFIRMED";
            if ("MISSING_ORIGINAL".equals(failure.getMessage()) || "FILE_TOO_LARGE".equals(failure.getMessage())) {
                code = failure.getMessage();
            }
            queue.fail(attempt.ticket, 0, code, network, null, jitter);
            throw new IOException(code);
        }
    }

    private final class Attempt {
        private DeliveryQueue.Ticket ticket;

        Attempt(DeliveryQueue.Ticket ticket) { this.ticket = ticket; }

        private void guard() throws IOException {
            if (stopped.getAsBoolean()) throw new InterruptedIOException();
            queue.guard(ticket);
        }

        NoteProof.Receipt run() throws IOException {
            guard();
            body(remote.preflight(), 200);
            while (ticket.checked < ticket.plan.sources.size()) source();
            String request = ticket.journal.noteRequest();
            guard();
            String created = body(remote.createRecord(ticket.journal.noteKey(), request), 201);
            var result = ReceiptJson.parse(created);
            if (result.length() != 3 || !Long.valueOf(1).equals(result.opt("version"))) {
                throw new IOException("INVALID_NOTE_PROOF");
            }
            ReceiptJson.id(result.opt("revisionId"));
            UUID recordId = UUID.fromString(ReceiptJson.id(result.opt("recordId")));
            guard();
            String history = body(remote.recordHistory(recordId), 200);
            queue.confirm(ticket, created, history);
            return new NoteProof.Receipt(recordId.toString(), ReceiptJson.id(result.opt("revisionId")));
        }

        private InputStream renewDuringUpload(InputStream original) {
            return new InputStream() {
                private long last = SystemClock.elapsedRealtime();

                private void progress() throws IOException {
                    if (stopped.getAsBoolean()) throw new InterruptedIOException();
                    long now = SystemClock.elapsedRealtime();
                    if (now - last >= 30_000) {
                        ticket = queue.renew(ticket);
                        last = now;
                    }
                }

                @Override public int read() throws IOException {
                    progress();
                    return original.read();
                }
                @Override public int read(byte[] bytes, int offset, int size) throws IOException {
                    progress();
                    return original.read(bytes, offset, size);
                }
                @Override public void close() throws IOException { original.close(); }
            };
        }

        private void source() throws IOException {
            int index = ticket.checked;
            var journal = ticket.journal;
            guard();
            String json;
            if (journal.receipts().size() == index) {
                json = body(remote.createSource(journal.createKey(index), ticket.plan.sources.get(index).request()), 201);
            } else {
                // A previous PUT may have committed even when no reply reached the device.
                UUID sourceId = UUID.fromString(journal.receipts().get(index).sourceId());
                json = body(remote.sourceReceipt(sourceId), 200);
            }
            ticket = queue.accept(ticket, json, null);
            UUID sourceId = UUID.fromString(ticket.journal.receipts().get(index).sourceId());
            int count = ticket.plan.sources.get(index).localIds().size();
            for (int slot = 0; slot < count; slot++) {
                var current = ticket.journal.receipts().get(index).files().get(slot);
                if (current.verified()) continue;
                var file = ticket.plan.draft.files().get(slot);
                if (!current.localFileId().equals(file.localFileId())) throw new IOException("INVALID_SLOT");
                UUID uploadKey = ticket.journal.uploadKey(slot);
                UUID fileId = UUID.fromString(current.fileId());
                guard();
                var original = store.openOriginal(current.localFileId());
                try {
                    // The first pass hashes the file and may outlive the current lease.
                    guard();
                } catch (IOException | RuntimeException stale) {
                    try { original.close(); } catch (IOException ignored) {}
                    throw stale;
                }
                String updated = body(remote.uploadOriginal(uploadKey, sourceId, fileId, renewDuringUpload(original), file.bytes()), 200);
                ticket = queue.accept(ticket, updated, current.localFileId());
            }
            guard();
            String detail = body(remote.sourceDetail(sourceId), 200);
            ticket = queue.inspect(ticket, detail);
        }
    }
}
