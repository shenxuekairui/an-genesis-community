package org.angenesis.eln.session;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.Proxy;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Collections;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import okhttp3.CookieJar;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okio.BufferedSink;
import okio.ByteString;
import org.angenesis.eln.BuildConfig;

/** Native-only K1/K2/K3 transport. No caller-provided URL, WebView cookies or shared TLS settings. */
public final class DeviceTransport {
    private static final int JSON_LIMIT = 64 * 1024;
    private static final int RESPONSE_LIMIT = 64 * 1024;
    // K3 revisions include full snapshots, which can exceed one command's size.
    private static final int HISTORY_LIMIT = 1024 * 1024;
    // renderSelections caps the aggregate at 16 MiB including base64. Leave
    // room for JSON escaping up to 16 text selections and the preview envelope.
    private static final int PREVIEW_LIMIT = 22 * 1024 * 1024;
    // A 1 MiB model response can expand when indices become full selection references.
    private static final int SUGGESTIONS_LIMIT = 3 * 1024 * 1024;
    private final OkHttpClient client;
    private final X509Certificate anchor;
    private final String base;

    public record Result(int status, String body) {
        // The login result may contain a bearer token.
        @Override public String toString() { return "Result[status=" + status + "]"; }
    }

    public record Reply(int status, String body, String retryAfter) {
        @Override public String toString() { return "Reply[status=" + status + "]"; }
    }

    private static final class RetryHint {
        String value;
    }

    private abstract static class OriginalBody extends RequestBody {}

    public static boolean isConfigured() {
        try {
            DeviceEndpoint.configured();
            return true;
        } catch (IOException unconfigured) {
            return false;
        }
    }

    public static DeviceTransport configured() throws IOException {
        var fixed = DeviceEndpoint.configured().fixed();
        return fixed == null ? new DeviceTransport(18443, BuildConfig.DEV_CERT_BASE64) : new DeviceTransport(fixed);
    }

    private DeviceTransport(FixedServiceOrigin fixed) {
        base = fixed.apiBase();
        anchor = null;
        // Platform DNS, system roots and default hostname verification only.
        client = nativeClient().build();
    }

