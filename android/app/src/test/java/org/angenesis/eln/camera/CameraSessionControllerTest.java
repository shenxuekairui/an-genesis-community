package org.angenesis.eln.camera;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.angenesis.eln.intake.IntakeSink;
import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

public class CameraSessionControllerTest {
    private static final Executor DIRECT = new Executor() {
        @Override
        public void execute(Runnable command) {
            command.run();
        }
    };

    @Test
    public void capturesThreePagesInOrderWithIndependentSlotsAndVerifiedReceipts() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);

        CameraSessionSummary started = controller.start();
        assertEquals(CameraSessionPhase.READY, started.phase());
        assertEquals(1, backend.resumeCount);
        assertEquals(Arrays.asList(0), backend.rotationsApplied);

        byte[] p1 = "notebook-page-1-electrochemistry".getBytes(StandardCharsets.UTF_8);
        byte[] p2 = "notebook-page-2-catalyst-weight".getBytes(StandardCharsets.UTF_8);
        byte[] p3 = "notebook-page-3-yield-table".getBytes(StandardCharsets.UTF_8);

        backend.enqueueSuccess(p1);
        backend.enqueueSuccess(p2);
        backend.enqueueSuccess(p3);

        assertTrue(controller.captureNext());
        assertTrue(controller.captureNext());
        assertTrue(controller.captureNext());

        assertEquals(3, listener.shots.size());
        for (int i = 0; i < 3; i++) {
            CameraShotResult shot = listener.shots.get(i);
            assertTrue(shot.committed());
            assertFalse(shot.retake());
            assertEquals(i, shot.position());
            assertNull(shot.errorCode());
            assertNotNull(shot.receipt());
        }

        CameraSessionSummary finished = controller.finish();
        assertEquals(CameraSessionPhase.FINISHED, finished.phase());
        assertEquals(3, finished.committedCount());
        assertEquals(0, finished.failedAttemptCount());
        assertEquals(1, backend.releaseCount);
        assertEquals(1, listener.endedSummaries.size());

        List<IntakeSink.Receipt> receipts = finished.committedReceipts();
        assertEquals(3, receipts.size());
        assertNotEquals(receipts.get(0).localFileId(), receipts.get(1).localFileId());
        assertNotEquals(receipts.get(1).localFileId(), receipts.get(2).localFileId());
        assertNotEquals(receipts.get(0).localFileId(), receipts.get(2).localFileId());

        assertEquals(p1.length, receipts.get(0).bytes());
        assertEquals(sha256Hex(p1), receipts.get(0).sha256());
        assertEquals("camera-page-001.jpg", receipts.get(0).name());
        assertEquals("image/jpeg", receipts.get(0).mediaType());

        assertEquals(p2.length, receipts.get(1).bytes());
        assertEquals(sha256Hex(p2), receipts.get(1).sha256());
        assertEquals("camera-page-002.jpg", receipts.get(1).name());

        assertEquals(p3.length, receipts.get(2).bytes());
        assertEquals(sha256Hex(p3), receipts.get(2).sha256());
        assertEquals("camera-page-003.jpg", receipts.get(2).name());

        assertEquals(3, sink.slots.size());
        for (int i = 0; i < 3; i++) {
            RecordingSlot slot = sink.slots.get(i);
            assertEquals(i, slot.position);
            assertTrue(slot.outputClosedBeforeCommit);
            assertTrue(slot.committed);
            assertTrue(slot.slotClosed);
        }
    }

    @Test
    public void retakeReplacesTargetSlotInPlaceWithDistinctIdAndPreservesPreviousReceiptOnFailure() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        byte[] page0 = "page-0-original".getBytes(StandardCharsets.UTF_8);
        byte[] page1Old = "page-1-blurry".getBytes(StandardCharsets.UTF_8);
        byte[] page2 = "page-2-original".getBytes(StandardCharsets.UTF_8);
        byte[] page1Sharp = "page-1-sharp-retake-bytes".getBytes(StandardCharsets.UTF_8);

        backend.enqueueSuccess(page0);
        backend.enqueueSuccess(page1Old);
        backend.enqueueSuccess(page2);
        assertTrue(controller.captureNext());
        assertTrue(controller.captureNext());
        assertTrue(controller.captureNext());

        IntakeSink.Receipt oldSlot1Receipt = controller.snapshot().committedReceipts().get(1);

        // Retake of nonexistent slot fails cleanly without disturbing existing slots.
        assertFalse(controller.retakeSlot(99));
        assertEquals(CameraErrorCode.SLOT_NOT_FOUND, listener.lastShot().errorCode());
        assertEquals(3, controller.snapshot().committedCount());

        // Failed retake MUST keep old slot 1 receipt intact and MUST NOT commit partial bytes.
        backend.enqueuePartialThenError(
                "partial-retake-bytes".getBytes(StandardCharsets.UTF_8),
                CameraErrorCode.CAPTURE_FAILED);
        assertTrue(controller.retakeSlot(1));
        CameraShotResult failedRetake = listener.lastShot();
        assertFalse(failedRetake.committed());
        assertTrue(failedRetake.retake());
        assertEquals(1, failedRetake.position());
        assertEquals(CameraErrorCode.CAPTURE_FAILED, failedRetake.errorCode());
        assertEquals(oldSlot1Receipt, controller.snapshot().committedReceipts().get(1));
        assertFalse(sink.slots.get(3).committed);
        assertTrue(sink.slots.get(3).slotClosed);

        // Successful retake replaces slot 1 in-place with a brand new localFileId while keeping order [0, 1, 2].
        backend.enqueueSuccess(page1Sharp);
        assertTrue(controller.retakeSlot(1));
        CameraShotResult okRetake = listener.lastShot();
        assertTrue(okRetake.committed());
        assertTrue(okRetake.retake());
        assertEquals(1, okRetake.position());
        assertNotNull(okRetake.receipt());
        assertNotEquals(oldSlot1Receipt.localFileId(), okRetake.receipt().localFileId());
        assertEquals(sha256Hex(page1Sharp), okRetake.receipt().sha256());
        assertEquals("camera-page-002-r2.jpg", okRetake.receipt().name());

        CameraSessionSummary summary = controller.snapshot();
        assertEquals(3, summary.committedCount());
        assertEquals(0, summary.slots().get(0).position());
        assertEquals(1, summary.slots().get(1).position());
        assertEquals(2, summary.slots().get(2).position());
        assertEquals(2, summary.slots().get(1).attemptCount());
        assertEquals(sha256Hex(page0), summary.committedReceipts().get(0).sha256());
        assertEquals(sha256Hex(page1Sharp), summary.committedReceipts().get(1).sha256());
        assertEquals(sha256Hex(page2), summary.committedReceipts().get(2).sha256());
    }

    @Test
    public void singlePageFailurePreservesPriorCommittedShotsAndRecoversSwallowedStorageFullCause() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        byte[] page0 = "committed-page-0".getBytes(StandardCharsets.UTF_8);
        backend.enqueueSuccess(page0);
        assertTrue(controller.captureNext());
        assertEquals(1, controller.snapshot().committedCount());

        // Simulate CameraX 1.6.2 swallowing STORAGE_FULL cause inside generic CAPTURE_FAILED callback.
        sink.nextWriteError = new IOException("STORAGE_FULL");
        backend.enqueueSwallowingWriteError(
                "page-1-hits-enospc".getBytes(StandardCharsets.UTF_8),
                CameraErrorCode.CAPTURE_FAILED);
        assertTrue(controller.captureNext());

        CameraShotResult failed = listener.lastShot();
        assertFalse(failed.committed());
        assertEquals(1, failed.position());
        assertEquals(CameraErrorCode.STORAGE_FULL, failed.errorCode());
        assertEquals(CameraErrorMapper.messageFor(CameraErrorCode.STORAGE_FULL), failed.errorMessage());
        assertFalse(sink.slots.get(1).committed);
        assertTrue(sink.slots.get(1).slotClosed);

        // Prior committed slot 0 remains untouched, and next capture cleanly takes slot 1 after space freed.
        assertEquals(1, controller.snapshot().committedCount());
        assertEquals(sha256Hex(page0), controller.snapshot().committedReceipts().get(0).sha256());

        byte[] page1Retry = "page-1-after-freeing-space".getBytes(StandardCharsets.UTF_8);
        backend.enqueueSuccess(page1Retry);
        assertTrue(controller.captureNext());
        assertTrue(listener.lastShot().committed());
        assertEquals(1, listener.lastShot().position());
        assertEquals(2, controller.snapshot().committedCount());
        assertEquals(sha256Hex(page1Retry), controller.snapshot().committedReceipts().get(1).sha256());
    }

    @Test
    public void rejectsZeroByteOverHardLimitAndReceiptMismatchWithoutReportingSuccess() {
        CameraCaptureConfig smallLimits =
                new CameraCaptureConfig(10, 8L, 16L, "image/jpeg", "lab", 95);
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        smallLimits,
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        // 0-byte capture MUST never call commit().
        backend.enqueueSuccess(new byte[0]);
        assertTrue(controller.captureNext());
        assertFalse(listener.lastShot().committed());
        assertEquals(CameraErrorCode.EMPTY_CAPTURE, listener.lastShot().errorCode());
        assertFalse(sink.slots.get(0).committed);
        assertTrue(sink.slots.get(0).slotClosed);

        // 17-byte capture (> 16B hard limit) stops before forwarding and reports FILE_TOO_LARGE even if backend reports CAPTURE_FAILED.
        byte[] tooLarge = new byte[17];
        Arrays.fill(tooLarge, (byte) 0x41);
        backend.enqueueSwallowingWriteError(tooLarge, CameraErrorCode.CAPTURE_FAILED);
        assertTrue(controller.captureNext());
        assertFalse(listener.lastShot().committed());
        assertEquals(CameraErrorCode.FILE_TOO_LARGE, listener.lastShot().errorCode());
        assertFalse(sink.slots.get(1).committed);
        assertTrue(sink.slots.get(1).slotClosed);

        // Tampered receipt SHA-256 MUST fail with SINK_RECEIPT_MISMATCH.
        sink.overrideNextReceiptSha =
                "0000000000000000000000000000000000000000000000000000000000000000";
        backend.enqueueSuccess("1234567890".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        assertFalse(listener.lastShot().committed());
        assertEquals(CameraErrorCode.SINK_RECEIPT_MISMATCH, listener.lastShot().errorCode());
        assertEquals(0, controller.snapshot().committedCount());

        // Valid 10-byte capture (> 8B promptThresholdBytes, <= 16B maxFileBytes) succeeds and flags overPromptThreshold.
        byte[] overPrompt = "1234567890".getBytes(StandardCharsets.UTF_8);
        backend.enqueueSuccess(overPrompt);
        assertTrue(controller.captureNext());
        assertTrue(listener.lastShot().committed());
        assertTrue(listener.lastShot().overPromptThreshold());
        assertEquals(1, controller.snapshot().committedCount());
        assertTrue(controller.snapshot().slots().get(0).overPromptThreshold());
    }

    @Test
    public void rejectsDuplicateLocalFileIdOnRetakeAndPreservesOriginalReceipt() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        backend.enqueueSuccess("slot-0-v1".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        IntakeSink.Receipt v1 = controller.snapshot().committedReceipts().get(0);

        sink.overrideNextLocalFileId = v1.localFileId();
        backend.enqueueSuccess("slot-0-v2-same-id".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.retakeSlot(0));
        assertFalse(listener.lastShot().committed());
        assertEquals(CameraErrorCode.SINK_RECEIPT_MISMATCH, listener.lastShot().errorCode());
        assertEquals(v1, controller.snapshot().committedReceipts().get(0));
    }

    @Test
    public void rotationUpdatesPropagateWithoutLosingCommittedSlotsOrOrder() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        backend.enqueueSuccess("portrait-page".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        assertEquals(0, listener.lastShot().rotationDegrees());

        assertFalse(controller.updateTargetRotationDegrees(45));
        assertFalse(controller.updateTargetRotationDegrees(-90));
        assertTrue(controller.updateTargetRotationDegrees(90));
        assertTrue(controller.updateTargetRotationDegrees(270));
        assertEquals(Arrays.asList(90, 270), listener.rotations);
        assertEquals(Arrays.asList(0, 90, 270), backend.rotationsApplied);

        backend.enqueueSuccess("landscape-page".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        assertEquals(270, listener.lastShot().rotationDegrees());

        CameraSessionSummary summary = controller.snapshot();
        assertEquals(2, summary.committedCount());
        assertEquals(0, summary.slots().get(0).rotationDegrees());
        assertEquals(270, summary.slots().get(1).rotationDegrees());
    }

    @Test
    public void pauseCancelsInFlightWithoutCommittingPrefixPreservesCommittedShotsAndResumesCleanly() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        byte[] page0 = "before-bg-0".getBytes(StandardCharsets.UTF_8);
        byte[] page1 = "before-bg-1".getBytes(StandardCharsets.UTF_8);
        backend.enqueueSuccess(page0);
        backend.enqueueSuccess(page1);
        assertTrue(controller.captureNext());
        assertTrue(controller.captureNext());
        assertEquals(2, controller.snapshot().committedCount());

        // Start page 2 and hold it in flight.
        HeldCapture held = backend.enqueueHeld();
        assertTrue(controller.captureNext());
        assertEquals(CameraSessionPhase.CAPTURING, controller.snapshot().phase());
        assertTrue(controller.snapshot().captureInProgress());

        // Double-tap while capturing MUST be rejected synchronously without opening another slot.
        assertFalse(controller.captureNext());
        assertEquals(CameraErrorCode.CAPTURE_IN_PROGRESS, listener.lastShot().errorCode());
        assertEquals(3, sink.slots.size());

        // Background pause cancels in-flight shot and pauses preview.
        CameraSessionSummary paused = controller.onPause();
        assertEquals(CameraSessionPhase.PAUSED, paused.phase());
        assertTrue(held.cancelled.get());
        assertEquals(1, backend.pauseCount);
        assertFalse(sink.slots.get(2).committed);
        assertTrue(sink.slots.get(2).slotClosed);
        assertEquals(CameraErrorCode.SESSION_PAUSED, listener.lastShot().errorCode());

        // Late backend completion after pause MUST be ignored and never commit.
        held.completeLate("late-bytes-after-pause".getBytes(StandardCharsets.UTF_8));
        assertFalse(sink.slots.get(2).committed);
        assertEquals(2, controller.snapshot().committedCount());

        // Capture while paused is refused.
        assertFalse(controller.captureNext());
        assertEquals(CameraErrorCode.SESSION_PAUSED, listener.lastShot().errorCode());

        // Resume restores READY and continues cleanly at slot 2.
        CameraSessionSummary resumed = controller.onResume();
        assertEquals(CameraSessionPhase.READY, resumed.phase());
        assertEquals(2, backend.resumeCount);

        byte[] page2 = "after-resume-2".getBytes(StandardCharsets.UTF_8);
        backend.enqueueSuccess(page2);
        assertTrue(controller.captureNext());
        assertTrue(listener.lastShot().committed());
        assertEquals(2, listener.lastShot().position());
        assertEquals(3, controller.snapshot().committedCount());
        assertEquals(sha256Hex(page0), controller.snapshot().committedReceipts().get(0).sha256());
        assertEquals(sha256Hex(page1), controller.snapshot().committedReceipts().get(1).sha256());
        assertEquals(sha256Hex(page2), controller.snapshot().committedReceipts().get(2).sha256());
    }

    @Test
    public void permissionDeniedPermanentAndHardwareUnavailableExposeFallbackAndRecoverOnGrant() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();

        // Retryable denial -> blocked with REQUEST_PERMISSION fallback -> grant unlocks capture.
        CameraSessionController retryable =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.DENIED_RETRYABLE,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        CameraSessionSummary s1 = retryable.start();
        assertEquals(CameraSessionPhase.PERMISSION_BLOCKED, s1.phase());
        assertEquals(CameraFallbackAction.REQUEST_PERMISSION, s1.fallbackAction());
        assertFalse(retryable.captureNext());
        assertEquals(CameraErrorCode.PERMISSION_DENIED, listener.lastShot().errorCode());
        assertEquals(0, sink.slots.size());

        CameraSessionSummary granted = retryable.onPermissionStateChanged(CameraPermissionState.GRANTED);
        assertEquals(CameraSessionPhase.READY, granted.phase());
        assertEquals(CameraFallbackAction.NONE, granted.fallbackAction());
        backend.enqueueSuccess("after-grant".getBytes(StandardCharsets.UTF_8));
        assertTrue(retryable.captureNext());
        assertTrue(listener.lastShot().committed());

        // Permanent denial -> OPEN_APP_SETTINGS_OR_PICKER fallback.
        CameraSessionSummary permDenied =
                retryable.onPermissionStateChanged(CameraPermissionState.DENIED_PERMANENTLY);
        assertEquals(CameraSessionPhase.PERMISSION_BLOCKED, permDenied.phase());
        assertEquals(CameraFallbackAction.OPEN_APP_SETTINGS_OR_PICKER, permDenied.fallbackAction());
        assertFalse(retryable.captureNext());
        assertEquals(CameraErrorCode.PERMISSION_DENIED_PERMANENTLY, listener.lastShot().errorCode());

        // Missing camera hardware -> USE_PHOTO_PICKER_OR_FILE_IMPORT fallback.
        CameraSessionController noHw =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.HARDWARE_UNAVAILABLE,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        CameraSessionSummary noHwStart = noHw.start();
        assertEquals(CameraSessionPhase.PERMISSION_BLOCKED, noHwStart.phase());
        assertEquals(CameraFallbackAction.USE_PHOTO_PICKER_OR_FILE_IMPORT, noHwStart.fallbackAction());
        assertFalse(noHw.captureNext());
        assertEquals(CameraErrorCode.CAMERA_UNAVAILABLE, listener.lastShot().errorCode());
    }

    @Test
    public void cancelActiveCaptureKeepsSessionOpenWhileSessionFatalErrorLocksSession() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        HeldCapture held = backend.enqueueHeld();
        assertTrue(controller.captureNext());
        assertTrue(controller.cancelActiveCapture());
        assertTrue(held.cancelled.get());
        assertEquals(CameraErrorCode.CANCELLED, listener.lastShot().errorCode());
        assertEquals(CameraSessionPhase.READY, controller.snapshot().phase());
        assertFalse(sink.slots.get(0).committed);
        assertTrue(sink.slots.get(0).slotClosed);

        // Session still works after cancelling a single shot.
        backend.enqueueSuccess("good-shot-before-expiry".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        assertEquals(1, controller.snapshot().committedCount());

        // STALE_SESSION from IntakeSink immediately locks/cancels session and releases backend.
        sink.nextBeginError = new IOException("STALE_SESSION");
        assertTrue(controller.captureNext());
        assertEquals(CameraErrorCode.STALE_SESSION, listener.lastShot().errorCode());
        assertEquals(CameraSessionPhase.CANCELLED, controller.snapshot().phase());
        assertEquals(1, backend.releaseCount);
        assertEquals(1, listener.endedSummaries.size());

        // Subsequent capture or finish/cancel calls are idempotent and blocked.
        assertFalse(controller.captureNext());
        assertEquals(CameraErrorCode.SESSION_CLOSED, listener.lastShot().errorCode());
        controller.cancelSession();
        controller.finish();
        assertEquals(1, backend.releaseCount);
        assertEquals(1, listener.endedSummaries.size());
    }

    @Test
    public void enforcesMaxShotsAndExecutesAllIntakeSinkIoStrictlyOnWorkerThread() throws Exception {
        ExecutorService worker = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "n06-test-worker");
            t.setDaemon(true);
            return t;
        });
        try {
            List<String> sinkThreads = new CopyOnWriteArrayList<>();
            RecordingSink sink = new RecordingSink(sinkThreads);
            FakeBackend backend = new FakeBackend();
            CountDownLatch shot1Done = new CountDownLatch(1);
            CountDownLatch twoShotsDone = new CountDownLatch(2);
            RecordingListener listener = new RecordingListener(shot1Done, twoShotsDone);
            CameraCaptureConfig twoShotMax =
                    new CameraCaptureConfig(
                            2,
                            CameraCaptureConfig.DEFAULT_PROMPT_THRESHOLD_BYTES,
                            CameraCaptureConfig.DEFAULT_MAX_FILE_BYTES,
                            "image/jpeg",
                            "worker-shot",
                            95);
            CameraSessionController controller =
                    new CameraSessionController(
                            sink,
                            backend,
                            twoShotMax,
                            CameraPermissionState.GRANTED,
                            0,
                            worker,
                            DIRECT,
                            listener);
            controller.start();

            backend.enqueueSuccess("worker-page-1".getBytes(StandardCharsets.UTF_8));
            assertTrue(controller.captureNext());
            assertTrue(shot1Done.await(5, TimeUnit.SECONDS));

            backend.enqueueSuccess("worker-page-2".getBytes(StandardCharsets.UTF_8));
            assertTrue(controller.captureNext());
            assertTrue(twoShotsDone.await(5, TimeUnit.SECONDS));

            // Third shot exceeds maxShots=2.
            assertFalse(controller.captureNext());
            assertEquals(CameraErrorCode.MAX_SHOTS_EXCEEDED, listener.lastShot().errorCode());

            // Every single IntakeSink lifecycle operation ran strictly on the worker thread.
            assertFalse(sinkThreads.isEmpty());
            for (String threadName : sinkThreads) {
                assertEquals("n06-test-worker", threadName);
            }

            CameraSessionSummary cancelled = controller.cancelSession();
            assertEquals(CameraSessionPhase.CANCELLED, cancelled.phase());
            assertEquals(2, cancelled.committedCount());
            assertEquals(1, backend.releaseCount);
        } finally {
            worker.shutdownNow();
        }
    }

    @Test
    public void rejectsGlobalDuplicateLocalFileIdAndNameOrMediaTypeMismatchAcrossSlots() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        backend.enqueueSuccess("slot-0-bytes".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        String slot0Id = controller.snapshot().committedReceipts().get(0).localFileId();

        // P1-1: Slot 1 returning slot 0's localFileId MUST be rejected with SINK_RECEIPT_MISMATCH.
        sink.overrideNextLocalFileId = slot0Id;
        backend.enqueueSuccess("slot-1-dup-id".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        assertFalse(listener.lastShot().committed());
        assertEquals(CameraErrorCode.SINK_RECEIPT_MISMATCH, listener.lastShot().errorCode());
        assertEquals(1, controller.snapshot().committedCount());

        // P1-1: Receipt with wrong name or mediaType MUST be rejected.
        sink.overrideNextReceiptName = "wrong-name.jpg";
        backend.enqueueSuccess("slot-1-wrong-name".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        assertFalse(listener.lastShot().committed());
        assertEquals(CameraErrorCode.SINK_RECEIPT_MISMATCH, listener.lastShot().errorCode());

        sink.overrideNextReceiptMediaType = "image/png";
        backend.enqueueSuccess("slot-1-wrong-type".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        assertFalse(listener.lastShot().committed());
        assertEquals(CameraErrorCode.SINK_RECEIPT_MISMATCH, listener.lastShot().errorCode());
        assertEquals(1, controller.snapshot().committedCount());
    }

    @Test
    public void keepsPausedAcrossPermissionChangesNeverCancelsCommittedHandleAndOrdersSessionEndAfterShot() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        List<String> eventOrder = new CopyOnWriteArrayList<>();
        RecordingListener listener = new RecordingListener(null, null, eventOrder);
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        // P1-2: Synchronous backend returning a trackable CaptureHandle must NOT be cancelled after commit.
        AtomicBoolean committedHandleCancelled = new AtomicBoolean(false);
        backend.enqueueSuccessWithHandle(
                "sync-committed-bytes".getBytes(StandardCharsets.UTF_8),
                () -> committedHandleCancelled.set(true));
        assertTrue(controller.captureNext());
        assertTrue(listener.lastShot().committed());
        assertFalse(committedHandleCancelled.get());

        // P1-3: Revoking and re-granting permission while PAUSED stays PAUSED without resuming preview.
        int resumesBeforePause = backend.resumeCount;
        controller.onPause();
        assertEquals(CameraSessionPhase.PAUSED, controller.snapshot().phase());
        controller.onPermissionStateChanged(CameraPermissionState.DENIED_RETRYABLE);
        assertEquals(CameraSessionPhase.PAUSED, controller.snapshot().phase());
        controller.onPermissionStateChanged(CameraPermissionState.GRANTED);
        assertEquals(CameraSessionPhase.PAUSED, controller.snapshot().phase());
        assertEquals(resumesBeforePause, backend.resumeCount);
        controller.onResume();
        assertEquals(CameraSessionPhase.READY, controller.snapshot().phase());
        assertEquals(resumesBeforePause + 1, backend.resumeCount);

        // P2-3: Unclassified RuntimeException from backend.takePictureToStream classifies as CAPTURE_FAILED.
        backend.enqueueThrow(new IllegalStateException("camera binder died"));
        assertTrue(controller.captureNext());
        assertFalse(listener.lastShot().committed());
        assertEquals(CameraErrorCode.CAPTURE_FAILED, listener.lastShot().errorCode());
        assertTrue(sink.slots.get(1).slotClosed);

        // P0-1: Ending session while a shot is in flight delivers onShotCompleted strictly BEFORE onSessionEnded.
        eventOrder.clear();
        HeldCapture held = backend.enqueueHeld();
        assertTrue(controller.captureNext());
        CameraSessionSummary ended = controller.finish();
        assertTrue(held.cancelled.get());
        assertEquals(CameraSessionPhase.FINISHED, ended.phase());
        assertFalse(ended.captureInProgress());
        assertEquals(1, ended.committedCount());

        int shotIdx = eventOrder.lastIndexOf("shot:CANCELLED");
        int endIdx = eventOrder.lastIndexOf("sessionEnded:FINISHED");
        assertTrue("Expected shot failure before sessionEnded", shotIdx >= 0 && endIdx > shotIdx);
    }

    @Test
    public void lateStaleSessionFromCancelledShotACancelsAndReleasesActiveShotBWithoutBackendCallback()
            throws Exception {
        ExecutorService workers =
                Executors.newFixedThreadPool(
                        2,
                        r -> {
                            Thread t = new Thread(r, "n06-req01-worker");
                            t.setDaemon(true);
                            return t;
                        });
        try {
            CountDownLatch aEnteredBegin = new CountDownLatch(1);
            CountDownLatch releaseABegin = new CountDownLatch(1);
            CountDownLatch bHandleReturned = new CountDownLatch(1);
            CountDownLatch firstShotFailed = new CountDownLatch(1);
            CountDownLatch secondShotFailed = new CountDownLatch(1);
            CountDownLatch sessionEnded = new CountDownLatch(1);

            List<String> sinkThreads = new CopyOnWriteArrayList<>();
            List<RecordingSlot> openedSlots = new CopyOnWriteArrayList<>();
            AtomicBoolean firstBegin = new AtomicBoolean(true);

            IntakeSink gatingSink =
                    new IntakeSink() {
                        @Override
                        public Slot begin(int position, String displayName, String mediaType)
                                throws IOException {
                            sinkThreads.add(Thread.currentThread().getName());
                            if (firstBegin.compareAndSet(true, false)) {
                                aEnteredBegin.countDown();
                                try {
                                    if (!releaseABegin.await(5, TimeUnit.SECONDS)) {
                                        throw new AssertionError("Timed out waiting to release shot A");
                                    }
                                } catch (InterruptedException interrupted) {
                                    Thread.currentThread().interrupt();
                                    throw new IOException("INTERRUPTED");
                                }
                                throw new IOException("STALE_SESSION");
                            }
                            RecordingSlot slot =
                                    new RecordingSlot(
                                            position,
                                            displayName,
                                            mediaType,
                                            sinkThreads,
                                            null,
                                            null,
                                            null,
                                            null,
                                            null);
                            openedSlots.add(slot);
                            return slot;
                        }
                    };

            AtomicReference<CameraSessionController> controllerRef = new AtomicReference<>();
            AtomicBoolean snapshotAllowedDuringCancel = new AtomicBoolean(false);
            AtomicBoolean snapshotAllowedDuringRelease = new AtomicBoolean(false);
            HeldCapture heldB = new HeldCapture();
            List<String> eventOrder = new CopyOnWriteArrayList<>();
            List<CameraSessionPhase> phasesSeen = new CopyOnWriteArrayList<>();
            FakeBackend backend =
                    new FakeBackend() {
                        @Override
                        public void release() {
                            eventOrder.add("backend:release");
                            super.release();
                            // Verify controller internal lock is NOT held while invoking backend.release().
                            CameraSessionController ctrl = controllerRef.get();
                            if (ctrl != null) {
                                ExecutorService probeExec = Executors.newSingleThreadExecutor();
                                try {
                                    CameraSessionSummary probed =
                                            probeExec.submit(ctrl::snapshot).get(2, TimeUnit.SECONDS);
                                    snapshotAllowedDuringRelease.set(probed != null);
                                } catch (Exception e) {
                                    throw new AssertionError(
                                            "Controller lock held during backend.release()", e);
                                } finally {
                                    probeExec.shutdownNow();
                                }
                            }
                        }
                    };

            backend.queue.add(
                    (target, callback) -> {
                        heldB.targetRef.set(target);
                        heldB.callbackRef.set(callback);
                        bHandleReturned.countDown();
                        return () -> {
                            eventOrder.add("handleB:cancel");
                            heldB.cancelled.set(true);
                            // Verify controller internal lock is NOT held while invoking handle.cancel().
                            CameraSessionController ctrl = controllerRef.get();
                            if (ctrl != null) {
                                ExecutorService probeExec = Executors.newSingleThreadExecutor();
                                try {
                                    CameraSessionSummary probed =
                                            probeExec.submit(ctrl::snapshot).get(2, TimeUnit.SECONDS);
                                    snapshotAllowedDuringCancel.set(probed != null);
                                } catch (Exception e) {
                                    throw new AssertionError(
                                            "Controller lock held during CaptureHandle.cancel()", e);
                                } finally {
                                    probeExec.shutdownNow();
                                }
                            }
                        };
                    });

            CameraSessionListener listener =
                    new CameraSessionListener() {
                        final List<CameraShotResult> shots = new CopyOnWriteArrayList<>();
                        final List<CameraSessionSummary> ended = new CopyOnWriteArrayList<>();

                        @Override
                        public void onPhaseChanged(
                                CameraSessionPhase phase,
                                CameraPermissionState permissionState,
                                CameraFallbackAction fallbackAction) {
                            phasesSeen.add(phase);
                        }

                        @Override
                        public void onShotCompleted(
                                CameraShotResult result, CameraSessionSummary summary) {
                            shots.add(result);
                            eventOrder.add(
                                    "shot:" + result.shotId() + ":" + result.errorCode().name());
                            if (shots.size() == 1) {
                                firstShotFailed.countDown();
                            } else if (shots.size() == 2) {
                                secondShotFailed.countDown();
                            }
                        }

                        @Override
                        public void onSessionEnded(CameraSessionSummary summary) {
                            ended.add(summary);
                            eventOrder.add("ended:" + summary.phase().name());
                            sessionEnded.countDown();
                        }
                    };

            List<CameraShotResult> shotsSeen = new CopyOnWriteArrayList<>();
            List<CameraSessionSummary> endedSeen = new CopyOnWriteArrayList<>();
            CameraSessionListener trackingListener =
                    new CameraSessionListener() {
                        @Override
                        public void onPhaseChanged(
                                CameraSessionPhase phase,
                                CameraPermissionState permissionState,
                                CameraFallbackAction fallbackAction) {
                            listener.onPhaseChanged(phase, permissionState, fallbackAction);
                        }

                        @Override
                        public void onShotCompleted(
                                CameraShotResult result, CameraSessionSummary summary) {
                            shotsSeen.add(result);
                            listener.onShotCompleted(result, summary);
                        }

                        @Override
                        public void onSessionEnded(CameraSessionSummary summary) {
                            endedSeen.add(summary);
                            listener.onSessionEnded(summary);
                        }
                    };

            CameraSessionController controller =
                    new CameraSessionController(
                            gatingSink,
                            backend,
                            CameraCaptureConfig.defaults(),
                            CameraPermissionState.GRANTED,
                            0,
                            workers,
                            DIRECT,
                            trackingListener);
            controllerRef.set(controller);
            controller.start();

            // 1. Launch shot A and block it inside sink.begin().
            assertTrue(controller.captureNext());
            assertTrue(aEnteredBegin.await(5, TimeUnit.SECONDS));

            // 2. Cancel shot A and wait for A's failure notification.
            assertTrue(controller.cancelActiveCapture());
            assertTrue(firstShotFailed.await(5, TimeUnit.SECONDS));
            assertEquals(1, shotsSeen.size());
            assertEquals(CameraErrorCode.CANCELLED, shotsSeen.get(0).errorCode());

            // 3. Launch shot B; backend returns CaptureHandle and holds without any callback.
            //    Barrier on the sole free worker guarantees B.captureHandle is stored before step 4.
            assertTrue(controller.captureNext());
            assertTrue(bHandleReturned.await(5, TimeUnit.SECONDS));
            workers.submit(() -> {}).get(5, TimeUnit.SECONDS);
            assertEquals(1, openedSlots.size());

            // 4. Release shot A so its late sink.begin() throws IOException("STALE_SESSION").
            releaseABegin.countDown();

            // Even with zero backend callback for B, B MUST be cancelled, slot closed, backend
            // released once, 2 total shot notifications emitted, and session ended once after shot 2.
            assertTrue(secondShotFailed.await(5, TimeUnit.SECONDS));
            assertTrue(sessionEnded.await(5, TimeUnit.SECONDS));

            // Drain worker pool cleanly before asserting settled state.
            workers.shutdown();
            assertTrue(workers.awaitTermination(5, TimeUnit.SECONDS));

            CameraSessionSummary afterCancel = controller.cancelSession();
            assertEquals(CameraSessionPhase.CANCELLED, afterCancel.phase());
            assertFalse(afterCancel.captureInProgress());
            assertEquals(0, afterCancel.committedCount());
            assertTrue(heldB.cancelled.get());
            assertTrue(snapshotAllowedDuringCancel.get());
            assertTrue(snapshotAllowedDuringRelease.get());
            assertEquals(1, backend.releaseCount);
            assertEquals(2, shotsSeen.size());
            assertFalse(shotsSeen.get(0).committed());
            assertFalse(shotsSeen.get(1).committed());
            assertEquals(CameraErrorCode.STALE_SESSION, shotsSeen.get(1).errorCode());
            assertEquals(1, endedSeen.size());
            assertFalse(endedSeen.get(0).captureInProgress());
            assertTrue(openedSlots.get(0).slotClosed);
            assertFalse(openedSlots.get(0).committed);

            int cancelIdx = eventOrder.indexOf("handleB:cancel");
            int releaseIdx = eventOrder.indexOf("backend:release");
            int secondShotIdx = eventOrder.indexOf("shot:2:STALE_SESSION");
            int endedIdx = eventOrder.indexOf("ended:CANCELLED");
            assertTrue(
                    "Expected handleB:cancel before backend:release, order=" + eventOrder,
                    cancelIdx >= 0 && releaseIdx > cancelIdx);
            assertTrue(
                    "Expected shot B failure and backend:release strictly before sessionEnded, order="
                            + eventOrder,
                    secondShotIdx >= 0 && endedIdx > secondShotIdx && endedIdx > releaseIdx);

            long cancelledPhaseCount =
                    phasesSeen.stream().filter(p -> p == CameraSessionPhase.CANCELLED).count();
            assertEquals(1L, cancelledPhaseCount);

            for (String threadName : sinkThreads) {
                assertEquals("n06-req01-worker", threadName);
            }

            // 5. Late backend success for B after fatal cleanup MUST NOT commit or re-notify.
            heldB.completeLate("late-bytes-for-shot-b".getBytes(StandardCharsets.UTF_8));
            heldB.callbackRef.get().onStreamWritten();
            assertFalse(openedSlots.get(0).committed);
            assertEquals(0, controller.snapshot().committedCount());
            assertEquals(2, shotsSeen.size());
            assertEquals(1, endedSeen.size());
            assertEquals(1, backend.releaseCount);
        } finally {
            workers.shutdownNow();
        }
    }

    @Test
    public void defersBackendReleaseAndSessionEndUntilInFlightTakePictureReturnsAndCancelsHandle()
            throws Exception {
        ExecutorService workers =
                Executors.newFixedThreadPool(
                        2,
                        r -> {
                            Thread t = new Thread(r, "n06-p11-worker");
                            t.setDaemon(true);
                            return t;
                        });
        try {
            CountDownLatch aEnteredBegin = new CountDownLatch(1);
            CountDownLatch releaseABegin = new CountDownLatch(1);
            CountDownLatch bEnteredTakePicture = new CountDownLatch(1);
            CountDownLatch releaseBTakePicture = new CountDownLatch(1);
            CountDownLatch firstShotFailed = new CountDownLatch(1);
            CountDownLatch secondShotFailed = new CountDownLatch(1);
            CountDownLatch sessionEnded = new CountDownLatch(1);

            AtomicBoolean firstBegin = new AtomicBoolean(true);
            List<RecordingSlot> openedSlots = new CopyOnWriteArrayList<>();
            IntakeSink gatingSink =
                    (position, displayName, mediaType) -> {
                        if (firstBegin.compareAndSet(true, false)) {
                            aEnteredBegin.countDown();
                            try {
                                if (!releaseABegin.await(5, TimeUnit.SECONDS)) {
                                    throw new AssertionError("Timed out releasing shot A");
                                }
                            } catch (InterruptedException e) {
                                Thread.currentThread().interrupt();
                                throw new IOException("INTERRUPTED");
                            }
                            throw new IOException("SESSION_EXPIRED");
                        }
                        RecordingSlot slot =
                                new RecordingSlot(
                                        position, displayName, mediaType, null, null, null, null, null, null);
                        openedSlots.add(slot);
                        return slot;
                    };

            List<String> order = new CopyOnWriteArrayList<>();
            FakeBackend backend =
                    new FakeBackend() {
                        @Override
                        public void release() {
                            order.add("backend:release");
                            super.release();
                        }
                    };
            backend.queue.add(
                    (target, callback) -> {
                        bEnteredTakePicture.countDown();
                        try {
                            if (!releaseBTakePicture.await(5, TimeUnit.SECONDS)) {
                                throw new AssertionError("Timed out releasing takePictureToStream");
                            }
                        } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                        }
                        return () -> order.add("handleB:cancel");
                    });

            CameraSessionListener listener =
                    new CameraSessionListener() {
                        int shotCount = 0;

                        @Override
                        public void onShotCompleted(
                                CameraShotResult result, CameraSessionSummary summary) {
                            shotCount++;
                            order.add("shot:" + shotCount + ":" + result.errorCode().name());
                            if (shotCount == 1) {
                                firstShotFailed.countDown();
                            } else if (shotCount == 2) {
                                secondShotFailed.countDown();
                            }
                        }

                        @Override
                        public void onSessionEnded(CameraSessionSummary summary) {
                            order.add("ended:" + summary.phase().name());
                            sessionEnded.countDown();
                        }
                    };

            CameraSessionController controller =
                    new CameraSessionController(
                            gatingSink,
                            backend,
                            CameraCaptureConfig.defaults(),
                            CameraPermissionState.GRANTED,
                            0,
                            workers,
                            DIRECT,
                            listener);
            controller.start();

            assertTrue(controller.captureNext());
            assertTrue(aEnteredBegin.await(5, TimeUnit.SECONDS));
            assertTrue(controller.cancelActiveCapture());
            assertTrue(firstShotFailed.await(5, TimeUnit.SECONDS));

            // Launch B and pause W2 INSIDE takePictureToStream before handle is returned.
            assertTrue(controller.captureNext());
            assertTrue(bEnteredTakePicture.await(5, TimeUnit.SECONDS));

            // Unblock A -> SESSION_EXPIRED settles B, but backend.release() and onSessionEnded MUST
            // wait until takePictureToStream returns and handle.cancel() completes.
            releaseABegin.countDown();
            assertTrue(secondShotFailed.await(5, TimeUnit.SECONDS));
            assertEquals(0, backend.releaseCount);
            assertEquals(1, sessionEnded.getCount());

            releaseBTakePicture.countDown();
            assertTrue(sessionEnded.await(5, TimeUnit.SECONDS));
            workers.shutdown();
            assertTrue(workers.awaitTermination(5, TimeUnit.SECONDS));

            assertEquals(1, backend.releaseCount);
            assertTrue(openedSlots.get(0).slotClosed);
            assertFalse(openedSlots.get(0).committed);

            int cancelIdx = order.indexOf("handleB:cancel");
            int releaseIdx = order.indexOf("backend:release");
            int endedIdx = order.indexOf("ended:CANCELLED");
            assertTrue(
                    "Expected handleB:cancel -> backend:release -> ended:CANCELLED, order=" + order,
                    cancelIdx >= 0 && releaseIdx > cancelIdx && endedIdx > releaseIdx);
        } finally {
            workers.shutdownNow();
        }
    }

    @Test
    public void rejectsHistoricalCommittedLocalFileIdReuseOnRetakeSequenceABAAndAcrossSlots() {
        RecordingSink sink = new RecordingSink();
        FakeBackend backend = new FakeBackend();
        RecordingListener listener = new RecordingListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        controller.start();

        String idA = "11111111-1111-4111-8111-111111111111";
        String idB = "22222222-2222-4222-8222-222222222222";
        String idC = "33333333-3333-4333-8333-333333333333";

        // 1. Initial capture at slot 0 commits receipt A.
        byte[] bytesA = "slot-0-first-shot-A".getBytes(StandardCharsets.UTF_8);
        sink.overrideNextLocalFileId = idA;
        backend.enqueueSuccess(bytesA);
        assertTrue(controller.captureNext());
        assertTrue(listener.lastShot().committed());
        assertEquals(idA, controller.snapshot().committedReceipts().get(0).localFileId());

        // 2. Retake at slot 0 commits receipt B (replaces A in slot 0).
        byte[] bytesB = "slot-0-retake-B".getBytes(StandardCharsets.UTF_8);
        sink.overrideNextLocalFileId = idB;
        backend.enqueueSuccess(bytesB);
        assertTrue(controller.retakeSlot(0));
        assertTrue(listener.lastShot().committed());
        IntakeSink.Receipt receiptB = controller.snapshot().committedReceipts().get(0);
        assertEquals(idB, receiptB.localFileId());
        assertEquals(sha256Hex(bytesB), receiptB.sha256());

        // 3. Second retake at slot 0 attempts to reuse historical ID A with valid bytes/sha/name/type:
        //    MUST be rejected and slot 0 MUST preserve receipt B.
        byte[] bytesA2 = "slot-0-retake-reused-A-valid-bytes".getBytes(StandardCharsets.UTF_8);
        sink.overrideNextLocalFileId = idA;
        backend.enqueueSuccess(bytesA2);
        assertTrue(controller.retakeSlot(0));
        CameraShotResult thirdShot = listener.lastShot();
        assertFalse(thirdShot.committed());
        assertTrue(thirdShot.retake());
        assertEquals(0, thirdShot.position());
        assertEquals(CameraErrorCode.SINK_RECEIPT_MISMATCH, thirdShot.errorCode());
        assertEquals(1, controller.snapshot().committedCount());
        assertEquals(receiptB, controller.snapshot().committedReceipts().get(0));
        assertEquals(2, controller.snapshot().slots().get(0).attemptCount());
        assertEquals(1, controller.snapshot().failedAttemptCount());

        // 4. New slot 1 ALSO rejects historical replaced ID A from slot 0.
        sink.overrideNextLocalFileId = idA;
        backend.enqueueSuccess("slot-1-reused-A".getBytes(StandardCharsets.UTF_8));
        assertTrue(controller.captureNext());
        assertFalse(listener.lastShot().committed());
        assertEquals(CameraErrorCode.SINK_RECEIPT_MISMATCH, listener.lastShot().errorCode());
        assertEquals(1, controller.snapshot().committedCount());
        assertEquals(receiptB, controller.snapshot().committedReceipts().get(0));

        // 5. Subsequent retake with fresh ID C succeeds cleanly at slot 0.
        byte[] bytesC = "slot-0-retake-fresh-C".getBytes(StandardCharsets.UTF_8);
        sink.overrideNextLocalFileId = idC;
        backend.enqueueSuccess(bytesC);
        assertTrue(controller.retakeSlot(0));
        assertTrue(listener.lastShot().committed());
        assertEquals(idC, controller.snapshot().committedReceipts().get(0).localFileId());
        assertEquals(sha256Hex(bytesC), controller.snapshot().committedReceipts().get(0).sha256());
        assertEquals(3, controller.snapshot().slots().get(0).attemptCount());
    }

    private static String sha256Hex(byte[] bytes) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
            StringBuilder sb = new StringBuilder(64);
            for (byte b : digest) {
                sb.append(Character.forDigit((b >>> 4) & 0xf, 16));
                sb.append(Character.forDigit(b & 0xf, 16));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError(e);
        }
    }

    private static final class RecordingListener implements CameraSessionListener {
        final List<CameraShotResult> shots = new CopyOnWriteArrayList<>();
        final List<Integer> rotations = new CopyOnWriteArrayList<>();
        final List<CameraSessionSummary> endedSummaries = new CopyOnWriteArrayList<>();
        final CountDownLatch firstShotLatch;
        final CountDownLatch shotLatch;
        final List<String> eventOrder;

        RecordingListener() {
            this(null, null, null);
        }

        RecordingListener(CountDownLatch firstShotLatch, CountDownLatch shotLatch) {
            this(firstShotLatch, shotLatch, null);
        }

        RecordingListener(
                CountDownLatch firstShotLatch, CountDownLatch shotLatch, List<String> eventOrder) {
            this.firstShotLatch = firstShotLatch;
            this.shotLatch = shotLatch;
            this.eventOrder = eventOrder;
        }

        @Override
        public void onShotCompleted(CameraShotResult result, CameraSessionSummary summary) {
            shots.add(result);
            if (eventOrder != null) {
                eventOrder.add(
                        result.committed()
                                ? "shot:COMMITTED"
                                : "shot:" + result.errorCode().name());
            }
            if (result.committed()) {
                if (firstShotLatch != null) {
                    firstShotLatch.countDown();
                }
                if (shotLatch != null) {
                    shotLatch.countDown();
                }
            }
        }

        @Override
        public void onRotationChanged(int rotationDegrees) {
            rotations.add(rotationDegrees);
        }

        @Override
        public void onSessionEnded(CameraSessionSummary summary) {
            endedSummaries.add(summary);
            if (eventOrder != null) {
                eventOrder.add("sessionEnded:" + summary.phase().name());
            }
        }

        CameraShotResult lastShot() {
            return shots.get(shots.size() - 1);
        }
    }

    private static final class RecordingSink implements IntakeSink {
        final List<RecordingSlot> slots = new CopyOnWriteArrayList<>();
        final List<String> threadLog;
        volatile IOException nextBeginError;
        volatile IOException nextWriteError;
        volatile String overrideNextReceiptSha;
        volatile String overrideNextLocalFileId;
        volatile String overrideNextReceiptName;
        volatile String overrideNextReceiptMediaType;

        RecordingSink() {
            this(null);
        }

        RecordingSink(List<String> threadLog) {
            this.threadLog = threadLog;
        }

        @Override
        public Slot begin(int position, String displayName, String mediaType) throws IOException {
            recordThread();
            IOException err = nextBeginError;
            if (err != null) {
                nextBeginError = null;
                throw err;
            }
            IOException writeErr = nextWriteError;
            nextWriteError = null;
            String shaOverride = overrideNextReceiptSha;
            overrideNextReceiptSha = null;
            String idOverride = overrideNextLocalFileId;
            overrideNextLocalFileId = null;
            String nameOverride = overrideNextReceiptName;
            overrideNextReceiptName = null;
            String typeOverride = overrideNextReceiptMediaType;
            overrideNextReceiptMediaType = null;

            RecordingSlot slot =
                    new RecordingSlot(
                            position,
                            displayName,
                            mediaType,
                            threadLog,
                            writeErr,
                            shaOverride,
                            idOverride,
                            nameOverride,
                            typeOverride);
            slots.add(slot);
            return slot;
        }

        private void recordThread() {
            if (threadLog != null) {
                threadLog.add(Thread.currentThread().getName());
            }
        }
    }

    private static final class RecordingSlot implements IntakeSink.Slot {
        final int position;
        final String displayName;
        final String mediaType;
        final List<String> threadLog;
        final IOException writeError;
        final String shaOverride;
        final String idOverride;
        final String nameOverride;
        final String typeOverride;
        final ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        volatile boolean outputClosed = false;
        volatile boolean outputClosedBeforeCommit = false;
        volatile boolean committed = false;
        volatile boolean slotClosed = false;

        RecordingSlot(
                int position,
                String displayName,
                String mediaType,
                List<String> threadLog,
                IOException writeError,
                String shaOverride,
                String idOverride,
                String nameOverride,
                String typeOverride) {
            this.position = position;
            this.displayName = displayName;
            this.mediaType = mediaType;
            this.threadLog = threadLog;
            this.writeError = writeError;
            this.shaOverride = shaOverride;
            this.idOverride = idOverride;
            this.nameOverride = nameOverride;
            this.typeOverride = typeOverride;
        }

        @Override
        public OutputStream openOutput() {
            recordThread();
            return new OutputStream() {
                @Override
                public void write(int b) throws IOException {
                    write(new byte[] {(byte) b}, 0, 1);
                }

                @Override
                public void write(byte[] b, int off, int len) throws IOException {
                    recordThread();
                    if (writeError != null) {
                        throw writeError;
                    }
                    buffer.write(b, off, len);
                }

                @Override
                public void close() {
                    recordThread();
                    outputClosed = true;
                }
            };
        }

        @Override
        public IntakeSink.Receipt commit() throws IOException {
            recordThread();
            if (!outputClosed) {
                throw new IOException("OUTPUT_NOT_CLOSED");
            }
            outputClosedBeforeCommit = true;
            committed = true;
            byte[] data = buffer.toByteArray();
            String id = idOverride != null ? idOverride : UUID.randomUUID().toString();
            String sha = shaOverride != null ? shaOverride : sha256Hex(data);
            String finalName = nameOverride != null ? nameOverride : displayName;
            String finalType = typeOverride != null ? typeOverride : mediaType;
            return new IntakeSink.Receipt(id, finalName, data.length, sha, finalType);
        }

        @Override
        public void close() {
            recordThread();
            slotClosed = true;
        }

        private void recordThread() {
            if (threadLog != null) {
                threadLog.add(Thread.currentThread().getName());
            }
        }
    }

    private interface BackendAction {
        CameraCaptureBackend.CaptureHandle run(
                OutputStream target, CameraCaptureBackend.CaptureCallback callback);
    }

    private static final class HeldCapture {
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final AtomicReference<OutputStream> targetRef = new AtomicReference<>();
        final AtomicReference<CameraCaptureBackend.CaptureCallback> callbackRef =
                new AtomicReference<>();

        void completeLate(byte[] bytes) {
            OutputStream target = targetRef.get();
            CameraCaptureBackend.CaptureCallback cb = callbackRef.get();
            if (target == null || cb == null) {
                return;
            }
            try {
                target.write(bytes);
                cb.onStreamWritten();
            } catch (IOException e) {
                cb.onCaptureError(CameraErrorCode.CAPTURE_FAILED);
            }
        }
    }

    private static class FakeBackend implements CameraCaptureBackend {
        final List<BackendAction> queue = Collections.synchronizedList(new ArrayList<BackendAction>());
        final List<Integer> rotationsApplied = new CopyOnWriteArrayList<>();
        volatile int pauseCount = 0;
        volatile int resumeCount = 0;
        volatile int releaseCount = 0;

        void enqueueSuccess(final byte[] payload) {
            enqueueSuccessWithHandle(payload, CaptureHandle.NOOP);
        }

        void enqueueSuccessWithHandle(final byte[] payload, final CaptureHandle handle) {
            queue.add(
                    new BackendAction() {
                        @Override
                        public CaptureHandle run(OutputStream target, CaptureCallback callback) {
                            try {
                                if (payload.length > 0) {
                                    target.write(payload);
                                }
                                callback.onStreamWritten();
                            } catch (IOException e) {
                                callback.onCaptureError(CameraErrorCode.CAPTURE_FAILED);
                            }
                            return handle;
                        }
                    });
        }

        void enqueueThrow(final RuntimeException error) {
            queue.add(
                    new BackendAction() {
                        @Override
                        public CaptureHandle run(OutputStream target, CaptureCallback callback) {
                            throw error;
                        }
                    });
        }

        void enqueuePartialThenError(final byte[] partial, final CameraErrorCode errorCode) {
            queue.add(
                    new BackendAction() {
                        @Override
                        public CaptureHandle run(OutputStream target, CaptureCallback callback) {
                            try {
                                target.write(partial);
                            } catch (IOException ignored) {
                                // Ignore write error and report backend error.
                            }
                            callback.onCaptureError(errorCode);
                            return CaptureHandle.NOOP;
                        }
                    });
        }

        void enqueueSwallowingWriteError(final byte[] payload, final CameraErrorCode genericCode) {
            queue.add(
                    new BackendAction() {
                        @Override
                        public CaptureHandle run(OutputStream target, CaptureCallback callback) {
                            try {
                                target.write(payload);
                                callback.onStreamWritten();
                            } catch (IOException swallowedByCameraX) {
                                callback.onCaptureError(genericCode);
                            }
                            return CaptureHandle.NOOP;
                        }
                    });
        }

        HeldCapture enqueueHeld() {
            final HeldCapture held = new HeldCapture();
            queue.add(
                    new BackendAction() {
                        @Override
                        public CaptureHandle run(OutputStream target, CaptureCallback callback) {
                            held.targetRef.set(target);
                            held.callbackRef.set(callback);
                            return new CaptureHandle() {
                                @Override
                                public void cancel() {
                                    held.cancelled.set(true);
                                }
                            };
                        }
                    });
            return held;
        }

        @Override
        public void setTargetRotationDegrees(int rotationDegrees) {
            rotationsApplied.add(rotationDegrees);
        }

        @Override
        public void pausePreview() {
            pauseCount++;
        }

        @Override
        public void resumePreview() {
            resumeCount++;
        }

        @Override
        public void release() {
            releaseCount++;
        }

        @Override
        public CaptureHandle takePictureToStream(
                OutputStream target, int rotationDegrees, CaptureCallback callback) {
            BackendAction action = queue.remove(0);
            return action.run(target, callback);
        }
    }
}
