package org.angenesis.eln.picker;

/**
 * Per-item error classification for streaming picker imports.
 */
public enum PickerErrorCode {
    UNSUPPORTED_URI_SCHEME,
    PERMISSION_DENIED,
    URI_REVOKED,
    SOURCE_UNAVAILABLE,
    OVER_PROMPT_THRESHOLD,
    FILE_TOO_LARGE,
    MAX_ITEMS_EXCEEDED,
    BATCH_BYTES_EXCEEDED,
    STREAM_TRUNCATED,
    READ_FAILED,
    STORAGE_FULL,
    SINK_WRITE_FAILED,
    CANCELLED
}
