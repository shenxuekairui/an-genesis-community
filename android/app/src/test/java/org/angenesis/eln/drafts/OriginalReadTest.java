package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import java.io.File;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.session.DeviceSessionPlugin;
import org.angenesis.eln.session.SessionFence;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class OriginalReadTest {
    private static String id() { return UUID.randomUUID().toString(); }
    private final SessionFence fence = new SessionFence();
    private final SessionFence.Partition owner = new SessionFence.Partition("synthetic", id(), id());
    private Context app;
    private DraftDatabase db;

    private interface Scenario { void run() throws Exception; }

    private void worker(Scenario scenario) throws Exception {
        app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            db = DraftDatabase.open(app);
            try { scenario.run(); } finally { db.close(); }
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    private DraftStore login(SessionFence.Partition partition) throws IOException {
        long now = System.currentTimeMillis();
        fence.activate(fence.lock(), partition, now + 600_000, now);
        return store(new HostFiles(), p -> {});
    }

    private DraftStore store(HostFiles disk, DraftStore.Checkpoint fault) throws IOException {
        return new DraftStore(db, app.getNoBackupFilesDir(), fence, fence.current(System.currentTimeMillis()),
            (root, hash) -> new OriginalFiles(root, hash, disk), fault);
    }

    private String capture(DraftStore store, byte[] bytes) throws IOException {
        try (var slot = store.intake().begin(0, "合成.bin", "application/octet-stream")) {
            try (var out = slot.openOutput()) { out.write(bytes); }
            return slot.commit().localFileId();
        }
    }

    private Path original(String id) throws IOException {
        try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
            return paths.filter(p -> p.getFileName().toString().equals(id)).findFirst().orElseThrow();
        }
    }

    @Test public void readyOriginalIsByteExactAcrossBlocksAndPartialReads() throws Exception {
        worker(() -> {
            var store = login(owner);
            byte[] bytes = new byte[131_091];
            for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) (255 - i);
            String id = capture(store, bytes);
            try (var in = store.openOriginal(id)) {
                assertEquals(255, in.read());
                byte[] target = {0, 0, 0, 0};
                assertEquals(2, in.read(target, 1, 2));
                assertArrayEquals(new byte[] {0, -2, -3, 0}, target);
                assertArrayEquals(Arrays.copyOfRange(bytes, 3, bytes.length), in.readAllBytes());
                assertEquals(-1, in.read());
                assertEquals(0, in.read(target, 1, 0));
            }
            assertArrayEquals(bytes, Files.readAllBytes(original(id)));
            try (var empty = store.openOriginal(capture(store, new byte[0]))) {
                assertEquals(-1, empty.read());
            }
        });
    }

    @Test public void photoUploadRequiresTheSameOwnerAndExactlyTheSelectedOriginal() throws Exception {
        worker(() -> {
            var store = login(owner);
            byte[] bytes = {10, 20, 30};
            String id = capture(store, bytes);
            String hash = OriginalFiles.hex(java.security.MessageDigest.getInstance("SHA-256").digest(bytes));
            var selected = new OriginalFiles.Digest(bytes.length, hash);
            try (var stream = store.openOriginal(id, selected)) {
                assertArrayEquals(bytes, stream.readAllBytes());
            }
            for (var wrong : new OriginalFiles.Digest[] {
                new OriginalFiles.Digest(bytes.length + 1, hash),
                new OriginalFiles.Digest(bytes.length, "a".repeat(64)),
            }) {
                assertEquals("MISSING_ORIGINAL", assertThrows(IOException.class,
                    () -> store.openOriginal(id, wrong)).getMessage());
            }
            var peer = login(new SessionFence.Partition("synthetic", id(), id()));
            assertThrows(IOException.class, () -> store.openOriginal(id, selected));
            assertEquals("MISSING_ORIGINAL", assertThrows(IOException.class,
                () -> peer.openOriginal(id, selected)).getMessage());
        });
    }

    @Test public void uncommittedSlotMissingAndCorruptContentFailBeforeResponse() throws Exception {
        worker(() -> {
            var store = login(owner);
            byte[] bytes = {1, 2, 3};
            var interrupted = store(new HostFiles(), point -> {
                if (point.equals("linked")) throw new IOException("INTERRUPTED");
            });
            assertThrows(IOException.class, () -> capture(interrupted, bytes));
            String linked;
            try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
                linked = paths.filter(Files::isRegularFile).findFirst().orElseThrow().getFileName().toString();
            }
            assertThrows(IOException.class, () -> store.openOriginal(linked));
            assertEquals("ready", store.recover().get(0).state());
            Path path = original(linked);
            for (byte[] changed : new byte[][] {{1, 2}, {1, 2, 4}, {1, 2, 3, 4}}) {
                Files.write(path, changed);
                assertEquals("MISSING_ORIGINAL", assertThrows(IOException.class,
                    () -> store.openOriginal(linked)).getMessage());
            }
            Files.delete(path);
            assertThrows(IOException.class, () -> store.openOriginal(linked));
            assertThrows(IOException.class, () -> store.openOriginal("../" + linked));
        });
    }

    @Test public void changedBlockAfterVerificationIsNotCopiedEvenWhenLengthMatches() throws Exception {
        worker(() -> {
            var store = login(owner);
            byte[] bytes = new byte[65_538];
            String id = capture(store, bytes);
            try (var in = store.openOriginal(id)) {
                assertArrayEquals(new byte[65_536], in.readNBytes(65_536));
                bytes[65_537] = 1;
                Files.write(original(id), bytes);
                byte[] target = {9, 8};
                assertEquals("MISSING_ORIGINAL", assertThrows(IOException.class, () -> in.read(target)).getMessage());
                assertArrayEquals(new byte[] {9, 8}, target);
                assertThrows(IOException.class, in::read);
            }
        });
    }

    @Test public void originalCannotCrossPartitionsOrSurviveReloginEvenWhenBuffered() throws Exception {
        worker(() -> {
            var store = login(owner);
            byte[] bytes = {0, -1, 7};
            String id = capture(store, bytes);
            try (var late = store.openOriginal(id)) {
                assertEquals(0, late.read());
                for (var other : new SessionFence.Partition[] {
                    new SessionFence.Partition("other", owner.userId(), owner.spaceId()),
                    new SessionFence.Partition(owner.instanceId(), id(), owner.spaceId()),
                    new SessionFence.Partition(owner.instanceId(), owner.userId(), id())
                }) {
                    var replacement = login(other);
                    assertThrows(IOException.class, () -> replacement.openOriginal(id));
                    assertThrows(IOException.class, () -> store.openOriginal(id));
                }
                var fresh = login(owner);
                byte[] target = {4, 5};
                assertEquals("STALE_SESSION", assertThrows(IOException.class, () -> late.read(target)).getMessage());
                assertArrayEquals(new byte[] {4, 5}, target);
                try (var current = fresh.openOriginal(id)) { assertArrayEquals(bytes, current.readAllBytes()); }
            }
        });
    }

    @Test public void logoutDuringDiskReadCannotPublishBytesOrExposeAPath() throws Exception {
        worker(() -> {
            String id = capture(login(owner), new byte[] {1, 2, 3});
            var disk = new HostFiles() {
                int opens;
                @Override public InputStream read(File file) throws IOException {
                    if (++opens == 1) return super.read(file);
                    return new FilterInputStream(super.read(file)) {
                        @Override public int read(byte[] out, int offset, int len) throws IOException {
                            assertFalse(Thread.holdsLock(fence));
                            int n = super.read(out, offset, len);
                            fence.lock();
                            return n;
                        }
                    };
                }
            };
            try (var in = store(disk, p -> {}).openOriginal(id)) {
                byte[] target = {4, 5, 6};
                assertEquals("SESSION_EXPIRED", assertThrows(IOException.class, () -> in.read(target)).getMessage());
                assertArrayEquals(new byte[] {4, 5, 6}, target);
            }
            login(owner);
            var broken = store(new HostFiles() {
                @Override public InputStream read(File file) throws IOException {
                    throw new IOException(file.getAbsolutePath());
                }
            }, p -> {});
            IOException error = assertThrows(IOException.class, () -> broken.openOriginal(id));
            assertEquals("MISSING_ORIGINAL", error.getMessage());
            assertNull(error.getCause());
        });
    }

    @Test public void nativeEntryRequiresCurrentGenerationBeforeTouchingStorage() throws Exception {
        var shared = DeviceSessionPlugin.sessionFence();
        long now = System.currentTimeMillis();
        var app = RuntimeEnvironment.getApplication();
        try {
            var old = shared.activate(shared.lock(), owner, now + 600_000, now);
            shared.activate(shared.lock(), owner, now + 600_000, now);
            assertEquals("STALE_SESSION", assertThrows(IOException.class, () ->
                DeviceDraftsPlugin.openOriginal(app, old.generation().toString(), id())).getMessage());
            shared.lock();
            assertEquals("SESSION_EXPIRED", assertThrows(IOException.class, () ->
                DeviceDraftsPlugin.openOriginal(app, old.generation().toString(), id())).getMessage());
        } finally { shared.lock(); }
    }
}
