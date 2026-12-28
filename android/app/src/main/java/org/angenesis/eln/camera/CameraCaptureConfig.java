package org.angenesis.eln.camera;

import java.util.Locale;
import java.util.Objects;
import java.util.regex.Pattern;

/**
 * Immutable configuration and naming policy for continuous camera capture sessions.
 */
public final class CameraCaptureConfig {
    public static final int DEFAULT_MAX_SHOTS = 50;
    public static final int MAX_ALLOWED_SHOTS = 200;
    public static final long DEFAULT_PROMPT_THRESHOLD_BYTES = 25L * 1024L * 1024L;
    public static final long DEFAULT_MAX_FILE_BYTES = 100L * 1024L * 1024L;
    public static final String DEFAULT_MEDIA_TYPE = "image/jpeg";
    public static final String DEFAULT_FILENAME_PREFIX = "camera-page";
    public static final int DEFAULT_JPEG_QUALITY = 95;

    private static final int MAX_MEDIA_TYPE_CODE_POINTS = 255;
    private static final Pattern FILENAME_PREFIX_PATTERN =
            Pattern.compile("^[A-Za-z0-9._-]{1,64}$");

    private final int maxShots;
    private final long promptThresholdBytes;
    private final long maxFileBytes;
    private final String mediaType;
    private final String filenamePrefix;
    private final int jpegQuality;

    public static CameraCaptureConfig defaults() {
        return new CameraCaptureConfig(
                DEFAULT_MAX_SHOTS,
                DEFAULT_PROMPT_THRESHOLD_BYTES,
                DEFAULT_MAX_FILE_BYTES,
                DEFAULT_MEDIA_TYPE,
                DEFAULT_FILENAME_PREFIX,
                DEFAULT_JPEG_QUALITY);
    }

    public CameraCaptureConfig(
            int maxShots,
            long promptThresholdBytes,
            long maxFileBytes,
            String mediaType,
            String filenamePrefix,
            int jpegQuality) {
        if (maxShots < 1 || maxShots > MAX_ALLOWED_SHOTS) {
            throw new IllegalArgumentException("INVALID_MAX_SHOTS");
        }
        if (promptThresholdBytes <= 0L) {
            throw new IllegalArgumentException("INVALID_PROMPT_THRESHOLD_BYTES");
        }
        if (maxFileBytes < promptThresholdBytes) {
            throw new IllegalArgumentException("INVALID_MAX_FILE_BYTES");
        }
        if (!isValidMediaType(mediaType)) {
            throw new IllegalArgumentException("INVALID_MEDIA_TYPE");
        }
        if (!isValidFilenamePrefix(filenamePrefix)) {
            throw new IllegalArgumentException("INVALID_FILENAME_PREFIX");
        }
        if (jpegQuality < 1 || jpegQuality > 100) {
            throw new IllegalArgumentException("INVALID_JPEG_QUALITY");
        }
        this.maxShots = maxShots;
        this.promptThresholdBytes = promptThresholdBytes;
        this.maxFileBytes = maxFileBytes;
        this.mediaType = mediaType;
        this.filenamePrefix = filenamePrefix;
        this.jpegQuality = jpegQuality;
    }

    public int maxShots() {
        return maxShots;
    }

    public long promptThresholdBytes() {
        return promptThresholdBytes;
    }

    public long maxFileBytes() {
        return maxFileBytes;
    }

    public String mediaType() {
        return mediaType;
    }

    public String filenamePrefix() {
        return filenamePrefix;
    }

    public int jpegQuality() {
        return jpegQuality;
    }

    public String formatDisplayName(int position, int attemptNumber) {
        if (position < 0) {
            throw new IllegalArgumentException("INVALID_POSITION");
        }
        if (attemptNumber < 1) {
            throw new IllegalArgumentException("INVALID_ATTEMPT_NUMBER");
        }
        long oneBasedIndex = (long) position + 1L;
        if (attemptNumber == 1) {
            return String.format(Locale.ROOT, "%s-%03d.jpg", filenamePrefix, oneBasedIndex);
        }
        return String.format(
                Locale.ROOT, "%s-%03d-r%d.jpg", filenamePrefix, oneBasedIndex, attemptNumber);
    }

    private static boolean isValidMediaType(String value) {
        if (value == null || value.trim().isEmpty()) {
            return false;
        }
        if (value.codePointCount(0, value.length()) > MAX_MEDIA_TYPE_CODE_POINTS) {
            return false;
        }
        int slashIndex = value.indexOf('/');
        if (slashIndex <= 0 || slashIndex >= value.length() - 1) {
            return false;
        }
        for (int i = 0; i < value.length(); ) {
            int codePoint = value.codePointAt(i);
            if (codePoint == 0 || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
                return false;
            }
            if (Character.isWhitespace(codePoint)
                    || Character.isSpaceChar(codePoint)
                    || codePoint == '\uFEFF') {
                return false;
            }
            i += Character.charCount(codePoint);
        }
        return true;
    }

    private static boolean isValidFilenamePrefix(String value) {
        if (value == null || value.trim().isEmpty()) {
            return false;
        }
        if (".".equals(value) || "..".equals(value)) {
            return false;
        }
        return FILENAME_PREFIX_PATTERN.matcher(value).matches();
    }

    @Override
    public boolean equals(Object o) {
        if (this == o) {
            return true;
        }
        if (!(o instanceof CameraCaptureConfig)) {
            return false;
        }
        CameraCaptureConfig that = (CameraCaptureConfig) o;
        return maxShots == that.maxShots
                && promptThresholdBytes == that.promptThresholdBytes
                && maxFileBytes == that.maxFileBytes
                && jpegQuality == that.jpegQuality
                && mediaType.equals(that.mediaType)
                && filenamePrefix.equals(that.filenamePrefix);
    }

    @Override
    public int hashCode() {
        return Objects.hash(
                maxShots,
                promptThresholdBytes,
                maxFileBytes,
                mediaType,
                filenamePrefix,
                jpegQuality);
    }

    @Override
    public String toString() {
        return "CameraCaptureConfig{maxShots="
                + maxShots
                + ", promptThresholdBytes="
                + promptThresholdBytes
                + ", maxFileBytes="
                + maxFileBytes
                + ", mediaType="
                + mediaType
                + ", jpegQuality="
                + jpegQuality
                + "}";
    }
}
