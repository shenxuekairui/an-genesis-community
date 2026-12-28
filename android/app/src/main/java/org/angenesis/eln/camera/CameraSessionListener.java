package org.angenesis.eln.camera;

/**
 * Callback interface observing continuous camera capture session events.
 */
public interface CameraSessionListener {
    default void onPhaseChanged(
            CameraSessionPhase phase,
            CameraPermissionState permissionState,
            CameraFallbackAction fallbackAction) {}

    default void onShotCompleted(CameraShotResult result, CameraSessionSummary summary) {}

    default void onRotationChanged(int rotationDegrees) {}

    default void onSessionEnded(CameraSessionSummary summary) {}

    static CameraSessionListener noop() {
        return new CameraSessionListener() {};
    }
}
