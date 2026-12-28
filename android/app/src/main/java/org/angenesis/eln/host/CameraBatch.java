package org.angenesis.eln.host;

import org.angenesis.eln.camera.CameraCaptureConfig;
import org.angenesis.eln.camera.CameraSessionController;
import org.angenesis.eln.camera.CameraSessionPhase;
import org.angenesis.eln.camera.CameraSessionSummary;
import org.angenesis.eln.camera.CameraShotResult;
import org.angenesis.eln.intake.IntakeSink;

import java.util.List;
import java.util.function.Consumer;

/** Main-thread decisions shared by the shutter controls and the result callback. */
final class CameraBatch {
    private final boolean single;
    private final Consumer<List<IntakeSink.Receipt>> done;
    private final Consumer<String> fail;
    private boolean closed;
    private enum Retake { NONE, FRAMING, SAVING }
    private Retake retake = Retake.NONE;

    CameraBatch(boolean single, Consumer<List<IntakeSink.Receipt>> done, Consumer<String> fail) {
        this.single = single;
        this.done = done;
        this.fail = fail;
    }

    boolean closed() { return closed; }

    private boolean idle(CameraSessionSummary summary) {
        return !closed && summary.phase() == CameraSessionPhase.READY && !summary.captureInProgress();
    }

    boolean replacing() { return retake != Retake.NONE; }
    boolean savingReplacement() { return retake == Retake.SAVING; }

    boolean prepareRetake(CameraSessionSummary state) {
        if (!canFinish(state)) return false;
        retake = Retake.FRAMING;
        return true;
    }

    boolean cancelRetake() {
        if (closed || retake != Retake.FRAMING) return false;
        retake = Retake.NONE;
        return true;
    }

    void back(CameraSessionSummary state) {
        if (closed || savingReplacement() || state.captureInProgress()) return;
        if (!cancelRetake()) reject("CANCELLED");
    }

    boolean canShoot(CameraSessionSummary summary, boolean streaming) {
        if (!idle(summary) || !streaming || savingReplacement()) return false;
        int count = summary.committedCount();
        return replacing() ? count > 0 : count < (single ? 1 : CameraCaptureConfig.DEFAULT_MAX_SHOTS);
    }

    boolean shoot(CameraSessionController camera, boolean streaming) {
        var state = camera.snapshot();
        if (!canShoot(state, streaming)) return false;
        if (!replacing()) return camera.captureNext();
        // READY can arrive before the result callback. Stay locked until that receipt is known.
        retake = Retake.SAVING;
        if (camera.retakeSlot(state.slots().get(state.committedCount() - 1).position())) return true;
        if (savingReplacement()) retake = Retake.FRAMING;
        return false;
    }

    void shotCompleted(CameraShotResult result) {
        if (!closed && savingReplacement() && result.retake()) {
            retake = result.committed() ? Retake.NONE : Retake.FRAMING;
        }
    }

    boolean canFinish(CameraSessionSummary state) {
        return !replacing() && idle(state) && state.committedCount() > 0 && (!single || state.committedCount() == 1);
    }

    void finish(CameraSessionController camera) {
        if (!canFinish(camera.snapshot())) return;
        var result = camera.finish();
        if (result.phase() != CameraSessionPhase.FINISHED || result.captureInProgress()) {
            reject("CAPTURE_FAILED");
            return;
        }
        closed = true;
        // The N06 snapshot is immutable and contains only committed receipts in slot order.
        done.accept(result.committedReceipts());
    }

    void reject(String reason) {
        if (closed) return;
        closed = true;
        fail.accept(reason);
    }
}
