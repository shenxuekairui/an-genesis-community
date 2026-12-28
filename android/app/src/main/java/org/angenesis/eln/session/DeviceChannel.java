package org.angenesis.eln.session;

import android.content.Context;
import java.io.IOException;
import java.io.InputStream;
import java.text.SimpleDateFormat;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import org.angenesis.eln.drafts.ReceiptJson;
import org.angenesis.eln.session.DeviceTransport.Reply;
import org.json.JSONObject;

/** Native worker channel for an existing grant. This class cannot sign in or change owners. */
public final class DeviceChannel implements DeliveryRemote {
    interface Credentials {
        boolean revoking() throws IOException;
        String load() throws IOException;
        void clear() throws IOException;
    }

    interface Request { Reply run(DeviceTransport client, String token) throws IOException; }
    interface Wire { Reply send(Request request, String token) throws IOException; }

    private final SessionFence fence;
    private final SessionFence.Lease lease;
    private final Credentials credentials;
    private final String bearer;
    private final UUID grantId;
    private final Wire wire;
    private boolean verified;

    public static DeviceChannel open(Context app, SessionFence.Lease lease) throws IOException {
        String instance = DeviceEndpoint.configured().partitionId();
        var client = DeviceTransport.configured();
        var active = new DeviceVault(app, instance);
        var pending = new DeviceVault(app, instance + ":revoke");
        var credentials = new Credentials() {
            @Override public boolean revoking() throws IOException { return pending.load() != null; }
            @Override public String load() throws IOException { return active.load(); }
            @Override public void clear() throws IOException { active.clear(); }
        };
        return checkedChannel(instance, DeviceSessionPlugin.sessionFence(), lease, credentials,
            (request, token) -> request.run(client, token));
    }

    static DeviceChannel checkedChannel(String instance, SessionFence fence, SessionFence.Lease lease,
                                        Credentials credentials, Wire wire) throws IOException {
        try {
            return new DeviceChannel(instance, fence, lease, credentials, wire);
        } catch (IOException unreadable) {
            // Both the background sender and the interactive bridge must fail closed.
            // A stale job cannot lock a replacement account. Never clear its vault here.
            synchronized (fence) {
                fence.require(lease.generation());
                fence.lock();
            }
            throw new IOException("SESSION_EXPIRED");
        }
    }

    DeviceChannel(String instance, SessionFence fence, SessionFence.Lease lease,
                  Credentials credentials, Wire wire) throws IOException {
        this.fence = fence;
        this.lease = lease;
        this.credentials = credentials;
        this.wire = wire;
        check();
        if (!instance.equals(lease.partition().instanceId())) throw new IOException("STALE_SESSION");
        if (credentials.revoking()) throw new IOException("REVOCATION_PENDING");
        // Each vault read may outlive this lease. Do not start the next read
        // or parse a replacement grant after observing an account transition.
        check();
        String saved = credentials.load();
        check();
        if (saved == null) throw new IOException("SESSION_EXPIRED");
        JSONObject grant = ReceiptJson.parse(saved);
        var format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        String expiry = format.format(new java.util.Date(lease.expiresAt()));
        if (grant.length() != 3 || !expiry.equals(grant.opt("expiresAt")) ||
            !(grant.opt("token") instanceof String token) || !token.matches("[A-Za-z0-9_-]{43}") ||
            !(grant.opt("session") instanceof JSONObject session)) throw new IOException("INVALID_SESSION");
        validate(session);
        grantId = fence.grant();
        check();
        bearer = token;
    }

    private void validate(JSONObject session) throws IOException {
        if (session.length() != 6 || !(session.opt("canInvite") instanceof Boolean) ||
            !(session.opt("aiEnabled") instanceof Boolean) || !(session.opt("maxFileBytes") instanceof Long maximum) ||
            !(session.opt("promptBytes") instanceof Long prompt) || maximum <= 0 || maximum > 9_007_199_254_740_991L ||
            prompt < 0 || prompt > 9_007_199_254_740_991L) throw new IOException("INVALID_SESSION");
        if (!lease.partition().userId().equals(ReceiptJson.id(session.opt("userId"))) ||
            !lease.partition().spaceId().equals(ReceiptJson.id(session.opt("spaceId")))) {
            throw new IOException("SESSION_MISMATCH");
        }
        if (lease.maxFileBytes() != maximum || lease.promptBytes() != prompt) {
            throw new IOException("POLICY_CHANGED");
        }
    }

