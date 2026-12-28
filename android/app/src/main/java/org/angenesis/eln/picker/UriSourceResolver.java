package org.angenesis.eln.picker;

import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Resolves picker item handles into {@link UriSource} instances and provides pure-Java
 * metadata normalization helpers compatible with Android API 24+.
 */
public interface UriSourceResolver<T> {
    String FALLBACK_MEDIA_TYPE = "application/octet-stream";
    int MAX_NAME_CODE_POINTS = 255;

    UriSource resolve(T handle);

    static int countCodePoints(String value) {
        if (value == null || value.isEmpty()) {
            return 0;
        }
        int count = 0;
        int length = value.length();
        for (int i = 0; i < length; i++) {
            char ch = value.charAt(i);
            if (Character.isHighSurrogate(ch)
                    && i + 1 < length
                    && Character.isLowSurrogate(value.charAt(i + 1))) {
                i++;
            }
            count++;
        }
        return count;
    }

    static String normalizeMediaType(String rawMediaType, String displayName) {
        String normalized = tryNormalizeRawMediaType(rawMediaType);
        if (normalized != null) {
            return normalized;
        }
        String inferred = inferMediaTypeFromDisplayName(displayName);
        if (inferred != null) {
            return inferred;
        }
        return FALLBACK_MEDIA_TYPE;
    }

    static String normalizeDisplayName(
            String rawName, int selectionIndex, String normalizedMediaType) {
        if (rawName == null) {
            return fallbackDisplayName(selectionIndex, normalizedMediaType);
        }
        String sanitized = trimAllWhitespace(stripControlAndUnpairedSurrogates(rawName));
        if (sanitized.isEmpty() || isUriLike(sanitized)) {
            return fallbackDisplayName(selectionIndex, normalizedMediaType);
        }
        int lastSep = Math.max(sanitized.lastIndexOf('/'), sanitized.lastIndexOf('\\'));
        String candidate =
                lastSep >= 0 ? trimAllWhitespace(sanitized.substring(lastSep + 1)) : sanitized;
        if (candidate.isEmpty()
                || ".".equals(candidate)
                || "..".equals(candidate)
                || isWhitespaceOnly(candidate)) {
            return fallbackDisplayName(selectionIndex, normalizedMediaType);
        }
        if (countCodePoints(candidate) <= MAX_NAME_CODE_POINTS) {
            return candidate;
        }
        return truncateDisplayName(candidate);
    }

    private static String tryNormalizeRawMediaType(String rawMediaType) {
        if (rawMediaType == null || containsControlOrSurrogate(rawMediaType)) {
            return null;
        }
        String trimmed = rawMediaType.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        int semi = trimmed.indexOf(';');
        String base = semi >= 0 ? trimmed.substring(0, semi).trim() : trimmed;
        if (base.isEmpty()) {
            return null;
        }
        String lower = base.toLowerCase(Locale.ROOT);
        if ("*/*".equals(lower) || countCodePoints(lower) > MAX_NAME_CODE_POINTS) {
            return null;
        }
        int slash = lower.indexOf('/');
        if (slash <= 0 || slash >= lower.length() - 1) {
            return null;
        }
        if (lower.indexOf('/', slash + 1) >= 0) {
            return null;
        }
        String type = lower.substring(0, slash);
        String subtype = lower.substring(slash + 1);
        if (!isValidMimeToken(type) || !isValidMimeToken(subtype)) {
            return null;
        }
        return lower;
    }

    private static boolean containsControlOrSurrogate(String value) {
        int length = value.length();
        for (int i = 0; i < length; i++) {
            char ch = value.charAt(i);
            if (Character.isISOControl(ch)
                    || Character.getType(ch) == Character.FORMAT
                    || Character.isSurrogate(ch)) {
                return true;
            }
        }
        return false;
    }

    private static boolean isValidMimeToken(String token) {
        if (token.isEmpty()) {
            return false;
        }
        int length = token.length();
        for (int i = 0; i < length; i++) {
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

    private static String inferMediaTypeFromDisplayName(String displayName) {
        if (displayName == null) {
            return null;
        }
        String sanitized = trimAllWhitespace(stripControlAndUnpairedSurrogates(displayName));
        if (sanitized.isEmpty() || isUriLike(sanitized)) {
            return null;
        }
        int lastSep = Math.max(sanitized.lastIndexOf('/'), sanitized.lastIndexOf('\\'));
        String baseName =
                lastSep >= 0 ? trimAllWhitespace(sanitized.substring(lastSep + 1)) : sanitized;
        int lastDot = baseName.lastIndexOf('.');
        if (lastDot <= 0 || lastDot >= baseName.length() - 1) {
            return null;
        }
        String ext = baseName.substring(lastDot + 1).toLowerCase(Locale.ROOT);
        return ExtensionMediaTypes.MAP.get(ext);
    }

    private static String stripControlAndUnpairedSurrogates(String input) {
        int length = input.length();
        StringBuilder out = new StringBuilder(length);
        for (int i = 0; i < length; i++) {
            char ch = input.charAt(i);
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 < length && Character.isLowSurrogate(input.charAt(i + 1))) {
                    char low = input.charAt(i + 1);
                    int cp = Character.toCodePoint(ch, low);
                    i++;
                    if (Character.isISOControl(cp) || Character.getType(cp) == Character.FORMAT) {
                        continue;
                    }
                    out.append(ch).append(low);
                }
                continue;
            }
            if (Character.isLowSurrogate(ch)) {
                continue;
            }
            if (Character.isISOControl(ch) || Character.getType(ch) == Character.FORMAT) {
                continue;
            }
            out.append(ch);
        }
        return out.toString();
    }

