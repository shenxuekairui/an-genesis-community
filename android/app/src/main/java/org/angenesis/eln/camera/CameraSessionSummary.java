package org.angenesis.eln.camera;

import org.angenesis.eln.intake.IntakeSink;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Objects;

/**
 * Immutable snapshot of a continuous camera capture session.
 */
public final class CameraSessionSummary {
    private final CameraSessionPhase phase;
    private final CameraPermissionState permissionState;
    private final CameraFallbackAction fallbackAction;
    private final int targetRotationDegrees;
    private final List<CameraSlotState> slots;
    private final List<IntakeSink.Receipt> committedReceipts;
    private final int failedAttemptCount;
    private final boolean captureInProgress;

    public CameraSessionSummary(
            CameraSessionPhase phase,
            CameraPermissionState permissionState,
            CameraFallbackAction fallbackAction,
            int targetRotationDegrees,
            List<CameraSlotState> slots,
            int failedAttemptCount,
            boolean captureInProgress) {
        this.phase = Objects.requireNonNull(phase, "phase");
        this.permissionState = Objects.requireNonNull(permissionState, "permissionState");
        this.fallbackAction = Objects.requireNonNull(fallbackAction, "fallbackAction");
        if (!CameraErrorMapper.isValidRotationDegrees(targetRotationDegrees)) {
            throw new IllegalArgumentException("INVALID_ROTATION");
        }
        if (failedAttemptCount < 0) {
            throw new IllegalArgumentException("INVALID_FAILED_ATTEMPT_COUNT");
        }
        this.targetRotationDegrees = targetRotationDegrees;
        this.failedAttemptCount = failedAttemptCount;
        this.captureInProgress = captureInProgress;

        if (slots == null || slots.isEmpty()) {
            this.slots = Collections.emptyList();
            this.committedReceipts = Collections.emptyList();
        } else {
            List<CameraSlotState> slotsCopy = new ArrayList<>(slots.size());
            List<IntakeSink.Receipt> receiptsCopy = new ArrayList<>(slots.size());
            for (CameraSlotState slot : slots) {
                Objects.requireNonNull(slot, "slot");
                slotsCopy.add(slot);
                receiptsCopy.add(slot.receipt());
            }
            this.slots = Collections.unmodifiableList(slotsCopy);
            this.committedReceipts = Collections.unmodifiableList(receiptsCopy);
        }
    }

    public CameraSessionPhase phase() {
        return phase;
    }

    public CameraPermissionState permissionState() {
        return permissionState;
    }

    public CameraFallbackAction fallbackAction() {
        return fallbackAction;
    }

    public int targetRotationDegrees() {
        return targetRotationDegrees;
    }

    public List<CameraSlotState> slots() {
        return slots;
    }

    public List<IntakeSink.Receipt> committedReceipts() {
        return committedReceipts;
    }

    public int committedCount() {
        return slots.size();
    }

    public int failedAttemptCount() {
        return failedAttemptCount;
    }

    public boolean captureInProgress() {
        return captureInProgress;
    }

    @Override
    public boolean equals(Object o) {
        if (this == o) {
            return true;
        }
        if (!(o instanceof CameraSessionSummary)) {
            return false;
        }
        CameraSessionSummary that = (CameraSessionSummary) o;
        return targetRotationDegrees == that.targetRotationDegrees
                && failedAttemptCount == that.failedAttemptCount
                && captureInProgress == that.captureInProgress
                && phase == that.phase
                && permissionState == that.permissionState
                && fallbackAction == that.fallbackAction
                && slots.equals(that.slots);
    }

    @Override
    public int hashCode() {
        return Objects.hash(
                phase,
                permissionState,
                fallbackAction,
                targetRotationDegrees,
                slots,
                failedAttemptCount,
                captureInProgress);
    }

    @Override
    public String toString() {
        return "CameraSessionSummary{phase="
                + phase
                + ", permissionState="
                + permissionState
                + ", fallbackAction="
                + fallbackAction
                + ", targetRotationDegrees="
                + targetRotationDegrees
                + ", committedCount="
                + slots.size()
                + ", failedAttemptCount="
                + failedAttemptCount
                + ", captureInProgress="
                + captureInProgress
                + "}";
    }
}
