package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import org.angenesis.eln.intake.IntakeSink;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DraftCodecTest {
    private static final String DRAFT = "00000000-0000-4000-a000-000000000001";
    private static final String A = "00000000-0000-4000-8000-000000000002";
    private static final String B = "00000000-0000-4000-b000-000000000003";
    private static final String SHA = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    private static JSONObject draft() throws JSONException {
        return new JSONObject().put("external", new JSONArray()).put("files", new JSONArray())
            .put("text", "  观测 🧪\r\n−1.40 V  ").put("expectedVersion", 0).put("draftId", DRAFT);
    }

    private static JSONObject file(String id) throws JSONException {
        return new JSONObject().put("mediaType", "text/plain").put("name", "同名.txt")
            .put("sha256", SHA).put("localFileId", id).put("bytes", 3);
    }

    private static JSONObject location() throws JSONException {
        return new JSONObject().put("device", " 设备 ").put("kind", "external")
            .put("title", " 原件 ").put("locator", "  NMR/1/fid  ").put("details",
                new JSONObject().put("checkedAt", "2024-02-29T00:01:02.123456+08:00")
                    .put("filename", "fid").put("device", " 设备 ").put("note", "注释\n🧪"));
    }

    private static JSONObject withFile(Object value) throws JSONException {
        return draft().put("files", new JSONArray().put(value));
    }

    private static JSONObject withExternal(Object value) throws JSONException {
        return draft().put("external", new JSONArray().put(value));
    }

    private static void reject(JSONObject input) {
        IOException failure = assertThrows(IOException.class, () -> DraftCodec.decode(input));
        assertEquals("INVALID_DRAFT", failure.getMessage());
        assertNull(failure.getCause());
    }

    @Test public void canonicalReplayPreservesOriginalTextOrderAndAllMetadata() throws Exception {
        JSONObject second = new JSONObject().put("kind", "external").put("locator", "目录/2");
        JSONObject input = draft().put("files", new JSONArray().put(file(B)).put(file(A)))
            .put("external", new JSONArray().put(location()).put(second));
        DraftCodec.Input saved = DraftCodec.decode(input);
        assertEquals(DRAFT, saved.draftId());
        assertEquals(0L, saved.expectedVersion());
        assertEquals("  观测 🧪\r\n−1.40 V  ", saved.text());
        assertEquals(new IntakeSink.Receipt(B, "同名.txt", 3, SHA, "text/plain"), saved.files().get(0));
        assertEquals(A, saved.files().get(1).localFileId());
        assertThrows(UnsupportedOperationException.class, () -> saved.files().clear());
        JSONObject replay = new JSONObject(saved.json());
        JSONObject external = replay.getJSONArray("external").getJSONObject(0);
        assertEquals("  NMR/1/fid  ", external.getString("locator"));
        assertEquals(" 原件 ", external.getString("title"));
        assertEquals(" 设备 ", external.getString("device"));
        for (String key : new String[] {"device", "note", "filename", "checkedAt"}) {
            assertEquals(location().getJSONObject("details").getString(key), external.getJSONObject("details").getString(key));
        }
        assertEquals("目录/2", replay.getJSONArray("external").getJSONObject(1).getString("locator"));
        assertEquals(saved, DraftCodec.decode(replay));
        input.put("text", "changed");
        input.getJSONArray("files").getJSONObject(0).put("name", "new");
        assertEquals(saved, DraftCodec.decode(new JSONObject(saved.json())));
        assertFalse(saved.toString().contains("观测"));
    }

    @Test public void fieldsMayArriveInDifferentOrderButSlotOrderIsSignificant() throws Exception {
        JSONObject input = withExternal(location()).put("files", new JSONArray().put(file(A)).put(file(B)));
        DraftCodec.Input original = DraftCodec.decode(input);
        for (JSONObject obj : new JSONObject[] { input, input.getJSONArray("files").getJSONObject(0),
                input.getJSONArray("external").getJSONObject(0), input.getJSONArray("external").getJSONObject(0)
                    .getJSONObject("details") }) {
            String key = obj.keys().next();
            obj.put(key, obj.remove(key));
        }
        assertEquals(original.json(), DraftCodec.decode(input).json());
        input.put("files", new JSONArray().put(file(B)).put(file(A)));
        assertNotEquals(original.json(), DraftCodec.decode(input).json());
    }

    @Test public void saveRequiresTextOrASlotOrALocation() throws Exception {
        assertTrue(DraftCodec.decode(draft()).files().isEmpty());
        for (String blank : new String[] {"", " \t\n", "\u00a0\u3000\ufeff"}) reject(draft().put("text", blank));
        assertEquals("", DraftCodec.decode(withExternal(location()).put("text", "")).text());
        assertEquals(0L, DraftCodec.decode(withFile(file(A).put("bytes", 0)).put("text", "")).files().get(0).bytes());
        reject(draft().put("files", new JSONArray().put(file(A)).put(file(A).put("name", "另一个"))));
    }

    @Test public void noFieldCoercionOrAdditionalFieldsAtAnyDepth() throws Exception {
        reject(null);
        for (String key : new String[] {"draftId", "text", "files", "external", "expectedVersion"}) {
            JSONObject input = draft();
            input.remove(key);
            reject(input);
            reject(draft().put(key, JSONObject.NULL));
        }
        reject(draft().put("text", true));
        reject(draft().put("spaceId", B));
        reject(draft().put("files", new JSONObject()));
        reject(withFile("string"));
        reject(withFile(file(A).put("path", "synthetic-private-path")));
        reject(withFile(file(A).put("name", 12)));
        reject(withExternal(JSONObject.NULL));
        reject(withExternal(location().put("kind", "managed")));
        reject(withExternal(location().put("files", new JSONArray())));
        reject(withExternal(location().put("details", JSONObject.NULL)));
        reject(withExternal(location().put("details", new JSONObject().put("uri", "private"))));
        reject(withExternal(location().put("details", new JSONObject().put("note", false))));
        reject(withExternal(location().put("device", "another device")));
    }

    @Test public void idsDigestsAndIntegersAreValidatedWithoutLoss() throws Exception {
        for (String bad : new String[] {"", A + "\n", A.replace("-4000-", "-5000-"), A.replace("-8000-", "-7000-"),
                B.replace("-b000-", "-B000-")}) {
            reject(draft().put("draftId", bad));
            reject(withFile(file(bad)));
        }
        reject(withFile(file(A).put("sha256", SHA.substring(1))));
        reject(withFile(file(A).put("sha256", "B" + SHA.substring(1))));
        for (Object bad : new Object[] {-1, "1", 0.5, 1.0, false, 9_007_199_254_740_992L, Long.MAX_VALUE}) {
            reject(draft().put("expectedVersion", bad));
            reject(withFile(file(A).put("bytes", bad)));
        }
        long max = 9_007_199_254_740_991L;
        var saved = DraftCodec.decode(withFile(file(A).put("bytes", max)).put("expectedVersion", max));
        assertEquals(max, saved.files().get(0).bytes());
        assertEquals(max, saved.expectedVersion());
        assertEquals(saved, DraftCodec.decode(new JSONObject(saved.json())));
    }

    @Test public void countsCodePointsAndRejectsForbiddenUnicodeAtEveryLevel() throws Exception {
        String name = "🧪".repeat(255);
        String locator = "🧪".repeat(4096);
        DraftCodec.validateNames(name, name);
        assertThrows(IOException.class, () -> DraftCodec.validateNames(null, "text/plain"));
        assertThrows(IOException.class, () -> DraftCodec.validateNames("file", "  "));
        assertThrows(IOException.class, () -> DraftCodec.validateNames(name + "x", "text/plain"));
        DraftCodec.decode(withExternal(location().put("locator", locator).put("title", name)));
        reject(withExternal(location().put("locator", locator + "x")));
        reject(withExternal(location().put("locator", " \u3000 ")));
        reject(withExternal(location().put("details", new JSONObject().put("note", locator + "x"))));
        for (String bad : new String[] {"private\0", "\ud800a", "a\udfff"}) {
            reject(draft().put("text", bad));
            reject(withFile(file(A).put("name", bad)));
            reject(withFile(file(A).put("mediaType", bad)));
            reject(withExternal(location().put("locator", bad)));
            reject(withExternal(location().put("details", new JSONObject().put("note", bad))));
        }
    }

    @Test public void checkedAtRequiresRealLocalDateTimeAndExplicitOffset() throws Exception {
        for (String timestamp : new String[] {
            "2025-02-29T12:30:10Z", "2026-04-31T12:30:10Z", "2024-02-29T24:00:00Z",
            "2024-02-29T12:30:10+24:00", "2024-02-29T12:30:10", "2024-02-29T12:30:10.Z",
        }) reject(withExternal(location().put("details", new JSONObject().put("checkedAt", timestamp))));
        String date = "2000-02-29T23:59:59Z";
        DraftCodec.decode(withExternal(location().put("details", new JSONObject().put("checkedAt", date))));
    }
}
