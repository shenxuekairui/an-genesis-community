package org.angenesis.eln.host;

import org.angenesis.eln.camera.CameraCaptureBackend;
import org.angenesis.eln.camera.CameraCaptureConfig;
import org.angenesis.eln.camera.CameraErrorCode;
import org.angenesis.eln.camera.CameraPermissionState;
import org.angenesis.eln.camera.CameraSessionController;
import org.angenesis.eln.camera.CameraSessionListener;
import org.angenesis.eln.camera.CameraSessionSummary;
import org.angenesis.eln.camera.CameraShotResult;
import org.angenesis.eln.intake.IntakeSink;
import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

import static org.junit.Assert.*;

public class CameraBatchTest {
    private static final class Fixture implements CameraCaptureBackend, IntakeSink, CameraSessionListener {
        final List<Receipt> originals = new ArrayList<>();
        final List<List<Receipt>> delivered = new ArrayList<>();
        final List<String> failures = new ArrayList<>();
        final CameraSessionController camera;
        final CameraBatch batch;
        OutputStream target;
        CaptureCallback callback;
        int releases, rotation;
        boolean full;
        boolean deferResult;
        CameraShotResult deferred;

        Fixture(boolean single) {
            camera = new CameraSessionController(this, this, CameraCaptureConfig.defaults(),
                    CameraPermissionState.GRANTED, 0, Runnable::run, Runnable::run, this);
            batch = new CameraBatch(single, delivered::add, reason -> {
                camera.cancelSession();
                failures.add(reason);
            });
            camera.start();
        }

        @Override public void setTargetRotationDegrees(int degrees) {}
        @Override public void pausePreview() {}
        @Override public void resumePreview() {}
        @Override public void release() { releases++; }
        @Override public void onShotCompleted(CameraShotResult result, CameraSessionSummary summary) {
            if (deferResult) deferred = result;
            else batch.shotCompleted(result);
        }
        @Override public CaptureHandle takePictureToStream(OutputStream output, int degrees, CaptureCallback next) {
            target = output;
            rotation = degrees;
            callback = next;
            return CaptureHandle.NOOP;
        }

        @Override public Slot begin(int position, String name, String type) {
            return new Slot() {
                final ByteArrayOutputStream data = new ByteArrayOutputStream();
                @Override public OutputStream openOutput() { return data; }
                @Override public Receipt commit() throws IOException {
                    if (full) throw new IOException("STORAGE_FULL");
                    var hex = new StringBuilder();
                    try {
                        for (byte b : MessageDigest.getInstance("SHA-256").digest(data.toByteArray())) {
                            hex.append(String.format(Locale.ROOT, "%02x", b));
                        }
                    } catch (NoSuchAlgorithmException e) { throw new AssertionError(e); }
                    var receipt = new Receipt(UUID.randomUUID().toString(), name, data.size(), hex.toString(), type);
                    originals.add(receipt);
                    return receipt;
                }
                @Override public void close() {}
            };
        }

        void expose(int value) throws IOException {
            target.write(value);
            callback.onStreamWritten();
        }
    }

    @Test public void waitsForStreamAndReceiptThenDeliversOnlyTheOrderedLatestShots() throws Exception {
        var f = new Fixture(false);
        assertFalse(f.batch.shoot(f.camera, false));
        assertFalse(f.batch.prepareRetake(f.camera.snapshot()));
        f.batch.finish(f.camera);
        assertFalse(f.batch.closed());
        assertTrue(f.batch.shoot(f.camera, true));
        assertFalse(f.batch.shoot(f.camera, true));
        f.batch.finish(f.camera);
        assertFalse(f.batch.closed());
        f.expose(1);
        f.camera.updateTargetRotationDegrees(270);
        assertTrue(f.batch.shoot(f.camera, true));
        assertEquals(270, f.rotation);
        var old = f.callback;
        f.expose(2);
        assertTrue(f.batch.prepareRetake(f.camera.snapshot()));
        assertTrue(f.batch.shoot(f.camera, true));
        old.onStreamWritten();
        assertFalse(f.batch.canFinish(f.camera.snapshot()));
        f.expose(3);
        f.batch.finish(f.camera);
        f.batch.finish(f.camera);
        f.batch.reject("CANCELLED");
        assertEquals(1, f.releases);
        assertTrue(f.failures.isEmpty());
        assertEquals(3, f.originals.size());
        assertEquals(List.of(List.of(f.originals.get(0), f.originals.get(2))), f.delivered);
        assertThrows(UnsupportedOperationException.class, () -> f.delivered.get(0).clear());
    }

    @Test public void singleRetakeDoesNotAppendOrReplaceOnStorageFailure() throws Exception {
        var f = new Fixture(true);
        assertTrue(f.batch.shoot(f.camera, true));
        f.expose(1);
        assertFalse(f.batch.shoot(f.camera, true));
        assertTrue(f.batch.prepareRetake(f.camera.snapshot()));
        assertTrue(f.batch.shoot(f.camera, true));
        f.full = true;
        f.expose(2);
        assertEquals(1, f.camera.snapshot().failedAttemptCount());
        assertTrue(f.batch.replacing());
        assertTrue(f.batch.cancelRetake());
        f.batch.finish(f.camera);
        assertEquals(1, f.originals.size());
        assertEquals(List.of(f.originals), f.delivered);
    }

