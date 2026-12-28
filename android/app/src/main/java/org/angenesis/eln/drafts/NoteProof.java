package org.angenesis.eln.drafts;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONStringer;

/** K3 proof for a frozen draft and its ordered, fully verified K2 sources. */
final class NoteProof {
    private NoteProof() {}

    record Receipt(String recordId, String revisionId) {
        @Override public String toString() { return "NoteProof.Receipt[redacted]"; }
    }

    private static IOException invalid() { return new IOException("INVALID_NOTE_PROOF"); }

    private static List<String> checked(String text, List<String> sourceIds) throws IOException {
        if (text == null || sourceIds == null || sourceIds.isEmpty()) throw invalid();
        for (int i = 0; i < text.length();) {
            int point = text.codePointAt(i);
            if (point == 0 || (point >= 0xd800 && point <= 0xdfff)) throw invalid();
            i += Character.charCount(point);
        }
        var ids = new ArrayList<String>(sourceIds);
        var seen = new HashSet<String>();
        for (String id : ids) if (!seen.add(ReceiptJson.id(id))) throw invalid();
        return ids;
    }

    static String request(String text, List<String> sourceIds) throws IOException {
        try {
            var ids = checked(text, sourceIds);
            var out = new JSONStringer().object().key("kind").value("note")
                .key("body").value(text).key("sourceRefs").array();
            for (String id : ids) {
                out.object().key("sourceId").value(id).key("version").value(1).endObject();
            }
            return out.endArray().endObject().toString();
        } catch (IOException | JSONException error) {
            throw invalid();
        }
    }

    private static int version(JSONObject row) throws IOException {
        if (!(row.opt("version") instanceof Long value) || value < 1 || value > Integer.MAX_VALUE) throw invalid();
        return value.intValue();
    }

    // Other devices may already have edited this note. Never substitute a later
    // snapshot, or accept ambiguous matches on either version or revision ID.
    private static JSONObject creation(JSONObject history, String revisionId) throws IOException {
        if (!(history.opt("items") instanceof JSONArray rows)) throw invalid();
        JSONObject found = null;
        for (int i = 0; i < rows.length(); i++) {
            if (!(rows.opt(i) instanceof JSONObject row)) throw invalid();
            int version = version(row);
            String id = ReceiptJson.id(row.opt("revisionId"));
            if (version != 1 && !id.equals(revisionId)) continue;
            if (found != null || version != 1 || !id.equals(revisionId) || !"create".equals(row.opt("action"))
                || !(row.opt("snapshot") instanceof JSONObject snapshot)) throw invalid();
            found = snapshot;
        }
        if (found == null) throw invalid();
        return found;
    }

    private static void sources(JSONObject view, List<String> ids) throws IOException {
        if (!(view.opt("sourceRefs") instanceof JSONArray refs) || refs.length() != ids.size()) throw invalid();
        for (int i = 0; i < refs.length(); i++) {
            if (!(refs.opt(i) instanceof JSONObject ref) || ref.length() != 2 || version(ref) != 1
                || !ids.get(i).equals(ref.opt("sourceId"))) throw invalid();
        }
    }

    private static void defaults(JSONObject view) throws IOException {
        if (!(view.opt("createdAt") instanceof String created) || !created.equals(view.opt("modifiedAt"))
            || !"draft".equals(view.opt("execution")) || !"unfiled".equals(view.opt("filing"))
            || !(view.opt("occurred") instanceof JSONObject when) || when.length() != 2
            || !"unknown".equals(when.opt("precision")) || when.opt("localDate") != JSONObject.NULL
            || !(view.opt("sections") instanceof JSONObject sections) || sections.length() != 0
            || view.opt("mergedInto") != JSONObject.NULL) throw invalid();
        for (String key : new String[] {"relatedIds", "events", "mergedIds"}) {
            if (!(view.opt(key) instanceof JSONArray array) || array.length() != 0) throw invalid();
        }
    }

    static Receipt verify(String creationJson, String historyJson, String text, List<String> sourceIds)
        throws IOException {
        if (creationJson == null || historyJson == null) throw invalid();
        try {
            var reply = ReceiptJson.parse(creationJson);
            if (reply.length() != 3 || version(reply) != 1) throw invalid();
            String recordId = ReceiptJson.id(reply.opt("recordId"));
            String revisionId = ReceiptJson.id(reply.opt("revisionId"));
            var receipt = new Receipt(recordId, revisionId);
            verify(receipt, ReceiptJson.parse(historyJson), text, sourceIds);
            return receipt;
        } catch (IOException error) {
            throw invalid();
        }
    }

    static void verify(Receipt receipt, JSONObject history, String text, List<String> sourceIds)
        throws IOException {
        var ids = checked(text, sourceIds);
        var view = creation(history, receipt.revisionId());
        // Count the exact K3 fields as well as checking each value. A runId,
        // locator, or additional field would prove a different command.
        if (view.length() != 16 || !receipt.recordId().equals(view.opt("recordId"))
            || !receipt.revisionId().equals(view.opt("revisionId")) || version(view) != 1
            || !"note".equals(view.opt("kind")) || !text.equals(view.opt("body"))) throw invalid();
        sources(view, ids);
        defaults(view);
    }
}
