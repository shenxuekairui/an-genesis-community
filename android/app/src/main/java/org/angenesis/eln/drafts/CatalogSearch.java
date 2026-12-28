package org.angenesis.eln.drafts;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.angenesis.eln.session.DeviceTransport.Reply;
import org.json.JSONException;
import org.json.JSONObject;

/** Closed read-only bridge. Never forward a session generation, owner, path or page-supplied URL. */
final class CatalogSearch {
    private CatalogSearch() {}

    static String body(JSONObject input) throws IOException, JSONException {
        ReceiptJson.id(input.opt("generation"));
        boolean more = input.has("cursor");
        if (input.length() != (more ? 4 : 3) || !(input.opt("query") instanceof String query) ||
            query.length() > 1024 || query.codePointCount(0, query.length()) > 512 ||
            query.codePoints().allMatch(c -> Character.isSpaceChar(c) || Character.isWhitespace(c) || c == 0xfeff) ||
            query.indexOf(0) >= 0 || !StandardCharsets.UTF_8.newEncoder().canEncode(query) ||
            !(input.opt("mode") instanceof String mode) || !("literal".equals(mode) || "smart".equals(mode))) {
            throw new IOException("INVALID_INPUT");
        }
        var body = new JSONObject().put("query", query).put("mode", mode).put("limit", 15);
        if (more) {
            if (!(input.opt("cursor") instanceof String cursor) || cursor.length() > 1024 ||
                !cursor.matches("[A-Za-z0-9_-]+[.][A-Za-z0-9_-]{43}")) throw new IOException("INVALID_INPUT");
            body.put("cursor", cursor);
        }
        return body.toString();
    }

    static void requireSuccess(Reply reply) throws IOException {
        if (reply.status() == 401 || reply.status() == 403) throw new IOException("SESSION_EXPIRED");
        if (reply.status() != 200) throw new IOException("SEARCH_UNAVAILABLE");
    }
}
