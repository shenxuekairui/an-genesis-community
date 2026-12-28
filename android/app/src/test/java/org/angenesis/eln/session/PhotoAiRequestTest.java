package org.angenesis.eln.session;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class PhotoAiRequestTest {
    private static final String GENERATION = UUID.randomUUID().toString();
    private static final String ID = UUID.randomUUID().toString();
    private static final String KEY = UUID.randomUUID().toString();
    private static final String DRAFT = "{\"kind\":\"experiment\",\"execution\":\"draft\",\"body\":\"待复核\"}";

    private static JSONObject action(String name) throws Exception {
        return new JSONObject().put("generation", GENERATION).put("action", name);
    }

    private static JSONObject upload() throws Exception {
        return action("upload").put("key", KEY).put("sourceId", UUID.randomUUID().toString()).put("id", ID)
            .put("file", new JSONObject().put("localFileId", UUID.randomUUID().toString())
                .put("bytes", 17).put("sha256", "a".repeat(64)));
    }

    private static void invalid(JSONObject data) {
        var error = assertThrows(IOException.class, () -> PhotoAiRequest.read(data));
        assertEquals("INVALID_INPUT", error.getMessage());
        assertNull(error.getCause());
    }

    @Test public void acceptsOnlyTheSpecifiedFieldsForEachAction() throws Exception {
        for (String name : new String[]{"models", "preferences"}) {
            assertEquals(name, PhotoAiRequest.read(action(name)).action);
            invalid(action(name).put("body", "{}"));
        }
        for (String name : new String[]{"receipt", "job", "suggestions", "history"}) {
            assertEquals(ID, PhotoAiRequest.read(action(name).put("id", ID)).id.toString());
            invalid(action(name).put("id", ID + "/other"));
            invalid(action(name).put("key", KEY));
        }
        for (String name : new String[]{"configure", "source", "start", "record"}) {
            var data = action(name).put("body", name.equals("record") ? DRAFT : "{}");
            invalid(data);
            var parsed = PhotoAiRequest.read(data.put("key", KEY));
            assertEquals(KEY, parsed.key.toString());
            assertEquals(data.getString("body"), parsed.body);
            invalid(data.put("key", JSONObject.NULL));
        }
        var preview = action("preview").put("body", "{}");
        assertNull(PhotoAiRequest.read(preview).key);
        invalid(preview.put("key", KEY));
        var cancel = action("cancel").put("key", KEY).put("id", ID);
        assertNull(PhotoAiRequest.read(cancel).body);
        invalid(cancel.put("body", "{}"));
    }

    @Test public void rejectsAlternateRoutesAndMalformedOrOversizedJsonBeforePreflight() throws Exception {
        for (String name : new String[]{"GET", "retry", "login", "models?x=1", "../jobs", "https://invalid.test"}) {
            invalid(action(name));
        }
        for (String field : new String[]{"url", "path", "method", "token", "headers", "file"}) {
            invalid(action("models").put(field, "synthetic"));
        }
        invalid(action("models").put("generation", "1-2-3-4-5"));
        for (String body : new String[]{"[]", "null", "{}{}", "{\"a\":1,\"a\":2}",
                "{\"text\":\"" + "文".repeat(22000) + "\"}"}) {
            invalid(action("start").put("key", KEY).put("body", body));
        }
    }

    @Test public void onlyANewUnexecutedExperimentCanBeCreated() throws Exception {
        for (String body : new String[]{"{}", DRAFT.replace("experiment", "note"), DRAFT.replace("draft", "running"),
                DRAFT.replace("draft", "ended"), DRAFT.replace("\"execution\":\"draft\",", ""),
                DRAFT.replace("{", "{\"confirmExecution\":true,"),
                DRAFT.replace("{", "{\"execution\":\"ended\","),
                DRAFT.replace("{", "{\"copyPlan\":{},"),
                "{\"record\":" + DRAFT + ",\"bindings\":{}}"}) {
            invalid(action("record").put("key", KEY).put("body", body));
        }
    }

    @Test public void originalMustBeAPrivateSlotNotAPathOrInlinePayload() throws Exception {
        var data = upload();
        var request = PhotoAiRequest.read(data);
        assertEquals(17, request.file.bytes());
        assertEquals(ID, request.id.toString());
        assertEquals(data.getString("sourceId"), request.sourceId.toString());
        assertEquals(data.getJSONObject("file").getString("localFileId"), request.file.localFileId());
        assertFalse(request.file.toString().contains(request.file.sha256()));
        invalid(upload().put("sourceId", "../sources"));
        invalid(upload().put("body", "{}"));
        for (Object bytes : new Object[]{0, -1, 1.5, "17", Long.MAX_VALUE}) {
            var bad = upload();
            bad.getJSONObject("file").put("bytes", bytes);
            invalid(bad);
        }
        for (String field : new String[]{"path", "localFileId", "sha256", "base64"}) {
            var bad = upload();
            bad.getJSONObject("file").put(field, "../synthetic");
            invalid(bad);
        }
    }
}
