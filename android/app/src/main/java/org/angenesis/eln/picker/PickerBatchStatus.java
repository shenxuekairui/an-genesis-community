package org.angenesis.eln.picker;

/**
 * Aggregate batch outcome status for a streaming picker import.
 */
public enum PickerBatchStatus {
    EMPTY,
    SUCCEEDED,
    PARTIAL_SUCCESS,
    FAILED,
    CANCELLED
}
