package org.angenesis.eln.drafts;

import static java.nio.charset.StandardCharsets.UTF_8;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONObject;

/** Read-only evidence for a synthetic Room fixture with its writer and workers stopped. */
final class UpgradeSnapshot {
    private UpgradeSnapshot() {}

    private record Position(String draft, long version) {}

    private static void require(boolean valid) throws IOException {
        if (!valid) throw new IOException("INVALID_UPGRADE_SNAPSHOT");
    }

    private static String hash(String value) throws NoSuchAlgorithmException {
        return OriginalFiles.hex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(UTF_8)));
    }

    // Frame every field independently, including the entire canonical K2 input, in observed order.
    private static void include(MessageDigest digest, String... fields) {
        for (String field : fields) {
            byte[] bytes = field.getBytes(UTF_8);
            digest.update(ByteBuffer.allocate(4).putInt(bytes.length).array());
            digest.update(bytes);
        }
    }

    static String owner(SessionFence.Lease lease) throws Exception {
        var p = lease.partition();
        return hash(p.instanceId() + "\0" + p.userId() + "\0" + p.spaceId());
    }

    // Test-only, stopped writers. Read persisted values, including retry and consent fields
    // which can change without affecting a single visible status. Never log the raw cursor.
    private static int includeRows(MessageDigest digest, DraftDatabase db, String owner, String query)
            throws IOException {
        int count = 0;
        try (var rows = db.getOpenHelper().getReadableDatabase().query(query, new Object[]{owner})) {
            include(digest, query);
            include(digest, rows.getColumnNames());
            while (rows.moveToNext()) {
                include(digest, "row");
                for (int i = 0; i < rows.getColumnCount(); i++) {
                    switch (rows.getType(i)) {
                        case android.database.Cursor.FIELD_TYPE_NULL -> include(digest, "null");
                        case android.database.Cursor.FIELD_TYPE_STRING -> include(digest, "text", rows.getString(i));
                        case android.database.Cursor.FIELD_TYPE_INTEGER ->
                            include(digest, "integer", Long.toString(rows.getLong(i)));
                        default -> throw new IOException("INVALID_UPGRADE_SNAPSHOT");
                    }
                }
                count++;
            }
        }
        include(digest, "rows", Integer.toString(count));
        return count;
    }

    // Edits change during conflict resolution, independently of the immutable draft and its delivery.
    record Edits(int commands, int rejections, String sha256) {}

    static Edits edits(DraftDatabase db, SessionFence.Lease lease) throws Exception {
        String owner = owner(lease);
        var digest = MessageDigest.getInstance("SHA-256");
        include(digest, "edit-ledger", owner);
        int commands = includeRows(digest, db, owner,
            "SELECT * FROM body_edits WHERE owner=? ORDER BY operationId,baseVersion");
        int rejections = includeRows(digest, db, owner,
            "SELECT * FROM body_rejections WHERE owner=? ORDER BY editKey");
        return new Edits(commands, rejections, OriginalFiles.hex(digest.digest()));
    }

    static JSONObject capture(DraftStore store, DraftDatabase db, SessionFence.Lease lease) throws Exception {
        // A prepared save is not a queued delivery and must never disappear into a head-only snapshot.
        require(store.pending().isEmpty());
        var digest = MessageDigest.getInstance("SHA-256");
        String owner = owner(lease);
        include(digest, "draft-store", owner);
        // recover() may publish a sealed slot. Use only non-mutating reads, including files
        // not yet linked to a draft. Incomplete captures need recovery before this rehearsal.
        for (var slot : db.journal().slots(owner)) {
            require("ready".equals(slot.phase));
            try (var stream = store.openOriginal(slot.id)) {
                require(stream.transferTo(java.io.OutputStream.nullOutputStream()) == slot.bytes);
            }
            include(digest, "slot", slot.id, slot.batch, Integer.toString(slot.position), slot.name,
                slot.mediaType, Long.toString(slot.bytes), slot.sha256);
        }
        var positions = new HashMap<String, Position>();
        var pendingByDraft = new HashMap<String, JSONArray>();
        var headSlots = new HashSet<String>();
        var drafts = new JSONArray();
        for (String draft : store.ids()) {
            var keys = new JSONArray();
            require(pendingByDraft.put(draft, keys) == null);
            // history reads every chunk and verifies the receipt, byte count and SHA-256 against
            // the original file for every revision, reporting even old unreadable slots as missing.
            var history = store.history(draft);
            require(!history.isEmpty());
            long expected = history.size();
            for (var row : history) {
                require(row.version() == expected && row.missing().isEmpty());
                var input = DraftCodec.decode(row.input());
                require(draft.equals(input.draftId()) && input.expectedVersion() == expected - 1);
                String key = ReceiptJson.id(row.operationId());
                require(positions.put(key, new Position(draft, expected)) == null);
                include(digest, "revision", draft, Long.toString(expected), key, input.json());
                if (expected == history.size()) {
                    var slots = new JSONArray();
                    for (var file : input.files()) {
                        require(headSlots.add(file.localFileId()));
                        slots.put(new JSONObject().put("localFileId", hash(file.localFileId()))
                            .put("bytes", file.bytes()).put("sha256", file.sha256()));
                    }
                    drafts.put(new JSONObject().put("id", hash(draft)).put("revision", expected)
                        .put("textSha256", hash(input.text())).put("slots", slots).put("pendingKeys", keys));
                }
                expected--;
            }
        }

        var queue = store.outbox();
        var pending = queue.pending(); // oldest first, unlike the paginated delivery history
        var seen = new HashSet<String>();
        int remaining = pending.size(), confirmed = 0;
        String cursor = null;
        do {
            var page = queue.history(cursor);
            for (var status : page.items()) {
                String key = status.operationId();
                require(seen.add(key));
                require(new Position(status.draftId(), status.version()).equals(positions.get(key)));
                include(digest, "delivery", key, status.draftId(), Long.toString(status.version()),
                    status.state(), Long.toString(status.notBefore()));
                if ("confirmed".equals(status.state())) {
                    var journal = queue.confirmedJournal(key);
                    require(journal.confirmed().recordId().equals(status.recordId()));
                    include(digest, status.recordId(), journal.encode());
                    confirmed++;
                } else {
                    require(List.of("waiting", "sending", "paused").contains(status.state()));
                    require(status.recordId() == null && remaining > 0 && key.equals(pending.get(remaining - 1)));
                    remaining--;
                }
            }
            cursor = page.next();
            require(cursor == null || !page.items().isEmpty());
        } while (cursor != null);
        require(remaining == 0);
        require(positions.size() == includeRows(digest, db, owner,
            "SELECT * FROM entries WHERE owner=? ORDER BY rowid"));
        require(seen.size() == includeRows(digest, db, owner,
            "SELECT * FROM deliveries WHERE owner=? ORDER BY rowid"));
        // The head can be newer than the selected revision. Join by immutable operation ID.
        for (String key : pending) {
            pendingByDraft.get(positions.get(key).draft()).put(hash(key));
        }
        return new JSONObject().put("drafts", drafts)
            .put("historySha256", OriginalFiles.hex(digest.digest()))
            .put("revisions", positions.size()).put("confirmed", confirmed).put("pending", pending.size());
    }
}