    private static OkHttpClient.Builder nativeClient() {
        return new OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .cookieJar(CookieJar.NO_COOKIES)
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .addNetworkInterceptor(chain -> {
                var request = chain.request();
                var response = chain.proceed(request);
                if (response.code() == 429 || response.code() == 503) {
                    // Only the outbox schedules retries. Even a plain session GET
                    // would otherwise replay its bearer on 503/0 or overflow parsing.
                    var hint = request.tag(RetryHint.class);
                    if (hint != null) hint.value = response.header("Retry-After");
                    return response.newBuilder().removeHeader("Retry-After").build();
                }
                return response;
            })
            .connectTimeout(5, TimeUnit.SECONDS).readTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS).callTimeout(15, TimeUnit.SECONDS);
    }

    // Debug tests use an ephemeral loopback port and a per-test trust anchor.
    DeviceTransport(int port, String certificateBase64) throws IOException {
        if (!BuildConfig.DEBUG || port < 1 || port > 65535 || certificateBase64 == null || certificateBase64.isEmpty()) {
            throw new IOException("DEVICE_UNCONFIGURED");
        }
        base = "https://localhost:" + port + "/api/v1";
        var pem = ByteString.decodeBase64(certificateBase64);
        if (pem == null) throw new IOException("DEVICE_CERTIFICATE");
        try {
            var certificates = CertificateFactory.getInstance("X.509")
                .generateCertificates(new ByteArrayInputStream(pem.toByteArray()));
            if (certificates.size() != 1) throw new IOException("DEVICE_CERTIFICATE");
            anchor = (X509Certificate) certificates.iterator().next();
            anchor.checkValidity();
            var store = KeyStore.getInstance(KeyStore.getDefaultType());
            store.load(null, null);
            store.setCertificateEntry("dev", anchor);
            var factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            factory.init(store);
            var managers = factory.getTrustManagers();
            if (managers.length != 1 || !(managers[0] instanceof X509TrustManager trust)) {
                throw new IOException("DEVICE_CERTIFICATE");
            }
            var tls = SSLContext.getInstance("TLS");
            tls.init(null, managers, null);
            client = nativeClient()
                .sslSocketFactory(tls.getSocketFactory(), trust)
                .dns(host -> Collections.singletonList(InetAddress.getByAddress(new byte[] {127, 0, 0, 1})))
                .build();
        } catch (GeneralSecurityException error) {
            throw new IOException("DEVICE_CERTIFICATE", error);
        }
    }

    public Result login(String credentialsJson) throws IOException {
        if (credentialsJson == null || credentialsJson.isEmpty() || credentialsJson.length() > 8192 ||
            !StandardCharsets.UTF_8.newEncoder().canEncode(credentialsJson)) {
            throw new IOException("INVALID_INPUT");
        }
        return execute(new Request.Builder().url(base + "/device-sessions").post(once(credentialsJson)));
    }

    public Result current(String token) throws IOException {
        return execute(authenticated("/session", token).get());
    }

    // For restoring a local grant, denial is final as soon as headers arrive.
    Result resumeSession(String token) throws IOException {
        return execute(authenticated("/session", token).get(), true);
    }

    public Result logout(String token) throws IOException {
        return execute(authenticated("/sessions/logout", token).post(once("")));
    }

    Reply deliverySession(String token) throws IOException {
        return send(authenticated("/session", token).get(), RESPONSE_LIMIT);
    }

    public Reply createSource(String token, UUID key, String json) throws IOException {
        return create("/sources", token, key, json);
    }

    public Reply sourceReceipt(String token, UUID sourceId) throws IOException {
        return send(authenticated("/sources/" + id(sourceId) + "/receipt?version=1", token).get(), RESPONSE_LIMIT);
    }

    // K2 receipts contain IDs and slot states only. Read the immutable version
    // and compare the signed-in account's text or ordered manifest before K3.
    public Reply sourceDetail(String token, UUID sourceId) throws IOException {
        return send(authenticated("/sources/" + id(sourceId) + "?version=1", token).get(), HISTORY_LIMIT);
    }

    public Reply createRecord(String token, UUID key, String json) throws IOException {
        return create("/records", token, key, json);
    }

    public Reply recordHistory(String token, UUID recordId) throws IOException {
        return send(authenticated("/records/" + id(recordId) + "/revisions", token).get(), HISTORY_LIMIT);
    }

    public Reply search(String token, String json) throws IOException {
        return send(authenticated("/search", token).post(command(json)), HISTORY_LIMIT);
    }

    Reply photo(String token, PhotoAiRequest request) throws IOException {
        return switch (request.action) {
            case "models" -> send(authenticated("/models", token).get(), RESPONSE_LIMIT);
            case "preferences" -> send(authenticated("/preferences", token).get(), RESPONSE_LIMIT);
            case "configure" -> send(authenticated("/preferences", token)
                .header("Idempotency-Key", id(request.key)).patch(command(request.body)), RESPONSE_LIMIT);
            case "source" -> createSource(token, request.key, request.body);
            case "receipt" -> sourceReceipt(token, request.id);
            case "preview" -> send(authenticated("/ai/previews", token).post(command(request.body)), PREVIEW_LIMIT);
            case "start" -> create("/ai/jobs", token, request.key, request.body);
            case "job" -> send(authenticated("/jobs/" + id(request.id), token).get(), RESPONSE_LIMIT);
            case "cancel" -> send(authenticated("/jobs/" + id(request.id) + "/cancel", token)
                .header("Idempotency-Key", id(request.key)).post(once("")), RESPONSE_LIMIT);
            case "suggestions" -> send(authenticated("/ai/jobs/" + id(request.id) + "/suggestions", token)
                .get(), SUGGESTIONS_LIMIT);
            case "record" -> createRecord(token, request.key, request.body);
            case "history" -> recordHistory(token, request.id);
            default -> throw new IOException("INVALID_INPUT");
        };
    }

    private static String id(UUID value) throws IOException {
        if (value == null || value.version() != 4 || value.variant() != 2) throw new IOException("INVALID_INPUT");
        return value.toString();
    }

    private Reply create(String path, String token, UUID key, String json) throws IOException {
        return send(authenticated(path, token).header("Idempotency-Key", id(key)).post(command(json)), RESPONSE_LIMIT);
    }

    Reply patchBody(String token, UUID key, UUID recordId, String json) throws IOException {
        return send(authenticated("/records/" + id(recordId), token)
            .header("Idempotency-Key", id(key)).patch(command(json)), HISTORY_LIMIT);
    }

    private static RequestBody command(String json) throws IOException {
        if (json == null || json.isEmpty() || json.length() > JSON_LIMIT ||
            !StandardCharsets.UTF_8.newEncoder().canEncode(json)) throw new IOException("INVALID_INPUT");
        var body = once(json);
        if (body.contentLength() > JSON_LIMIT) throw new IOException("INVALID_INPUT");
        return body;
    }

    /** Takes ownership of the original. The caller enforces the session's maxFileBytes. */
    public Reply uploadOriginal(String token, UUID key, UUID sourceId, UUID fileId,
                                InputStream original, long bytes) throws IOException {
        Reply reply = null;
        try (original) {
            if (original == null || bytes < 0 || bytes > 9_007_199_254_740_991L) throw new IOException("INVALID_INPUT");
            var request = authenticated("/sources/" + id(sourceId) + "/files/" + id(fileId), token)
                .header("Idempotency-Key", id(key));
            // A zero-length request can commit as soon as headers are sent.
            if (bytes == 0 && original.read() != -1) throw new IOException("ORIGINAL_LENGTH");
            reply = send(request.put(new OriginalBody() {
                @Override public boolean isOneShot() { return true; }
                @Override public long contentLength() { return bytes; }
                @Override public MediaType contentType() { return MediaType.get("application/octet-stream"); }
                @Override public void writeTo(BufferedSink sink) throws IOException {
                    byte[] buffer = new byte[8192];
                    long left = bytes;
                    while (left > 0) {
                        int size = (int) Math.min(left, buffer.length);
                        int n = original.read(buffer, 0, size);
                        if (n <= 0 || n > size) throw new IOException("ORIGINAL_LENGTH");
                        left -= n;
                        // Withhold the last block until EOF proves this is the entire original.
                        if (left == 0 && original.read() != -1) throw new IOException("ORIGINAL_LENGTH");
                        sink.write(buffer, 0, n);
                    }
                }
            }), RESPONSE_LIMIT);
        } catch (IOException error) {
            // Closing a consumed file must never mask a received denial or receipt.
            if (reply == null) throw error;
        }
        return reply;
    }

    private Request.Builder authenticated(String path, String token) throws IOException {
        if (token == null || !token.matches("[A-Za-z0-9_-]{43}")) throw new IOException("INVALID_TOKEN");
        return new Request.Builder().url(base + path).header("Authorization", "Bearer " + token);
    }

    // Also suppress application-level retries (e.g. HTTP 503 with Retry-After: 0).
    private static RequestBody once(String text) {
        var bytes = ByteString.encodeUtf8(text);
        return new RequestBody() {
            @Override public boolean isOneShot() { return true; }
            @Override public long contentLength() { return bytes.size(); }
            @Override public MediaType contentType() {
                return bytes.size() == 0 ? null : MediaType.get("application/json; charset=utf-8");
            }
            @Override public void writeTo(BufferedSink sink) throws IOException { sink.write(bytes); }
        };
    }

    private Result execute(Request.Builder builder) throws IOException {
        return execute(builder, false);
    }

    private Result execute(Request.Builder builder, boolean discardDenial) throws IOException {
        var reply = exchange(builder, discardDenial, RESPONSE_LIMIT, null);
        return new Result(reply.status(), reply.body());
    }

    private Reply send(Request.Builder builder, int limit) throws IOException {
        var hint = new RetryHint();
        return exchange(builder.tag(RetryHint.class, hint), true, limit, hint);
    }

    private Reply exchange(Request.Builder builder, boolean discardDenial, int limit, RetryHint hint) throws IOException {
        try {
            // A configured anchor can expire while a pooled connection is still alive.
            if (anchor != null) anchor.checkValidity();
        } catch (CertificateException error) {
            throw new IOException("DEVICE_CERTIFICATE", error);
        }
        var request = builder.header("Accept", "application/json").header("Cache-Control", "no-store").build();
        if (!request.url().isHttps() || !request.url().toString().startsWith(base + "/")) {
            throw new IOException("DEVICE_UNCONFIGURED");
        }
        var call = client.newCall(request);
        // Allow a slow but progressing original to outlive the 15-second command
        // budget. Connect and socket read/write stall limits remain unchanged.
        if (request.body() instanceof OriginalBody) call.timeout().timeout(15, TimeUnit.MINUTES);
        try (var response = call.execute()) {
            int status = response.code();
            if (discardDenial && (status == 401 || status == 403)) {
                // Do not let a stalled or invalid body turn revocation into a network error.
                call.cancel();
                return new Reply(status, "", null);
            }
            if (status >= 300 && status < 400) throw new IOException("DEVICE_REDIRECT");
            String retryAfter = hint == null ? null : hint.value;
            try {
                var body = response.body();
                if (body == null || body.contentLength() > limit) throw new IOException("DEVICE_RESPONSE");
                var source = body.source();
                if (source.request(limit + 1L)) throw new IOException("DEVICE_RESPONSE");
                var text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(source.readByteArray()));
                return new Reply(status, text.toString(), retryAfter);
            } catch (IOException error) {
                // A broken error document must not turn a server delay into an immediate retry.
                if (hint == null || (status != 429 && status != 503)) throw error;
                call.cancel();
                return new Reply(status, "", retryAfter);
            }
        }
    }
}
