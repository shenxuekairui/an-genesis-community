package org.angenesis.eln.camera;

/**
 * Structured error codes produced by continuous camera capture and streaming intake.
 */
public enum CameraErrorCode {
    PERMISSION_DENIED,
    PERMISSION_DENIED_PERMANENTLY,
    CAMERA_UNAVAILABLE,
    CAMERA_IN_USE,
    CAPTURE_FAILED,
    ROTATION_INVALID,
    STORAGE_FULL,
    FILE_TOO_LARGE,
    SESSION_EXPIRED,
    STALE_SESSION,
    SINK_WRITE_FAILED,
    SINK_RECEIPT_MISMATCH,
    EMPTY_CAPTURE,
    MAX_SHOTS_EXCEEDED,
    CANCELLED,
    SESSION_PAUSED,
    SESSION_CLOSED,
    SLOT_NOT_FOUND,
    CAPTURE_IN_PROGRESS
}
