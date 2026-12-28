package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.camera.*;
import org.angenesis.eln.session.SessionFence;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class CameraRecoveryTest {
    private static SessionFence.Partition account() {
        return new SessionFence.Partition("synthetic", UUID.randomUUID().toString(), UUID.randomUUID().toString());
    }

    // Only the camera is simulated. Writes, session changes and recovery use the draft store.
    private static final class Lens implements CameraCaptureBackend, CameraSessionListener {
        final List<CameraShotResult> results = new ArrayList<>();
        OutputStream output;
        CaptureCallback callback;
        int releases, endings;
        public void setTargetRotationDegrees(int degrees) {}
        public void pausePreview() {}
        public void resumePreview() {}
        public void release() { releases++; }
        public void onShotCompleted(CameraShotResult result, CameraSessionSummary summary) { results.add(result); }
        public void onSessionEnded(CameraSessionSummary summary) { endings++; }
        public CaptureHandle takePictureToStream(OutputStream target, int degrees, CaptureCallback next) {
            output = target;
            callback = next;
            return CaptureHandle.NOOP;
        }
    }

    private final SessionFence fence = new SessionFence();
    private final SessionFence.Partition owner = account();
    private final Lens lens = new Lens();
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private CameraSessionController camera;
    private DraftDatabase db;
    private Context app;

    private DraftStore reopen(SessionFence.Partition partition) throws IOException {
        if (db != null) db.close();
        db = DraftDatabase.open(app);
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), partition, now + 600_000, now, 3);
        return new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, HostFiles::create, point -> {});
    }

    private void drain() throws Exception {
        worker.submit(() -> {}).get(15, TimeUnit.SECONDS);
    }

    private void begin(boolean retake) throws Exception {
        lens.output = null;
        assertTrue(retake ? camera.retakeSlot(1) : camera.captureNext());
        drain();
        assertNotNull(lens.output);
    }

    private void finishShot(byte value) throws Exception {
        lens.output.write(new byte[]{value, 0, value});
        lens.callback.onStreamWritten();
        lens.callback.onStreamWritten();
        drain();
        assertTrue(lens.results.get(lens.results.size() - 1).committed());
    }

    private void verify(String id, byte value) throws IOException {
        try (var paths = Files.walk(app.getNoBackupFilesDir().toPath())) {
            var files = paths.filter(p -> p.getFileName().toString().equals(id)).toList();
            assertEquals(1, files.size());
            assertArrayEquals(new byte[]{value, 0, value}, Files.readAllBytes(files.get(0)));
        }
    }

    @Test public void retakesKeepOriginalsAndLateCallbacksCannotAttachToTheNextPage() throws Exception {
        app = RuntimeEnvironment.getApplication();
        try {
            var store = worker.submit(() -> reopen(owner)).get(30, TimeUnit.SECONDS);
            camera = new CameraSessionController(store.intake(), lens, CameraCaptureConfig.defaults(),
                CameraPermissionState.GRANTED, 0, worker, Runnable::run, lens);
            camera.start();
            for (byte i = 1; i <= 3; i++) {
                begin(false);
                finishShot(i);
            }
            var first = camera.snapshot().committedReceipts();
            assertEquals(3, lens.results.size());
            begin(true);
            lens.output.write(4);
            var cancelled = lens.callback;
            camera.onPause();
            drain();
            assertFalse(lens.results.get(3).committed());
            camera.onResume();
            begin(true);
            cancelled.onStreamWritten();
            cancelled.onCaptureError(CameraErrorCode.STORAGE_FULL);
            drain();
            assertTrue(camera.snapshot().captureInProgress());
            assertEquals(first, camera.snapshot().committedReceipts());
            finishShot((byte) 5);
            begin(true);
            finishShot((byte) 6);
            assertEquals(6, lens.results.size());
            var selected = camera.snapshot().committedReceipts();
            assertEquals(List.of(first.get(0), lens.results.get(5).receipt(), first.get(2)), selected);
            begin(true);
            assertThrows(IOException.class, () -> lens.output.write(new byte[4]));
            lens.callback.onStreamWritten();
            drain();
            assertEquals(CameraErrorCode.FILE_TOO_LARGE, lens.results.get(6).errorCode());
            assertEquals(selected, camera.snapshot().committedReceipts());
            begin(false);
            lens.output.write(7);
            var other = account();
            long now = System.currentTimeMillis();
            fence.activate(fence.lock(), other, now + 600_000, now, 3);
            lens.callback.onStreamWritten();
            drain();
            assertEquals(CameraErrorCode.STALE_SESSION, lens.results.get(7).errorCode());
            assertEquals(8, lens.results.size());
            assertEquals(1, lens.releases);
            assertEquals(1, lens.endings);
            assertFalse(camera.snapshot().captureInProgress());
            assertEquals(selected, camera.snapshot().committedReceipts());
            worker.submit(() -> {
                assertTrue(reopen(other).recover().isEmpty());
                var all = reopen(owner).recover();
                assertEquals(8, all.size());
                assertEquals(8, all.stream().map(DraftStore.Item::localFileId).distinct().count());
                assertEquals(List.of(0, 1, 1, 1, 1, 1, 2, 3), all.stream().map(DraftStore.Item::position).toList());
                // Recovery orders attempts by page, then by insertion within that page.
                int[] attempts = {0, 1, 3, 4, 5, 6, 2, 7};
                for (int i = 0; i < all.size(); i++) {
                    var item = all.get(i);
                    int attempt = attempts[i];
                    var result = lens.results.get(attempt);
                    assertEquals(result.receipt(), item.receipt());
                    if (result.committed()) {
                        assertEquals("ready", item.state());
                        verify(item.localFileId(), (byte) (attempt + 1));
                    } else {
                        assertEquals("interrupted", item.state());
                        assertNull(item.receipt());
                    }
                }
                assertEquals(all, reopen(owner).recover());
                return null;
            }).get(30, TimeUnit.SECONDS);
        } finally {
            try {
                if (camera != null) camera.cancelSession();
                worker.submit(() -> { if (db != null) db.close(); }).get(15, TimeUnit.SECONDS);
            } finally {
                worker.shutdownNow();
            }
        }
    }
}
