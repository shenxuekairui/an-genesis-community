package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.UUID;
import org.angenesis.eln.session.DeviceTransport.Reply;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class CatalogSearchTest {
    private static final String GENERATION = UUID.randomUUID().toString();
    private static final String SIGNATURE = "a".repeat(41) + "_-";

    private static JSONObject request() throws Exception {
        return new JSONObject().put("generation", GENERATION).put("query", "合成图文").put("mode", "literal");
    }

    private static void invalid(JSONObject input) {
        var failure = assertThrows(IOException.class, () -> CatalogSearch.body(input));
        assertTrue("INVALID_INPUT".equals(failure.getMessage()) || "INVALID_RECEIPT".equals(failure.getMessage()));
        assertNull(failure.getCause());
    }

    @Test public void sendsOnlyTheChosenSearchAndBoundedPage() throws Exception {
        var first = new JSONObject(CatalogSearch.body(request()));
        assertEquals(3, first.length());
        assertEquals("合成图文", first.get("query"));
        assertEquals("literal", first.get("mode"));
        assertEquals(15, first.getInt("limit"));
        assertFalse(first.has("generation"));
        assertFalse(first.has("cursor"));

        String cursor = "X".repeat(980) + "." + SIGNATURE;
        var next = new JSONObject(CatalogSearch.body(request().put("mode", "smart").put("cursor", cursor)));
        assertEquals(4, next.length());
        assertEquals("合成图文", next.get("query"));
        assertEquals("smart", next.get("mode"));
        assertEquals(15, next.getInt("limit"));
        assertEquals(cursor, next.get("cursor"));
        assertFalse(next.toString().contains(GENERATION));
    }

    @Test public void neverForwardsInjectedFieldsOrCoercesRequiredValues() throws Exception {
        for (String key : new String[] { "url", "path", "token", "Authorization", "userId", "spaceId",
                "limit", "filters", "operationId" }) {
            invalid(request().put(key, "private-synthetic-value"));
            invalid(request().put("cursor", "x." + SIGNATURE).put(key, JSONObject.NULL));
        }
        for (String key : new String[] { "query", "generation", "mode" }) {
            var missing = request();
            missing.remove(key);
            invalid(missing);
            invalid(missing.put("unknown", "private-synthetic-value"));
            invalid(request().put(key, JSONObject.NULL));
            invalid(request().put(key, 1));
        }
        invalid(request().put("generation", "private-synthetic-token"));
        invalid(request().put("mode", "SMART"));
        invalid(request().put("mode", "literal "));
        invalid(request().put("query", "\u3000\u00a0\ufeff"));
    }

    @Test public void countsCodePointsWithoutChangingOriginalTextOrReplacingInvalidSurrogates() throws Exception {
        String symbol = "\uD83D\uDD2C";
        String full = symbol.repeat(512);
        assertEquals(full, new JSONObject(CatalogSearch.body(request().put("query", full))).get("query"));
        String quoted = "样品 \"A\" \\ 路径 " + symbol;
        assertEquals(quoted, new JSONObject(CatalogSearch.body(request().put("query", quoted))).get("query"));
        for (String text : new String[] { "", " \t\n", "a\0b", "a\uD800b", "a\uDFFFb", "\uDFFF\uD800",
                full + "a", "字".repeat(513), symbol.repeat(511) + "xy" }) {
            invalid(request().put("query", text));
        }
    }

    @Test public void cursorMustBeOneCompleteBoundedToken() throws Exception {
        for (Object bad : new Object[] { JSONObject.NULL, 3, "", "." + SIGNATURE, "x", "x." + SIGNATURE + "a",
                "x." + SIGNATURE.substring(1), "a.b." + SIGNATURE, "a/b." + SIGNATURE,
                "x." + SIGNATURE + "\n", "x".repeat(981) + "." + SIGNATURE }) {
            invalid(request().put("cursor", bad));
        }
    }

    @Test public void rejectsEveryNonSuccessWithoutExposingBodyOrRetryHint() throws Exception {
        CatalogSearch.requireSuccess(new Reply(200, "{}", null));
        for (int status : new int[] { 201, 204, 301, 400, 401, 403, 404, 409, 429, 500, 503 }) {
            var reply = new Reply(status, "private-synthetic-body", "private-synthetic-hint");
            var failure = assertThrows(IOException.class, () -> CatalogSearch.requireSuccess(reply));
            assertEquals(status == 401 || status == 403 ? "SESSION_EXPIRED" : "SEARCH_UNAVAILABLE",
                failure.getMessage());
            assertNull(failure.getCause());
            assertFalse(reply.toString().contains("private-synthetic"));
        }
    }
}
