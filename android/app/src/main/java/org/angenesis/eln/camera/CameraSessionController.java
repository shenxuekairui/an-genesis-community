package org.angenesis.eln.camera;

import org.angenesis.eln.intake.IntakeSink;

import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Pure-JVM continuous capture session state machine bridging a camera backend to {@link IntakeSink}.
 *
 * <p>Guarantees:
 * <ul>
 *   <li>All {@link IntakeSink} I/O ({@code begin}, {@code openOutput}, {@code close}, {@code commit},
 *       {@code slot.close}) runs strictly off the caller thread on {@code workerExecutor}.</li>
 *   <li>Every committed shot occupies an independent ordered slot with globally unique
 *       {@code localFileId}; retakes reuse the target slot position with a distinct
 *       {@code localFileId} while preserving the previous verified receipt if the retake fails.</li>
 *   <li>A shot is never reported committed before {@link IntakeSink.Slot#commit()} returns a
 *       non-null receipt whose byte length, SHA-256, display name, and media type match.</li>
 *   <li>Mid-capture cancellation, pause/backgrounding, write errors, or zero-byte captures close
 *       the stream and slot without calling {@code commit()}.</li>
 *   <li>Listener notifications are strictly serialized in state-transition order, and
 *       {@code onSessionEnded} never precedes an in-flight shot's {@code onShotCompleted}.</li>
 *   <li>Session-fatal errors ({@code SESSION_EXPIRED}, {@code STALE_SESSION}) immediately cancel
 *       and lock the session and release the backend without post-release backend calls.</li>
 * </ul>
 */
public final class CameraSessionController {
    private static final int SHA256_HEX_LENGTH = 64;
    private static final int MAX_LABEL_CODE_POINTS = 255;

    private final IntakeSink sink;
    private final CameraCaptureBackend backend;
    private final CameraCaptureConfig config;
    private final Executor workerExecutor;
    private final Executor callbackExecutor;
    private final CameraSessionListener listener;

    private final Object lock = new Object();
    private final Object backendLock = new Object();
    private final Object dispatchLock = new Object();
    private final Deque<Runnable> pendingCallbacks = new ArrayDeque<>();
    private final TreeMap<Integer, CameraSlotState> committedSlots = new TreeMap<>();
    private final Set<String> seenCommittedLocalFileIds = new HashSet<>();

    private boolean started = false;
    private boolean paused = false;
    private CameraSessionPhase terminalPhase = null;
    private CameraErrorCode terminalFatalError = null;
    private CameraSessionPhase lastEmittedPhase = CameraSessionPhase.IDLE;
    private CameraPermissionState permissionState;
    private int targetRotationDegrees;
    private int nextSlotPosition = 0;
    private long nextShotId = 1L;
    private int failedAttemptCount = 0;
    private ActiveShot activeShot = null;
    private volatile boolean backendReleased = false;
    private boolean pendingBackendRelease = false;
    private int activeTakePictureCalls = 0;
    private boolean backendReleaseCompleted = false;
    private boolean sessionEndedNotified = false;
    private boolean callbackDraining = false;

    public CameraSessionController(
            IntakeSink sink,
            CameraCaptureBackend backend,
            CameraCaptureConfig config,
            CameraPermissionState initialPermissionState,
            int initialRotationDegrees,
            Executor workerExecutor,
            Executor callbackExecutor,
            CameraSessionListener listener) {
        this.sink = Objects.requireNonNull(sink, "sink");
        this.backend = Objects.requireNonNull(backend, "backend");
        this.config = Objects.requireNonNull(config, "config");
        this.permissionState = Objects.requireNonNull(initialPermissionState, "initialPermissionState");
        if (!CameraErrorMapper.isValidRotationDegrees(initialRotationDegrees)) {
            throw new IllegalArgumentException("INVALID_ROTATION");
        }
        this.targetRotationDegrees = initialRotationDegrees;
        this.workerExecutor = Objects.requireNonNull(workerExecutor, "workerExecutor");
        this.callbackExecutor = Objects.requireNonNull(callbackExecutor, "callbackExecutor");
        this.listener = listener != null ? listener : CameraSessionListener.noop();
    }

    public CameraSessionSummary start() {
        boolean shouldResumePreview = false;
        int rotationToApply = 0;
        CameraSessionSummary summary;

        synchronized (lock) {
            if (!started && terminalPhase == null) {
                started = true;
                CameraSessionPhase nextPhase = computePhaseLocked();
                if (nextPhase == CameraSessionPhase.READY) {
                    shouldResumePreview = true;
                    rotationToApply = targetRotationDegrees;
                }
                enqueuePhaseChangedLocked(nextPhase, true);
            }
            summary = buildSummaryLocked();
        }

        if (shouldResumePreview) {
            safeSetBackendRotation(rotationToApply);
            safeResumeBackendPreview();
        }
        drainCallbacks();
        return summary;
    }

    public CameraSessionSummary onPermissionStateChanged(CameraPermissionState nextPermissionState) {
        Objects.requireNonNull(nextPermissionState, "nextPermissionState");

        ActiveShot shotToCancel = null;
        boolean shouldPausePreview = false;
        boolean shouldResumePreview = false;
        int rotationToApply = 0;
        CameraSessionSummary summary;

        synchronized (lock) {
            if (isTerminalLocked()) {
                return buildSummaryLocked();
            }

            CameraSessionPhase previousPhase = computePhaseLocked();
            boolean permChanged = permissionState != nextPermissionState;
            permissionState = nextPermissionState;

            if (nextPermissionState != CameraPermissionState.GRANTED) {
                if (activeShot != null) {
                    shotToCancel = activeShot;
                    shotToCancel.cancelFlag.set(true);
                }
                if (started && !paused && previousPhase != CameraSessionPhase.PERMISSION_BLOCKED) {
                    shouldPausePreview = true;
                }
            } else if (started && !paused && previousPhase == CameraSessionPhase.PERMISSION_BLOCKED) {
                shouldResumePreview = true;
                rotationToApply = targetRotationDegrees;
            }

            CameraSessionPhase nextPhase = computePhaseLocked();
            if (permChanged || nextPhase != previousPhase) {
                enqueuePhaseChangedLocked(nextPhase, true);
            }
            summary = buildSummaryLocked();
        }

        if (shotToCancel != null) {
            cancelShotAndFail(shotToCancel, permissionErrorFor(nextPermissionState));
        }
        if (shouldPausePreview) {
            safePauseBackendPreview();
        }
        if (shouldResumePreview) {
            safeSetBackendRotation(rotationToApply);
            safeResumeBackendPreview();
        }
        drainCallbacks();
        return summary;
    }

    public boolean updateTargetRotationDegrees(final int rotationDegrees) {
        if (!CameraErrorMapper.isValidRotationDegrees(rotationDegrees)) {
            return false;
        }
        boolean changed;
        boolean applyToBackend;
        synchronized (lock) {
            if (isTerminalLocked()) {
                return false;
            }
            changed = targetRotationDegrees != rotationDegrees;
            targetRotationDegrees = rotationDegrees;
            applyToBackend = started && !paused && permissionState == CameraPermissionState.GRANTED;
            if (changed) {
                enqueueCallbackLocked(() -> listener.onRotationChanged(rotationDegrees));
            }
        }
        if (applyToBackend) {
            safeSetBackendRotation(rotationDegrees);
        }
        drainCallbacks();
        return true;
    }

    /**
     * Triggers capture of the next ordered slot. Returns {@code true} if capture was accepted and
     * dispatched to the worker thread, or {@code false} if rejected synchronously (in which case a
     * failed {@link CameraShotResult} is still delivered to the listener).
     */
    public boolean captureNext() {
        return launchCapture(false, -1);
    }

    /**
     * Triggers retake of an existing committed slot at {@code position}. Preserves the previous
     * verified receipt if the retake fails or is cancelled.
     */
    public boolean retakeSlot(int position) {
        return launchCapture(true, position);
    }

    private boolean launchCapture(boolean retake, int requestedPosition) {
        ActiveShot launched = null;

        synchronized (lock) {
            long shotId = nextShotId++;
            int rotation = targetRotationDegrees;
            CameraSessionPhase currentPhase = computePhaseLocked();

            if (isTerminalLocked()) {
                enqueueImmediateFailureLocked(
                        shotId,
                        retake ? requestedPosition : nextSlotPosition,
                        retake,
                        CameraErrorCode.SESSION_CLOSED,
                        rotation);
            } else if (!started || paused) {
                enqueueImmediateFailureLocked(
                        shotId,
                        retake ? requestedPosition : nextSlotPosition,
                        retake,
                        CameraErrorCode.SESSION_PAUSED,
                        rotation);
            } else if (permissionState != CameraPermissionState.GRANTED) {
                enqueueImmediateFailureLocked(
                        shotId,
                        retake ? requestedPosition : nextSlotPosition,
                        retake,
                        permissionErrorFor(permissionState),
                        rotation);
            } else if (currentPhase == CameraSessionPhase.CAPTURING || activeShot != null) {
                enqueueImmediateFailureLocked(
                        shotId,
                        retake ? requestedPosition : nextSlotPosition,
                        retake,
                        CameraErrorCode.CAPTURE_IN_PROGRESS,
                        rotation);
            } else if (retake) {
                CameraSlotState existing = committedSlots.get(requestedPosition);
                if (existing == null) {
                    enqueueImmediateFailureLocked(
                            shotId,
                            requestedPosition,
                            true,
                            CameraErrorCode.SLOT_NOT_FOUND,
                            rotation);
                } else {
                    int attempt = existing.attemptCount() + 1;
                    String displayName = config.formatDisplayName(requestedPosition, attempt);
                    launched =
                            new ActiveShot(
                                    shotId,
                                    requestedPosition,
                                    true,
                                    attempt,
                                    displayName,
                                    rotation,
                                    existing.receipt().localFileId());
                    activeShot = launched;
                    enqueuePhaseChangedLocked(computePhaseLocked(), false);
                }
            } else {
                if (nextSlotPosition >= config.maxShots()) {
                    enqueueImmediateFailureLocked(
                            shotId,
                            nextSlotPosition,
                            false,
                            CameraErrorCode.MAX_SHOTS_EXCEEDED,
                            rotation);
                } else {
                    int position = nextSlotPosition;
                    String displayName = config.formatDisplayName(position, 1);
                    launched =
                            new ActiveShot(
                                    shotId,
                                    position,
                                    false,
                                    1,
                                    displayName,
                                    rotation,
                                    null);
                    activeShot = launched;
                    enqueuePhaseChangedLocked(computePhaseLocked(), false);
                }
            }
        }

        drainCallbacks();
        if (launched == null) {
            return false;
        }

        final ActiveShot shot = launched;
        try {
            workerExecutor.execute(() -> beginShotOnWorker(shot));
        } catch (RuntimeException rejected) {
            finalizeShotFailure(
                    shot,
                    CameraErrorMapper.classifyThrowable(rejected, CameraErrorCode.CAPTURE_FAILED),
                    null,
                    null);
            return false;
        }
        return true;
    }

    public boolean cancelActiveCapture() {
        ActiveShot shotToCancel;
        synchronized (lock) {
            if (activeShot == null) {
                return false;
            }
            shotToCancel = activeShot;
        }
        synchronized (shotToCancel.ioLock) {
            if (shotToCancel.lifecycle == ShotLifecycle.COMMITTING
                    || shotToCancel.lifecycle == ShotLifecycle.DONE) {
                return false;
            }
            shotToCancel.cancelFlag.set(true);
        }
        cancelShotAndFail(shotToCancel, CameraErrorCode.CANCELLED);
        return true;
    }

    public CameraSessionSummary onPause() {
        ActiveShot shotToCancel = null;
        boolean shouldPausePreview = false;
        CameraSessionSummary summary;

        synchronized (lock) {
            if (isTerminalLocked()) {
                return buildSummaryLocked();
            }
            if (activeShot != null) {
                shotToCancel = activeShot;
                shotToCancel.cancelFlag.set(true);
            }
            if (started && !paused) {
                boolean wasPreviewActive = permissionState == CameraPermissionState.GRANTED;
                paused = true;
                shouldPausePreview = wasPreviewActive;
                enqueuePhaseChangedLocked(computePhaseLocked(), false);
            }
            summary = buildSummaryLocked();
        }

        if (shotToCancel != null) {
            cancelShotAndFail(shotToCancel, CameraErrorCode.SESSION_PAUSED);
        }
        if (shouldPausePreview) {
            safePauseBackendPreview();
        }
        drainCallbacks();
        return summary;
    }

    public CameraSessionSummary onResume() {
        boolean shouldResumePreview = false;
        int rotationToApply = 0;
        CameraSessionSummary summary;

        synchronized (lock) {
            if (isTerminalLocked()) {
                return buildSummaryLocked();
            }
            if (started && paused) {
                paused = false;
                CameraSessionPhase nextPhase = computePhaseLocked();
                if (nextPhase == CameraSessionPhase.READY
                        || nextPhase == CameraSessionPhase.CAPTURING) {
                    shouldResumePreview = true;
                    rotationToApply = targetRotationDegrees;
                }
                enqueuePhaseChangedLocked(nextPhase, false);
            }
            summary = buildSummaryLocked();
        }

        if (shouldResumePreview) {
            safeSetBackendRotation(rotationToApply);
            safeResumeBackendPreview();
        }
        drainCallbacks();
        return summary;
    }

    public CameraSessionSummary finish() {
        return endSession(CameraSessionPhase.FINISHED);
    }

    public CameraSessionSummary cancelSession() {
        return endSession(CameraSessionPhase.CANCELLED);
    }

    public CameraSessionSummary snapshot() {
        synchronized (lock) {
            return buildSummaryLocked();
        }
    }

    private CameraSessionSummary endSession(CameraSessionPhase targetTerminalPhase) {
        ActiveShot shotToCancel = null;
        boolean releaseImmediately = false;
        CameraSessionSummary summary;

        synchronized (lock) {
            if (isTerminalLocked()) {
                return buildSummaryLocked();
            }
            terminalPhase = targetTerminalPhase;
            if (activeShot != null) {
                shotToCancel = activeShot;
                shotToCancel.cancelFlag.set(true);
            } else {
                releaseImmediately = true;
            }
            enqueuePhaseChangedLocked(targetTerminalPhase, true);
            summary = buildSummaryLocked();
        }

        if (shotToCancel != null) {
            cancelShotAndFail(shotToCancel, CameraErrorCode.CANCELLED);
            summary = snapshot();
        } else if (releaseImmediately) {
            releaseBackendAndEmitSessionEnded();
            summary = snapshot();
        }
        drainCallbacks();
        return summary;
    }

    private void beginShotOnWorker(ActiveShot shot) {
        if (shot.cancelFlag.get() || isShotAbortedByState(shot)) {
            finalizeShotFailure(shot, abortErrorCodeForState(shot), null, null);
            return;
        }

        IntakeSink.Slot slot = null;
        CameraSinkOutputStream sinkStream = null;

        // Phase 1: open IntakeSink slot and output stream (exceptions classify as SINK_WRITE_FAILED).
        try {
            slot = sink.begin(shot.position, shot.displayName, config.mediaType());
            if (slot == null) {
                finalizeShotFailure(shot, CameraErrorCode.SINK_WRITE_FAILED, null, null);
                return;
            }

            boolean abortedAfterBegin = false;
            synchronized (shot.ioLock) {
                if (shot.lifecycle == ShotLifecycle.DONE || shot.cancelFlag.get()) {
                    abortedAfterBegin = true;
                } else {
                    shot.slot = slot;
                }
            }
            if (abortedAfterBegin || isShotAbortedByState(shot)) {
                finalizeShotFailure(shot, abortErrorCodeForState(shot), slot, null);
                return;
            }

            OutputStream rawOut = slot.openOutput();
            if (rawOut == null) {
                finalizeShotFailure(shot, CameraErrorCode.SINK_WRITE_FAILED, slot, null);
                return;
            }
            sinkStream = new CameraSinkOutputStream(rawOut, config.maxFileBytes(), shot.cancelFlag);

            boolean abortedAfterOpen = false;
            synchronized (shot.ioLock) {
                if (shot.lifecycle == ShotLifecycle.DONE || shot.cancelFlag.get()) {
                    abortedAfterOpen = true;
                } else {
                    shot.sinkStream = sinkStream;
                }
            }
            if (abortedAfterOpen || isShotAbortedByState(shot)) {
                finalizeShotFailure(shot, abortErrorCodeForState(shot), slot, sinkStream);
                return;
            }
        } catch (IOException | RuntimeException error) {
            CameraErrorCode code =
                    CameraErrorMapper.classifyThrowable(error, CameraErrorCode.SINK_WRITE_FAILED);
            finalizeShotFailure(shot, code, slot, sinkStream);
            return;
        }

        // Phase 2: hand stream to camera backend (exceptions classify as CAPTURE_FAILED unless sink failed).
        final IntakeSink.Slot boundSlot = slot;
        final CameraSinkOutputStream boundStream = sinkStream;
        boolean enteredTakePicture = false;
        synchronized (backendLock) {
            if (!backendReleased && !pendingBackendRelease && !shot.cancelFlag.get()) {
                activeTakePictureCalls++;
                enteredTakePicture = true;
            }
        }
        if (!enteredTakePicture || isShotAbortedByState(shot)) {
            if (enteredTakePicture) {
                finishTakePictureCall();
            }
            finalizeShotFailure(shot, abortErrorCodeForState(shot), boundSlot, boundStream);
            return;
        }
        try {
            CameraCaptureBackend.CaptureHandle handle =
                    backend.takePictureToStream(
                            boundStream,
                            shot.rotationDegrees,
                            new CameraCaptureBackend.CaptureCallback() {
                                @Override
                                public void onStreamWritten() {
                                    scheduleCommitOnWorker(shot, boundSlot, boundStream);
                                }

                                @Override
                                public void onCaptureError(CameraErrorCode errorCode) {
                                    CameraErrorCode fallbackCode =
                                            errorCode != null
                                                    ? errorCode
                                                    : CameraErrorCode.CAPTURE_FAILED;
                                    scheduleFailureOnWorker(
                                            shot, fallbackCode, boundSlot, boundStream);
                                }
                            });

            boolean cancelHandleNow = false;
            synchronized (shot.ioLock) {
                if (shot.lifecycle == ShotLifecycle.WRITING) {
                    if (shot.cancelFlag.get()) {
                        cancelHandleNow = true;
                    } else {
                        shot.captureHandle =
                                handle != null ? handle : CameraCaptureBackend.CaptureHandle.NOOP;
                    }
                } else if (shot.cancelFlag.get() && !shot.committed) {
                    cancelHandleNow = true;
                }
            }
            if (cancelHandleNow && handle != null) {
                safeCancelCaptureHandle(handle);
            }
        } catch (RuntimeException error) {
            Throwable underlying =
                    boundStream.firstFailure() != null ? boundStream.firstFailure() : error;
            CameraErrorCode code =
                    underlying instanceof CameraCaptureCancelledIOException
                            ? abortErrorCodeForState(shot)
                            : CameraErrorMapper.classifyThrowable(
                                    underlying, CameraErrorCode.CAPTURE_FAILED);
            finalizeShotFailure(shot, code, boundSlot, boundStream);
        } finally {
            finishTakePictureCall();
        }
    }

    private void scheduleCommitOnWorker(
            ActiveShot shot, IntakeSink.Slot slot, CameraSinkOutputStream sinkStream) {
        synchronized (shot.ioLock) {
            if (shot.lifecycle != ShotLifecycle.WRITING) {
                return;
            }
        }
        try {
            workerExecutor.execute(() -> commitShotOnWorker(shot, slot, sinkStream));
        } catch (RuntimeException rejected) {
            dispatchCleanupOffCallerThread(
                    () ->
                            finalizeShotFailure(
                                    shot,
                                    CameraErrorMapper.classifyThrowable(
                                            rejected, CameraErrorCode.SINK_WRITE_FAILED),
                                    slot,
                                    sinkStream));
        }
    }

    private void scheduleFailureOnWorker(
            ActiveShot shot,
            CameraErrorCode backendCode,
            IntakeSink.Slot slot,
            CameraSinkOutputStream sinkStream) {
        synchronized (shot.ioLock) {
            if (shot.lifecycle != ShotLifecycle.WRITING) {
                return;
            }
        }
        try {
            workerExecutor.execute(
                    () -> {
                        CameraErrorCode effectiveCode =
                                resolveErrorCode(shot, backendCode, sinkStream);
                        finalizeShotFailure(shot, effectiveCode, slot, sinkStream);
                    });
        } catch (RuntimeException rejected) {
            dispatchCleanupOffCallerThread(
                    () -> {
                        CameraErrorCode effectiveCode =
                                resolveErrorCode(shot, backendCode, sinkStream);
                        finalizeShotFailure(shot, effectiveCode, slot, sinkStream);
                    });
        }
    }

    private void commitShotOnWorker(
            ActiveShot shot, IntakeSink.Slot slot, CameraSinkOutputStream sinkStream) {
        // Atomically claim ownership from WRITING -> CLOSING_BEFORE_COMMIT so duplicate
        // backend callbacks can never touch or close the slot concurrently.
        synchronized (shot.ioLock) {
            if (shot.lifecycle != ShotLifecycle.WRITING) {
                return;
            }
            shot.lifecycle = ShotLifecycle.CLOSING_FOR_COMMIT;
            shot.captureHandle = null;
        }

        try {
            // Check stream failure / cancellation / session abort BEFORE closing or committing.
            Throwable streamError = sinkStream.firstFailure();
            if (streamError != null) {
                CameraErrorCode code =
                        streamError instanceof CameraCaptureCancelledIOException
                                ? abortErrorCodeForState(shot)
                                : CameraErrorMapper.classifyThrowable(
                                        streamError, CameraErrorCode.SINK_WRITE_FAILED);
                finishFailedAfterClaim(shot, code, sinkStream, slot);
                return;
            }
            if (shot.cancelFlag.get() || isShotAbortedByState(shot)) {
                finishFailedAfterClaim(shot, abortErrorCodeForState(shot), sinkStream, slot);
                return;
            }
            if (sinkStream.bytesWritten() <= 0L) {
                finishFailedAfterClaim(shot, CameraErrorCode.EMPTY_CAPTURE, sinkStream, slot);
                return;
            }

            // IntakeSink contract: caller MUST close OutputStream BEFORE calling slot.commit().
            sinkStream.close();

            Throwable closeError = sinkStream.firstFailure();
            if (closeError != null) {
                CameraErrorCode code =
                        closeError instanceof CameraCaptureCancelledIOException
                                ? abortErrorCodeForState(shot)
                                : CameraErrorMapper.classifyThrowable(
                                        closeError, CameraErrorCode.SINK_WRITE_FAILED);
                finishFailedAfterClaim(shot, code, sinkStream, slot);
                return;
            }

            // Last point of no return before slot.commit(): check cancel & session state atomically.
            boolean abortedBeforeCommit;
            synchronized (shot.ioLock) {
                abortedBeforeCommit = shot.cancelFlag.get() || isShotAbortedByState(shot);
                if (!abortedBeforeCommit) {
                    shot.lifecycle = ShotLifecycle.COMMITTING;
                }
            }
            if (abortedBeforeCommit) {
                finishFailedAfterClaim(shot, abortErrorCodeForState(shot), sinkStream, slot);
                return;
            }

            String expectedSha256 = sinkStream.sha256Hex();
            long expectedBytes = sinkStream.bytesWritten();
            if (expectedSha256 == null || expectedBytes <= 0L) {
                finishFailedAfterClaim(shot, CameraErrorCode.SINK_WRITE_FAILED, sinkStream, slot);
                return;
            }

            IntakeSink.Receipt receipt = slot.commit();
            if (!isReceiptBaseValid(
                    receipt,
                    expectedBytes,
                    expectedSha256,
                    shot.displayName,
                    config.mediaType(),
                    shot.previousLocalFileId)) {
                finishFailedAfterClaim(
                        shot, CameraErrorCode.SINK_RECEIPT_MISMATCH, sinkStream, slot);
                return;
            }

            // Close slot cleanly before announcing success.
            closeSlotQuietly(slot);
            synchronized (shot.ioLock) {
                shot.committed = true;
            }
            clearShotResources(shot);

            boolean overPromptThreshold = receipt.bytes() > config.promptThresholdBytes();
            CameraSlotState committedSlot =
                    new CameraSlotState(
                            shot.position,
                            shot.displayName,
                            shot.attemptNumber,
                            receipt,
                            overPromptThreshold,
                            shot.rotationDegrees);

            boolean duplicateGlobalId = false;
            boolean shouldReleaseBackend = false;

            synchronized (lock) {
                duplicateGlobalId = seenCommittedLocalFileIds.contains(receipt.localFileId());
                if (duplicateGlobalId) {
                    failedAttemptCount++;
                    if (activeShot == shot) {
                        activeShot = null;
                    }
                    CameraSessionPhase nextPhase = computePhaseLocked();
                    enqueuePhaseChangedLocked(nextPhase, false);
                    CameraSessionSummary summary = buildSummaryLocked();
                    CameraShotResult mismatch =
                            CameraShotResult.failed(
                                    shot.shotId,
                                    shot.position,
                                    shot.retake,
                                    CameraErrorCode.SINK_RECEIPT_MISMATCH,
                                    CameraErrorMapper.messageFor(
                                            CameraErrorCode.SINK_RECEIPT_MISMATCH),
                                    shot.rotationDegrees);
                    enqueueCallbackLocked(() -> listener.onShotCompleted(mismatch, summary));
                    shouldReleaseBackend = isReadyForTerminalReleaseLocked();
                } else {
                    seenCommittedLocalFileIds.add(receipt.localFileId());
                    committedSlots.put(shot.position, committedSlot);
                    if (!shot.retake && shot.position >= nextSlotPosition) {
                        nextSlotPosition = shot.position + 1;
                    }
                    if (activeShot == shot) {
                        activeShot = null;
                    }
                    CameraSessionPhase nextPhase = computePhaseLocked();
                    enqueuePhaseChangedLocked(nextPhase, false);
                    CameraSessionSummary summary = buildSummaryLocked();
                    CameraShotResult committedResult =
                            CameraShotResult.committed(
                                    shot.shotId,
                                    shot.position,
                                    shot.retake,
                                    receipt,
                                    overPromptThreshold,
                                    shot.rotationDegrees);
                    enqueueCallbackLocked(() -> listener.onShotCompleted(committedResult, summary));
                    shouldReleaseBackend = isReadyForTerminalReleaseLocked();
                }
            }

            if (shouldReleaseBackend) {
                releaseBackendAndEmitSessionEnded();
            }
            drainCallbacks();
        } catch (IOException | RuntimeException error) {
            Throwable underlying =
                    sinkStream.firstFailure() != null ? sinkStream.firstFailure() : error;
            CameraErrorCode code =
                    underlying instanceof CameraCaptureCancelledIOException
                            ? abortErrorCodeForState(shot)
                            : CameraErrorMapper.classifyThrowable(
                                    underlying, CameraErrorCode.SINK_WRITE_FAILED);
            finishFailedAfterClaim(shot, code, sinkStream, slot);
        }
    }

    private void finishFailedAfterClaim(
            ActiveShot shot,
            CameraErrorCode code,
            CameraSinkOutputStream sinkStream,
            IntakeSink.Slot slot) {
        closeQuietly(sinkStream, slot);
        clearShotResources(shot);
        deliverShotFailureAfterSettle(shot, code);
    }

    private void cancelShotAndFail(ActiveShot shot, CameraErrorCode code) {
        CameraCaptureBackend.CaptureHandle handle;
        boolean shouldScheduleFailure;
        synchronized (shot.ioLock) {
            shot.cancelFlag.set(true);
            handle = shot.captureHandle;
            shot.captureHandle = null;
            shouldScheduleFailure = shot.lifecycle == ShotLifecycle.WRITING;
        }
        if (handle != null) {
            safeCancelCaptureHandle(handle);
        }
        if (shouldScheduleFailure) {
            Runnable cleanupTask = () -> finalizeShotFailure(shot, code, null, null);
            try {
                workerExecutor.execute(cleanupTask);
            } catch (RuntimeException rejected) {
                dispatchCleanupOffCallerThread(cleanupTask);
            }
        }
    }

    private void finalizeShotFailure(
            ActiveShot shot,
            CameraErrorCode code,
            IntakeSink.Slot fallbackSlot,
            CameraSinkOutputStream fallbackStream) {
        IntakeSink.Slot slotToClose = null;
        CameraSinkOutputStream streamToClose = null;
        boolean wonSettlement = false;

        synchronized (shot.ioLock) {
            if (shot.lifecycle == ShotLifecycle.WRITING) {
                shot.lifecycle = ShotLifecycle.DONE;
                wonSettlement = true;
                slotToClose = shot.slot != null ? shot.slot : fallbackSlot;
                streamToClose = shot.sinkStream != null ? shot.sinkStream : fallbackStream;
                shot.slot = null;
                shot.sinkStream = null;
                shot.captureHandle = null;
            } else {
                // Another thread already won settlement; still close any unclaimed fallback resources
                // so a concurrent cancel during begin()/openOutput() can never leak an IntakeSink.Slot.
                if (fallbackStream != null && fallbackStream != shot.sinkStream) {
                    streamToClose = fallbackStream;
                }
                if (fallbackSlot != null && fallbackSlot != shot.slot) {
                    slotToClose = fallbackSlot;
                }
            }
        }

        CameraErrorCode effectiveCode = resolveErrorCode(shot, code, streamToClose);
        closeQuietly(streamToClose, slotToClose);

        if (wonSettlement) {
            deliverShotFailureAfterSettle(shot, effectiveCode);
        } else if (CameraErrorMapper.isSessionFatal(effectiveCode)) {
            lockSessionOnFatalError(effectiveCode);
        }
    }

    private void lockSessionOnFatalError(CameraErrorCode fatalCode) {
        CameraErrorCode safeFatalCode =
                fatalCode != null ? fatalCode : CameraErrorCode.CANCELLED;
        ActiveShot shotToCancel = null;
        boolean shouldRelease = false;
        synchronized (lock) {
            if (!isTerminalLocked()) {
                terminalPhase = CameraSessionPhase.CANCELLED;
                terminalFatalError = safeFatalCode;
                enqueuePhaseChangedLocked(CameraSessionPhase.CANCELLED, true);
                if (activeShot == null) {
                    shouldRelease = isReadyForTerminalReleaseLocked();
                } else {
                    shotToCancel = activeShot;
                    shotToCancel.cancelFlag.set(true);
                }
            }
        }
        if (shotToCancel != null) {
            // Already executing off the caller thread (on workerExecutor or cleanup thread).
            // Cancel handle outside all locks and settle the active shot inline so its slot closes,
            // its failure & single session end notify in order, and backend releases once without
            // waiting for any backend callback.
            cancelShotAndFailOnWorker(shotToCancel, safeFatalCode);
        } else if (shouldRelease) {
            releaseBackendAndEmitSessionEnded();
        }
        drainCallbacks();
    }

    private void cancelShotAndFailOnWorker(ActiveShot shot, CameraErrorCode code) {
        CameraCaptureBackend.CaptureHandle handle;
        boolean shouldSettleNow;
        synchronized (shot.ioLock) {
            shot.cancelFlag.set(true);
            handle = shot.captureHandle;
            shot.captureHandle = null;
            shouldSettleNow = shot.lifecycle == ShotLifecycle.WRITING;
        }
        if (handle != null) {
            safeCancelCaptureHandle(handle);
        }
        if (shouldSettleNow) {
            finalizeShotFailure(shot, code, null, null);
        }
    }

    private void deliverShotFailureAfterSettle(ActiveShot shot, CameraErrorCode code) {
        CameraErrorCode safeCode = code != null ? code : CameraErrorCode.CAPTURE_FAILED;
        boolean sessionFatal = CameraErrorMapper.isSessionFatal(safeCode);
        boolean shouldReleaseBackend = false;

        synchronized (lock) {
            failedAttemptCount++;
            if (activeShot == shot) {
                activeShot = null;
            }
            boolean newlyTerminated = sessionFatal && !isTerminalLocked();
            if (newlyTerminated) {
                terminalPhase = CameraSessionPhase.CANCELLED;
                terminalFatalError = safeCode;
            }
            CameraSessionPhase nextPhase = computePhaseLocked();
            enqueuePhaseChangedLocked(nextPhase, newlyTerminated);
            CameraSessionSummary summary = buildSummaryLocked();
            CameraShotResult result =
                    CameraShotResult.failed(
                            shot.shotId,
                            shot.position,
                            shot.retake,
                            safeCode,
                            CameraErrorMapper.messageFor(safeCode),
                            shot.rotationDegrees);
            enqueueCallbackLocked(() -> listener.onShotCompleted(result, summary));
            shouldReleaseBackend = isReadyForTerminalReleaseLocked();
        }

        if (shouldReleaseBackend) {
            releaseBackendAndEmitSessionEnded();
        }
        drainCallbacks();
    }

    private boolean isReadyForTerminalReleaseLocked() {
        return isTerminalLocked() && activeShot == null && !sessionEndedNotified;
    }

    private void releaseBackendAndEmitSessionEnded() {
        if (safeReleaseBackendOnce()) {
            onBackendReleaseCompleted();
        } else {
            emitSessionEndedOnceIfReady();
        }
    }

    private void onBackendReleaseCompleted() {
        boolean enqueued = false;
        synchronized (lock) {
            backendReleaseCompleted = true;
            if (isTerminalLocked() && activeShot == null && !sessionEndedNotified) {
                sessionEndedNotified = true;
                final CameraSessionSummary endedSummary = buildSummaryLocked();
                enqueueCallbackLocked(() -> listener.onSessionEnded(endedSummary));
                enqueued = true;
            }
        }
        if (enqueued) {
            drainCallbacks();
        }
    }

    private void emitSessionEndedOnceIfReady() {
        boolean enqueued = false;
        synchronized (lock) {
            if (isTerminalLocked()
                    && activeShot == null
                    && backendReleaseCompleted
                    && !sessionEndedNotified) {
                sessionEndedNotified = true;
                final CameraSessionSummary endedSummary = buildSummaryLocked();
                enqueueCallbackLocked(() -> listener.onSessionEnded(endedSummary));
                enqueued = true;
            }
        }
        if (enqueued) {
            drainCallbacks();
        }
    }

    private void enqueueImmediateFailureLocked(
            long shotId,
            int position,
            boolean retake,
            CameraErrorCode code,
            int rotation) {
        failedAttemptCount++;
        final CameraShotResult failure =
                CameraShotResult.failed(
                        shotId,
                        position,
                        retake,
                        code,
                        CameraErrorMapper.messageFor(code),
                        rotation);
        final CameraSessionSummary summary = buildSummaryLocked();
        enqueueCallbackLocked(() -> listener.onShotCompleted(failure, summary));
    }

    private void enqueuePhaseChangedLocked(CameraSessionPhase nextPhase, boolean forceEmit) {
        if (!forceEmit && nextPhase == lastEmittedPhase) {
            return;
        }
        lastEmittedPhase = nextPhase;
        final CameraPermissionState perm = permissionState;
        final CameraFallbackAction fallback = CameraPermissionPolicy.fallbackFor(perm);
        enqueueCallbackLocked(() -> listener.onPhaseChanged(nextPhase, perm, fallback));
    }

    private void enqueueCallbackLocked(Runnable task) {
        synchronized (dispatchLock) {
            pendingCallbacks.addLast(task);
        }
    }

    private void drainCallbacks() {
        while (true) {
            final Runnable next;
            synchronized (dispatchLock) {
                if (callbackDraining) {
                    return;
                }
                next = pendingCallbacks.pollFirst();
                if (next == null) {
                    return;
                }
                callbackDraining = true;
            }
            try {
                callbackExecutor.execute(
                        () -> {
                            try {
                                next.run();
                            } catch (RuntimeException ignored) {
                                // Isolate listener exceptions so later events still drain.
                            } finally {
                                synchronized (dispatchLock) {
                                    callbackDraining = false;
                                }
                                drainCallbacks();
                            }
                        });
                return;
            } catch (RuntimeException rejected) {
                synchronized (dispatchLock) {
                    callbackDraining = false;
                }
                // Drop rejected callback and continue draining loop.
            }
        }
    }

    private static void clearShotResources(ActiveShot shot) {
        synchronized (shot.ioLock) {
            shot.lifecycle = ShotLifecycle.DONE;
            shot.slot = null;
            shot.sinkStream = null;
            shot.captureHandle = null;
        }
    }

    private static void dispatchCleanupOffCallerThread(Runnable cleanupTask) {
        Thread cleanupThread = new Thread(cleanupTask, "eln-camera-cleanup");
        cleanupThread.setDaemon(true);
        cleanupThread.start();
    }

    private CameraErrorCode resolveErrorCode(
            ActiveShot shot, CameraErrorCode fallbackCode, CameraSinkOutputStream sinkStream) {
        if (sinkStream != null && sinkStream.firstFailure() != null) {
            Throwable firstFailure = sinkStream.firstFailure();
            if (firstFailure instanceof CameraCaptureCancelledIOException) {
                if (CameraErrorMapper.isSessionFatal(fallbackCode)) {
                    return fallbackCode;
                }
                CameraErrorCode stateCode = abortErrorCodeForState(shot);
                if (CameraErrorMapper.isSessionFatal(stateCode)
                        || stateCode != CameraErrorCode.CANCELLED) {
                    return stateCode;
                }
                if (fallbackCode == CameraErrorCode.SESSION_PAUSED
                        || fallbackCode == CameraErrorCode.PERMISSION_DENIED
                        || fallbackCode == CameraErrorCode.PERMISSION_DENIED_PERMANENTLY
                        || fallbackCode == CameraErrorCode.CAMERA_UNAVAILABLE) {
                    return fallbackCode;
                }
                return CameraErrorCode.CANCELLED;
            }
            CameraErrorCode streamCode =
                    CameraErrorMapper.classifyThrowable(
                            firstFailure,
                            fallbackCode != null ? fallbackCode : CameraErrorCode.SINK_WRITE_FAILED);
            if (CameraErrorMapper.isSessionFatal(streamCode)) {
                return streamCode;
            }
            if (CameraErrorMapper.isSessionFatal(fallbackCode)) {
                return fallbackCode;
            }
            return streamCode;
        }
        if (shot.cancelFlag.get()) {
            return fallbackCode != null ? fallbackCode : abortErrorCodeForState(shot);
        }
        return fallbackCode != null ? fallbackCode : CameraErrorCode.CAPTURE_FAILED;
    }

    private boolean isShotAbortedByState(ActiveShot shot) {
        synchronized (lock) {
            return isTerminalLocked()
                    || paused
                    || permissionState != CameraPermissionState.GRANTED
                    || activeShot != shot;
        }
    }

    private CameraErrorCode abortErrorCodeForState(ActiveShot shot) {
        synchronized (lock) {
            if (isTerminalLocked() && terminalFatalError != null) {
                return terminalFatalError;
            }
            if (paused) {
                return CameraErrorCode.SESSION_PAUSED;
            }
            if (permissionState != CameraPermissionState.GRANTED) {
                return permissionErrorFor(permissionState);
            }
            if (isTerminalLocked()) {
                return CameraErrorCode.CANCELLED;
            }
            return shot.cancelFlag.get() ? CameraErrorCode.CANCELLED : CameraErrorCode.CAPTURE_FAILED;
        }
    }

    private CameraSessionPhase computePhaseLocked() {
        if (terminalPhase != null) {
            return terminalPhase;
        }
        if (!started) {
            return CameraSessionPhase.IDLE;
        }
        if (paused) {
            return CameraSessionPhase.PAUSED;
        }
        if (permissionState != CameraPermissionState.GRANTED) {
            return CameraSessionPhase.PERMISSION_BLOCKED;
        }
        if (activeShot != null) {
            return CameraSessionPhase.CAPTURING;
        }
        return CameraSessionPhase.READY;
    }

    private static CameraErrorCode permissionErrorFor(CameraPermissionState state) {
        if (state == CameraPermissionState.DENIED_PERMANENTLY) {
            return CameraErrorCode.PERMISSION_DENIED_PERMANENTLY;
        }
        if (state == CameraPermissionState.HARDWARE_UNAVAILABLE) {
            return CameraErrorCode.CAMERA_UNAVAILABLE;
        }
        return CameraErrorCode.PERMISSION_DENIED;
    }

    private boolean isTerminalLocked() {
        return terminalPhase != null;
    }

    private CameraSessionSummary buildSummaryLocked() {
        List<CameraSlotState> orderedSlots =
                committedSlots.isEmpty()
                        ? Collections.<CameraSlotState>emptyList()
                        : new ArrayList<>(committedSlots.values());
        return new CameraSessionSummary(
                computePhaseLocked(),
                permissionState,
                CameraPermissionPolicy.fallbackFor(permissionState),
                targetRotationDegrees,
                orderedSlots,
                failedAttemptCount,
                activeShot != null);
    }

    private static boolean isReceiptBaseValid(
            IntakeSink.Receipt receipt,
            long expectedBytes,
            String expectedSha256,
            String expectedDisplayName,
            String expectedMediaType,
            String previousLocalFileId) {
        if (receipt == null) {
            return false;
        }
        if (!isSafeLabel(receipt.localFileId())
                || !isSafeLabel(receipt.name())
                || !isSafeLabel(receipt.mediaType())) {
            return false;
        }
        if (!expectedDisplayName.equals(receipt.name())
                || !expectedMediaType.equals(receipt.mediaType())) {
            return false;
        }
        if (previousLocalFileId != null && previousLocalFileId.equals(receipt.localFileId())) {
            return false;
        }
        if (receipt.bytes() != expectedBytes || expectedBytes <= 0L) {
            return false;
        }
        String sha = receipt.sha256();
        if (sha == null || sha.length() != SHA256_HEX_LENGTH || !sha.equals(expectedSha256)) {
            return false;
        }
        for (int i = 0; i < sha.length(); i++) {
            char c = sha.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!hex) {
                return false;
            }
        }
        return true;
    }

    private static boolean isSafeLabel(String value) {
        if (value == null || isDraftCodecBlank(value)) {
            return false;
        }
        int codePoints = 0;
        for (int i = 0; i < value.length(); ) {
            int cp = value.codePointAt(i);
            if (cp == 0 || (cp >= 0xD800 && cp <= 0xDFFF)) {
                return false;
            }
            codePoints++;
            if (codePoints > MAX_LABEL_CODE_POINTS) {
                return false;
            }
            i += Character.charCount(cp);
        }
        return true;
    }

    private static boolean isDraftCodecBlank(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (!(c >= '\t' && c <= '\r') && !Character.isSpaceChar(c) && c != '\ufeff') {
                return false;
            }
        }
        return true;
    }

    private static void closeQuietly(CameraSinkOutputStream stream, IntakeSink.Slot slot) {
        if (stream != null) {
            try {
                stream.close();
            } catch (IOException | RuntimeException ignored) {
                // Swallow secondary cleanup failure.
            }
        }
        closeSlotQuietly(slot);
    }

    private static void closeSlotQuietly(IntakeSink.Slot slot) {
        if (slot != null) {
            try {
                slot.close();
            } catch (IOException | RuntimeException ignored) {
                // Swallow secondary cleanup failure.
            }
        }
    }

    private void safeSetBackendRotation(int rotationDegrees) {
        synchronized (backendLock) {
            if (backendReleased || pendingBackendRelease) {
                return;
            }
            try {
                backend.setTargetRotationDegrees(rotationDegrees);
            } catch (RuntimeException ignored) {
                // Keep session resilient if backend throws on rotation update.
            }
        }
    }

    private void safePauseBackendPreview() {
        synchronized (backendLock) {
            if (backendReleased || pendingBackendRelease) {
                return;
            }
            try {
                backend.pausePreview();
            } catch (RuntimeException ignored) {
                // Keep session resilient on pause.
            }
        }
    }

    private void safeResumeBackendPreview() {
        synchronized (backendLock) {
            if (backendReleased || pendingBackendRelease) {
                return;
            }
            try {
                backend.resumePreview();
            } catch (RuntimeException ignored) {
                // Keep session resilient on resume.
            }
        }
    }

    private boolean safeReleaseBackendOnce() {
        synchronized (backendLock) {
            pendingBackendRelease = true;
            if (backendReleased || activeTakePictureCalls > 0) {
                return false;
            }
            backendReleased = true;
            try {
                backend.release();
            } catch (RuntimeException ignored) {
                // Keep session resilient on release.
            }
            return true;
        }
    }

    private void finishTakePictureCall() {
        boolean releasedHere = false;
        synchronized (backendLock) {
            if (activeTakePictureCalls > 0) {
                activeTakePictureCalls--;
            }
            if (activeTakePictureCalls == 0 && pendingBackendRelease && !backendReleased) {
                backendReleased = true;
                try {
                    backend.release();
                } catch (RuntimeException ignored) {
                    // Keep session resilient on release.
                }
                releasedHere = true;
            }
        }
        if (releasedHere) {
            onBackendReleaseCompleted();
        }
    }

    private static void safeCancelCaptureHandle(CameraCaptureBackend.CaptureHandle handle) {
        try {
            handle.cancel();
        } catch (RuntimeException ignored) {
            // Swallow backend cancel failure.
        }
    }

    private enum ShotLifecycle {
        WRITING,
        CLOSING_FOR_COMMIT,
        COMMITTING,
        DONE
    }

    private static final class ActiveShot {
        final long shotId;
        final int position;
        final boolean retake;
        final int attemptNumber;
        final String displayName;
        final int rotationDegrees;
        final String previousLocalFileId;
        final AtomicBoolean cancelFlag = new AtomicBoolean(false);
        final Object ioLock = new Object();

        ShotLifecycle lifecycle = ShotLifecycle.WRITING;
        boolean committed = false;
        IntakeSink.Slot slot;
        CameraSinkOutputStream sinkStream;
        CameraCaptureBackend.CaptureHandle captureHandle;

        ActiveShot(
                long shotId,
                int position,
                boolean retake,
                int attemptNumber,
                String displayName,
                int rotationDegrees,
                String previousLocalFileId) {
            this.shotId = shotId;
            this.position = position;
            this.retake = retake;
            this.attemptNumber = attemptNumber;
            this.displayName = displayName;
            this.rotationDegrees = rotationDegrees;
            this.previousLocalFileId = previousLocalFileId;
        }
    }
}
