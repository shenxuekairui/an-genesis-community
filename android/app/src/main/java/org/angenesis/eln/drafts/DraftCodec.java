package org.angenesis.eln.drafts;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.regex.Pattern;
import org.angenesis.eln.intake.IntakeSink;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONStringer;

/** Validates the K2 draft boundary and serializes in a fixed field order without rewriting user text. */
final class DraftCodec {
    private static final Pattern ID = Pattern.compile(
        "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");
    private static final Pattern DIGEST = Pattern.compile("[0-9a-f]{64}");
    private static final Pattern CHECKED_AT = Pattern.compile(
        "[0-9]{4}-(?:0[1-9]|1[0-2])-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]"
        + "(?:\\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])");
    private static final long MAX_SAFE_INTEGER = 9_007_199_254_740_991L;

    private DraftCodec() {}

    record Input(String draftId, long expectedVersion, String text, List<IntakeSink.Receipt> files, String json) {
        @Override public String toString() { return "DraftCodec.Input[redacted]"; }
    }

    private static IOException invalid() { return new IOException("INVALID_DRAFT"); }

    private static JSONObject object(Object value, String... allowed) throws IOException {
        if (!(value instanceof JSONObject obj)) throw invalid();
        var keys = Arrays.asList(allowed);
        var names = obj.keys();
        while (names.hasNext()) {
            if (!keys.contains(names.next())) throw invalid();
        }
        return obj;
    }

    private static JSONArray array(Object value) throws IOException {
        if (!(value instanceof JSONArray items)) throw invalid();
        return items;
    }

    private static long integer(Object value) throws IOException {
        // JSONObject.getLong coerces strings and can silently truncate or round floating-point input.
        if (!(value instanceof Integer || value instanceof Long)) throw invalid();
        long result = ((Number) value).longValue();
        if (result < 0 || result > MAX_SAFE_INTEGER) throw invalid();
        return result;
    }

    private static String string(Object value) throws IOException {
        if (!(value instanceof String text)) throw invalid();
        for (int i = 0; i < text.length();) {
            int point = text.codePointAt(i);
            if (point == 0 || (point >= 0xd800 && point <= 0xdfff)) throw invalid();
            i += Character.charCount(point);
        }
        return text;
    }

    // Match JS trim() for the validDraft emptiness test, including non-breaking spaces and BOM.
    static boolean blank(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (!(c >= '\t' && c <= '\r') && !Character.isSpaceChar(c) && c != '\ufeff') return false;
        }
        return true;
    }

    private static String label(Object value, int limit) throws IOException {
        String text = string(value);
        if (blank(text) || text.codePointCount(0, text.length()) > limit) throw invalid();
        return text;
    }

    static void validateNames(String name, String mediaType) throws IOException {
        label(name, 255);
        label(mediaType, 255);
    }

    private static String id(Object value) throws IOException {
        if (!(value instanceof String text) || !ID.matcher(text).matches()) throw invalid();
        return text;
    }

    private static String optionalName(JSONObject obj, String key, JSONStringer out)
        throws IOException, JSONException {
        if (!obj.has(key)) return null;
        String value = label(obj.opt(key), 255);
        out.key(key).value(value);
        return value;
    }

    private static void checkTime(String value) throws IOException {
        if (!CHECKED_AT.matcher(value).matches()) throw invalid();
        // Check the local Gregorian date before applying an offset, just like K2.
        int year = Integer.parseInt(value.substring(0, 4));
        int month = Integer.parseInt(value.substring(5, 7));
        int day = Integer.parseInt(value.substring(8, 10));
        boolean leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
        int last = switch (month) {
            case 2 -> leap ? 29 : 28;
            case 4, 6, 9, 11 -> 30;
            default -> 31;
        };
        if (day < 1 || day > last) throw invalid();
    }

    private static void external(Object value, JSONStringer out) throws IOException, JSONException {
        var obj = object(value, "kind", "locator", "device", "title", "details");
        if (!"external".equals(obj.opt("kind"))) throw invalid();
        out.object().key("kind").value("external").key("locator").value(label(obj.opt("locator"), 4096));
        String legacy = optionalName(obj, "device", out);
        optionalName(obj, "title", out);
        if (obj.has("details")) {
            var details = object(obj.opt("details"), "device", "filename", "note", "checkedAt");
            out.key("details").object();
            String device = optionalName(details, "device", out);
            if (device != null && legacy != null && !device.equals(legacy)) throw invalid();
            optionalName(details, "filename", out);
            if (details.has("note")) {
                String note = string(details.opt("note"));
                if (note.codePointCount(0, note.length()) > 4096) throw invalid();
                out.key("note").value(note);
            }
            if (details.has("checkedAt")) {
                String checkedAt = string(details.opt("checkedAt"));
                checkTime(checkedAt);
                out.key("checkedAt").value(checkedAt);
            }
            out.endObject();
        }
        out.endObject();
    }

    static Input decode(JSONObject obj) throws IOException {
        object(obj, "draftId", "expectedVersion", "text", "files", "external");
        String draftId = id(obj.opt("draftId"));
        long expectedVersion = integer(obj.opt("expectedVersion"));
        String text = string(obj.opt("text"));
        JSONArray files = array(obj.opt("files"));
        JSONArray locations = array(obj.opt("external"));
        if (files.length() == 0 && locations.length() == 0 && blank(text)) throw invalid();

        var ids = new HashSet<String>();
        var receipts = new ArrayList<IntakeSink.Receipt>();
        try {
            var out = new JSONStringer().object()
                .key("draftId").value(draftId).key("expectedVersion").value(expectedVersion)
                .key("text").value(text).key("files").array();
            for (int i = 0; i < files.length(); i++) {
                var file = object(files.opt(i), "localFileId", "name", "bytes", "sha256", "mediaType");
                String localId = id(file.opt("localFileId"));
                String name = label(file.opt("name"), 255);
                String type = label(file.opt("mediaType"), 255);
                long bytes = integer(file.opt("bytes"));
                String digest = string(file.opt("sha256"));
                if (!ids.add(localId) || !DIGEST.matcher(digest).matches()) throw invalid();
                receipts.add(new IntakeSink.Receipt(localId, name, bytes, digest, type));
                out.object().key("localFileId").value(localId).key("name").value(name)
                    .key("bytes").value(bytes).key("sha256").value(digest).key("mediaType").value(type).endObject();
            }
            out.endArray().key("external").array();
            for (int i = 0; i < locations.length(); i++) external(locations.opt(i), out);
            String json = out.endArray().endObject().toString();
            if (json == null) throw invalid();
            return new Input(draftId, expectedVersion, text, Collections.unmodifiableList(receipts), json);
        } catch (JSONException error) {
            throw invalid();
        }
    }
}
