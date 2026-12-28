package org.angenesis.eln.picker;

import org.angenesis.eln.intake.IntakeSink;

import java.util.Objects;

/**
 * Per-item outcome of a streaming picker import.
 * Intentionally carries no raw URIs, local filesystem paths, or secret tokens.
 */
public record PickerItemResult(
        int selectionIndex,
        int slotPosition,
        String displayName,
        String mediaType,
        boolean committed,
        boolean overPromptThreshold,
        IntakeSink.Receipt receipt,
        PickerErrorCode errorCode,
        String errorMessage,
        long bytesObserved
) {
    public PickerItemResult {
        if (selectionIndex < 0) {
            throw new IllegalArgumentException("selectionIndex must be >= 0");
        }
        if (slotPosition < -1) {
            throw new IllegalArgumentException("slotPosition must be >= -1");
        }
        if (bytesObserved < 0L) {
            throw new IllegalArgumentException("bytesObserved must be >= 0");
        }
        if (committed) {
            Objects.requireNonNull(receipt, "receipt");
            if (slotPosition < 0) {
                throw new IllegalArgumentException("committed slotPosition must be >= 0");
            }
            if (errorCode != null) {
                throw new IllegalArgumentException("committed item must not have errorCode");
            }
            if (errorMessage != null) {
                throw new IllegalArgumentException("committed item must not have errorMessage");
            }
        } else {
            Objects.requireNonNull(errorCode, "errorCode");
            if (receipt != null) {
                throw new IllegalArgumentException("failed item must not have receipt");
            }
        }
    }

    public static PickerItemResult succeeded(
            int selectionIndex,
            int slotPosition,
            IntakeSink.Receipt receipt,
            boolean overPromptThreshold) {
        Objects.requireNonNull(receipt, "receipt");
        return new PickerItemResult(
                selectionIndex,
                slotPosition,
                receipt.name(),
                receipt.mediaType(),
                true,
                overPromptThreshold,
                receipt,
                null,
                null,
                receipt.bytes());
    }

    public static PickerItemResult failed(
            int selectionIndex,
            int slotPosition,
            String displayName,
            String mediaType,
            PickerErrorCode errorCode,
            String errorMessage,
            long bytesObserved) {
        Objects.requireNonNull(errorCode, "errorCode");
        return new PickerItemResult(
                selectionIndex,
                slotPosition,
                displayName,
                mediaType,
                false,
                errorCode == PickerErrorCode.OVER_PROMPT_THRESHOLD,
                null,
                errorCode,
                errorMessage,
                bytesObserved);
    }
}
