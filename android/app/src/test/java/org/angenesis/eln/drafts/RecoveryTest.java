package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.intake.IntakeSink;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class RecoveryTest {
    private final SessionFence.Partition owner = new SessionFence.Partition("dev", id(), id());
    private final byte[] synthetic = { 0, -1, 4, -33, 0 };
    private static String id() { return UUID.randomUUID().toString(); }
    private Context app;
    private DraftDatabase db;

    private interface Scenario { void test() throws Exception; }

    private void worker(Scenario scenario) throws Exception {
        app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            try { scenario.test(); } finally { if (db != null) db.close(); }
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    private DraftStore reopen(String stop) throws IOException {
        return reopenWith(point -> {
            if (point.equals(stop)) throw new IOException("power-" + point);
        });
    }

    private DraftStore reopenWith(DraftStore.Checkpoint checkpoint) throws IOException {
        return reopenWith(checkpoint, HostFiles::create);
    }

    private DraftStore reopenWith(DraftStore.Checkpoint checkpoint, DraftStore.Files factory) throws IOException {
        if (db != null) db.close();
        db = DraftDatabase.open(app);
        var fence = new SessionFence();
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), owner, now + 600_000, now);
        return new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, factory, checkpoint);
    }

    private IntakeSink.Receipt capture(IntakeSink batch, int position) throws IOException {
        try (var slot = batch.begin(position, "同名.bin", "application/octet-stream")) {
            try (var output = slot.openOutput()) {
                assertThrows(IOException.class, slot::openOutput);
                assertThrows(IOException.class, slot::commit);
                output.write(synthetic);
            }
            return slot.commit();
        }
    }

    private JSONObject edit(String draft, int version, String text, IntakeSink.Receipt... files) throws Exception {
        var manifest = new JSONArray();
        for (var file : files) manifest.put(new JSONObject().put("localFileId", file.localFileId())
            .put("name", file.name()).put("mediaType", file.mediaType())
            .put("bytes", file.bytes()).put("sha256", file.sha256()));
        return new JSONObject().put("draftId", draft).put("expectedVersion", version)
            .put("text", text).put("files", manifest).put("external", new JSONArray());
    }

    private Path originalPath(IntakeSink.Receipt receipt) throws IOException {
        try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
            return paths.filter(p -> p.getFileName().toString().equals(receipt.localFileId()))
                .findFirst().orElseThrow();
        }
    }

    @Test public void unsealedBytesNeverYieldReceiptsAndSealedBytesRecoverExactly() throws Exception {
        worker(() -> {
            for (String point : List.of("begin", "flushed", "sealing", "sealed", "linked", "publishing", "receipt")) {
                var batch = reopen(point).intake();
                assertEquals("power-" + point, assertThrows(IOException.class, () -> capture(batch, 0)).getMessage());
                List<DraftStore.Item> items = reopen("").recover();
                var item = items.get(items.size() - 1);
                if (List.of("begin", "flushed", "sealing").contains(point)) {
                    assertEquals("interrupted", item.state());
                    assertNull(item.receipt());
                } else {
                    assertEquals("ready", item.state());
                    assertEquals(synthetic.length, item.receipt().bytes());
                    try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
                        var original = paths.filter(p -> p.getFileName().toString().equals(item.localFileId()))
                            .findFirst().orElseThrow();
                        assertArrayEquals(synthetic, Files.readAllBytes(original));
                    }
                }
                assertEquals(items, reopen("").recover());
            }
        });
    }

    @Test public void recoverThreeSealedCameraOriginalsWithoutLinkAndReadAfterReopen() throws Exception {
        worker(() -> {
            for (int i = 0; i < 3; i++) {
                var batch = reopen("sealed").intake();
                assertEquals("power-sealed", assertThrows(IOException.class, () -> capture(batch, 0)).getMessage());
            }
            var disk = new HostFiles() {
                @Override public boolean tryLink(java.io.File staged, java.io.File target) { return false; }
            };
            DraftStore.Files device = (root, hash) -> new OriginalFiles(root, hash, disk);
            var fixed = reopenWith(point -> {}, device);
            var slots = fixed.recover();
            assertEquals(3, slots.size());
            assertEquals(3, slots.stream().map(DraftStore.Item::localFileId).distinct().count());
            for (var slot : slots) assertEquals("ready", slot.state());
            var fourth = capture(fixed.intake(), 0);
            String draft = id();
            fixed.save(edit(draft, 0, "合成恢复", slots.get(0).receipt(), slots.get(1).receipt(),
                    slots.get(2).receipt(), fourth));
            var next = reopenWith(point -> {}, device);
            assertEquals(4, next.recover().size());
            assertTrue(next.history(draft).get(0).missing().isEmpty());
            for (var slot : next.recover()) {
                try (var stream = next.openOriginal(slot.localFileId())) {
                    assertArrayEquals(synthetic, stream.readAllBytes());
                }
            }
        });
    }

    @Test public void journalRetriesRetainIdentityAndRejectOldWriters() throws Exception {
        worker(() -> {
            for (String point : List.of("chunk", "prepared", "committing", "committed", "reply")) {
                String draft = id();
                var first = reopen("").save(edit(draft, 0, "原稿"));
                var input = edit(draft, 1, " α + β\n中文🧪\r\n ".repeat(9000));
                var interrupted = reopen(point);
                assertEquals("power-" + point,
                    assertThrows(IOException.class, () -> interrupted.save(input)).getMessage());
                var store = reopen("");
                var history = store.history(draft);
                boolean committed = List.of("committed", "reply").contains(point);
                assertEquals(committed ? 2 : 1, history.size());
                var original = history.get(history.size() - 1);
                assertEquals(first.operationId(), original.operationId());
                assertEquals("原稿", original.input().getString("text"));
                var pending = store.pending();
                assertEquals(committed || point.equals("chunk") ? 0 : 1, pending.size());
                var saved = store.save(input);
                if (committed) assertEquals(history.get(0).operationId(), saved.operationId());
                if (!pending.isEmpty()) assertEquals(pending.get(0).operationId(), saved.operationId());
                assertEquals(2, saved.version());
                assertEquals(input.getString("text"), saved.input().getString("text"));
                assertTrue(store.pending().isEmpty());
                assertEquals("VERSION_CONFLICT", assertThrows(IOException.class,
                    () -> store.save(edit(draft, 1, "过期写入"))).getMessage());
                store.save(edit(draft, 2, "第三稿"));
                assertEquals(saved.operationId(), reopen("").save(input).operationId());
                assertEquals(3, reopen("").history(draft).size());
            }
        });
    }

    @Test public void corruptedIntentCannotPromoteOrHideTheOldHead() throws Exception {
        worker(() -> {
            String draft = id();
            var first = reopen("").save(edit(draft, 0, "旧稿"));
            var input = edit(draft, 1, "中断的输入");
            var interrupted = reopen("prepared");
            assertThrows(IOException.class, () -> interrupted.save(input));
            db.getOpenHelper().getWritableDatabase().execSQL(
                "UPDATE payload SET data=x'00' WHERE operationId IN (SELECT operationId FROM entries WHERE version IS NULL)");
            var retry = reopen("");
            assertEquals("DAMAGED_DRAFT", assertThrows(IOException.class, () -> retry.save(input)).getMessage());
            assertEquals(1, retry.history(draft).size());
            assertEquals(first.operationId(), retry.history(draft).get(0).operationId());
            assertEquals(2, retry.save(edit(draft, 1, "恢复后重新编辑")).version());
        });
    }

    @Test public void newMissingOrDamagedAttachmentCannotObscureAHealthyHead() throws Exception {
        worker(() -> {
            var store = reopen("");
            var batch = store.intake();
            var good = capture(batch, 0);
            var lost = capture(batch, 1);
            var corrupt = capture(batch, 2);
            String draft = id();
            var original = edit(draft, 0, "保留旧稿", good);
            var first = store.save(original);
            Files.delete(originalPath(lost));
            var damaged = synthetic.clone();
            damaged[0] ^= 1;
            Files.write(originalPath(corrupt), damaged);

            // The callback would throw power-prepared if either attempt got that far.
            var checked = reopen("prepared");
            for (var bad : List.of(lost, corrupt)) {
                String fresh = id();
                assertEquals("MISSING_ORIGINAL", assertThrows(IOException.class,
                    () -> checked.save(edit(fresh, 0, "首次写入", bad))).getMessage());
                assertFalse(checked.ids().contains(fresh));
                assertEquals("MISSING_ORIGINAL", assertThrows(IOException.class,
                    () -> checked.save(edit(draft, 1, "保留旧件并新增", good, bad))).getMessage());
            }
            var retry = reopen("");
            assertTrue(retry.pending().isEmpty());
            assertEquals(1, retry.history(draft).size());
            assertEquals(first.operationId(), retry.history(draft).get(0).operationId());
            assertTrue(retry.history(draft).get(0).missing().isEmpty());
            assertArrayEquals(synthetic, Files.readAllBytes(originalPath(good)));
            assertArrayEquals(damaged, Files.readAllBytes(originalPath(corrupt)));
            assertEquals(2, retry.save(edit(draft, 1, "继续编辑", good)).version());
            var prior = retry.save(original);
            assertEquals(first.operationId(), prior.operationId());
            assertEquals(1, prior.version());
            assertEquals(2, retry.history(draft).size());
            assertTrue(retry.pending().isEmpty());
        });
    }

    @Test public void preflightDoesNotDiscardOrReplaceAnInterruptedIntent() throws Exception {
        worker(() -> {
            String draft = id();
            var store = reopen("");
            var photo = capture(store.intake(), 0);
            var first = store.save(edit(draft, 0, "旧版本"));
            var candidate = edit(draft, 1, "断电前的文字", photo);
            var interrupted = reopen("prepared");
            assertEquals("power-prepared", assertThrows(IOException.class, () -> interrupted.save(candidate)).getMessage());
            var intent = reopen("").pending().get(0);
            var path = originalPath(photo);
            Files.write(path, new byte[]{1});
            var retry = reopen("");
            assertEquals("MISSING_ORIGINAL", assertThrows(IOException.class, () -> retry.save(candidate)).getMessage());
            var preserved = reopen("");
            assertEquals(first.operationId(), preserved.history(draft).get(0).operationId());
            assertEquals(1, preserved.pending().size());
            var pending = preserved.pending().get(0);
            assertEquals(intent.operationId(), pending.operationId());
            assertEquals("断电前的文字", pending.input().getString("text"));
            assertEquals(List.of(photo.localFileId()), pending.missing());
            Files.write(path, synthetic);
            var resumed = preserved.save(candidate);
            assertEquals(intent.operationId(), resumed.operationId());
            assertEquals(2, resumed.version());
            assertTrue(preserved.pending().isEmpty());
        });
    }

    @Test public void missingBetweenPrepareAndCommitKeepsOriginalRevision() throws Exception {
        worker(() -> {
            String draft = id();
            var store = reopen("");
            var batch = store.intake();
            var second = capture(batch, 1);
            var first = capture(batch, 0);
            var retry = capture(batch, 0);
            var slots = store.recover();
            assertEquals(first.localFileId(), slots.get(0).localFileId());
            assertEquals(retry.localFileId(), slots.get(1).localFileId());
            assertEquals(second.localFileId(), slots.get(2).localFileId());
            store.save(edit(draft, 0, "旧版本", first));
            var interrupted = reopenWith(point -> {
                if (!point.equals("prepared")) return;
                try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
                    Files.delete(paths.filter(p -> p.getFileName().toString().equals(retry.localFileId()))
                        .findFirst().orElseThrow());
                }
            });
            var input = edit(draft, 1, "新输入", retry, second);
            assertEquals("MISSING_ORIGINAL", assertThrows(IOException.class, () -> interrupted.save(input)).getMessage());
            var restored = reopen("");
            assertEquals(1, restored.history(draft).size());
            assertTrue(restored.history(draft).get(0).missing().isEmpty());
            assertEquals(List.of(retry.localFileId()), restored.pending().get(0).missing());
        });
    }

    @Test public void limitedPagesPreserveOldDraftAndAllowRetry() throws Exception {
        worker(() -> {
            String id = id();
            var store = reopen("");
            var first = store.save(edit(id, 0, "初稿"));
            var sql = db.getOpenHelper().getWritableDatabase();
            try (var cursor = sql.query("PRAGMA max_page_count=1")) {
                assertTrue(cursor.moveToFirst());
                assertTrue(cursor.getLong(0) > 1);
            }
            var large = edit(id, 1, "实验记录🧪".repeat(180000));
            assertThrows(IOException.class, () -> store.save(large));
            var restored = reopen("");
            assertEquals(first.operationId(), restored.history(id).get(0).operationId());
            assertTrue(restored.pending().isEmpty());
            assertEquals(2, restored.save(large).version());
            assertEquals(large.getString("text"), reopen("").history(id).get(0).input().getString("text"));
        });
    }

    @Test public void manifestOrderDoesNotDependOnCaptureOrderAndMissingIsVisible() throws Exception {
        worker(() -> {
            var store = reopen("");
            var batch = store.intake();
            var a = capture(batch, 0);
            var b = capture(batch, 1);
            String draft = id();
            store.save(edit(draft, 0, "重排", b, a));
            var restored = reopen("");
            var manifest = restored.history(draft).get(0).input().getJSONArray("files");
            assertEquals(b.localFileId(), manifest.getJSONObject(0).getString("localFileId"));
            assertEquals(a.localFileId(), manifest.getJSONObject(1).getString("localFileId"));
            try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
                Files.delete(paths.filter(p -> p.getFileName().toString().equals(b.localFileId())).findFirst().orElseThrow());
            }
            assertEquals(List.of(b.localFileId()), restored.history(draft).get(0).missing());
            assertEquals("missing", restored.recover().get(1).state());
            assertThrows(IOException.class, () -> restored.save(edit(draft, 1, "保留输入", b, a)));
            assertEquals("保留输入", reopen("").pending().get(0).input().getString("text"));
        });
    }
}
