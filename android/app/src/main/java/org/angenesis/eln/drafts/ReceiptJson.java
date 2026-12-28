package org.angenesis.eln.drafts;

import android.util.JsonReader;
import android.util.JsonToken;
import java.io.IOException;
import java.io.StringReader;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Parse one bounded K2/K3 document. No last-key-wins, coercion or response text in errors. */
public final class ReceiptJson {
    private static final Pattern ID = Pattern.compile(
        "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");
    private static final int MAX_CHARS = 1024 * 1024;

    private ReceiptJson() {}

    private static IOException invalid() { return new IOException("INVALID_RECEIPT"); }

    public static String id(Object value) throws IOException {
        if (!(value instanceof String text) || !ID.matcher(text).matches()) throw invalid();
        return text;
    }

    public static JSONObject parse(String json) throws IOException {
        if (json == null || json.isEmpty() || json.length() > MAX_CHARS) throw invalid();
        try (var reader = new JsonReader(new StringReader(json))) {
            reader.setLenient(false);
            if (reader.peek() != JsonToken.BEGIN_OBJECT) throw invalid();
            JSONObject result = (JSONObject) read(reader, 0);
            if (reader.peek() != JsonToken.END_DOCUMENT) throw invalid();
            return result;
        } catch (IOException | JSONException | RuntimeException malformed) {
            throw invalid();
        }
    }

    private static String scalar(String text) throws IOException {
        for (int i = 0; i < text.length();) {
            int point = text.codePointAt(i);
            if (point == 0 || point >= 0xd800 && point <= 0xdfff) throw invalid();
            i += Character.charCount(point);
        }
        return text;
    }

    private static Object read(JsonReader reader, int depth) throws IOException, JSONException {
        if (depth > 32) throw invalid();
        switch (reader.peek()) {
            case BEGIN_OBJECT: {
                reader.beginObject();
                var object = new JSONObject();
                while (reader.hasNext()) {
                    String key = scalar(reader.nextName());
                    if (object.has(key)) throw invalid();
                    object.put(key, read(reader, depth + 1));
                }
                reader.endObject();
                return object;
            }
            case BEGIN_ARRAY: {
                reader.beginArray();
                var array = new JSONArray();
                while (reader.hasNext()) array.put(read(reader, depth + 1));
                reader.endArray();
                return array;
            }
            case STRING: return scalar(reader.nextString());
            case NUMBER: {
                String token = reader.nextString();
                if (token.indexOf('.') < 0 && token.indexOf('e') < 0 && token.indexOf('E') < 0) {
                    return Long.parseLong(token);
                }
                double value = Double.parseDouble(token);
                if (!Double.isFinite(value)) throw invalid();
                return value;
            }
            case BOOLEAN: return reader.nextBoolean();
            case NULL:
                reader.nextNull();
                return JSONObject.NULL;
            default: throw invalid();
        }
    }
}
