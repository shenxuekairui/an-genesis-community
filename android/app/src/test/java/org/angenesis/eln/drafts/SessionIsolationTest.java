package org.angenesis.eln.drafts;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.intake.IntakeSink;
import org.angenesis.eln.session.SessionFence;
import org.angenesis.eln.session.SessionFence.Partition;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.LooperMode;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
@LooperMode(LooperMode.Mode.PAUSED)
public class SessionIsolationTest {
    private static String id() { return UUID.randomUUID().toString(); }

    private final SessionFence fence = new SessionFence();
    private final Partition alpha = new Partition("dev-" + id(), id(), id());
    private final Partition beta = new Partition(alpha.instanceId(), id(), id());
    private final String draftId = id();
    private final byte[] original = ("合成原件 " + id()).getBytes(StandardCharsets.UTF_8);

    @FunctionalInterface
    private interface Scenario {
        void run(DraftDatabase db, File root) throws Exception;
    }

    private void worker(Scenario scenario) throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            DraftDatabase db = DraftDatabase.open(context);
            try {
                scenario.run(db, context.getNoBackupFilesDir());
            } finally {
                db.close();
            }
            return null;
        });
        var thread = new Thread(task, "synthetic-draft-isolation");
        thread.start();
        try {
            task.get(30, TimeUnit.SECONDS);
        } finally {
            task.cancel(true);
        }
    }

    private DraftStore login(DraftDatabase db, File root, Partition partition) throws Exception {
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), partition, now + 600_000L, now);
        return new DraftStore(db, root, fence, lease, HostFiles::create, point -> {});
    }

    private DraftStore expiredStore(DraftDatabase db, File root) throws Exception {
        long now = System.currentTimeMillis();
        // Backdate each activation so every check exercises expiry rather than a prior lock.
        var expired = fence.activate(fence.lock(), alpha, now - 1_000L, now - 2_000L);
        return new DraftStore(db, root, fence, expired, HostFiles::create, point -> {});
    }

    private IntakeSink.Receipt importOriginal(DraftStore store) throws IOException {
        try (var slot = store.intake().begin(0, "同名.bin", "application/octet-stream")) {
            try (var output = slot.openOutput()) { output.write(original); }
            return slot.commit();
        }
    }

    private JSONObject input(String text, int expectedVersion, IntakeSink.Receipt receipt) throws Exception {
        var files = new JSONArray();
        if (receipt != null) {
            files.put(new JSONObject().put("localFileId", receipt.localFileId()).put("name", receipt.name())
                .put("mediaType", receipt.mediaType()).put("bytes", receipt.bytes()).put("sha256", receipt.sha256()));
        }
        return new JSONObject().put("draftId", draftId).put("expectedVersion", expectedVersion)
            .put("text", text).put("files", files).put("external", new JSONArray());
    }

    @Test public void everyPartitionDimensionSeparatesFilesDraftsAndOperationKeys() throws Exception {
        worker((db, root) -> {
            var first = login(db, root, alpha);
            var receipt = importOriginal(first);
            var originalRevision = first.save(input("甲 🧪 −1.40 V", 0, receipt));
            assertEquals(1, originalRevision.version());
            UUID.fromString(originalRevision.operationId().toString());
            var others = new Partition[] {
                beta,
                new Partition(alpha.instanceId(), id(), alpha.spaceId()),
                new Partition(alpha.instanceId(), alpha.userId(), id()),
                new Partition("dev-" + id(), alpha.userId(), alpha.spaceId()),
            };
            for (var other : others) {
                var isolated = login(db, root, other);
                assertTrue(isolated.recover().isEmpty());
                assertTrue(isolated.history(draftId).isEmpty());
                assertThrows(IOException.class, () -> isolated.save(input("不应被接受", 0, receipt)));
                assertTrue(isolated.history(draftId).isEmpty());
                var separate = isolated.save(input("独立记录", 0, null));
                assertEquals(1, separate.version());
                assertNotEquals(originalRevision.operationId(), separate.operationId());
                assertEquals("独立记录", isolated.history(draftId).get(0).input().getString("text"));
            }
            var restored = login(db, root, alpha);
            assertThrows(IOException.class, () -> first.history(draftId));
            assertThrows(IOException.class, () -> first.save(input("早期登录的迟到内容", 1, receipt)));
            var history = restored.history(draftId);
            assertEquals(1, history.size());
            assertEquals(originalRevision.operationId(), history.get(0).operationId());
            assertEquals("甲 🧪 −1.40 V", history.get(0).input().getString("text"));
            assertTrue(history.get(0).missing().isEmpty());
            var items = restored.recover();
            assertEquals(1, items.size());
            assertEquals(receipt.localFileId(), items.get(0).localFileId());
            assertEquals(2, restored.save(input("原账号再次保存", 1, receipt)).version());
        });
    }

    @Test public void switchAfterWritingRejectsLateCommitAndDoesNotPopulateNewAccount() throws Exception {
        worker((db, root) -> {
            var first = login(db, root, alpha);
            var batch = first.intake();
            try (var slot = batch.begin(0, "合成样本.bin", "application/octet-stream")) {
                try (var output = slot.openOutput()) { output.write(original); }
                var second = login(db, root, beta);
                assertThrows(IOException.class, slot::commit);
                assertThrows(IOException.class, () -> batch.begin(1, "迟到.bin", "application/octet-stream"));
                assertThrows(IOException.class, first::recover);
                assertThrows(IOException.class, () -> first.save(input("迟到正文", 0, null)));
                assertTrue(second.recover().isEmpty());
                assertTrue(second.history(draftId).isEmpty());
            }
            assertTrue(login(db, root, beta).recover().isEmpty());
            assertTrue(login(db, root, alpha).history(draftId).isEmpty());
        });
    }

    @Test public void expiredLeaseCannotReadOrWriteEvenWhenPartitionMatches() throws Exception {
        worker((db, root) -> {
            var initial = login(db, root, alpha);
            var committed = initial.save(input("甲原文", 0, null));
            assertThrows(IOException.class, () -> expiredStore(db, root).save(input("过期写入", 1, null)));
            assertThrows(IOException.class, () -> expiredStore(db, root).history(draftId));
            assertThrows(IOException.class, () -> expiredStore(db, root).recover());
            var restored = login(db, root, alpha).history(draftId);
            assertEquals(1, restored.size());
            assertEquals(committed.operationId(), restored.get(0).operationId());
            assertEquals("甲原文", restored.get(0).input().getString("text"));
        });
    }

    @Test public void forgedManifestAndSameLengthCorruptionCannotBecomeSavedRevisions() throws Exception {
        worker((db, root) -> {
            var store = login(db, root, alpha);
            var receipt = importOriginal(store);
            var saved = store.save(input("原稿", 0, receipt));
            var forged = input("伪造", 1, receipt);
            var slot = forged.getJSONArray("files").getJSONObject(0);
            slot.put("localFileId", id());
            assertThrows(IOException.class, () -> store.save(forged));
            slot.put("localFileId", receipt.localFileId()).put("bytes", original.length + 1);
            assertThrows(IOException.class, () -> store.save(forged));
            slot.put("bytes", original.length).put("sha256", "0".repeat(64));
            assertThrows(IOException.class, () -> store.save(forged));
            assertEquals(1, store.history(draftId).size());

            // Locate exactly the bytes created by this test in Robolectric's private sandbox.
            Path target = findOriginal(root, receipt.localFileId());
            assertArrayEquals(original, Files.readAllBytes(target));
            var changed = original.clone();
            changed[0] ^= 1;
            Files.write(target, changed);
            var reopened = login(db, root, alpha);
            assertThrows(IOException.class, () -> reopened.save(input("损坏原件", 1, receipt)));
            var history = reopened.history(draftId);
            assertEquals(1, history.size());
            assertEquals(saved.operationId(), history.get(0).operationId());
            assertEquals("原稿", history.get(0).input().getString("text"));
            assertEquals(java.util.List.of(receipt.localFileId()), history.get(0).missing());
        });
    }

    private Path findOriginal(File root, String fileId) throws IOException {
        try (var paths = Files.walk(root.toPath())) {
            Path found = null;
            for (var path : paths.toList()) {
                if (!path.getFileName().toString().equals(fileId)) continue;
                if (Files.isSymbolicLink(path) || !Files.isRegularFile(path) || Files.size(path) != original.length) continue;
                if (!Arrays.equals(original, Files.readAllBytes(path))) continue;
                if (found != null) throw new IOException("Ambiguous synthetic file");
                found = path;
            }
            if (found == null) throw new IOException("Synthetic file not found");
            return found;
        }
    }
}
