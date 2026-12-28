package org.angenesis.eln.picker;

import java.io.IOException;

/**
 * Signals cooperative operation cancellation translated from Android
 * {@code android.os.OperationCanceledException} without mutating thread interrupt state.
 */
final class PickerOperationCanceledIOException extends IOException {
    private static final long serialVersionUID = 1L;

    PickerOperationCanceledIOException(String message) {
        super(message);
    }

    PickerOperationCanceledIOException(String message, Throwable cause) {
        super(message, cause);
    }
}
