package org.angenesis.eln.camera;

/**
 * Lifecycle phase of a continuous camera capture session.
 */
public enum CameraSessionPhase {
    IDLE,
    READY,
    CAPTURING,
    PAUSED,
    PERMISSION_BLOCKED,
    FINISHED,
    CANCELLED
}
