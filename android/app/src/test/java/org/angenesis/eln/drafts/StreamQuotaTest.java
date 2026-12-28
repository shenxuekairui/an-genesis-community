package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import android.system.ErrnoException;
import android.system.OsConstants;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.intake.IntakeSink;
import org.angenesis.eln.session.SessionFence;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class StreamQuotaTest {
    private static final byte[] HELLO = {104, 101, 108, 108, 111};
    private static final String HELLO_HASH = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    private static final String EMPTY_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    private final SessionFence.Partition partition = new SessionFence.Partition(
        "synthetic", UUID.randomUUID().toString(), UUID.randomUUID().toString());
    private Context app;

    private interface Scenario { void run() throws Exception; }

    private void worker(Scenario scenario) throws Exception {
        app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            scenario.run();
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    private final class Journal implements AutoCloseable {
        private final DraftDatabase db = DraftDatabase.open(app);
        @Override public void close() { db.close(); }
    }

    private DraftStore store(Journal journal, HostFiles disk) throws IOException {
        var fence = new SessionFence();
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), partition, now + 600_000, now, 5L);
        return new DraftStore(journal.db, app.getNoBackupFilesDir(), fence, lease,
            (root, hash) -> new OriginalFiles(root, hash, disk), point -> {});
    }

    private byte[] bytesOnDisk(String name) throws IOException {
        try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
            var path = paths.filter(p -> p.getFileName().toString().equals(name)).findFirst().orElseThrow();
            return Files.readAllBytes(path);
        }
    }

    private static void assertRedacted(IOException error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            assertFalse(String.valueOf(cause.getMessage()).contains("private-path"));
        }
    }

    private static void failedSlot(IntakeSink.Slot slot, OutputStream output) {
        assertRedacted(assertThrows(IOException.class, output::close));
        assertRedacted(assertThrows(IOException.class, slot::commit));
        try {
            slot.close();
        } catch (IOException closeError) {
            assertRedacted(closeError);
        }
    }

    private void assertInterrupted(byte[] prefix) throws IOException {
        try (var db = new Journal()) {
            var recovered = store(db, new HostFiles()).recover();
            assertEquals(1, recovered.size());
            var item = recovered.get(0);
            assertNull(item.receipt());
            assertEquals("interrupted", item.state());
            assertArrayEquals(prefix, bytesOnDisk(item.localFileId() + ".part"));
            try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
                assertFalse(paths.anyMatch(p -> p.getFileName().toString().equals(item.localFileId())));
            }
        }
    }

    @Test public void unknownLengthRejectsCrossingBlockBeforeWritingAndPoisonsStream() throws Exception {
        worker(() -> {
            try (var db = new Journal()) {
                var slot = store(db, new HostFiles()).intake().begin(0, "multi.bin", "application/octet-stream");
                var output = slot.openOutput();
                output.write(HELLO, 0, 2);
                output.write(HELLO, 2, 2);
                assertEquals("FILE_TOO_LARGE", assertThrows(IOException.class,
                    () -> output.write(new byte[]{111, 33})).getMessage());
                // A smaller follow-up that would still fit must not rescue the failed slot.
                assertThrows(IOException.class, () -> output.write(111));
                failedSlot(slot, output);
            }
            assertInterrupted(new byte[]{104, 101, 108, 108});
        });
    }

    @Test public void sixthSingleByteCannotPublishTruncatedFiveByteFile() throws Exception {
        worker(() -> {
            try (var db = new Journal()) {
                var slot = store(db, new HostFiles()).intake().begin(0, "single.bin", "application/octet-stream");
                var output = slot.openOutput();
                for (byte b : HELLO) output.write(b);
                assertEquals("FILE_TOO_LARGE", assertThrows(IOException.class, () -> output.write(33)).getMessage());
                failedSlot(slot, output);
            }
            assertInterrupted(HELLO);
        });
    }

    @Test public void exactLimitAndEmptySlotHaveIndependentDurableReceipts() throws Exception {
        worker(() -> {
            try (var db = new Journal()) {
                var intake = store(db, new HostFiles()).intake();
                try (var slot = intake.begin(0, "five.bin", "application/octet-stream")) {
                    try (var output = slot.openOutput()) {
                        output.write(HELLO, 0, 2);
                        output.write(HELLO, 2, 2);
                        output.write(HELLO[4]);
                        output.write(new byte[0]);
                    }
                    var receipt = slot.commit();
                    assertEquals(5L, receipt.bytes());
                    assertEquals(HELLO_HASH, receipt.sha256());
                }
                try (var slot = intake.begin(1, "empty.bin", "application/octet-stream")) {
                    slot.openOutput().close();
                    var receipt = slot.commit();
                    assertEquals(0L, receipt.bytes());
                    assertEquals(EMPTY_HASH, receipt.sha256());
                }
            }
            try (var db = new Journal()) {
                var recovered = store(db, new HostFiles()).recover();
                assertEquals(2, recovered.size());
                assertEquals(HELLO_HASH, recovered.get(0).receipt().sha256());
                assertEquals(EMPTY_HASH, recovered.get(1).receipt().sha256());
                assertArrayEquals(HELLO, bytesOnDisk(recovered.get(0).localFileId()));
                assertArrayEquals(new byte[0], bytesOnDisk(recovered.get(1).localFileId()));
            }
        });
    }

    @Test public void nestedNoSpaceErrorIsClassifiedWithoutLeakingPrivatePath() throws Exception {
        worker(() -> {
            var fullDisk = new HostFiles() {
                @Override public FileOutputStream create(File file) throws IOException {
                    Files.createFile(file.toPath());
                    return new FileOutputStream(file, true) {
                        private boolean first = true;
                        @Override public void write(byte[] buffer, int off, int len) throws IOException {
                            if (!first) throw new IOException("private-path",
                                new ErrnoException("synthetic", OsConstants.ENOSPC));
                            first = false;
                            super.write(buffer, off, len);
                        }
                    };
                }
            };
            try (var db = new Journal()) {
                var slot = store(db, fullDisk).intake().begin(0, "full.bin", "application/octet-stream");
                var output = slot.openOutput();
                output.write(HELLO, 0, 2);
                var error = assertThrows(IOException.class, () -> output.write(HELLO, 2, 3));
                assertEquals("STORAGE_FULL", error.getMessage());
                assertRedacted(error);
                failedSlot(slot, output);
            }
            assertInterrupted(new byte[]{104, 101});
        });
    }
}
