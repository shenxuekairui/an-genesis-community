package org.angenesis.eln.camera;

/**
 * Recommended recovery or fallback action when continuous camera capture is unavailable or blocked.
 */
public enum CameraFallbackAction {
    NONE,
    REQUEST_PERMISSION,
    OPEN_APP_SETTINGS_OR_PICKER,
    USE_PHOTO_PICKER_OR_FILE_IMPORT
}
