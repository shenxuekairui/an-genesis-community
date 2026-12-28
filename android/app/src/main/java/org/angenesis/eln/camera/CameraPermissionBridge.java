package org.angenesis.eln.camera;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.provider.Settings;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import java.util.Collections;
import java.util.List;
import java.util.Objects;

/**
 * Android permission and camera hardware bridge delegating state classification to the pure-JVM
 * {@link CameraPermissionPolicy}.
 */
public final class CameraPermissionBridge {
    public static final String CAMERA_PERMISSION = Manifest.permission.CAMERA;

    private CameraPermissionBridge() {}

    // FEATURE_CAMERA_ANY is checked first; FEATURE_CAMERA is kept as a fallback for API 24 devices.
    @SuppressLint("UnsupportedChromeOsCameraSystemFeature")
    public static boolean hasCameraHardware(Context context) {
        Objects.requireNonNull(context, "context");
        PackageManager pm = context.getPackageManager();
        if (pm == null) {
            return false;
        }
        return pm.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
                || pm.hasSystemFeature(PackageManager.FEATURE_CAMERA);
    }

    public static boolean isCameraPermissionGranted(Context context) {
        Objects.requireNonNull(context, "context");
        return ContextCompat.checkSelfPermission(context, CAMERA_PERMISSION)
                == PackageManager.PERMISSION_GRANTED;
    }

    public static CameraPermissionState evaluate(
            Context context, boolean shouldShowRationale, boolean hasRequestedBefore) {
        Objects.requireNonNull(context, "context");
        return CameraPermissionPolicy.evaluate(
                hasCameraHardware(context),
                isCameraPermissionGranted(context),
                shouldShowRationale,
                hasRequestedBefore);
    }

    public static CameraPermissionState evaluate(Activity activity, boolean hasRequestedBefore) {
        Objects.requireNonNull(activity, "activity");
        boolean shouldShowRationale =
                ActivityCompat.shouldShowRequestPermissionRationale(activity, CAMERA_PERMISSION);
        return evaluate((Context) activity, shouldShowRationale, hasRequestedBefore);
    }

    public static List<String> requiredPermissions() {
        return Collections.singletonList(CAMERA_PERMISSION);
    }

    public static Intent createAppSettingsIntent(Context context) {
        Objects.requireNonNull(context, "context");
        String packageName = context.getPackageName();
        if (packageName == null || packageName.trim().isEmpty()) {
            throw new IllegalStateException("PACKAGE_NAME_UNAVAILABLE");
        }
        Intent intent =
                new Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.fromParts("package", packageName, null));
        intent.addFlags(Intent.FLAG_ACTIVITY_NO_HISTORY);
        if (!isActivityContext(context)) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        return intent;
    }

    private static boolean isActivityContext(Context context) {
        Context current = context;
        for (int depth = 0; depth < 32 && current != null; depth++) {
            if (current instanceof Activity) {
                return true;
            }
            if (!(current instanceof ContextWrapper)) {
                return false;
            }
            Context next = ((ContextWrapper) current).getBaseContext();
            if (next == current) {
                return false;
            }
            current = next;
        }
        return false;
    }
}
