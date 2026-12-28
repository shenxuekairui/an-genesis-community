package org.angenesis.eln.camera;

import org.angenesis.eln.intake.IntakeSink;

import java.util.Objects;

/**
 * Immutable committed state for a single ordered camera capture slot.
 */
public final class CameraSlotState {
    private final int position;
    private final String displayName;
    private final int attemptCount;
    private final IntakeSink.Receipt receipt;
    private final boolean overPromptThreshold;
    private final int rotationDegrees;

    public CameraSlotState(
            int position,
            String displayName,
            int attemptCount,
            IntakeSink.Receipt receipt,
            boolean overPromptThreshold,
            int rotationDegrees) {
        if (position < 0) {
            throw new IllegalArgumentException("INVALID_POSITION");
        }
        if (!isSafeNonBlank(displayName)) {
            throw new IllegalArgumentException("INVALID_DISPLAY_NAME");
        }
        if (attemptCount < 1) {
            throw new IllegalArgumentException("INVALID_ATTEMPT_COUNT");
        }
        Objects.requireNonNull(receipt, "receipt");
        if (!CameraErrorMapper.isValidRotationDegrees(rotationDegrees)) {
            throw new IllegalArgumentException("INVALID_ROTATION");
        }
        this.position = position;
        this.displayName = displayName;
        this.attemptCount = attemptCount;
        this.receipt = receipt;
        this.overPromptThreshold = overPromptThreshold;
        this.rotationDegrees = rotationDegrees;
    }

    public int position() {
        return position;
    }

    public String displayName() {
        return displayName;
    }

    public int attemptCount() {
        return attemptCount;
    }

    public IntakeSink.Receipt receipt() {
        return receipt;
    }

    public boolean overPromptThreshold() {
        return overPromptThreshold;
    }

    public int rotationDegrees() {
        return rotationDegrees;
    }

    private static final int MAX_LABEL_CODE_POINTS = 255;

    private static boolean isSafeNonBlank(String value) {
        if (value == null || isDraftCodecBlank(value)) {
            return false;
        }
        int codePoints = 0;
        for (int i = 0; i < value.length(); ) {
            int codePoint = value.codePointAt(i);
            if (codePoint == 0 || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
                return false;
            }
            codePoints++;
            if (codePoints > MAX_LABEL_CODE_POINTS) {
                return false;
            }
            i += Character.charCount(codePoint);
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

    @Override
    public boolean equals(Object o) {
        if (this == o) {
            return true;
        }
        if (!(o instanceof CameraSlotState)) {
            return false;
        }
        CameraSlotState that = (CameraSlotState) o;
        return position == that.position
                && attemptCount == that.attemptCount
                && overPromptThreshold == that.overPromptThreshold
                && rotationDegrees == that.rotationDegrees
                && displayName.equals(that.displayName)
                && receipt.equals(that.receipt);
    }

    @Override
    public int hashCode() {
        return Objects.hash(
                position, displayName, attemptCount, receipt, overPromptThreshold, rotationDegrees);
    }

    @Override
    public String toString() {
        return "CameraSlotState{position="
                + position
                + ", attemptCount="
                + attemptCount
                + ", overPromptThreshold="
                + overPromptThreshold
                + ", rotationDegrees="
                + rotationDegrees
                + ", hasReceipt=true}";
    }
}
