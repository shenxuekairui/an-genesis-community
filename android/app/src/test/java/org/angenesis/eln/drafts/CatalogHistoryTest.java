package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class CatalogHistoryTest {
    private static final String GENERATION = "ab000000-0000-4000-8000-000000000001";
    private static final String RECORD = "ab000000-0000-4000-9000-000000000002";
    private static final String AUTHOR = "ab000000-0000-4000-a000-000000000003";
    private static final String FIRST = "ab000000-0000-4000-b000-000000000004";
    private static final String SECOND = "ab000000-0000-4000-b000-000000000005";
    private static final String CREATED = "2026-12-25T00:00:00.000Z";
    private static final String MODIFIED = "2026-12-25T00:00:00.001Z";
    private static final String SECRET = "synthetic-private";

    private static JSONObject request(Object version) throws JSONException {
        return new JSONObject().put("generation", GENERATION).put("recordId", RECORD).put("version", version);
    }

    private static JSONObject row(int version) throws JSONException {
        String revisionId = version == 1 ? FIRST : SECOND;
        String at = version == 1 ? CREATED : MODIFIED;
        var snapshot = new JSONObject().put("recordId", RECORD).put("revisionId", revisionId)
            .put("version", version).put("kind", "observation").put("body", SECRET + version)
            .put("createdAt", CREATED).put("modifiedAt", at).put("execution", "draft").put("filing", "unfiled")
            .put("occurred", new JSONObject().put("localDate", JSONObject.NULL).put("precision", "unknown"))
            .put("sections", new JSONObject()).put("events", new JSONArray()).put("relatedIds", new JSONArray())
            .put("sourceRefs", new JSONArray()).put("mergedInto", JSONObject.NULL).put("mergedIds", new JSONArray());
        return new JSONObject().put("version", version).put("revisionId", revisionId).put("authorId", AUTHOR)
            .put("snapshot", snapshot).put("createdAt", at).put("action", version == 1 ? "split" : "edit")
            .put("reason", JSONObject.NULL).put("evidence", new JSONArray())
            .put("undoes", JSONObject.NULL).put("restores", JSONObject.NULL);
    }

    private static String history(Object... rows) throws JSONException {
        var items = new JSONArray();
        for (Object row : rows) items.put(row);
        return new JSONObject().put("items", items).toString();
    }

    private static void redacted(IOException failure) {
        assertNotNull(failure.getMessage());
        assertFalse(failure.getMessage().contains(SECRET));
        assertFalse(failure.getMessage().contains(GENERATION));
        assertFalse(failure.getMessage().contains(RECORD));
        assertNull(failure.getCause());
    }

    private static void reject(String body, int version) {
        redacted(assertThrows(IOException.class, () -> CatalogHistory.checked(body, RECORD, version)));
    }

    private static void rejectRequest(JSONObject input) {
        redacted(assertThrows(IOException.class, () -> CatalogHistory.request(input)));
    }

    @Test public void requestBindsOneExactRecordVersionWithoutNumericCoercion() throws Exception {
        for (Number number : new Number[] { 1, 2L, Integer.MAX_VALUE, (long) Integer.MAX_VALUE }) {
            var parsed = CatalogHistory.request(request(number));
            assertEquals(GENERATION, parsed.generation());
            assertEquals(RECORD, parsed.recordId());
            assertEquals(number.intValue(), parsed.version());
            assertFalse(parsed.toString().contains(GENERATION));
            assertFalse(parsed.toString().contains(RECORD));
        }
        for (Object value : new Object[] { 0, -1L, 2147483648L, 4294967297L, 1.0, 1.5, true, "1", JSONObject.NULL }) {
            rejectRequest(request(value));
        }
    }

    @Test public void directLookupIsExplicitAndCannotOverrideAPinnedRevision() throws Exception {
        var direct = new JSONObject().put("generation", GENERATION).put("recordId", RECORD);
        rejectRequest(direct);
        for (Object value : new Object[] { false, "true", 1, JSONObject.NULL }) {
            rejectRequest(direct.put("latest", value));
        }
        var parsed = CatalogHistory.request(direct.put("latest", true));
        assertEquals(RECORD, parsed.recordId());
        assertEquals(GENERATION, parsed.generation());
        var result = CatalogHistory.checked(history(row(1), row(2)), parsed.recordId(), parsed.version());
        assertEquals(2, result.getJSONArray("items").length());
        rejectRequest(request(2).put("latest", true));
        rejectRequest(direct.put("url", SECRET));
        direct.remove("generation");
        rejectRequest(direct);
    }

    @Test public void requestRejectsMissingKeysForeignSelectorsAndInvalidIds() throws Exception {
        for (String key : new String[] { "generation", "recordId", "version" }) {
            var input = request(1);
            input.remove(key);
            rejectRequest(input);
            rejectRequest(input.put("url", SECRET));
        }
        for (String key : new String[] { "userId", "spaceId", "token", "path", "operationId", "revisionId" }) {
            rejectRequest(request(1).put(key, SECRET));
        }
        for (String key : new String[] { "generation", "recordId" }) {
            for (Object value : new Object[] { RECORD.toUpperCase(Locale.ROOT), RECORD.replace("-4000-", "-1000-"),
                    RECORD.replace("-9000-", "-7000-"), RECORD + "/revisions", SECRET, JSONObject.NULL, 1 }) {
                rejectRequest(request(1).put(key, value));
            }
        }
    }

    @Test public void earlierSearchHitRetainsBothExactVersionsIncludingASplitOrigin() throws Exception {
        String body = history(row(1), row(2));
        for (int version : new int[] { 1, 2 }) {
            var result = CatalogHistory.checked(body, RECORD, version);
            assertEquals(1, result.length());
            var items = result.getJSONArray("items");
            assertEquals(2, items.length());
            assertEquals("split", items.getJSONObject(0).getString("action"));
            var hit = items.getJSONObject(version - 1);
            assertEquals(version == 1 ? FIRST : SECOND, hit.getString("revisionId"));
            assertEquals(SECRET + version, hit.getJSONObject("snapshot").getString("body"));
        }
        CatalogHistory.checked(history(row(1).put("action", "create")), RECORD, 1);
        reject(body, 0);
        reject(body, 3);
        reject(history(row(1)), 2);
        reject(history(), 1);
    }

    @Test public void catalogDoesNotRelaxTheLocalDeliveryOriginCheck() throws Exception {
        var observation = CatalogHistory.checked(history(row(1).put("action", "create")), RECORD, 1);
        redacted(assertThrows(IOException.class, () -> ConfirmedHistory.validate(observation, RECORD, true)));
        var note = row(1);
        note.getJSONObject("snapshot").put("kind", "note");
        var split = CatalogHistory.checked(history(note), RECORD, 1);
        redacted(assertThrows(IOException.class, () -> ConfirmedHistory.validate(split, RECORD, true)));
        reject(history(row(1), row(2).put("action", "create")), 1);
    }

    @Test public void everyRowMustBelongToTheRecordEvenWhenOnlyTheFirstWasRequested() throws Exception {
        for (Object[] change : new Object[][] { { "recordId", AUTHOR }, { "revisionId", FIRST },
                { "version", 1 }, { "version", "2" } }) {
            var second = row(2);
            second.getJSONObject("snapshot").put((String) change[0], change[1]);
            reject(history(row(1), second), 1);
        }
        var duplicate = row(2).put("revisionId", FIRST);
        duplicate.getJSONObject("snapshot").put("revisionId", FIRST);
        reject(history(row(1), duplicate), 1);
        reject(history(row(1), row(2).put("authorId", SECRET)), 1);
        reject(history(row(1), row(2).put("version", "2")), 1);
        reject(history(row(1), row(1)), 1);
        reject(history(row(2), row(1)), 1);
        reject(history(row(1), row(3)), 1);
        reject(history(row(2)), 2);
    }

    @Test public void rejectsMalformedEnvelopesRatherThanReturningPartialHistory() throws Exception {
        var missing = row(1);
        missing.remove("evidence");
        reject(history(missing), 1);
        reject(history(missing.put("other", SECRET)), 1);
        reject(history(row(1).put("action", "edit")), 1);
        reject(history(row(1), row(2).put("action", SECRET)), 1);
        var invalidKind = row(1);
        invalidKind.getJSONObject("snapshot").put("kind", SECRET);
        reject(history(invalidKind), 1);
        reject(history(row(1).put("token", SECRET)), 1);
        reject(history(row(1), JSONObject.NULL), 1);
        reject(new JSONObject(history(row(1))).put("next", SECRET).toString(), 1);
        reject("{\"items\":[],\"items\":[" + row(1) + "]}", 1);
        reject(history(row(1)) + SECRET, 1);
        reject(SECRET, 1);
    }

    @Test public void requiresCanonicalDatesOneCreationInstantAndMonotonicModification() throws Exception {
        for (String bad : new String[] { "2026-02-29T00:00:00.000Z", "2026-12-25T00:00:00Z", SECRET }) {
            reject(history(row(1).put("createdAt", bad)), 1);
            for (String field : new String[] { "createdAt", "modifiedAt" }) {
                var first = row(1);
                first.getJSONObject("snapshot").put(field, bad);
                reject(history(first), 1);
            }
        }
        var changed = row(2);
        changed.getJSONObject("snapshot").put("createdAt", MODIFIED);
        reject(history(row(1), changed), 1);
        var backwards = row(2);
        backwards.getJSONObject("snapshot").put("modifiedAt", "2026-12-24T23:59:59.999Z");
        reject(history(row(1), backwards), 1);
    }
}
