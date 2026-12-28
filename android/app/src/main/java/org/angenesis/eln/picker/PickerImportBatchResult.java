package org.angenesis.eln.picker;

import org.angenesis.eln.intake.IntakeSink;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Objects;

/**
 * Immutable summary of a streaming picker import batch.
 */
public record PickerImportBatchResult(
        PickerBatchStatus status,
        List<PickerItemResult> items,
        int committedCount,
        int failedCount,
        int cancelledCount,
        long totalCommittedBytes,
        boolean hasOverPromptThreshold
) {
    public PickerImportBatchResult {
        Objects.requireNonNull(status, "status");
        if (committedCount < 0) {
            throw new IllegalArgumentException("committedCount must be >= 0");
        }
        if (failedCount < 0) {
            throw new IllegalArgumentException("failedCount must be >= 0");
        }
        if (cancelledCount < 0) {
            throw new IllegalArgumentException("cancelledCount must be >= 0");
        }
        if (totalCommittedBytes < 0L) {
            throw new IllegalArgumentException("totalCommittedBytes must be >= 0");
        }
        if (items == null || items.isEmpty()) {
            items = Collections.emptyList();
        } else {
            List<PickerItemResult> copy = new ArrayList<>(items.size());
            for (PickerItemResult item : items) {
                Objects.requireNonNull(item, "items must not contain null elements");
                copy.add(item);
            }
            items = Collections.unmodifiableList(copy);
        }
        long countSum = (long) committedCount + (long) failedCount + (long) cancelledCount;
        if (countSum != items.size()) {
            throw new IllegalArgumentException(
                    "committedCount + failedCount + cancelledCount must equal items.size()");
        }
    }

    public boolean hasCancelledItems() {
        return cancelledCount > 0;
    }

    public boolean hasFailedItems() {
        return failedCount > 0;
    }

    public List<IntakeSink.Receipt> committedReceipts() {
        List<IntakeSink.Receipt> receipts = new ArrayList<>(committedCount);
        for (PickerItemResult item : items) {
            if (item.committed() && item.receipt() != null) {
                receipts.add(item.receipt());
            }
        }
        if (receipts.isEmpty()) {
            return Collections.emptyList();
        }
        return Collections.unmodifiableList(receipts);
    }
}
