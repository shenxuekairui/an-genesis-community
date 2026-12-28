package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.SocketTimeoutException;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.picker.PickerCancellation;
import org.angenesis.eln.picker.PickerErrorCode;
import org.angenesis.eln.picker.PickerImportConfig;
import org.angenesis.eln.picker.PickerStreamImporter;
import org.angenesis.eln.picker.UriSource;
import org.angenesis.eln.picker.UriSourceMetadata;
import org.angenesis.eln.session.SessionFence;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class PickerRecoveryTest {
    private static final byte[] ABC = {97, 98, 99};
    private final SessionFence.Partition owner = account();
    private final SessionFence fence = new SessionFence();
    private final PickerStreamImporter importer = new PickerStreamImporter();
    private Context app;
    private DraftDatabase db;

    private static SessionFence.Partition account() {
        return new SessionFence.Partition("synthetic", UUID.randomUUID().toString(), UUID.randomUUID().toString());
    }

    private interface Scenario { void run() throws Exception; }

    private void worker(Scenario test) throws Exception {
        app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            try { test.run(); } finally { if (db != null) db.close(); }
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    private DraftStore reopen(SessionFence.Partition account) throws IOException {
        if (db != null) db.close();
        db = DraftDatabase.open(app);
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), account, now + 600_000, now, ABC.length);
        return new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, HostFiles::create, point -> {});
    }

    private static UriSource source(InputStream stream) {
        return new UriSource() {
            @Override public String scheme() { return "content"; }
            @Override public UriSourceMetadata inspectMetadata() {
                return new UriSourceMetadata("同名.bin", "application/octet-stream", UriSourceMetadata.UNKNOWN_BYTES);
            }
            @Override public InputStream openInputStream() { return stream; }
        };
    }

    private void verifyBytes(String filename, byte[] expected) throws IOException {
        try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
            var files = paths.filter(path -> path.getFileName().toString().equals(filename)).toList();
            assertEquals(1, files.size());
            assertArrayEquals(expected, Files.readAllBytes(files.get(0)));
        }
    }

    @Test public void mixedFailuresPreserveGoodOriginalsAndNeverPromotePartialBytes() throws Exception {
        worker(() -> {
            var timeout = new InputStream() {
                private boolean started;
                @Override public int read() throws IOException { throw new SocketTimeoutException(); }
                @Override public int read(byte[] b, int offset, int len) throws IOException {
                    if (started) throw new SocketTimeoutException();
                    started = true;
                    b[offset] = 42;
                    return 1;
                }
            };
            var input = Arrays.asList(source(new ByteArrayInputStream(ABC)), null,
                source(timeout), source(new ByteArrayInputStream(new byte[4])), source(new ByteArrayInputStream(ABC)));
            var batch = importer.importBatch(input, s -> s, reopen(owner).intake(),
                PickerImportConfig.defaults(), PickerCancellation.none());
            assertFalse(Thread.currentThread().isInterrupted());
            assertEquals(2, batch.committedCount());
            assertEquals(5, batch.items().size());
            var results = batch.items();
            assertTrue(results.get(0).committed());
            assertEquals(PickerErrorCode.SOURCE_UNAVAILABLE, results.get(1).errorCode());
            assertEquals(-1, results.get(1).slotPosition());
            assertEquals(PickerErrorCode.READ_FAILED, results.get(2).errorCode());
            assertEquals(PickerErrorCode.FILE_TOO_LARGE, results.get(3).errorCode());
            assertEquals(4, results.get(4).selectionIndex());
            assertTrue(results.get(4).committed());
            assertNotEquals(results.get(0).receipt().localFileId(), results.get(4).receipt().localFileId());
            assertTrue(reopen(account()).recover().isEmpty());

            var items = reopen(owner).recover();
            assertEquals(4, items.size());
            for (int index : List.of(0, 2, 3, 4)) {
                var expected = results.get(index);
                var item = items.get(expected.slotPosition());
                assertEquals(expected.slotPosition(), item.position());
                assertEquals(expected.receipt(), item.receipt());
                if (expected.committed()) {
                    assertEquals("ready", item.state());
                    assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
                        item.receipt().sha256());
                    verifyBytes(item.localFileId(), ABC);
                } else {
                    assertEquals("interrupted", item.state());
                    assertNull(item.receipt());
                }
            }
            verifyBytes(items.get(results.get(2).slotPosition()).localFileId() + ".part", new byte[]{42});
            assertEquals(items, reopen(owner).recover());
        });
    }

    @Test public void losingSessionDuringReadCannotTransferAnOldBatchToANewOwner() throws Exception {
        worker(() -> {
            var sink = reopen(owner).intake();
            var stale = new ByteArrayInputStream(ABC) {
                @Override public int read(byte[] b, int offset, int len) {
                    fence.lock();
                    return super.read(b, offset, len);
                }
            };
            var batch = importer.importBatch(List.of(source(new ByteArrayInputStream(ABC)),
                source(stale), source(new ByteArrayInputStream(ABC))), s -> s, sink,
                PickerImportConfig.defaults(), PickerCancellation.none());
            assertEquals(1, batch.committedCount());
            assertTrue(batch.items().get(0).committed());
            assertNull(batch.items().get(1).receipt());
            assertNull(batch.items().get(2).receipt());
            assertTrue(reopen(account()).recover().isEmpty());
            var items = reopen(owner).recover();
            assertEquals(2, items.size());
            assertEquals(batch.items().get(0).receipt(), items.get(0).receipt());
            verifyBytes(items.get(0).localFileId(), ABC);
            assertEquals("interrupted", items.get(1).state());
            assertNull(items.get(1).receipt());
        });
    }
}
