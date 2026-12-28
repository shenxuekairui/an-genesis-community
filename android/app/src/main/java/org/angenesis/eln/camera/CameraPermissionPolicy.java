package org.angenesis.eln.camera;

/**
 * Pure-JVM policy translating camera hardware availability and Android runtime permission flags
 * into permission states, fallback actions, and safe user-facing guidance.
 */
public final class CameraPermissionPolicy {
    private CameraPermissionPolicy() {}

    public static CameraPermissionState evaluate(
            boolean hasCameraHardware,
            boolean permissionGranted,
            boolean shouldShowRationale,
            boolean hasRequestedBefore) {
        if (!hasCameraHardware) {
            return CameraPermissionState.HARDWARE_UNAVAILABLE;
        }
        if (permissionGranted) {
            return CameraPermissionState.GRANTED;
        }
        if (hasRequestedBefore && !shouldShowRationale) {
            return CameraPermissionState.DENIED_PERMANENTLY;
        }
        return CameraPermissionState.DENIED_RETRYABLE;
    }

    public static CameraFallbackAction fallbackFor(CameraPermissionState state) {
        if (state == null) {
            return CameraFallbackAction.USE_PHOTO_PICKER_OR_FILE_IMPORT;
        }
        switch (state) {
            case GRANTED:
                return CameraFallbackAction.NONE;
            case DENIED_RETRYABLE:
                return CameraFallbackAction.REQUEST_PERMISSION;
            case DENIED_PERMANENTLY:
                return CameraFallbackAction.OPEN_APP_SETTINGS_OR_PICKER;
            case HARDWARE_UNAVAILABLE:
            default:
                return CameraFallbackAction.USE_PHOTO_PICKER_OR_FILE_IMPORT;
        }
    }

    public static String guidanceFor(CameraPermissionState state) {
        if (state == null) {
            return "当前无法使用相机，请改用相册或文件导入原始照片";
        }
        switch (state) {
            case GRANTED:
                return "相机权限已就绪，可开始连续拍照";
            case DENIED_RETRYABLE:
                return "需要相机权限才能连续拍照，您可以重新授权，或改用相册/文件导入";
            case DENIED_PERMANENTLY:
                return "相机权限已被永久拒绝，请前往应用设置开启相机权限，或改用相册/文件导入";
            case HARDWARE_UNAVAILABLE:
            default:
                return "当前设备未检测到可用相机，请改用相册或文件导入原始照片";
        }
    }
}
