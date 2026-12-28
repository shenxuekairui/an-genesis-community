package org.angenesis.eln.session;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.angenesis.eln.drafts.ReceiptJson;
import org.json.JSONObject;

/** Closed bridge protocol. Only the native transport chooses the method, path and headers. */
public final class PhotoAiRequest {
    public record Original(String localFileId, long bytes, String sha256) {
        @Override public String toString() { return "Original[redacted]"; }
    }

    final String action;
    final UUID key;
    final UUID id;
    final UUID sourceId;
    final String body;
    public final String generation;
    public final Original file;

    private static IOException invalid() { return new IOException("INVALID_INPUT"); }

    public static PhotoAiRequest read(JSONObject data) throws IOException {
        try {
            return new PhotoAiRequest(data);
        } catch (IOException | RuntimeException malformed) {
            throw invalid();
        }
    }

    private PhotoAiRequest(JSONObject data) throws IOException {
        generation = ReceiptJson.id(data.opt("generation"));
        if (!(data.opt("action") instanceof String name)) throw invalid();
        action = name;
        String[] fields = switch (action) {
            case "models", "preferences" -> new String[0];
            case "configure", "source", "start", "record" -> new String[]{"key", "body"};
            case "preview" -> new String[]{"body"};
            case "receipt", "job", "suggestions", "history" -> new String[]{"id"};
            case "cancel" -> new String[]{"id", "key"};
            case "upload" -> new String[]{"sourceId", "id", "key", "file"};
            default -> throw invalid();
        };
        if (data.length() != fields.length + 2) throw invalid();
        for (String field : fields) if (!data.has(field)) throw invalid();
        key = uuid(data, "key");
        id = uuid(data, "id");
        sourceId = uuid(data, "sourceId");
        body = data.has("body") ? command(action, data.opt("body")) : null;
        file = data.has("file") ? original(data.opt("file")) : null;
    }

    private static UUID uuid(JSONObject data, String field) throws IOException {
        return data.has(field) ? UUID.fromString(ReceiptJson.id(data.opt(field))) : null;
    }

    private static Original original(Object raw) throws IOException {
        if (!(raw instanceof JSONObject file) || file.length() != 3 ||
            !(file.opt("sha256") instanceof String hash) || !hash.matches("[0-9a-f]{64}")) throw invalid();
        Object number = file.opt("bytes");
        if (!(number instanceof Long || number instanceof Integer)) throw invalid();
        long bytes = ((Number) number).longValue();
        if (bytes < 1 || bytes > 9_007_199_254_740_991L) throw invalid();
        return new Original(ReceiptJson.id(file.opt("localFileId")), bytes, hash);
    }

    private static String command(String action, Object value) throws IOException {
        if (!(value instanceof String json) || json.length() > 65536 ||
            json.getBytes(StandardCharsets.UTF_8).length > 65536) throw invalid();
        JSONObject input = ReceiptJson.parse(json);
        // K3 also accepts bound records and plan copies. This route is only a new draft.
        if ("record".equals(action) && (!"experiment".equals(input.opt("kind")) ||
            !"draft".equals(input.opt("execution")) || input.has("record") || input.has("copyPlan") ||
            (input.has("confirmExecution") && !Boolean.FALSE.equals(input.opt("confirmExecution"))))) throw invalid();
        return json;
    }
}
