package org.angenesis.eln.drafts;

import static java.nio.charset.StandardCharsets.UTF_8;

import java.io.IOException;
import java.util.UUID;
import org.angenesis.eln.session.DeliveryRemote;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONStringer;

/** Single-field K3 edit. Only an explicit user action may run or replay the PATCH. */
final class BodySender {
    private BodySender() {}

    record Change(String key, int baseVersion, String baseRevisionId, String body, String state) {
        @Override public String toString() { return "Change[redacted]"; }
    }

    private static IOException invalid() { return new IOException("EDIT_UNAVAILABLE"); }

    static Change current(DraftStore store, String operation) throws IOException {
        var row = store.bodyLedger().current(operation);
        if (row == null) return null;
        var receipt = store.outbox().confirmedJournal(operation).confirmed();
        if (!receipt.recordId().equals(row.recordId)) throw invalid();
        return new Change(row.editKey, row.baseVersion, row.baseRevisionId, row.body, row.state);
    }

    private static String command(int version, String body) throws IOException {
        if (version < 1 || version == Integer.MAX_VALUE || body == null || body.length() > 65536 ||
                body.indexOf(0) >= 0 || !UTF_8.newEncoder().canEncode(body)) throw new IOException("INVALID_INPUT");
        try {
            String json = new JSONStringer().object().key("baseVersion").value(version)
                .key("changes").object().key("body").value(body).endObject().endObject().toString();
            if (json.getBytes(UTF_8).length > 65536) throw new IOException("COMMAND_TOO_LARGE");
            return json;
        } catch (JSONException malformed) { throw invalid(); }
    }

    private static JSONArray history(DeliveryQueue queue, String operation, String record, DeliveryRemote remote)
            throws IOException {
        var data = ConfirmedHistory.read(queue, operation, remote);
        if (!record.equals(data.opt("recordId"))) throw invalid();
        return data.optJSONObject("history").optJSONArray("items");
    }

    private static JSONObject base(JSONArray rows, int version, String revision) throws IOException {
        var row = rows.optJSONObject(version - 1);
        if (row == null || !revision.equals(row.opt("revisionId"))) throw invalid();
        return row.optJSONObject("snapshot");
    }

    // A replay can already see its own committed revision and later desktop edits.
    // Neither a refusal nor a successful receipt may discard or replace those rows.
    private static JSONArray reread(DeliveryQueue queue, String operation, String record,
            DeliveryRemote remote, JSONArray observed) throws IOException {
        var rows = history(queue, operation, record, remote);
        if (rows.length() < observed.length()) throw invalid();
        for (int i = 0; i < observed.length(); i++) {
            if (!same(observed.opt(i), rows.opt(i))) throw invalid();
        }
        return rows;
    }

    private static void verifyConflict(JSONObject error, String record, int version, JSONObject prior,
                                       JSONArray rows) throws IOException {
        // The reported head may no longer be the latest when the history request returns.
        var details = error.optJSONObject("details");
        if (details == null || details.length() != 6 || !record.equals(details.opt("targetId")) ||
                !Long.valueOf(version).equals(details.opt("baseVersion")) ||
                !(details.opt("currentVersion") instanceof Long head) || head <= version || head > rows.length() ||
                !same(prior, details.opt("base")) ||
                !same(rows.optJSONObject(head.intValue() - 1).optJSONObject("snapshot"), details.opt("current")) ||
                !(details.opt("actions") instanceof JSONArray actions) || actions.length() != 3) throw invalid();
        var expected = new java.util.HashSet<>(java.util.List.of("compare", "merge", "save-as"));
        for (int i = 0; i < actions.length(); i++) if (!expected.remove(actions.opt(i))) throw invalid();
    }

    static void verifyRecorded(DraftStore store, JSONArray rows, DraftDatabase.BodyEdit edit) throws IOException {
        // All commands pin a real baseline. Only a confirmed command proves
        // there must be an immediate successor matching this exact receipt.
        var prior = base(rows, edit.baseVersion, edit.baseRevisionId);
        if (!"confirmed".equals(edit.state)) return;
        var saved = rows.optJSONObject(edit.baseVersion);
        verify(prior, saved, edit.revisionId, edit.body);
        if (!store.authoredByCurrentUser(saved.opt("authorId"))) throw invalid();
    }

    private static boolean same(Object a, Object b) {
        if (a instanceof JSONObject left && b instanceof JSONObject right) {
            if (left.length() != right.length()) return false;
            for (var keys = left.keys(); keys.hasNext();) {
                var key = keys.next();
                if (!right.has(key) || !same(left.opt(key), right.opt(key))) return false;
            }
            return true;
        }
        if (a instanceof JSONArray left && b instanceof JSONArray right) {
            if (left.length() != right.length()) return false;
            for (int i = 0; i < left.length(); i++) if (!same(left.opt(i), right.opt(i))) return false;
            return true;
        }
        return b != null && a.equals(b);
    }