    private static boolean isUriLike(String value) {
        String lower = value.toLowerCase(Locale.ROOT);
        if (lower.startsWith("content:")
                || lower.startsWith("file:")
                || lower.startsWith("data:")
                || lower.startsWith("blob:")
                || lower.startsWith("android.resource:")) {
            return true;
        }
        int schemeEnd = lower.indexOf("://");
        if (schemeEnd <= 0) {
            return false;
        }
        char first = lower.charAt(0);
        if (first < 'a' || first > 'z') {
            return false;
        }
        for (int i = 1; i < schemeEnd; i++) {
            char ch = lower.charAt(i);
            boolean validSchemeChar =
                    (ch >= 'a' && ch <= 'z')
                            || (ch >= '0' && ch <= '9')
                            || ch == '+'
                            || ch == '.'
                            || ch == '-';
            if (!validSchemeChar) {
                return false;
            }
        }
        return true;
    }

    private static boolean isAnyWhitespace(char ch) {
        return Character.isWhitespace(ch) || Character.isSpaceChar(ch);
    }

    private static String trimAllWhitespace(String value) {
        int start = 0;
        int end = value.length();
        while (start < end && isAnyWhitespace(value.charAt(start))) {
            start++;
        }
        while (end > start && isAnyWhitespace(value.charAt(end - 1))) {
            end--;
        }
        return (start == 0 && end == value.length()) ? value : value.substring(start, end);
    }

    private static boolean isWhitespaceOnly(String value) {
        int length = value.length();
        for (int i = 0; i < length; i++) {
            if (!isAnyWhitespace(value.charAt(i))) {
                return false;
            }
        }
        return true;
    }

    private static boolean containsWhitespace(String value) {
        int length = value.length();
        for (int i = 0; i < length; i++) {
            if (isAnyWhitespace(value.charAt(i))) {
                return true;
            }
        }
        return false;
    }

    private static String truncateDisplayName(String candidate) {
        int lastDot = candidate.lastIndexOf('.');
        if (lastDot > 0 && lastDot < candidate.length() - 1) {
            String extSuffix = candidate.substring(lastDot);
            int extCodePoints = countCodePoints(extSuffix);
            if (extCodePoints >= 2 && extCodePoints <= 16 && !containsWhitespace(extSuffix)) {
                int maxStemCodePoints = MAX_NAME_CODE_POINTS - extCodePoints;
                String stem = truncateToCodePoints(candidate.substring(0, lastDot), maxStemCodePoints);
                return stem + extSuffix;
            }
        }
        return truncateToCodePoints(candidate, MAX_NAME_CODE_POINTS);
    }

    private static String truncateToCodePoints(String value, int maxCodePoints) {
        if (maxCodePoints <= 0 || value.isEmpty()) {
            return "";
        }
        int length = value.length();
        int index = 0;
        int count = 0;
        while (index < length && count < maxCodePoints) {
            char ch = value.charAt(index);
            if (Character.isHighSurrogate(ch)
                    && index + 1 < length
                    && Character.isLowSurrogate(value.charAt(index + 1))) {
                index += 2;
            } else {
                index += 1;
            }
            count++;
        }
        return value.substring(0, index);
    }

    private static String fallbackDisplayName(int selectionIndex, String normalizedMediaType) {
        int displayNumber = Math.max(0, selectionIndex) + 1;
        return "import-" + displayNumber + extensionFromMediaType(normalizedMediaType);
    }

    private static String extensionFromMediaType(String mediaType) {
        if (mediaType == null) {
            return ".bin";
        }
        String normalized = mediaType.trim().toLowerCase(Locale.ROOT);
        int semi = normalized.indexOf(';');
        if (semi >= 0) {
            normalized = normalized.substring(0, semi).trim();
        }
        return switch (normalized) {
            case "image/jpeg" -> ".jpg";
            case "image/png" -> ".png";
            case "image/webp" -> ".webp";
            case "image/gif" -> ".gif";
            case "image/heic" -> ".heic";
            case "image/heif" -> ".heif";
            case "image/bmp" -> ".bmp";
            case "application/pdf" -> ".pdf";
            case "text/plain" -> ".txt";
            case "text/csv" -> ".csv";
            case "text/tab-separated-values" -> ".tsv";
            case "application/json" -> ".json";
            case "text/markdown" -> ".md";
            case "video/mp4" -> ".mp4";
            case "application/zip" -> ".zip";
            default -> ".bin";
        };
    }

    final class ExtensionMediaTypes {
        static final Map<String, String> MAP = buildMap();

        private ExtensionMediaTypes() {}

        private static Map<String, String> buildMap() {
            Map<String, String> map = new HashMap<>(24);
            map.put("jpg", "image/jpeg");
            map.put("jpeg", "image/jpeg");
            map.put("png", "image/png");
            map.put("webp", "image/webp");
            map.put("gif", "image/gif");
            map.put("heic", "image/heic");
            map.put("heif", "image/heif");
            map.put("bmp", "image/bmp");
            map.put("pdf", "application/pdf");
            map.put("txt", "text/plain");
            map.put("csv", "text/csv");
            map.put("tsv", "text/tab-separated-values");
            map.put("json", "application/json");
            map.put("md", "text/markdown");
            map.put("mp4", "video/mp4");
            map.put("zip", "application/zip");
            return Collections.unmodifiableMap(map);
        }
    }
}
