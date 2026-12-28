package org.angenesis.eln.picker;

import java.io.IOException;
import java.io.InputStream;

/**
 * Abstract read-only source for a single picker selection item.
 */
public interface UriSource {
    String scheme();

    UriSourceMetadata inspectMetadata() throws IOException;

    InputStream openInputStream() throws IOException;
}
