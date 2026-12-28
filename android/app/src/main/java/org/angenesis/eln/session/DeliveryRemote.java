package org.angenesis.eln.session;

import java.io.IOException;
import java.io.InputStream;
import java.util.UUID;
import org.angenesis.eln.session.DeviceTransport.Reply;

/** Bound to one authenticated native session. Never accepts URLs or WebView credentials. */
public interface DeliveryRemote {
    Reply preflight() throws IOException;
    Reply createSource(UUID key, String json) throws IOException;
    Reply sourceReceipt(UUID sourceId) throws IOException;
    Reply sourceDetail(UUID sourceId) throws IOException;
    /** Takes ownership of the stream, including when the session has expired. */
    Reply uploadOriginal(UUID key, UUID sourceId, UUID fileId, InputStream original, long bytes) throws IOException;
    Reply createRecord(UUID key, String json) throws IOException;
    Reply recordHistory(UUID recordId) throws IOException;
    Reply patchBody(UUID key, UUID recordId, String json) throws IOException;
}
