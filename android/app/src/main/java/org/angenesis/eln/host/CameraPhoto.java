package org.angenesis.eln.host;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;

import org.angenesis.eln.drafts.DeviceDraftsPlugin;

import java.io.BufferedInputStream;
import java.io.IOException;

/** Read only a committed camera JPEG. Never give the decoder a filesystem path. */
final class CameraPhoto {
    private static final int HEADER_LIMIT = 256 * 1024;
    private static final int MAX_EDGE = 1600;

    static int sample(int width, int height) throws IOException {
        if (width <= 0 || height <= 0) throw new IOException("INVALID_PHOTO");
        int factor = 1;
        while (Math.max(width, height) > (long) MAX_EDGE * factor) factor *= 2;
        return factor;
    }

    static Bitmap load(Context app, String generation, String id) throws IOException {
        var options = new BitmapFactory.Options();
        int orientation;
        try (var in = new BufferedInputStream(DeviceDraftsPlugin.openOriginal(app, generation, id))) {
            in.mark(HEADER_LIMIT);
            options.inJustDecodeBounds = true;
            BitmapFactory.decodeStream(in, null, options);
            options.inSampleSize = sample(options.outWidth, options.outHeight);
            in.reset();
            orientation = new ExifInterface(in).getAttributeInt(
                    ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
        }
        options.inJustDecodeBounds = false;
        try (var in = DeviceDraftsPlugin.openOriginal(app, generation, id)) {
            Bitmap decoded = BitmapFactory.decodeStream(in, null, options);
            if (decoded == null) throw new IOException("INVALID_PHOTO");
            return orient(decoded, orientation);
        }
    }

    // CameraX may already have rotated the pixels. Only apply the stored EXIF transform.
    record Transform(int degrees, boolean mirrorAfterRotation) {}

    static Transform transform(int orientation) {
        return switch (orientation) {
            case ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> new Transform(0, true);
            case ExifInterface.ORIENTATION_ROTATE_180 -> new Transform(180, false);
            case ExifInterface.ORIENTATION_FLIP_VERTICAL -> new Transform(180, true);
            case ExifInterface.ORIENTATION_TRANSPOSE -> new Transform(90, true);
            case ExifInterface.ORIENTATION_ROTATE_90 -> new Transform(90, false);
            case ExifInterface.ORIENTATION_TRANSVERSE -> new Transform(270, true);
            case ExifInterface.ORIENTATION_ROTATE_270 -> new Transform(270, false);
            default -> new Transform(0, false);
        };
    }

    private static Bitmap orient(Bitmap source, int orientation) {
        Transform transform = transform(orientation);
        if (transform.degrees() == 0 && !transform.mirrorAfterRotation()) return source;
        Matrix matrix = new Matrix();
        matrix.setRotate(transform.degrees());
        if (transform.mirrorAfterRotation()) matrix.postScale(-1, 1);
        Bitmap result = Bitmap.createBitmap(source, 0, 0, source.getWidth(), source.getHeight(), matrix, true);
        if (result != source) source.recycle();
        return result;
    }
}
