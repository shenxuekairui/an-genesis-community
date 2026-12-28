package org.angenesis.eln.session;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import java.io.IOException;
import java.net.InetAddress;
import java.util.Collections;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLPeerUnverifiedException;
import okhttp3.Protocol;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.SocketPolicy;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import okio.Buffer;
import okio.ByteString;
import org.junit.After;
import org.junit.Test;

public class DeviceTransportTest {
    private static final String TOKEN = "A".repeat(43);
    private final MockWebServer server = new MockWebServer();

    private static HeldCertificate.Builder certificate(String host) {
        return new HeldCertificate.Builder().commonName(host).addSubjectAlternativeName(host);
    }

    private static String encoded(HeldCertificate certificate) {
        return ByteString.encodeUtf8(certificate.certificatePem()).base64();
    }

    private void start(HeldCertificate certificate) throws IOException {
        var tls = new HandshakeCertificates.Builder().heldCertificate(certificate).build();
        server.useHttps(tls.sslSocketFactory(), false);
        server.start(InetAddress.getByAddress(new byte[] {127, 0, 0, 1}), 0);
    }

    private DeviceTransport trusted() throws IOException {
        var certificate = certificate("localhost").build();
        start(certificate);
        return new DeviceTransport(server.getPort(), encoded(certificate));
    }

    @After public void close() throws IOException { server.shutdown(); }

    @Test public void malformedLoginTextMustNeverBeReplacedAndSent() throws Exception {
        var transport = trusted();
        server.enqueue(new MockResponse().setResponseCode(201));
        assertThrows(IOException.class, () -> transport.login("{\"password\":\"\ud800\"}"));
        assertEquals(0, server.getRequestCount());
        String good = "{\"password\":\"合成\ud83d\ude00\"}";
        assertEquals(201, transport.login(good).status());
        assertEquals(good, server.takeRequest().getBody().readUtf8());
    }

    @Test public void currentDoesNotReplayTheTokenForRetryAfterZero() throws Exception {
        var transport = trusted();
        server.enqueue(new MockResponse().setResponseCode(503).setHeader("Retry-After", "0"));
        server.enqueue(new MockResponse().setResponseCode(200));
        assertEquals(503, transport.current(TOKEN).status());
        assertEquals(1, server.getRequestCount());
    }

    @Test public void resumePreservesUnavailableStatusEvenForOverlongRetryAfter() throws Exception {
        var transport = trusted();
        server.enqueue(new MockResponse().setResponseCode(503).setHeader("Retry-After", "9".repeat(80)));
        assertEquals(503, transport.resumeSession(TOKEN).status());
        assertEquals(1, server.getRequestCount());
    }

    @Test public void fixedRoutesUseBearerOnlyAndIgnoreCookies() throws Exception {
        var transport = trusted();
        String credentials = "{\"login\":\"synthetic\",\"password\":\"测试密码\"}";
        String result = "{\"token\":\"" + TOKEN + "\"}";
        server.enqueue(new MockResponse().setResponseCode(201).setBody(result)
            .setHeader("Set-Cookie", "unexpected=one; Path=/; Secure"));
        server.enqueue(new MockResponse().setResponseCode(401).setBody("{\"error\":\"expired\"}"));
        server.enqueue(new MockResponse().setResponseCode(204));
        var login = transport.login(credentials);
        assertEquals(201, login.status());
        assertEquals(result, login.body());
        assertFalse(login.toString().contains(TOKEN));
        var current = transport.current(TOKEN);
        assertEquals(401, current.status());
        assertEquals("{\"error\":\"expired\"}", current.body());
        assertEquals(new DeviceTransport.Result(204, ""), transport.logout(TOKEN));

        var first = server.takeRequest();
        assertEquals("POST", first.getMethod());
        assertEquals("/api/v1/device-sessions", first.getPath());
        assertEquals(credentials, first.getBody().readUtf8());
        assertNull(first.getHeader("Authorization"));
        assertNull(first.getHeader("Cookie"));
        var second = server.takeRequest();
        var third = server.takeRequest();
        assertEquals("GET", second.getMethod());
        assertEquals("/api/v1/session", second.getPath());
        assertEquals("POST", third.getMethod());
        assertEquals("/api/v1/sessions/logout", third.getPath());
        for (var request : new okhttp3.mockwebserver.RecordedRequest[] {second, third}) {
            assertEquals("Bearer " + TOKEN, request.getHeader("Authorization"));
            assertNull(request.getHeader("Cookie"));
            assertEquals(0, request.getBodySize());
        }
    }

