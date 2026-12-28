package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.Arrays;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class NoteProofTest {
    private static final String RECORD = "00000000-0000-4000-a000-000000000001";
    private static final String REV = "00000000-0000-4000-b000-000000000002";
    private static final String A = "00000000-0000-4000-8000-000000000003";
    private static final String B = "00000000-0000-4000-9000-000000000004";
    private static final String EDIT = "00000000-0000-4000-b000-000000000005";
    private static final String BODY = "  合成观测 🧪\r\n第二行 \"引号\"  ";
    private static final List<String> IDS = List.of(A, B);
    private static final String TIME = "2026-12-24T00:00:00.000Z";

    private static JSONObject receipt() throws JSONException {
        return new JSONObject().put("recordId", RECORD).put("revisionId", REV).put("version", 1);
    }

    private static JSONObject ref(String source) throws JSONException {
        return new JSONObject().put("version", 1).put("sourceId", source);
    }

    private static JSONObject snapshot() throws JSONException {
        return receipt().put("body", BODY).put("kind", "note")
            .put("sourceRefs", new JSONArray().put(ref(A)).put(ref(B)))
            .put("createdAt", TIME).put("modifiedAt", TIME).put("execution", "draft").put("filing", "unfiled")
            .put("occurred", new JSONObject().put("localDate", JSONObject.NULL).put("precision", "unknown"))
            .put("sections", new JSONObject()).put("relatedIds", new JSONArray()).put("events", new JSONArray())
            .put("mergedInto", JSONObject.NULL).put("mergedIds", new JSONArray());
    }

    private static JSONObject row(JSONObject snapshot) throws JSONException {
        return new JSONObject().put("version", 1).put("revisionId", REV).put("action", "create")
            .put("snapshot", snapshot).put("evidence", new JSONArray());
    }

    private static String history(Object... rows) throws JSONException {
        var items = new JSONArray();
        for (Object item : rows) items.put(item);
        return new JSONObject().put("items", items).toString();
    }

    private static void reject(String creation, String history) {
        var error = assertThrows(IOException.class, () -> NoteProof.verify(creation, history, BODY, IDS));
        assertEquals("INVALID_NOTE_PROOF", error.getMessage());
        assertNull(error.getCause());
    }

    @Test public void requestPreservesTextAndOrderedWholeSources() throws Exception {
        var command = new JSONObject(NoteProof.request(BODY, IDS));
        assertEquals(3, command.length());
        assertEquals("note", command.getString("kind"));
        assertEquals(BODY, command.getString("body"));
        var refs = command.getJSONArray("sourceRefs");
        assertEquals(2, refs.length());
        for (int i = 0; i < 2; i++) {
            var item = refs.getJSONObject(i);
            assertEquals(2, item.length());
            assertEquals(IDS.get(i), item.get("sourceId"));
            assertEquals(1, item.get("version"));
        }
    }

    @Test public void acceptsSingleSourceWithPhotoOnlyOrTextOnly() throws Exception {
        for (String body : new String[] {"", BODY}) {
            var ids = List.of(A);
            var command = new JSONObject(NoteProof.request(body, ids));
            assertEquals(body, command.get("body"));
            var view = snapshot().put("body", body).put("sourceRefs", new JSONArray().put(ref(A)));
            var result = NoteProof.verify(receipt().toString(), history(row(view)), body, ids);
            assertEquals(new NoteProof.Receipt(RECORD, REV), result);
        }
    }

    @Test public void rejectsInvalidInputBeforeCreatingOrAccepting() throws Exception {
        var reply = receipt().toString();
        var history = history(row(snapshot()));
        for (List<String> ids : Arrays.asList(List.<String>of(), List.of(A, A), List.of("bad"),
            List.of(REV.replace("-4000-", "-1000-")), Arrays.asList(A, null))) {
            assertThrows(IOException.class, () -> NoteProof.request(BODY, ids));
            assertThrows(IOException.class, () -> NoteProof.verify(reply, history, BODY, ids));
        }
        for (String text : new String[] {null, "a\u0000b", "\ud800", "\udc00"}) {
            assertThrows(IOException.class, () -> NoteProof.request(text, IDS));
            assertThrows(IOException.class, () -> NoteProof.verify(reply, history, text, IDS));
        }
        assertThrows(IOException.class, () -> NoteProof.request(BODY, null));
    }

    @Test public void verifiesOnlyFirstCreationEvenWithLaterEditsAndRedactsResult() throws Exception {
        var edit = row(snapshot().put("body", "后来修改").put("version", 2).put("revisionId", EDIT))
            .put("action", "edit").put("revisionId", EDIT).put("version", 2);
        var first = row(snapshot());
        var reply = receipt().toString();
        for (String list : List.of(history(first, edit), history(edit, first))) {
            var result = NoteProof.verify(reply, list, BODY, IDS);
            assertEquals(RECORD, result.recordId());
            assertEquals(REV, result.revisionId());
            assertFalse(result.toString().contains(RECORD));
            assertFalse(result.toString().contains(REV));
        }
        reject(reply, history(edit));
        reject(reply, history(row(snapshot().put("body", BODY.trim())), edit));
    }

    @Test public void rejectsAmbiguousOrIllTypedCreationReceipts() throws Exception {
        String list = history(row(snapshot()));
        reject(null, list);
        reject(receipt().toString(), null);
        for (String bad : List.of("null", "{}", receipt().put("runId", EDIT).toString(),
            receipt().put("extra", JSONObject.NULL).toString(), receipt().put("version", "1").toString(),
            receipt().put("version", 2).toString(), receipt().put("revisionId", EDIT).toString(),
            receipt().put("recordId", EDIT).toString(), receipt().put("recordId", true).toString(),
            receipt().toString().replace("\"version\":1", "\"version\":1,\"version\":1"))) reject(bad, list);
    }

    @Test public void requiresUniqueMatchingCreationAndValidRevisionIdentities() throws Exception {
        var first = row(snapshot());
        var reply = receipt().toString();
        for (String bad : List.of("{}", "[]", history(), history(first, first),
            history(first, row(snapshot()).put("revisionId", EDIT)),
            history(first, row(snapshot()).put("version", 2)),
            history(row(snapshot()).put("action", "reference")), history(row(null)),
            history(first, JSONObject.NULL), history(first, new JSONObject().put("version", 2).put("revisionId", "bad")))) {
            reject(reply, bad);
        }
        for (Object version : new Object[] {0, -1, 2.5, "2", true, 2147483648L, JSONObject.NULL}) {
            reject(reply, history(first, new JSONObject().put("version", version).put("revisionId", EDIT)));
        }
    }

    @Test public void rejectsReorderedPartialDuplicatedOrLocatedReferences() throws Exception {
        var reply = receipt().toString();
        for (JSONArray refs : List.of(new JSONArray().put(ref(B)).put(ref(A)), new JSONArray().put(ref(A)),
            new JSONArray().put(ref(A)).put(ref(A)), new JSONArray().put(ref(A)).put(ref(B)).put(ref(EDIT)),
            new JSONArray().put(ref(A).put("locator", new JSONObject().put("kind", "page").put("page", 1))).put(ref(B)),
            new JSONArray().put(ref(A)).put(ref(B).put("version", "1")),
            new JSONArray().put(ref(A)).put(ref(B).put("version", 2)))) {
            reject(reply, history(row(snapshot().put("sourceRefs", refs))));
        }
    }

    @Test public void requiresExactSnapshotIncludingDefaultsAndExplicitNulls() throws Exception {
        String reply = receipt().toString();
        var keys = snapshot().keys();
        while (keys.hasNext()) {
            var view = snapshot();
            view.remove(keys.next());
            reject(reply, history(row(view)));
        }
        for (Object[] change : new Object[][] {
            {"recordId", EDIT}, {"revisionId", EDIT}, {"version", 2}, {"runId", EDIT}, {"body", BODY.trim()},
            {"kind", "experiment"}, {"createdAt", JSONObject.NULL}, {"modifiedAt", "later"}, {"execution", "running"},
            {"filing", "archived"}, {"sections", new JSONObject().put("purpose", "other")}, {"mergedInto", EDIT},
            {"relatedIds", new JSONArray().put(EDIT)}, {"events", new JSONArray().put(true)}, {"mergedIds", false},
            {"occurred", new JSONObject().put("precision", "unknown").put("zone", "UTC")},
            {"occurred", new JSONObject().put("precision", "unknown").put("localDate", "2026-12-24")}
        }) reject(reply, history(row(snapshot().put((String) change[0], change[1]))));
    }
}
