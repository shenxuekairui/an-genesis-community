package org.angenesis.eln.picker;

import android.content.Context;
import android.os.Build;
import android.os.ext.SdkExtensions;
import android.provider.MediaStore;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.RequiresApi;
import java.util.Objects;

/**
 * Snapshot of platform picker capabilities used to plan a picker launch.
 *
 * <p>{@code photoPickerMaxLimit == 0} indicates an unknown limit or no platform clamp.
 */
public record PickerCapabilities(
        int sdkInt,
        boolean photoPickerAvailable,
        int photoPickerMaxLimit) {

    public PickerCapabilities {
        if (sdkInt < 1) {
            throw new IllegalArgumentException("sdkInt must be >= 1");
        }
        if (photoPickerMaxLimit < 0) {
            throw new IllegalArgumentException("photoPickerMaxLimit must be >= 0");
        }
    }

    public static PickerCapabilities detect(Context context) {
        Objects.requireNonNull(context, "context");
        boolean photoPickerAvailable =
                ActivityResultContracts.PickVisualMedia.isPhotoPickerAvailable(context);
        int maxLimit = detectPhotoPickerMaxLimit();
        return new PickerCapabilities(Build.VERSION.SDK_INT, photoPickerAvailable, maxLimit);
    }

    static int detectPhotoPickerMaxLimit() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return Api30Helper.getPickImagesMaxLimit();
        }
        return 0;
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private static final class Api30Helper {
        private Api30Helper() {}

        static int getPickImagesMaxLimit() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    || SdkExtensions.getExtensionVersion(Build.VERSION_CODES.R) >= 2) {
                return Math.max(0, MediaStore.getPickImagesMaxLimit());
            }
            return 0;
        }
    }
}