    @Test public void resumingDeniesAccessEvenIfTheErrorDocumentCannotBeRead() throws Exception {
        // An HTTP/1.1 mid-body disconnect leaves the status line and headers intact.
        server.setProtocols(Collections.singletonList(Protocol.HTTP_1_1));
        var transport = trusted();
        for (int denied : new int[] {401, 403}) {
            for (var reply : new MockResponse[] {
                new MockResponse().setBody(new Buffer().writeByte(0xff)),
                new MockResponse().setBody("x".repeat(65537)),
                new MockResponse().setBody("incomplete").setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
            }) {
                server.enqueue(reply.setResponseCode(denied));
                assertEquals(new DeviceTransport.Result(denied, ""), transport.resumeSession(TOKEN));
            }
        }
        assertEquals(6, server.getRequestCount());
    }

    @Test public void resumingStillChecksTokensAndValidatesSuccessfulResponses() throws Exception {
        var transport = trusted();
        assertThrows(IOException.class, () -> transport.resumeSession(null));
        assertEquals(0, server.getRequestCount());
        String session = "{\"label\":\"合成测试\"}";
        server.enqueue(new MockResponse().setBody(session));
        assertEquals(new DeviceTransport.Result(200, session), transport.resumeSession(TOKEN));
        var request = server.takeRequest();
        assertEquals("/api/v1/session", request.getPath());
        assertEquals("GET", request.getMethod());
        assertEquals("Bearer " + TOKEN, request.getHeader("Authorization"));
        server.enqueue(new MockResponse().setBody(new Buffer().writeByte(0xff)));
        server.enqueue(new MockResponse().setBody("x".repeat(65537)));
        assertThrows(IOException.class, () -> transport.resumeSession(TOKEN));
        assertThrows(IOException.class, () -> transport.resumeSession(TOKEN));
    }

    @Test public void wrongTrustAnchorNeverSendsCredentials() throws IOException {
        start(certificate("localhost").build());
        var transport = new DeviceTransport(server.getPort(), encoded(certificate("localhost").build()));
        assertThrows(SSLHandshakeException.class, () -> transport.login("{}"));
        assertEquals(0, server.getRequestCount());
    }

    @Test public void trustedCertificateWithWrongHostNeverSeesBearer() throws IOException {
        var wrong = certificate("other.invalid").build();
        start(wrong);
        var transport = new DeviceTransport(server.getPort(), encoded(wrong));
        assertThrows(SSLPeerUnverifiedException.class, () -> transport.current(TOKEN));
        assertEquals(0, server.getRequestCount());
    }

    @Test public void missingMalformedOrExpiredConfigurationFailsClosed() {
        assertThrows(IOException.class, () -> new DeviceTransport(18443, ""));
        assertThrows(IOException.class, () -> new DeviceTransport(18443, "invalid!"));
        var expired = certificate("localhost").validityInterval(1000L, 100000L).build();
        assertThrows(IOException.class, () -> new DeviceTransport(18443, encoded(expired)));
    }

    @Test public void neverForwardsCredentialsOnRedirectOrRetriesSessionCreation() throws Exception {
        var transport = trusted();
        server.enqueue(new MockResponse().setResponseCode(307).setHeader("Location", "/elsewhere"));
        server.enqueue(new MockResponse().setResponseCode(503).setHeader("Retry-After", "0"));
        server.enqueue(new MockResponse().setBody("unexpected"));
        assertThrows(IOException.class, () -> transport.current(TOKEN));
        assertEquals(503, transport.login("{}").status());
        assertEquals(2, server.getRequestCount());
    }

    @Test public void validatesTokensAndBoundsChunkedAndFixedResponses() throws Exception {
        var transport = trusted();
        assertThrows(IOException.class, () -> transport.current(TOKEN + "\r\nOther: test"));
        assertThrows(IOException.class, () -> transport.logout(null));
        assertEquals(0, server.getRequestCount());
        String tooLarge = "x".repeat(65537);
        server.enqueue(new MockResponse().setBody(tooLarge));
        server.enqueue(new MockResponse().setChunkedBody(tooLarge, 4096));
        assertThrows(IOException.class, () -> transport.current(TOKEN));
        assertThrows(IOException.class, () -> transport.current(TOKEN));
        assertEquals(2, server.getRequestCount());
    }
}
