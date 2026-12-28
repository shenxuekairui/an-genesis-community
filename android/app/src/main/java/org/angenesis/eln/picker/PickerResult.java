package org.angenesis.eln.picker;

import android.net.Uri;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Objects;

/**
 * Normalized outcome of a native picker activity result.
 *
 * <p>Elements in {@code uris} may be {@code null} to preserve exact selection indices for non-URI
 * {@code ClipData} entries so downstream import reports per-item failures without shifting
 * subsequent indices.
 */
public record PickerResult(
        boolean cancelled,
        PickerTransport transport,
        List<Uri> uris) {

    public PickerResult {
        Objects.requireNonNull(transport, "transport");
        if (uris == null || uris.isEmpty()) {
            uris = Collections.emptyList();
        } else {
            uris = Collections.unmodifiableList(new ArrayList<>(uris));
        }
        if (cancelled != uris.isEmpty()) {
            throw new IllegalArgumentException(
                    cancelled
                            ? "cancelled PickerResult must have empty uris"
                            : "non-cancelled PickerResult must have non-empty uris");
        }
    }

    public static PickerResult cancelled(PickerTransport transport) {
        return new PickerResult(true, transport, Collections.emptyList());
    }

    public static PickerResult selected(PickerTransport transport, List<Uri> uris) {
        return new PickerResult(false, transport, uris);
    }

    public boolean isEmpty() {
        return uris.isEmpty();
    }

    public int invalidItemCount() {
        int invalid = 0;
        for (Object uri : uris) {
            if (uri == null) {
                invalid++;
            }
        }
        return invalid;
    }

    public int validUriCount() {
        return uris.size() - invalidItemCount();
    }

    public boolean hasInvalidItems() {
        return invalidItemCount() > 0;
    }

    @Override
    public String toString() {
        return "PickerResult[cancelled="
                + cancelled
                + ", transport="
                + transport
                + ", itemCount="
                + uris.size()
                + ", invalidItemCount="
                + invalidItemCount()
                + "]";
    }
}
