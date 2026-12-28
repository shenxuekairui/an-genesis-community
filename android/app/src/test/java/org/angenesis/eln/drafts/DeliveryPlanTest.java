package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeliveryPlanTest {
    private static DraftCodec.Input input(String text, boolean external, long... lengths) throws Exception {
        var files = new JSONArray();
        for (long length : lengths) {
            files.put(new JSONObject().put("name", "同名.png").put("localFileId", UUID.randomUUID().toString())
                .put("sha256", "c".repeat(64)).put("bytes", length).put("mediaType", "image/png"));
        }
        var positions = new JSONArray();
        if (external) {
            for (String at : new String[] {"a/原始", "b/原始"}) {
                positions.put(new JSONObject().put("kind", "external").put("locator", at));
            }
        }
        return DraftCodec.decode(new JSONObject().put("draftId", UUID.randomUUID().toString())
            .put("expectedVersion", 2).put("text", text).put("files", files).put("external", positions));
    }

    @Test public void groupsManagedFilesAndKeepsReceiptAndLocationOrder() throws Exception {
        var draft = input("  合成\r\n💡 ", true, 10, 0);
        var plan = DeliveryPlan.prepare(draft, 10, 10, false);
        assertEquals(4, plan.sources.size());
        assertEquals(draft.text(), ReceiptJson.parse(plan.sources.get(0).request()).get("text"));
        var managed = plan.sources.get(1);
        var group = ReceiptJson.parse(managed.request());
        assertEquals("managed", group.get("kind"));
        for (int i = 0; i < draft.files().size(); i++) {
            assertEquals(draft.files().get(i).localFileId(), managed.localIds().get(i));
            assertEquals(managed.localIds().get(i), group.getJSONArray("files").getJSONObject(i).get("localFileId"));
        }
        assertEquals("a/原始", ReceiptJson.parse(plan.sources.get(2).request()).get("locator"));
        assertEquals("b/原始", ReceiptJson.parse(plan.sources.get(3).request()).get("locator"));
        assertThrows(UnsupportedOperationException.class, () -> plan.sources.clear());
        assertThrows(UnsupportedOperationException.class, () -> managed.localIds().clear());
        assertFalse(plan.sources.toString().contains("同名.png"));
    }

    @Test public void skipsOnlyBlankTextSourcesAndPreservesTheNote() throws Exception {
        var draft = input("\ufeff \u00a0", false, 0);
        var plan = DeliveryPlan.prepare(draft, 0, 1, false);
        assertEquals(1, plan.sources.size());
        assertEquals("managed", ReceiptJson.parse(plan.sources.get(0).request()).get("kind"));
        assertEquals(draft.text(), plan.draft.text());
        assertEquals(1, DeliveryPlan.prepare(input("文字", false), 20, 10, false).sources.size());
    }

    @Test public void currentLimitsApplyBeforeAnySourceCanBeCreated() throws Exception {
        var draft = input("文字", true, 10, 11, 13);
        assertEquals("FILE_TOO_LARGE", assertThrows(IOException.class,
            () -> DeliveryPlan.prepare(draft, 10, 12, false)).getMessage());
        assertEquals("CONSENT_REQUIRED", assertThrows(IOException.class,
            () -> DeliveryPlan.prepare(draft, 10, 13, false)).getMessage());
        assertEquals(4, DeliveryPlan.prepare(draft, 10, 13, true).sources.size());
        assertThrows(IOException.class, () -> DeliveryPlan.prepare(draft, 10, 12, true));
        assertThrows(IOException.class, () -> DeliveryPlan.prepare(draft, -1, 20, true));
    }

    @Test public void refusesOversizeUtf8EvenWhenOnlyLastCommandExceedsLimit() throws Exception {
        for (var draft : new DraftCodec.Input[] {input("文".repeat(22000), false), input("a".repeat(65460), false)}) {
            assertEquals("COMMAND_TOO_LARGE", assertThrows(IOException.class,
                () -> DeliveryPlan.prepare(draft, 0, 1, false)).getMessage());
        }
        assertEquals(1, DeliveryPlan.prepare(input("a".repeat(65000), false), 0, 1, false).sources.size());
    }

    @Test public void rejectsMismatchedFrozenInputs() throws Exception {
        var draft = input("已保存", false, 2);
        var fake = new DraftCodec.Input(draft.draftId(), 2, "替换", draft.files(), draft.json());
        assertThrows(IOException.class, () -> DeliveryPlan.prepare(fake, 20, 20, true));
    }
}
