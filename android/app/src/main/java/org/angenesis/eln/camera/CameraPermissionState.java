package org.angenesis.eln.camera;

/**
 * Pure-JVM classification of camera hardware and runtime permission state.
 */
public enum CameraPermissionState {
    GRANTED,
    DENIED_RETRYABLE,
    DENIED_PERMANENTLY,
    HARDWARE_UNAVAILABLE
}