    private void check() throws IOException {
        synchronized (fence) {
            // Do not ask current() to expire an intervening, still-pending sign-in.
            fence.require(lease.generation());
            fence.check(lease, System.currentTimeMillis());
        }
    }

    private void reject() throws IOException {
        fence.rejectGrant();
        try { credentials.clear(); }
        catch (IOException unavailable) { throw new IOException("SESSION_EXPIRED"); }
    }

    private Reply exchange(Request request, boolean identityCheck) throws IOException {
        check();
        Reply reply;
        try {
            reply = wire.send(request, bearer);
        } catch (IOException failure) {
            check();
            throw failure;
        }
        synchronized (fence) {
            if (!grantId.equals(fence.grant())) throw new IOException("STALE_SESSION");
            if (reply.status() == 401 || reply.status() == 403) {
                boolean current;
                try { check(); current = true; }
                catch (IOException locked) { current = false; }
                reject();
                if (!current) throw new IOException("STALE_SESSION");
                return new Reply(reply.status(), "", null);
            }
            if (identityCheck && reply.status() == 200) {
                // Rejection belongs to this credential even if offline resume
                // rotated the lease while the request was in flight. Policy
                // comparisons, in contrast, apply only to the original lease.
                try {
                    validate(ReceiptJson.parse(reply.body()));
                } catch (IOException invalid) {
                    if ("POLICY_CHANGED".equals(invalid.getMessage())) {
                        check();
                        fence.lock();
                        throw invalid;
                    }
                    reject();
                    throw new IOException("SESSION_EXPIRED");
                }
            }
            check();
            return reply;
        }
    }

    @Override public synchronized Reply preflight() throws IOException {
        verified = false;
        var reply = exchange(DeviceTransport::deliverySession, true);
        if (reply.status() != 200) return reply;
        verified = true;
        return new Reply(200, "", null);
    }

    private synchronized Reply deliver(Request request) throws IOException {
        if (!verified) throw new IOException("PREFLIGHT_REQUIRED");
        return exchange(request, false);
    }

    @Override public Reply createSource(UUID key, String json) throws IOException {
        return deliver((client, token) -> client.createSource(token, key, json));
    }

    @Override public Reply sourceReceipt(UUID sourceId) throws IOException {
        return deliver((client, token) -> client.sourceReceipt(token, sourceId));
    }

    @Override public Reply sourceDetail(UUID sourceId) throws IOException {
        return deliver((client, token) -> client.sourceDetail(token, sourceId));
    }

    @Override public Reply uploadOriginal(UUID key, UUID sourceId, UUID fileId, InputStream original, long bytes)
            throws IOException {
        if (original == null) throw new IOException("INVALID_INPUT");
        boolean[] delegated = {false};
        try {
            if (bytes < 0) throw new IOException("INVALID_INPUT");
            if (bytes > lease.maxFileBytes()) throw new IOException("FILE_TOO_LARGE");
            return deliver((client, token) -> {
                delegated[0] = true;
                return client.uploadOriginal(token, key, sourceId, fileId, original, bytes);
            });
        } finally {
            if (!delegated[0]) {
                try { original.close(); } catch (IOException ignored) { /* preserve denial */ }
            }
        }
    }

    @Override public Reply createRecord(UUID key, String json) throws IOException {
        return deliver((client, token) -> client.createRecord(token, key, json));
    }

    @Override public Reply recordHistory(UUID recordId) throws IOException {
        return deliver((client, token) -> client.recordHistory(token, recordId));
    }

    // A catalog read does not require or create a local delivery receipt.
    public Reply search(String json) throws IOException {
        return deliver((client, token) -> client.search(token, json));
    }

    /** Interactive only. The caller owns the local stream until uploadOriginal takes it. */
    public Reply photo(PhotoAiRequest request, InputStream original) throws IOException {
        if (!lease.generation().toString().equals(request.generation)) throw new IOException("STALE_SESSION");
        if ((original == null) != (request.file == null)) throw new IOException("INVALID_INPUT");
        Reply reply = request.file == null
            ? deliver((client, token) -> client.photo(token, request))
            : uploadOriginal(request.key, request.sourceId, request.id, original, request.file.bytes());
        if (reply.body().contains(bearer)) throw new IOException("DEVICE_RESPONSE");
        return reply;
    }

    @Override public Reply patchBody(UUID key, UUID recordId, String json) throws IOException {
        return deliver((client, token) -> client.patchBody(token, key, recordId, json));
    }
}
