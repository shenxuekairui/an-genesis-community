package org.angenesis.eln.intake;

import java.io.IOException;
import java.io.OutputStream;

/**
 * N03 supplies one session-bound sink per capture/import batch.
 * Use on a worker thread. The caller closes the output before commit and
 * always closes the slot. Interrupted items stay recoverable by the host.
 * FILE_TOO_LARGE and STORAGE_FULL are distinct IOException messages from
 * the host. Stop writing immediately on any failure; never commit a prefix.
 */
public interface IntakeSink {
    Slot begin(int position, String displayName, String mediaType) throws IOException;

    interface Slot extends AutoCloseable {
        OutputStream openOutput() throws IOException;
        Receipt commit() throws IOException;
        @Override void close() throws IOException;
    }

    record Receipt(String localFileId, String name, long bytes, String sha256, String mediaType) {}
}
