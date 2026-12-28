package org.angenesis.eln.drafts;

import java.io.IOException;
import java.text.ParsePosition;
import java.text.SimpleDateFormat;
import java.util.HashSet;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import org.angenesis.eln.session.DeliveryRemote;
import org.angenesis.eln.session.DeviceTransport.Reply;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Read through a confirmed local operation only. No pin, send or queue mutation. */
final class ConfirmedHistory {
    private ConfirmedHistory() {}

    private static IOException invalid() { return new IOException("HISTORY_UNAVAILABLE"); }

    private static String requireOk(Reply reply, boolean record) throws IOException {
        if (reply.status() == 401 || reply.status() == 403) throw new IOException("SESSION_EXPIRED");
        if (record && reply.status() == 404) throw new IOException("RECORD_UNAVAILABLE");
        if (reply.status() != 200) throw invalid();
        return reply.body();
    }

    private static String instant(SimpleDateFormat format, Object value) throws IOException {
        if (!(value instanceof String text) || text.length() != 24) throw invalid();
        var position = new ParsePosition(0);
        var date = format.parse(text, position);
        if (date == null || position.getIndex() != text.length() || !format.format(date).equals(text)) throw invalid();
        return text;
    }

    // Both routes verify the same ordered K3 envelope. The local delivery
    // route additionally requires a created note and proves its journal below.
    static void validate(JSONObject history, String recordId, boolean delivery) throws IOException {
        if (history.length() != 1 || !(history.opt("items") instanceof JSONArray rows)
                || rows.length() == 0) throw invalid();
        var seen = new HashSet<String>();
        var format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        format.setLenient(false);
        String created = null, previous = null;
        for (int i = 0; i < rows.length(); i++) {
            if (!(rows.opt(i) instanceof JSONObject row) || row.length() != 10 ||
                    !(row.opt("snapshot") instanceof JSONObject snapshot) ||
                    !(row.opt("evidence") instanceof JSONArray) || !row.has("reason") ||
                    !row.has("undoes") || !row.has("restores")) throw invalid();
            String revision = ReceiptJson.id(row.opt("revisionId"));
            ReceiptJson.id(row.opt("authorId"));
            instant(format, row.opt("createdAt"));
            if (i == 0) created = instant(format, snapshot.opt("createdAt"));
            String modified = instant(format, snapshot.opt("modifiedAt"));
            if (!created.equals(snapshot.opt("createdAt")) ||
                    (previous != null && modified.compareTo(previous) < 0)) throw invalid();
            previous = modified;
            Long version = i + 1L;
            if (!seen.add(revision) || !version.equals(row.opt("version")) ||
                    !version.equals(snapshot.opt("version")) || !revision.equals(snapshot.opt("revisionId")) ||
                    !recordId.equals(snapshot.opt("recordId")) || !(snapshot.opt("kind") instanceof String kind) ||
                    !(row.opt("action") instanceof String action)) throw invalid();
            switch (kind) {
                case "experiment", "observation", "measurement", "discussion", "plan", "todo", "note", "reservation" -> {}
                default -> throw invalid();
            }
            if (i == 0) {
                if (!"create".equals(action) && (delivery || !"split".equals(action))) throw invalid();
            } else {
                switch (action) {
                    case "event", "restore", "undo", "compensate", "split", "merge", "reference", "archive", "edit" -> {}
                    default -> throw invalid();
                }
            }
            if (delivery && !"note".equals(kind)) throw invalid();
        }
    }

    static JSONObject read(DeliveryQueue queue, String key, DeliveryRemote remote) throws IOException {
        var journal = queue.confirmedJournal(key);
        var receipt = journal.confirmed();
        String evidence = journal.encode();
        requireOk(remote.preflight(), false);
        if (!evidence.equals(queue.confirmedJournal(key).encode())) throw invalid();
        var reply = remote.recordHistory(UUID.fromString(receipt.recordId()));
        var history = ReceiptJson.parse(requireOk(reply, true));
        validate(history, receipt.recordId(), true);
        journal.verifyCreation(history);
        queue.verifyEdits(key, receipt.recordId(), history.optJSONArray("items"));
        if (!evidence.equals(queue.confirmedJournal(key).encode())) throw invalid();
        try {
            return new JSONObject().put("operationId", key).put("draftId", journal.draftId())
                .put("version", journal.version()).put("recordId", receipt.recordId())
                .put("revisionId", receipt.revisionId()).put("history", history);
        } catch (JSONException malformed) {
            throw invalid();
        }
    }
}
