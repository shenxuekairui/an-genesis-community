package org.angenesis.eln.camera;

import org.angenesis.eln.intake.IntakeSink;

import java.util.Objects;

/**
 * Immutable outcome of a single capture or retake attempt.
 */
public final class CameraShotResult {
    private final long shotId;
    private final int position;
    private final boolean retake;
    private final boolean committed;
    private final IntakeSink.Receipt receipt;
    private final boolean overPromptThreshold;
    private final CameraErrorCode errorCode;
    private final String errorMessage;
    private final int rotationDegrees;

    private CameraShotResult(
            long shotId,
            int position,
            boolean retake,
            boolean committed,
            IntakeSink.Receipt receipt,
            boolean overPromptThreshold,
            CameraErrorCode errorCode,
            String errorMessage,
            int rotationDegrees) {
        this.shotId = shotId;
        this.position = position;
        this.retake = retake;
        this.committed = committed;
        this.receipt = receipt;
        this.overPromptThreshold = overPromptThreshold;
        this.errorCode = errorCode;
        this.errorMessage = errorMessage;
        this.rotationDegrees = rotationDegrees;
    }

    public static CameraShotResult committed(
            long shotId,
            int position,
            boolean retake,
            IntakeSink.Receipt receipt,
            boolean overPromptThreshold,
            int rotationDegrees) {
        if (shotId < 1L) {
            throw new IllegalArgumentException("INVALID_SHOT_ID");
        }
        if (position < 0) {
            throw new IllegalArgumentException("INVALID_POSITION");
        }
        Objects.requireNonNull(receipt, "receipt");
        if (!CameraErrorMapper.isValidRotationDegrees(rotationDegrees)) {
            throw new IllegalArgumentException("INVALID_ROTATION");
        }
        return new CameraShotResult(
                shotId, position, retake, true, receipt, overPromptThreshold, null, null, rotationDegrees);
    }

    public static CameraShotResult failed(
            long shotId,
            int position,
            boolean retake,
            CameraErrorCode errorCode,
            String errorMessage,
            int rotationDegrees) {
        if (shotId < 1L) {
            throw new IllegalArgumentException("INVALID_SHOT_ID");
        }
        Objects.requireNonNull(errorCode, "errorCode");
        if (!CameraErrorMapper.isValidRotationDegrees(rotationDegrees)) {
            throw new IllegalArgumentException("INVALID_ROTATION");
        }
        String safeMessage =
                (errorMessage == null || errorMessage.trim().isEmpty())
                        ? CameraErrorMapper.messageFor(errorCode)
                        : errorMessage;
        return new CameraShotResult(
                shotId, position, retake, false, null, false, errorCode, safeMessage, rotationDegrees);
    }

    public long shotId() {
        return shotId;
    }

    public int position() {
        return position;
    }

    public boolean retake() {
        return retake;
    }

    public boolean committed() {
        return committed;
    }

    public IntakeSink.Receipt receipt() {
        return receipt;
    }

    public boolean overPromptThreshold() {
        return overPromptThreshold;
    }

    public CameraErrorCode errorCode() {
        return errorCode;
    }

    public String errorMessage() {
        return errorMessage;
    }

    public int rotationDegrees() {
        return rotationDegrees;
    }

    @Override
    public boolean equals(Object o) {
        if (this == o) {
            return true;
        }
        if (!(o instanceof CameraShotResult)) {
            return false;
        }
        CameraShotResult that = (CameraShotResult) o;
        return shotId == that.shotId
                && position == that.position
                && retake == that.retake
                && committed == that.committed
                && overPromptThreshold == that.overPromptThreshold
                && rotationDegrees == that.rotationDegrees
                && Objects.equals(receipt, that.receipt)
                && errorCode == that.errorCode
                && Objects.equals(errorMessage, that.errorMessage);
    }

    @Override
    public int hashCode() {
        return Objects.hash(
                shotId,
                position,
                retake,
                committed,
                receipt,
                overPromptThreshold,
                errorCode,
                errorMessage,
                rotationDegrees);
    }

    @Override
    public String toString() {
        return "CameraShotResult{shotId="
                + shotId
                + ", position="
                + position
                + ", retake="
                + retake
                + ", committed="
                + committed
                + ", overPromptThreshold="
                + overPromptThreshold
                + ", errorCode="
                + errorCode
                + ", rotationDegrees="
                + rotationDegrees
                + ", hasReceipt="
                + (receipt != null)
                + "}";
    }
}
