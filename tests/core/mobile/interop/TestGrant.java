package org.angenesis.eln.session;

import java.io.IOException;
import org.angenesis.eln.drafts.ReceiptJson;

/** In-process vault double, real transport. Secrets never enter argv or diagnostic strings. */
public final class TestGrant implements DeviceChannel.Credentials, AutoCloseable {
    private final DeviceTransport transport;
    private String saved;
    private final String bearer;
    public final SessionFence fence = new SessionFence();
    private final SessionFence.Partition partition;
    private final long prompt, maximum, expires;

    public TestGrant(int port, String certificate, String login, String user, String space) throws Exception {
        transport = new DeviceTransport(port, certificate);
        var result = transport.login(login);
        if (result.status() != 201) throw new IOException("login");
        saved = result.body();
        var payload = ReceiptJson.parse(saved);
        bearer = payload.getString("token");
        expires = java.time.Instant.parse(payload.getString("expiresAt")).toEpochMilli();
        var session = payload.getJSONObject("session");
        if (!user.equals(session.getString("userId")) || !space.equals(session.getString("spaceId"))) {
            throw new IOException("identity");
        }
        partition = new SessionFence.Partition("synthetic", user, space);
        maximum = session.getLong("maxFileBytes");
        prompt = session.getLong("promptBytes");
    }

    public SessionFence.Lease reopen() throws Exception {
        return fence.resume(fence.lock(), partition, expires, System.currentTimeMillis(), maximum, prompt);
    }

    public DeviceChannel channel(SessionFence.Lease lease) throws Exception {
        return channel(lease, () -> {});
    }

    public DeviceChannel channel(SessionFence.Lease lease, Runnable beforeRequest) throws Exception {
        return new DeviceChannel("synthetic", fence, lease, this, (request, token) -> {
            beforeRequest.run();
            return request.run(transport, token);
        });
    }

    @Override public boolean revoking() { return false; }
    @Override public String load() { return saved; }
    @Override public void clear() { saved = null; }
    @Override public void close() throws Exception {
        fence.lock();
        if (transport.logout(bearer).status() != 204) throw new IOException("logout");
    }
}
