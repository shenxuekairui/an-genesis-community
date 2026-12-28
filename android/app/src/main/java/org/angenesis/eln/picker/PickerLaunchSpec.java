package org.angenesis.eln.picker;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Objects;

/**
 * Resolved launch plan produced by {@link PickerIntents#plan(PickerRequest, PickerCapabilities)}.
 */
public record PickerLaunchSpec(
        PickerTransport transport,
        List<String> mimeTypes,
        boolean allowMultiple,
        int effectiveMaxItems,
        boolean requestOrderedSelection,
        boolean fallbackUsed,
        String fallbackReason) {

    public static final String FALLBACK_PHOTO_PICKER_UNAVAILABLE = "PHOTO_PICKER_UNAVAILABLE";
    public static final String FALLBACK_FORCED_SAF = "FORCED_SAF_FALLBACK";
    public static final String FALLBACK_NON_VISUAL_MIME = "NON_VISUAL_MIME_TYPES";

    public PickerLaunchSpec {
        Objects.requireNonNull(transport, "transport");
        Objects.requireNonNull(mimeTypes, "mimeTypes");
        if (mimeTypes.isEmpty()) {
            throw new IllegalArgumentException("mimeTypes must not be empty");
        }
        var copy = new ArrayList<String>(mimeTypes.size());
        for (String mime : mimeTypes) {
            if (mime == null) {
                throw new IllegalArgumentException(
                        "mimeTypes entries must be non-null and non-empty");
            }
            String trimmed = mime.trim();
            if (trimmed.isEmpty()) {
                throw new IllegalArgumentException(
                        "mimeTypes entries must be non-null and non-empty");
            }
            copy.add(trimmed.toLowerCase(Locale.ROOT));
        }
        mimeTypes = Collections.unmodifiableList(copy);
        if (effectiveMaxItems < 1) {
            throw new IllegalArgumentException("effectiveMaxItems must be >= 1");
        }
        if (effectiveMaxItems == 1 && allowMultiple) {
            throw new IllegalArgumentException(
                    "allowMultiple must be false when effectiveMaxItems == 1");
        }
        if (requestOrderedSelection
                && (transport != PickerTransport.PHOTO_PICKER || !allowMultiple)) {
            throw new IllegalArgumentException(
                    "requestOrderedSelection requires PHOTO_PICKER transport with allowMultiple");
        }
        if (fallbackUsed && (fallbackReason == null || fallbackReason.trim().isEmpty())) {
            throw new IllegalArgumentException(
                    "fallbackReason must be non-empty when fallbackUsed is true");
        }
        if (!fallbackUsed && fallbackReason != null) {
            throw new IllegalArgumentException(
                    "fallbackReason must be null when fallbackUsed is false");
        }
    }
}