    private static void verify(JSONObject prior, JSONObject row, String revision, String body) throws IOException {
        if (row == null || !revision.equals(row.opt("revisionId")) || !"edit".equals(row.opt("action")) ||
                row.opt("reason") != JSONObject.NULL || row.opt("undoes") != JSONObject.NULL ||
                row.opt("restores") != JSONObject.NULL || !(row.opt("evidence") instanceof JSONArray evidence) ||
                evidence.length() != 0) throw invalid();
        var next = row.optJSONObject("snapshot");
        if (!body.equals(next.opt("body")) || !(next.opt("modifiedAt") instanceof String) ||
                prior.length() != next.length()) throw invalid();
        for (var keys = prior.keys(); keys.hasNext();) {
            String key = keys.next();
            if (!next.has(key)) throw invalid();
            if (!"revisionId".equals(key) && !"version".equals(key) && !"modifiedAt".equals(key) &&
                    !"body".equals(key) && !same(prior.opt(key), next.opt(key))) throw invalid();
        }
    }

    static NoteProof.Receipt send(DraftStore store, String operation, int version, String revision,
                                  String body, DeliveryRemote remote) throws IOException {
        String json = command(version, body);
        ReceiptJson.id(revision);
        var queue = store.outbox();
        var receipt = queue.confirmedJournal(operation).confirmed();
        String record = receipt.recordId();
        var ledger = store.bodyLedger();
        var last = ledger.current(operation);
        if (last != null && "pending".equals(last.state) &&
                (version != last.baseVersion || !revision.equals(last.baseRevisionId) || !body.equals(last.body))) {
            throw new IOException("EDIT_PENDING");
        }
        var observed = history(queue, operation, record, remote);
        var prior = base(observed, version, revision);
        if (body.equals(prior.opt("body"))) throw new IOException("INVALID_INPUT");
        var pinned = ledger.pin(operation, record, version, revision, body);
        if ("confirmed".equals(pinned.state)) return new NoteProof.Receipt(record, pinned.revisionId);
        if ("conflict".equals(pinned.state)) throw new IOException("VERSION_CONFLICT");
        if ("rejected".equals(pinned.state)) throw new IOException("EDIT_REJECTED");
        // A later remote version does not tell us whether the first attempt committed.
        // Replay the same key and verify the exact acknowledged revision, never just the head.
        var reply = remote.patchBody(UUID.fromString(pinned.editKey), UUID.fromString(record), json);
        if (reply.status() == 401 || reply.status() == 403) throw new IOException("SESSION_EXPIRED");
        if (reply.status() == 409 || reply.status() == 400 || reply.status() == 413) {
            var envelope = ReceiptJson.parse(reply.body());
            var error = envelope.optJSONObject("error");
            if (error == null || envelope.length() != 1 || !Boolean.FALSE.equals(error.opt("retryable")) ||
                    !(error.opt("message") instanceof String message) || message.trim().isEmpty() ||
                    !(error.opt("requestId") instanceof String id) || id.trim().isEmpty()) throw invalid();
            Object code = error.opt("code");
            boolean conflict = reply.status() == 409 && "VERSION_CONFLICT".equals(code);
            boolean rejected = reply.status() == 400 && "INVALID_INPUT".equals(code) ||
                reply.status() == 413 && "FILE_TOO_LARGE".equals(code) ||
                reply.status() == 409 && "OPERATION_REUSED".equals(code);
            if ((!conflict && !rejected) || error.length() != (conflict ? 5 : 4)) throw invalid();
            var rows = reread(queue, operation, record, remote, observed);
            if (conflict) verifyConflict(error, record, version, prior, rows);
            if (rejected && rows.length() > version) {
                // The command could only have produced the immediate successor.
                // A different body proves a competing write. Matching text alone
                // cannot distinguish a lost receipt from a concurrent edit.
                var successor = rows.optJSONObject(version).optJSONObject("snapshot");
                if (successor == null || !(successor.opt("body") instanceof String text) ||
                        body.equals(text)) throw invalid();
                conflict = true;
                rejected = false;
            }
            ledger.settle(pinned, null, rejected);
            throw new IOException(conflict ? "VERSION_CONFLICT" : "EDIT_REJECTED");
        }
        if (reply.status() != 200) throw invalid();
        var ack = ReceiptJson.parse(reply.body());
        if (ack.length() != 3 || !record.equals(ack.opt("recordId")) ||
                !Long.valueOf(version + 1L).equals(ack.opt("version"))) throw invalid();
        String edited = ReceiptJson.id(ack.opt("revisionId"));
        var rows = reread(queue, operation, record, remote, observed);
        var saved = rows.optJSONObject(version);
        verify(prior, saved, edited, body);
        if (!store.authoredByCurrentUser(saved.opt("authorId"))) throw invalid();
        ledger.settle(pinned, edited, false);
        return new NoteProof.Receipt(record, edited);
    }
}
