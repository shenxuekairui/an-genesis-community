package org.angenesis.eln.camera;

import android.view.OrientationEventListener;
import android.view.Surface;

/**
 * Stateless mapper between Android display {@link Surface} rotations, device orientation sensor
 * readings, and canonical camera target rotation degrees ({@code 0}, {@code 90}, {@code 180},
 * {@code 270}).
 */
public final class CameraRotationMapper {
    private CameraRotationMapper() {}

    /**
     * Converts an Android {@link Surface} rotation constant to canonical degrees. Unknown values
     * safely fall back to {@code 0}.
     */
    public static int surfaceRotationToDegrees(int surfaceRotation) {
        switch (surfaceRotation) {
            case Surface.ROTATION_90:
                return 90;
            case Surface.ROTATION_180:
                return 180;
            case Surface.ROTATION_270:
                return 270;
            case Surface.ROTATION_0:
            default:
                return 0;
        }
    }

    /**
     * Converts canonical rotation degrees ({@code 0}, {@code 90}, {@code 180}, {@code 270}) to the
     * matching {@link Surface} rotation constant.
     *
     * @throws IllegalArgumentException with {@code "INVALID_ROTATION"} for any other value.
     */
    public static int degreesToSurfaceRotation(int rotationDegrees) {
        switch (rotationDegrees) {
            case 0:
                return Surface.ROTATION_0;
            case 90:
                return Surface.ROTATION_90;
            case 180:
                return Surface.ROTATION_180;
            case 270:
                return Surface.ROTATION_270;
            default:
                throw new IllegalArgumentException("INVALID_ROTATION");
        }
    }

    /**
     * Maps an {@link OrientationEventListener} clockwise orientation reading to canonical CameraX
     * target rotation degrees. Returns a validated fallback when the orientation is
     * {@link OrientationEventListener#ORIENTATION_UNKNOWN}.
     */
    public static int orientationDegreesToTargetRotationDegrees(
            int orientationDegrees, int fallbackDegrees) {
        if (orientationDegrees == OrientationEventListener.ORIENTATION_UNKNOWN) {
            return normalizeDegrees(fallbackDegrees);
        }
        int normalized = ((orientationDegrees % 360) + 360) % 360;
        if (normalized >= 45 && normalized < 135) {
            return 270;
        }
        if (normalized >= 135 && normalized < 225) {
            return 180;
        }
        if (normalized >= 225 && normalized < 315) {
            return 90;
        }
        return 0;
    }

    /**
     * Normalizes multiples of 90 degrees (including negative or wrapped angles) into {@code 0},
     * {@code 90}, {@code 180}, or {@code 270}, falling back cleanly to {@code 0} for non-multiples.
     */
    public static int normalizeDegrees(int degrees) {
        int mod = ((degrees % 360) + 360) % 360;
        if (CameraErrorMapper.isValidRotationDegrees(mod)) {
            return mod;
        }
        return 0;
    }
}
