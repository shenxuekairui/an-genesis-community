package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import java.io.IOException;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowSystemClock;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeliveryQueueTest {
    private static String id() { return UUID.randomUUID().toString(); }
    private final SessionFence.Partition alpha = new SessionFence.Partition("dev", id(), id());
    private final SessionFence.Partition beta = new SessionFence.Partition("dev", id(), id());
    private final SessionFence fence = new SessionFence();
    private final String draft = id();
    private Context app;
    private DraftDatabase db;
    private DraftStore store;
    private DeliveryQueue queue;
    private String key;

    private interface Scenario { void run() throws Exception; }

    private void login(SessionFence.Partition owner, long maximum, long prompt) throws IOException {
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), owner, now + 600_000, now, maximum, prompt);
        store = new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, HostFiles::create, p -> {});
        queue = store.outbox();
    }

    private JSONObject text(long version, String body) throws Exception {
        return new JSONObject().put("draftId", draft).put("expectedVersion", version)
            .put("text", body).put("files", new JSONArray()).put("external", new JSONArray());
    }

    private void worker(Scenario scenario) throws Exception {
        app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            db = DraftDatabase.open(app);
            try {
                login(alpha, 100, 10);
                key = store.save(text(0, "原稿")).operationId();
                scenario.run();
            } finally {
                db.close();
            }
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    private static String receipt(String source) {
        return "{\"sourceId\":\"" + source + "\",\"version\":1,\"files\":[]}";
    }

    @Test public void outstandingSelectionStaysBoundToItsOlderRevisionAfterNewSave() throws Exception {
        worker(() -> {
            assertNull(queue.outstanding(draft));
            queue.pin(key, false, draft, 1);
            var newer = store.save(text(1, "不能代替原投递的新版本"));
            assertEquals(key, queue.outstanding(draft));
            assertNull(queue.pin(key, false, draft, 1));
            assertEquals("VERSION_CONFLICT", assertThrows(IOException.class,
                () -> queue.pin(newer.operationId(), false, draft, 2)).getMessage());
            assertEquals(List.of(key), queue.pending());
            assertEquals(2, store.history(draft).size());
            login(beta, 100, 10);
            assertNull(queue.outstanding(draft));
        });
    }

    @Test public void interruptedCurrentSaveBlocksButOrphanedEarlierSaveIsKeptSeparate() throws Exception {
        worker(() -> {
            long now = System.currentTimeMillis();
            var lease = fence.activate(fence.lock(), alpha, now + 600_000, now, 100, 10);
            var interrupted = new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, HostFiles::create,
                step -> { if (step.equals("prepared")) throw new IOException("SIMULATED_LOSS"); });
            assertThrows(IOException.class, () -> interrupted.save(text(1, "中断内容保留")));
            store = new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, HostFiles::create, p -> {});
            queue = store.outbox();
            assertEquals("DRAFT_PENDING", assertThrows(IOException.class,
                () -> queue.pin(key, false, draft, 1)).getMessage());
            assertTrue(queue.pending().isEmpty());
            var newer = store.save(text(1, "另一份已保存版本"));
            var pending = store.pending().get(0);
            queue.pin(newer.operationId(), false, draft, 2);
            assertEquals(List.of(newer.operationId()), queue.pending());
            assertEquals(pending.operationId(), store.pending().get(0).operationId());
            assertEquals("中断内容保留", store.pending().get(0).input().getString("text"));
        });
    }

    @Test public void historyIsBoundedOwnerScopedAndSeparatesActiveFromDeferredWork() throws Exception {
        worker(() -> {
            queue.pin(key, false);
            for (int i = 0; i < 11; i++) {
                var more = store.save(text(0, "合成历史 " + i).put("draftId", id()));
                queue.pin(more.operationId(), false);
            }
            var first = queue.history(null);
            assertEquals(10, first.items().size());
            assertEquals(first.items().get(9).operationId(), first.next());
            var tail = queue.history(first.next());
            assertNull(tail.next());
            assertEquals(2, tail.items().size());
            assertEquals("waiting", tail.items().get(1).state());
            assertEquals(key, tail.items().get(1).operationId());
            assertNull(tail.items().get(1).recordId());
            var ticket = queue.acquire(key, true);
            assertEquals("sending", queue.history(first.next()).items().get(1).state());
            queue.fail(ticket, 429, "RATE_LIMITED", true, "60", 0);
            assertTrue(queue.history(first.next()).items().get(1).notBefore() > System.currentTimeMillis());
            login(beta, 100, 10);
            assertTrue(queue.history(null).items().isEmpty());
            assertThrows(IOException.class, () -> queue.history(first.next()));
        });
    }

    @Test public void selectionRequiresExactVersionAndBooleanConsent() throws Exception {
        var command = new JSONObject().put("generation", id()).put("operationId", id())
            .put("draftId", draft).put("version", 1).put("consent", false);
        assertFalse(DeviceDeliveryPlugin.Selection.read(command).consent());
        for (Object value : List.of("true", 1, JSONObject.NULL)) {
            command.put("consent", value);
            assertThrows(IOException.class, () -> DeviceDeliveryPlugin.Selection.read(command));
        }
        command.put("consent", true).put("version", 1.5);
        assertThrows(IOException.class, () -> DeviceDeliveryPlugin.Selection.read(command));
        command.put("version", 1).put("path", "invalid");
        assertThrows(IOException.class, () -> DeviceDeliveryPlugin.Selection.read(command));
        worker(() -> {
            assertThrows(IOException.class, () -> queue.pin(key, false, id(), 1));
            assertThrows(IOException.class, () -> queue.pin(key, false, draft, 2));
            var newer = store.save(text(1, "新稿"));
            assertThrows(IOException.class, () -> queue.pin(key, false, draft, 1));
            assertTrue(queue.pending().isEmpty());
            assertNull(queue.pin(newer.operationId(), false, draft, 2));
            assertEquals(List.of(newer.operationId()), queue.pending());
        });
    }

    @Test public void parallelClaimAndLateFailureCannotOverwriteSuccessor() throws Exception {
        worker(() -> {
            assertTrue(queue.pending().isEmpty());
            assertThrows(IOException.class, () -> queue.pin(id(), false));
            queue.pin(key, false);
            var gate = new CyclicBarrier(2);
            var pool = Executors.newFixedThreadPool(2);
            try {
                var manual = pool.submit(() -> { gate.await(5, TimeUnit.SECONDS); return queue.acquire(key, true); });
                var auto = pool.submit(() -> { gate.await(5, TimeUnit.SECONDS); return queue.acquire(key, false); });
                var a = manual.get(10, TimeUnit.SECONDS);
                var b = auto.get(10, TimeUnit.SECONDS);
                assertNotEquals(a == null, b == null);
                var old = a == null ? b : a;
                queue.guard(old);
                ShadowSystemClock.advanceBy(121, TimeUnit.SECONDS);
                var newer = queue.acquire(key, false);
                assertNotNull(newer);
                assertEquals(old.journal.createKey(0), newer.journal.createKey(0));
                assertThrows(IOException.class, () -> queue.fail(old, 503, "TEMPORARY_FAILURE", true, "60", 0));
                assertThrows(IOException.class, () -> queue.accept(old, receipt(id()), null));
                queue.guard(newer);
            } finally { pool.shutdownNow(); }
        });
    }

    @Test public void crashAfterReceiptReusesKeysButMustRecheckSourceBeforeConfirming() throws Exception {
        worker(() -> {
            queue.pin(key, false);
            var first = queue.acquire(key, true);
            String source = id();
            var saved = queue.accept(first, receipt(source), null);
            assertThrows(IOException.class, () -> queue.guard(first));
            assertEquals(1, saved.journal.receipts().size());
            store.save(text(1, "电脑编辑之前的另一份本机版本"));
            db.close();
            db = DraftDatabase.open(app);
            login(alpha, 100, 10);
            queue.pin(key, false);
            assertEquals(List.of(key), queue.pending());
            var resumed = queue.acquire(key, false);
            assertEquals("原稿", resumed.plan.draft.text());
            assertEquals(0, resumed.checked);
            assertEquals(saved.journal.encode(), resumed.journal.encode());
            assertEquals("UNVERIFIED_SOURCE", assertThrows(IOException.class,
                () -> queue.confirm(resumed, "{}", "{}")).getMessage());
            String at = "2026-12-24T00:00:00.000Z";
            var detail = new JSONObject(receipt(source)).put("source", new JSONObject(resumed.plan.sources.get(0).request()))
                .put("parentVersion", JSONObject.NULL).put("note", JSONObject.NULL).put("createdAt", at);
            assertThrows(IOException.class, () -> queue.inspect(resumed, detail.toString().replace("原稿", "掉包")));
            var checked = queue.inspect(resumed, detail.toString());
            assertThrows(IOException.class, () -> queue.guard(resumed));
            var result = new JSONObject().put("recordId", id()).put("version", 1).put("revisionId", id());
            var snapshot = new JSONObject(checked.journal.noteRequest()).put("recordId", result.get("recordId"))
                .put("version", 1).put("revisionId", result.get("revisionId")).put("createdAt", at).put("modifiedAt", at)
                .put("execution", "draft").put("filing", "unfiled").put("occurred", new JSONObject()
                    .put("localDate", JSONObject.NULL).put("precision", "unknown"))
                .put("sections", new JSONObject()).put("relatedIds", new JSONArray()).put("events", new JSONArray())
                .put("mergedInto", JSONObject.NULL).put("mergedIds", new JSONArray());
            var history = new JSONObject().put("items", new JSONArray().put(new JSONObject()
                .put("action", "create").put("version", 1).put("revisionId", result.get("revisionId"))
                .put("snapshot", snapshot)));
            assertThrows(IOException.class, () -> queue.confirm(checked, result.toString(), "{}"));
            assertEquals(List.of(key), queue.pending());
            queue.confirm(checked, result.toString(), history.toString());
            var status = queue.history(null).items().get(0);
            assertEquals("confirmed", status.state());
            assertEquals(result.getString("recordId"), status.recordId());
            assertEquals(1, status.version());
            assertNull(queue.outstanding(draft));
            assertEquals(result.getString("recordId"), queue.pin(key, false, draft, 1).recordId());
            assertTrue(queue.pending().isEmpty());
            assertThrows(IOException.class, () -> queue.guard(checked));
            queue.pin(key, false);
            assertNull(queue.acquire(key, true));
            assertEquals(2, store.history(draft).size());
        });
    }

    @Test public void switchedAccountsCannotClaimOrPublishAndManualRetryHonorsDelay() throws Exception {
        worker(() -> {
            queue.pin(key, false);
            var old = queue;
            var ticket = queue.acquire(key, false);
            login(beta, 100, 10);
            assertTrue(queue.pending().isEmpty());
            assertThrows(IOException.class, () -> queue.pin(key, false));
            assertThrows(IOException.class, () -> queue.acquire(key, true));
            assertThrows(IOException.class, () -> old.guard(ticket));
            assertThrows(IOException.class, () -> old.accept(ticket, receipt(id()), null));
            login(alpha, 100, 10);
            var fresh = queue.acquire(key, false);
            assertEquals(ticket.journal.noteKey(), fresh.journal.noteKey());
            var delayed = queue.fail(fresh, 429, "RATE_LIMITED", true, "60", 0);
            assertTrue(delayed.automatic());
            assertNull(queue.acquire(key, true));
            login(alpha, 100, 10);
            assertNull(queue.acquire(key, false));
            assertNull(queue.acquire(key, true));
        });
    }

    @Test public void newPolicyRechecksExplicitConsentAndFileLimitsWithoutMintingKeys() throws Exception {
        worker(() -> {
            var edit = text(1, "");
            try (var slot = store.intake().begin(0, "合成.bin", "application/octet-stream")) {
                try (var out = slot.openOutput()) { out.write(new byte[11]); }
                var file = slot.commit();
                edit.getJSONArray("files").put(new JSONObject().put("localFileId", file.localFileId())
                    .put("name", file.name()).put("bytes", file.bytes()).put("sha256", file.sha256())
                    .put("mediaType", file.mediaType()));
            }
            String photo = store.save(edit).operationId();
            assertEquals("CONSENT_REQUIRED", assertThrows(IOException.class, () -> queue.pin(photo, false)).getMessage());
            assertTrue(queue.pending().isEmpty());
            queue.pin(photo, true);
            var planned = queue.acquire(photo, true);
            login(alpha, 100, 5);
            assertEquals("CONSENT_REQUIRED", assertThrows(IOException.class,
                () -> queue.acquire(photo, false)).getMessage());
            queue.pin(photo, true);
            assertEquals(planned.journal.uploadKey(0), queue.acquire(photo, true).journal.uploadKey(0));
            login(alpha, 10, 5);
            assertEquals("FILE_TOO_LARGE", assertThrows(IOException.class, () -> queue.acquire(photo, true)).getMessage());
            assertEquals(List.of(photo), queue.pending());
            assertThrows(IOException.class, () -> login(alpha, 100, -1));
            assertThrows(IOException.class, () -> login(alpha, 100, 9_007_199_254_740_992L));
        });
    }

    @Test public void permanentFailureAndCorruptProgressDoNotAutoRetry() throws Exception {
        worker(() -> {
            queue.pin(key, false);
            var first = queue.acquire(key, true);
            assertFalse(queue.fail(first, 409, "VERSION_CONFLICT", false, null, 0).automatic());
            assertNull(queue.acquire(key, false));
            var manual = queue.acquire(key, true);
            assertEquals(first.journal.noteKey(), manual.journal.noteKey());
            db.getOpenHelper().getWritableDatabase().execSQL("UPDATE deliveries SET journal='{}'");
            assertEquals("DAMAGED_DELIVERY", assertThrows(IOException.class, () -> queue.guard(manual)).getMessage());
            assertThrows(IOException.class, () -> queue.pin(key, false));
            assertThrows(IOException.class, () -> queue.acquire(key, true));
            assertEquals(1, store.history(draft).size());
        });
    }
}