    @Test public void retakeOnlyFramesAndBackKeepsEveryOriginalAvailableForFinish() throws Exception {
        var f = new Fixture(false);
        assertTrue(f.batch.shoot(f.camera, true));
        f.expose(1);
        assertTrue(f.batch.shoot(f.camera, true));
        f.expose(2);
        var lastCapture = f.callback;
        assertTrue(f.batch.prepareRetake(f.camera.snapshot()));
        assertSame(lastCapture, f.callback);
        assertFalse(f.batch.shoot(f.camera, false));
        f.batch.finish(f.camera);
        assertTrue(f.delivered.isEmpty());
        f.batch.back(f.camera.snapshot());
        assertFalse(f.batch.replacing());
        assertFalse(f.batch.closed());
        assertTrue(f.failures.isEmpty());
        assertTrue(f.batch.prepareRetake(f.camera.snapshot()));
        assertTrue(f.batch.cancelRetake());
        f.batch.finish(f.camera);
        assertEquals(List.of(f.originals), f.delivered);
    }

    @Test public void failedRetakeRetriesTheSamePositionAndCannotBeCancelledWhileSaving() throws Exception {
        var f = new Fixture(false);
        assertTrue(f.batch.shoot(f.camera, true));
        f.expose(1);
        assertTrue(f.batch.shoot(f.camera, true));
        f.expose(2);
        assertTrue(f.batch.prepareRetake(f.camera.snapshot()));
        assertTrue(f.batch.shoot(f.camera, true));
        f.batch.back(f.camera.snapshot());
        assertFalse(f.batch.cancelRetake());
        f.full = true;
        f.expose(3);
        assertTrue(f.batch.replacing());
        assertFalse(f.batch.savingReplacement());
        assertEquals(f.originals, f.camera.snapshot().committedReceipts());
        f.full = false;
        f.deferResult = true;
        assertTrue(f.batch.shoot(f.camera, true));
        f.expose(4);
        // The controller can already be READY while its result still awaits main-thread delivery.
        assertFalse(f.camera.snapshot().captureInProgress());
        assertTrue(f.batch.savingReplacement());
        f.batch.back(f.camera.snapshot());
        assertFalse(f.batch.cancelRetake());
        assertFalse(f.batch.shoot(f.camera, true));
        f.batch.finish(f.camera);
        assertTrue(f.delivered.isEmpty());
        assertTrue(f.failures.isEmpty());
        f.batch.shotCompleted(f.deferred);
        assertFalse(f.batch.replacing());
        f.batch.finish(f.camera);
        assertEquals(3, f.originals.size());
        assertEquals(List.of(List.of(f.originals.get(0), f.originals.get(2))), f.delivered);
    }

    @Test public void backFromOrdinaryPreviewCancelsTheBatchWithoutDelivery() throws Exception {
        var f = new Fixture(false);
        assertTrue(f.batch.shoot(f.camera, true));
        f.batch.back(f.camera.snapshot());
        assertFalse(f.batch.closed());
        f.expose(1);
        f.batch.back(f.camera.snapshot());
        f.batch.finish(f.camera);
        assertEquals(List.of("CANCELLED"), f.failures);
        assertTrue(f.delivered.isEmpty());
        assertEquals(1, f.originals.size());
    }

    @Test public void backgroundAndExplicitCancellationIgnoreLateCompletionAndKeepTheFirstOriginal() throws Exception {
        var f = new Fixture(false);
        assertTrue(f.batch.shoot(f.camera, true));
        f.expose(1);
        f.camera.onPause();
        assertFalse(f.batch.shoot(f.camera, true));
        f.batch.finish(f.camera);
        assertFalse(f.batch.closed());
        f.camera.onResume();
        assertTrue(f.batch.shoot(f.camera, true));
        f.target.write(2);
        f.batch.reject("CANCELLED");
        f.callback.onStreamWritten();
        f.callback.onCaptureError(CameraErrorCode.CAPTURE_FAILED);
        f.batch.reject("CAPTURE_FAILED");
        f.batch.finish(f.camera);
        assertEquals(List.of("CANCELLED"), f.failures);
        assertEquals(1, f.releases);
        assertEquals(1, f.originals.size());
        assertTrue(f.delivered.isEmpty());
    }

    @Test public void unavailableCameraCannotBeReportedAsAnEmptySuccess() {
        var f = new Fixture(true);
        f.batch.reject("CAMERA_UNAVAILABLE");
        assertFalse(f.batch.shoot(f.camera, true));
        f.batch.finish(f.camera);
        assertTrue(f.delivered.isEmpty());
        assertEquals(List.of("CAMERA_UNAVAILABLE"), f.failures);
    }
}
