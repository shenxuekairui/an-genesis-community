package org.angenesis.eln.camera;

import java.io.IOException;

/**
 * Cooperative cancellation signal thrown by {@link CameraSinkOutputStream} when an active capture
 * is cancelled mid-stream.
 */
public final class CameraCaptureCancelledIOException extends IOException {
    private static final long serialVersionUID = 1L;

    public CameraCaptureCancelledIOException() {
        super("CANCELLED");
    }
}
