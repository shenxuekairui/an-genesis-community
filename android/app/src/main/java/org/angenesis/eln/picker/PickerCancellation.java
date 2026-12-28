package org.angenesis.eln.picker;

import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Cooperative cancellation probe checked before and during streaming picker imports.
 */
@FunctionalInterface
public interface PickerCancellation {
    boolean isCancelled();

    static PickerCancellation none() {
        return () -> false;
    }

    static PickerCancellation fromFlag(AtomicBoolean flag) {
        Objects.requireNonNull(flag, "flag");
        return flag::get;
    }
}
