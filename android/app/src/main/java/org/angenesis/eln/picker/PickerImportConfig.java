package org.angenesis.eln.picker;

/**
 * Limits and streaming parameters for N07 picker imports.
 * Defaults align with the ELN 25 MiB soft prompt threshold and 100 MiB hard single-file limit.
 */
public record PickerImportConfig(
        long promptBytes,
        long maxFileBytes,
        int maxItems,
        long maxBatchBytes,
        int bufferSizeBytes,
        boolean allowOverPromptThreshold
) {
    public static final long DEFAULT_PROMPT_BYTES = 26_214_400L;
    public static final long DEFAULT_MAX_FILE_BYTES = 104_857_600L;
    public static final int DEFAULT_MAX_ITEMS = 50;
    public static final long UNLIMITED_BATCH_BYTES = 0L;
    public static final int DEFAULT_BUFFER_SIZE_BYTES = 65_536;
    public static final int MIN_BUFFER_SIZE_BYTES = 1024;
    public static final int MAX_BUFFER_SIZE_BYTES = 1_048_576;

    public PickerImportConfig {
        if (promptBytes < 0L) {
            throw new IllegalArgumentException("promptBytes must be >= 0");
        }
        if (maxFileBytes < 1L) {
            throw new IllegalArgumentException("maxFileBytes must be >= 1");
        }
        if (promptBytes > maxFileBytes) {
            throw new IllegalArgumentException("promptBytes must be <= maxFileBytes");
        }
        if (maxItems < 1) {
            throw new IllegalArgumentException("maxItems must be >= 1");
        }
        if (maxBatchBytes < 0L) {
            throw new IllegalArgumentException("maxBatchBytes must be >= 0");
        }
        if (bufferSizeBytes < MIN_BUFFER_SIZE_BYTES || bufferSizeBytes > MAX_BUFFER_SIZE_BYTES) {
            throw new IllegalArgumentException(
                    "bufferSizeBytes must be within ["
                            + MIN_BUFFER_SIZE_BYTES
                            + ", "
                            + MAX_BUFFER_SIZE_BYTES
                            + "]");
        }
    }

    public static PickerImportConfig defaults() {
        return new PickerImportConfig(
                DEFAULT_PROMPT_BYTES,
                DEFAULT_MAX_FILE_BYTES,
                DEFAULT_MAX_ITEMS,
                UNLIMITED_BATCH_BYTES,
                DEFAULT_BUFFER_SIZE_BYTES,
                true);
    }

    public static PickerImportConfig withLimits(long promptBytes, long maxFileBytes) {
        return new PickerImportConfig(
                promptBytes,
                maxFileBytes,
                DEFAULT_MAX_ITEMS,
                UNLIMITED_BATCH_BYTES,
                DEFAULT_BUFFER_SIZE_BYTES,
                true);
    }
}
