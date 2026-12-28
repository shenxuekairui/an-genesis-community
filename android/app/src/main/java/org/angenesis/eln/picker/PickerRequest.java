package org.angenesis.eln.picker;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Objects;

/**
 * Immutable, validated request describing a native media or document selection.
 */
public record PickerRequest(
        PickerMode mode,
        List<String> mimeTypes,
        int maxItems,
        boolean forceSafFallback) {

    public static final int DEFAULT_MAX_ITEMS = 50;

    public PickerRequest {
        Objects.requireNonNull(mode, "mode");
        if (maxItems < 1) {
            throw new IllegalArgumentException("maxItems must be >= 1");
        }
        if (mimeTypes == null || mimeTypes.isEmpty()) {
            mimeTypes = defaultMimeTypes(mode);
        } else {
            mimeTypes = sanitizeMimeTypes(mimeTypes);
        }
    }

    public static PickerRequest visualMedia() {
        return new PickerRequest(
                PickerMode.VISUAL_MEDIA,
                Collections.singletonList("image/*"),
                DEFAULT_MAX_ITEMS,
                false);
    }

    public static PickerRequest visualMedia(int maxItems) {
        return new PickerRequest(
                PickerMode.VISUAL_MEDIA,
                Collections.singletonList("image/*"),
                maxItems,
                false);
    }

    public static PickerRequest visualMediaWithSafFallback(int maxItems) {
        return new PickerRequest(
                PickerMode.VISUAL_MEDIA,
                Collections.singletonList("image/*"),
                maxItems,
                true);
    }

    public static PickerRequest documents() {
        return new PickerRequest(
                PickerMode.DOCUMENTS,
                Collections.singletonList("*/*"),
                DEFAULT_MAX_ITEMS,
                false);
    }

    public static PickerRequest documents(List<String> mimeTypes, int maxItems) {
        return new PickerRequest(PickerMode.DOCUMENTS, mimeTypes, maxItems, false);
    }

    public boolean isMultiSelect() {
        return maxItems > 1;
    }

    private static List<String> defaultMimeTypes(PickerMode mode) {
        switch (mode) {
            case VISUAL_MEDIA:
                return Collections.singletonList("image/*");
            case DOCUMENTS:
                return Collections.singletonList("*/*");
            default:
                throw new IllegalArgumentException("Unsupported picker mode: " + mode);
        }
    }

    private static List<String> sanitizeMimeTypes(List<String> rawTypes) {
        var unique = new LinkedHashSet<String>(rawTypes.size());
        for (String raw : rawTypes) {
            unique.add(validateMimeType(raw));
        }
        return Collections.unmodifiableList(new ArrayList<>(unique));
    }

    private static String validateMimeType(String raw) {
        if (raw == null) {
            throw new IllegalArgumentException("MIME type entry must not be null");
        }
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (Character.isISOControl(c)) {
                throw new IllegalArgumentException("MIME type contains control characters");
            }
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            throw new IllegalArgumentException("MIME type entry must not be empty");
        }
        String normalized = trimmed.toLowerCase(Locale.ROOT);
        int slash = normalized.indexOf('/');
        if (slash <= 0
                || slash >= normalized.length() - 1
                || normalized.indexOf('/', slash + 1) >= 0) {
            throw new IllegalArgumentException("Invalid MIME type: " + trimmed);
        }
        String type = normalized.substring(0, slash);
        String subtype = normalized.substring(slash + 1);
        if ("*".equals(type)) {
            if (!"*".equals(subtype)) {
                throw new IllegalArgumentException("Invalid wildcard MIME type: " + trimmed);
            }
            return "*/*";
        }
        if (!isValidMimeToken(type)) {
            throw new IllegalArgumentException("Invalid MIME type: " + trimmed);
        }
        if (!"*".equals(subtype) && !isValidMimeToken(subtype)) {
            throw new IllegalArgumentException("Invalid MIME subtype: " + trimmed);
        }
        return normalized;
    }

    private static boolean isValidMimeToken(String token) {
        if (token.isEmpty()) {
            return false;
        }
        for (int i = 0; i < token.length(); i++) {
            char ch = token.charAt(i);
            if (ch <= 0x20 || ch >= 0x7F) {
                return false;
            }
            if (isMimeTspecialOrWildcard(ch)) {
                return false;
            }
        }
        return true;
    }

    private static boolean isMimeTspecialOrWildcard(char ch) {
        return switch (ch) {
            case '(', ')', '<', '>', '@', ',', ';', ':', '\\', '"', '/', '[', ']', '?', '=', '*' ->
                    true;
            default -> false;
        };
    }
}
