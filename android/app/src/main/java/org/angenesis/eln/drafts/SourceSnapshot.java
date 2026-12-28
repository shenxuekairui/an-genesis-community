package org.angenesis.eln.drafts;

import java.io.IOException;
import java.util.HashSet;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/** Prove an authorized first-version read against the frozen K2 creation request before K3. */
final class SourceSnapshot {
    private SourceSnapshot() {}

    private static final Pattern UTC = Pattern.compile(
        "([0-9]{4}|[+-][0-9]{6})-([0-9]{2})-([0-9]{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\\.[0-9]{3}Z");

    private static IOException invalid() { return new IOException("INVALID_SOURCE_RECEIPT"); }

    // Date.toISOString() uses the proleptic Gregorian calendar and signed extended years.
    private static boolean timestamp(Object value) {
        if (!(value instanceof String text)) return false;
        var match = UTC.matcher(text);
        if (!match.matches()) return false;
        int year = Integer.parseInt(match.group(1));
        if (match.group(1).length() > 4 && year >= 0 && year <= 9999) return false;
        if (year < -271821 || year > 275760 ||
            (year == -271821 && text.compareTo("-271821-04-20T00:00:00.000Z") < 0) ||
            (year == 275760 && text.compareTo("+275760-09-13T00:00:00.000Z") > 0)) return false;
        boolean leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
        int last = switch (Integer.parseInt(match.group(2))) {
            case 2 -> leap ? 29 : 28;
            case 4, 6, 9, 11 -> 30;
            case 1, 3, 5, 7, 8, 10, 12 -> 31;
            default -> 0;
        };
        int day = Integer.parseInt(match.group(3));
        return day > 0 && day <= last;
    }

    // JSONB may reorder object members. Array order, scalar types and exact strings must survive.
    private static boolean same(Object expected, Object actual) {
        if (expected instanceof JSONObject object) {
            if (!(actual instanceof JSONObject row) || object.length() != row.length()) return false;
            var keys = object.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                if (!row.has(key) || !same(object.opt(key), row.opt(key))) return false;
            }
            return true;
        }
        if (expected instanceof JSONArray array) {
            if (!(actual instanceof JSONArray rows) || array.length() != rows.length()) return false;
            for (int i = 0; i < array.length(); i++) if (!same(array.opt(i), rows.opt(i))) return false;
            return true;
        }
        return actual != null && expected.equals(actual);
    }

    private static void duplicates(Object value) throws IOException {
        if (!(value instanceof JSONArray rows)) throw invalid();
        for (int i = 0; i < rows.length(); i++) {
            if (!(rows.opt(i) instanceof JSONObject row) || row.length() != 2 ||
                !(row.opt("matches") instanceof JSONArray matches)) throw invalid();
            ReceiptJson.id(row.opt("fileId"));
            for (int j = 0; j < matches.length(); j++) ReceiptJson.id(matches.opt(j));
        }
    }

    private static void slots(JSONObject source, SourceProof.Receipt receipt, Object value) throws IOException {
        if (!(value instanceof JSONArray rows) || rows.length() != receipt.files().size()) throw invalid();
        if (!"managed".equals(source.opt("kind"))) {
            if (rows.length() != 0 || source.has("files") ||
                !("text".equals(source.opt("kind")) || "external".equals(source.opt("kind")))) throw invalid();
            return;
        }
        if (!(source.opt("files") instanceof JSONArray files) || files.length() == 0 ||
            files.length() != rows.length()) throw invalid();
        var local = new HashSet<String>();
        var remote = new HashSet<String>();
        for (int i = 0; i < rows.length(); i++) {
            var slot = receipt.files().get(i);
            if (slot == null || !slot.verified() ||
                !(rows.opt(i) instanceof JSONObject row) || row.length() != 3 ||
                !"verified".equals(row.opt("state")) ||
                !(files.opt(i) instanceof JSONObject file) ||
                !(file.opt("bytes") instanceof Long bytes) || bytes < 0 || bytes > 9_007_199_254_740_991L) throw invalid();
            String id = ReceiptJson.id(row.opt("localFileId"));
            String remoteId = ReceiptJson.id(row.opt("fileId"));
            if (!local.add(id) || !remote.add(remoteId) || !id.equals(file.opt("localFileId")) ||
                !id.equals(slot.localFileId()) || !remoteId.equals(slot.fileId())) throw invalid();
        }
    }

    // requestJson must be the already validated, immutable createSource body for this operation.
    static void verify(String requestJson, SourceProof.Receipt receipt, String detailJson) throws IOException {
        try {
            var request = ReceiptJson.parse(requestJson);
            var detail = ReceiptJson.parse(detailJson);
            if (receipt == null || detail.length() != (detail.has("duplicates") ? 8 : 7) ||
                !ReceiptJson.id(detail.opt("sourceId")).equals(receipt.sourceId()) ||
                !Long.valueOf(1).equals(detail.opt("version")) || detail.opt("parentVersion") != JSONObject.NULL ||
                !timestamp(detail.opt("createdAt")) || !same(request, detail.opt("source"))) throw invalid();
            Object note = detail.opt("note");
            if (note != JSONObject.NULL && (!(note instanceof String s) || s.codePointCount(0, s.length()) > 4096)) {
                throw invalid();
            }
            if (detail.has("duplicates")) duplicates(detail.opt("duplicates"));
            slots(request, receipt, detail.opt("files"));
        } catch (IOException malformed) {
            throw invalid();
        }
    }
}
