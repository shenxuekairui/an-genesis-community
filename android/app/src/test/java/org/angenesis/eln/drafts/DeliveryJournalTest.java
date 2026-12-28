package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.HashSet;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeliveryJournalTest {
    private static final String BODY = "  私有合成正文 🧪\r\n";
    private static String id(int n) { return new UUID(0x4000L, Long.MIN_VALUE + n).toString(); }

    private static JSONObject draft() throws Exception {
        var files = new JSONArray();
        for (int i = 1; i <= 2; i++) {
            files.put(new JSONObject().put("name", "同名.jpg").put("localFileId", id(i)).put("sha256", "e".repeat(64))
                .put("bytes", 10).put("mediaType", "image/jpeg"));
        }
        var location = new JSONObject().put("kind", "external").put("locator", "合成位置");
        return new JSONObject().put("draftId", id(10)).put("expectedVersion", 2).put("text", BODY)
            .put("files", files).put("external", new JSONArray().put(location));
    }

    private static DeliveryPlan plan(JSONObject input) throws IOException {
        return DeliveryPlan.prepare(DraftCodec.decode(input), 10, 20, false);
    }

    private static String source(int n, int... slots) throws Exception {
        var files = new JSONArray();
        for (int slot : slots) {
            files.put(new JSONObject().put("localFileId", id(Math.abs(slot))).put("fileId", id(20 + Math.abs(slot)))
                .put("state", slot > 0 ? "verified" : "pending"));
        }
        return new JSONObject().put("sourceId", id(n)).put("version", 1).put("files", files).toString();
    }

    private static DeliveryJournal pending(DeliveryPlan plan) throws Exception {
        return DeliveryJournal.start(plan).accept(0, source(3), null).accept(1, source(4, -1, -2), null);
    }

    private static DeliveryJournal ready(DeliveryPlan plan) throws Exception {
        return pending(plan).accept(1, source(4, 1, 2), null).accept(2, source(5), null);
    }

    private static JSONObject receipt() throws Exception {
        return new JSONObject().put("recordId", id(7)).put("revisionId", id(8)).put("version", 1);
    }

    private static String history(String request) throws Exception {
        var note = new JSONObject(request);
        String when = "2026-12-24T00:00:00.000Z";
        var snapshot = receipt().put("body", note.get("body")).put("kind", "note")
            .put("sourceRefs", note.get("sourceRefs")).put("createdAt", when).put("modifiedAt", when)
            .put("execution", "draft").put("filing", "unfiled").put("sections", new JSONObject())
            .put("occurred", new JSONObject().put("precision", "unknown").put("localDate", JSONObject.NULL))
            .put("relatedIds", new JSONArray()).put("events", new JSONArray())
            .put("mergedInto", JSONObject.NULL).put("mergedIds", new JSONArray());
        var row = new JSONObject().put("action", "create").put("version", 1)
            .put("revisionId", id(8)).put("snapshot", snapshot);
        return new JSONObject().put("items", new JSONArray().put(row)).toString();
    }

    private static void damaged(DeliveryPlan plan, String json) {
        var failure = assertThrows(IOException.class, () -> DeliveryJournal.restore(plan, json));
        assertEquals("DAMAGED_REPLAY", failure.getMessage());
        assertNull(failure.getCause());
    }

    @Test public void reusesOneUniqueKeyPerSourceFileAndNoteAfterRestart() throws Exception {
        var plan = plan(draft());
        var initial = DeliveryJournal.start(plan);
        var restored = DeliveryJournal.restore(plan(draft()), initial.encode());
        var keys = new HashSet<UUID>();
        for (int i = 0; i < 3; i++) {
            assertEquals(initial.createKey(i), restored.createKey(i));
            keys.add(restored.createKey(i));
        }
        for (int i = 0; i < 2; i++) {
            assertEquals(initial.uploadKey(i), restored.uploadKey(i));
            keys.add(restored.uploadKey(i));
        }
        assertEquals(initial.noteKey(), restored.noteKey());
        keys.add(restored.noteKey());
        assertEquals(6, keys.size());
        for (var key : keys) {
            assertEquals(4, key.version());
            assertEquals(2, key.variant());
        }
        assertThrows(IndexOutOfBoundsException.class, () -> restored.createKey(3));
        assertThrows(IndexOutOfBoundsException.class, () -> restored.uploadKey(2));
        assertTrue(restored.receipts().isEmpty());
        assertNull(restored.confirmed());
    }

    @Test public void recoversLostUploadReplyAndChecksPriorSourcesWithoutReordering() throws Exception {
        var plan = plan(draft());
        var old = pending(plan);
        var restart = DeliveryJournal.restore(plan, old.encode());
        var current = restart.accept(0, source(3), null).accept(1, source(4, -2, 1), null);
        assertEquals(id(1), current.receipts().get(1).files().get(0).localFileId());
        assertTrue(current.receipts().get(1).files().get(0).verified());
        assertFalse(old.receipts().get(1).files().get(0).verified());
        assertThrows(IOException.class, current::noteRequest);
        var second = current.accept(1, source(4, 2, 1), id(2));
        assertThrows(IOException.class, second::noteRequest);
        var done = second.accept(2, source(5), null);
        var after = DeliveryJournal.restore(plan, done.encode());
        assertEquals(done.receipts(), after.receipts());
        assertEquals(old.noteKey(), after.noteKey());
        assertEquals(old.uploadKey(1), after.uploadKey(1));
        var note = new JSONObject(after.noteRequest());
        assertEquals(BODY, note.getString("body"));
        for (int i = 0; i < 3; i++) {
            assertEquals(id(3 + i), note.getJSONArray("sourceRefs").getJSONObject(i).getString("sourceId"));
        }
    }

    @Test public void blocksSkippedSourcesAndOutOfOrderOrWrongSlotUploads() throws Exception {
        var plan = plan(draft());
        var start = DeliveryJournal.start(plan);
        assertThrows(IOException.class, () -> start.accept(-1, source(3), null));
        assertThrows(IOException.class, () -> start.accept(1, source(4, -1, -2), null));
        assertThrows(IOException.class, () -> start.accept(0, source(3), id(1)));
        var row = pending(plan);
        assertThrows(IOException.class, () -> row.accept(2, source(5), null));
        assertThrows(IOException.class, () -> row.accept(1, source(4, 1, 2), id(2)));
        assertThrows(IOException.class, () -> row.accept(1, source(4, -1, 2), id(1)));
        assertThrows(IOException.class, () -> row.confirm(receipt().toString(), "{}"));
    }

    @Test public void rejectsRegressionIdentityChangesAndDuplicateSources() throws Exception {
        var row = pending(plan(draft())).accept(1, source(4, 1, -2), id(1));
        assertThrows(IOException.class, () -> row.accept(1, source(4, -1, -2), null));
        assertThrows(IOException.class, () -> row.accept(1, source(4, 1, -2), id(1)));
        assertThrows(IOException.class, () -> row.accept(1, source(4, 1, -2).replace(id(21), id(30)), null));
        assertThrows(IOException.class, () -> row.accept(0, source(9), null));
        var all = row.accept(1, source(4, 1, 2), id(2));
        assertThrows(IOException.class, () -> all.accept(2, source(3), null));
    }

    @Test public void onlyProvenCreationCanFinishAndConfirmationIsTerminal() throws Exception {
        var plan = plan(draft());
        var ready = ready(plan);
        String history = history(ready.noteRequest());
        String creation = receipt().toString();
        assertThrows(IOException.class, () -> ready.confirm(creation, history.replace(id(4), id(42))));
        assertThrows(IOException.class, () -> ready.confirm(creation, history.replace("正文", "替换")));
        assertNull(ready.confirmed());
        var confirmed = ready.confirm(creation, history);
        var restored = DeliveryJournal.restore(plan, confirmed.encode());
        assertEquals(new NoteProof.Receipt(id(7), id(8)), restored.confirmed());
        assertThrows(IOException.class, () -> restored.accept(0, source(3), null));
        assertThrows(IOException.class, restored::noteRequest);
        assertThrows(IOException.class, () -> restored.confirm(creation, history));
    }

    @Test public void bindsExactDraftIncludingVersionFileOrderAndExternalLocator() throws Exception {
        var plan = plan(draft());
        var frozen = ready(plan).encode();
        damaged(plan(draft().put("expectedVersion", 3)), frozen);
        damaged(plan(draft().put("draftId", id(99))), frozen);
        damaged(plan(draft().put("text", BODY.trim())), frozen);
        var swapped = draft();
        var files = swapped.getJSONArray("files");
        swapped.put("files", new JSONArray().put(files.get(1)).put(files.get(0)));
        damaged(plan(swapped), frozen);
        var moved = draft();
        moved.getJSONArray("external").getJSONObject(0).put("locator", "新位置");
        damaged(plan(moved), frozen);
    }

    @Test public void rejectsMalformedCheckpointsBeforeResuming() throws Exception {
        var plan = plan(draft());
        var row = ready(plan);
        String encoded = row.encode();
        damaged(plan, null);
        damaged(plan, encoded + "{}");
        damaged(plan, encoded.replace(row.noteKey().toString(), row.createKey(1).toString()));
        damaged(plan, encoded.replace(row.uploadKey(0).toString(), "wrong"));
        damaged(plan, encoded.replace(id(5), id(3)));
        damaged(plan, encoded.replace("verified", "pending"));
        damaged(plan, new JSONObject(encoded).put("extra", "inj").toString());
        damaged(plan, new JSONObject(encoded).put("format", 2).toString());
        var broken = new JSONObject(encoded);
        var slots = broken.getJSONArray("receipts").getJSONObject(1).getJSONArray("files");
        var first = slots.get(0);
        slots.put(0, slots.get(1)).put(1, first);
        damaged(plan, broken.toString());
        damaged(plan, new JSONObject(pending(plan).encode())
            .put("confirmed", new JSONObject().put("recordId", id(7)).put("revisionId", id(8))).toString());
    }

    @Test public void retainsOnlyIdsAndStatesAndExposesNoMutableLists() throws Exception {
        var row = ready(plan(draft()));
        var saved = row.confirm(receipt().toString(), history(row.noteRequest()));
        String json = saved.encode();
        for (String value : new String[] {"正文", "合成位置", "同名.jpg", "e".repeat(64), "snapshot", "history"}) {
            assertFalse(json.contains(value));
        }
        assertEquals("DeliveryJournal[redacted]", saved.toString());
        assertThrows(UnsupportedOperationException.class, () -> saved.receipts().clear());
        assertThrows(UnsupportedOperationException.class, () -> saved.receipts().get(1).files().clear());
    }
}
