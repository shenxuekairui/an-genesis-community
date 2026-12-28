package org.angenesis.eln.camera;

import java.io.OutputStream;

/**
 * Pure-JVM abstraction over the platform camera capture backend (e.g. CameraX).
 */
public interface CameraCaptureBackend {
    interface CaptureHandle {
        void cancel();

        CaptureHandle NOOP = () -> {};
    }

    interface CaptureCallback {
        void onStreamWritten();

        void onCaptureError(CameraErrorCode errorCode);
    }

    void setTargetRotationDegrees(int rotationDegrees);

    void pausePreview();

    void resumePreview();

    void release();

    CaptureHandle takePictureToStream(
            OutputStream target, int rotationDegrees, CaptureCallback callback);
}
