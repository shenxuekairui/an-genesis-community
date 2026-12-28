package org.angenesis.eln.camera;

import java.io.IOException;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.Deque;
import java.util.IdentityHashMap;
import java.util.Locale;
import java.util.Set;

/**
 * Pure-JVM classifier and safe fixed-message mapper for camera capture and intake errors.
 */
public final class CameraErrorMapper {
    private static final int MAX_CAUSE_DEPTH = 64;

    private CameraErrorMapper() {}

    public static CameraErrorCode classifyThrowable(Throwable error, CameraErrorCode defaultCode) {
        CameraErrorCode fallback =
                defaultCode != null ? defaultCode : CameraErrorCode.CAPTURE_FAILED;
        if (error == null) {
            return fallback;
        }

        Set<Throwable> visited =
                Collections.newSetFromMap(new IdentityHashMap<Throwable, Boolean>());
        Deque<Throwable> suppressedQueue = new ArrayDeque<>();
        int inspected = 0;

        // First walk the direct cause chain so primary causes take precedence over suppressed errors.
        Throwable current = error;
        while (current != null && inspected < MAX_CAUSE_DEPTH && visited.add(current)) {
            inspected++;
            CameraErrorCode matched = classifySingle(current);
            if (matched != null) {
                return matched;
            }
            Throwable[] suppressed = current.getSuppressed();
            if (suppressed != null) {
                for (Throwable sup : suppressed) {
                    if (sup != null) {
                        suppressedQueue.add(sup);
                    }
                }
            }
            current = current.getCause();
        }

        // If the primary cause chain did not match, inspect suppressed chains within the same budget.
        while (!suppressedQueue.isEmpty() && inspected < MAX_CAUSE_DEPTH) {
            Throwable node = suppressedQueue.poll();
            if (node == null || !visited.add(node)) {
                continue;
            }
            inspected++;
            CameraErrorCode matched = classifySingle(node);
            if (matched != null) {
                return matched;
            }
            Throwable cause = node.getCause();
            if (cause != null) {
                suppressedQueue.add(cause);
            }
            Throwable[] suppressed = node.getSuppressed();
            if (suppressed != null) {
                for (Throwable sup : suppressed) {
                    if (sup != null) {
                        suppressedQueue.add(sup);
                    }
                }
            }
        }

        return fallback;
    }

    public static String messageFor(CameraErrorCode code) {
        if (code == null) {
            return "拍照失败，请重试";
        }
        switch (code) {
            case PERMISSION_DENIED:
                return "未授予相机权限，请授权后重试或改用相册/文件导入";
            case PERMISSION_DENIED_PERMANENTLY:
                return "相机权限已被永久拒绝，请在系统设置中开启或改用相册/文件导入";
            case CAMERA_UNAVAILABLE:
                return "当前设备相机不可用，请改用相册或文件导入";
            case CAMERA_IN_USE:
                return "相机正被其他应用占用，请稍后重试";
            case CAPTURE_FAILED:
                return "拍照失败，请重试";
            case ROTATION_INVALID:
                return "拍摄方向参数无效";
            case STORAGE_FULL:
                return "设备存储空间不足，无法保存照片";
            case FILE_TOO_LARGE:
                return "照片超过单文件大小上限，未能保存";
            case SESSION_EXPIRED:
                return "登录会话已过期，连续拍照已中止";
            case STALE_SESSION:
                return "登录状态已变更，连续拍照已中止";
            case SINK_WRITE_FAILED:
                return "保存照片到本地草稿失败，请重试";
            case SINK_RECEIPT_MISMATCH:
                return "照片保存校验失败，本地回执与写入内容不一致";
            case EMPTY_CAPTURE:
                return "未捕获到有效照片内容，请重试";
            case MAX_SHOTS_EXCEEDED:
                return "已达到单次连续拍照张数上限";
            case CANCELLED:
                return "本次拍照已取消";
            case SESSION_PAUSED:
                return "拍照会话已暂停，恢复后可继续拍摄";
            case SESSION_CLOSED:
                return "拍照会话已结束，无法继续拍摄";
            case SLOT_NOT_FOUND:
                return "未找到需要重拍的照片槽位";
            case CAPTURE_IN_PROGRESS:
                return "正在处理上一张照片，请稍候";
            default:
                return "拍照失败，请重试";
        }
    }

    public static boolean isSessionFatal(CameraErrorCode code) {
        return code == CameraErrorCode.SESSION_EXPIRED || code == CameraErrorCode.STALE_SESSION;
    }

    public static boolean isValidRotationDegrees(int degrees) {
        return degrees == 0 || degrees == 90 || degrees == 180 || degrees == 270;
    }

    private static CameraErrorCode classifySingle(Throwable current) {
        if (current instanceof CameraCaptureCancelledIOException) {
            return CameraErrorCode.CANCELLED;
        }
        if (current instanceof SecurityException) {
            return CameraErrorCode.PERMISSION_DENIED;
        }
        if (isSqliteFullClass(current)) {
            return CameraErrorCode.STORAGE_FULL;
        }
        String message = current.getMessage();
        if (message == null) {
            return null;
        }
        if (current instanceof IOException || current instanceof RuntimeException) {
            String trimmed = message.trim();
            if ("STORAGE_FULL".equals(trimmed)) {
                return CameraErrorCode.STORAGE_FULL;
            }
            if ("FILE_TOO_LARGE".equals(trimmed)) {
                return CameraErrorCode.FILE_TOO_LARGE;
            }
            if ("SESSION_EXPIRED".equals(trimmed)) {
                return CameraErrorCode.SESSION_EXPIRED;
            }
            if ("STALE_SESSION".equals(trimmed)) {
                return CameraErrorCode.STALE_SESSION;
            }
            if ("STORAGE_UNAVAILABLE".equals(trimmed)
                    || "INVALID_SLOT".equals(trimmed)
                    || "INVALID_DRAFT".equals(trimmed)) {
                return CameraErrorCode.SINK_WRITE_FAILED;
            }
        }
        String lower = message.toLowerCase(Locale.ROOT);
        if (lower.contains("enospc")
                || lower.contains("edquot")
                || lower.contains("no space left on device")
                || lower.contains("no space left")
                || lower.contains("disk full")
                || lower.contains("disk is full")
                || lower.contains("sqlite_full")) {
            return CameraErrorCode.STORAGE_FULL;
        }
        return null;
    }

    private static boolean isSqliteFullClass(Throwable error) {
        for (Class<?> cls = error.getClass();
                cls != null && cls != Object.class;
                cls = cls.getSuperclass()) {
            if ("SQLiteFullException".equals(cls.getSimpleName())) {
                return true;
            }
        }
        return false;
    }
}
