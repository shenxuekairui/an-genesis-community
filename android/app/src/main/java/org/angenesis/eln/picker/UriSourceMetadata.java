package org.angenesis.eln.picker;

/**
 * Raw metadata reported by a URI source prior to normalization.
 * A negative {@code declaredBytes} value indicates an unknown size.
 */
public record UriSourceMetadata(String displayName, String mediaType, long declaredBytes) {
    public static final long UNKNOWN_BYTES = -1L;

    @Override
    public String toString() {
        return "UriSourceMetadata[hasDisplayName="
                + (displayName != null && !displayName.isEmpty())
                + ", hasMediaType="
                + (mediaType != null && !mediaType.isEmpty())
                + ", declaredBytes="
                + declaredBytes
                + "]";
    }
}
