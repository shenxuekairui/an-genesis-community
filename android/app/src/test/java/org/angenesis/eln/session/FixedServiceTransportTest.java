package org.angenesis.eln.session;

import static org.junit.Assert.*;
import java.io.IOException;
import java.net.InetAddress;
import java.net.Proxy;
import java.util.Collections;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLPeerUnverifiedException;
import okhttp3.CookieJar;
import okhttp3.Dns;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import org.junit.Test;

/** Exercise the dormant branch over local TLS without exposing a client override to the app. */
public class FixedServiceTransportTest {
    private static final String HOST = "eln.lab.test";
    private static final String TOKEN = "x".repeat(43);

    private static DeviceTransport loopback(int port, HeldCertificate trusted) throws Exception {
        var service = FixedServiceOrigin.fromBuildConfig(false, "https://" + HOST + ":" + port,
            "4c118352-5499-4745-9f01-e5cb5697c502");
        // Test-only access. The real factory reads only BuildConfig, never test DNS or TLS.
        var constructor = DeviceTransport.class.getDeclaredConstructor(FixedServiceOrigin.class);
        constructor.setAccessible(true);
        var transport = constructor.newInstance(service);
        var field = DeviceTransport.class.getDeclaredField("client");
        field.setAccessible(true);
        var client = (OkHttpClient) field.get(transport);
        assertSame(Dns.SYSTEM, client.dns());
        assertSame(Proxy.NO_PROXY, client.proxy());
        assertSame(CookieJar.NO_COOKIES, client.cookieJar());
        assertFalse(client.followRedirects());
        assertFalse(client.followSslRedirects());
        assertFalse(client.retryOnConnectionFailure());
        var builder = client.newBuilder().dns(name -> {
            assertEquals(HOST, name);
            return Collections.singletonList(InetAddress.getByAddress(new byte[] {127, 0, 0, 1}));
        }).addNetworkInterceptor(chain -> {
            var url = chain.request().url();
            assertTrue(url.isHttps());
            assertEquals(HOST, url.host());
            assertEquals(port, url.port());
            return chain.proceed(chain.request());
        });
        if (trusted != null) {
            var tls = new HandshakeCertificates.Builder().addTrustedCertificate(trusted.certificate()).build();
            builder.sslSocketFactory(tls.sslSocketFactory(), tls.trustManager());
        }
        field.set(transport, builder.build());
        return transport;
    }

    private static MockWebServer start(HeldCertificate certificate) throws IOException {
        return start(certificate, false);
    }

    private static MockWebServer start(HeldCertificate certificate, boolean http1) throws IOException {
        var server = new MockWebServer();
        if (http1) server.setProtocols(Collections.singletonList(Protocol.HTTP_1_1));
        var tls = new HandshakeCertificates.Builder().heldCertificate(certificate).build();
        server.useHttps(tls.sslSocketFactory(), false);
        server.start(InetAddress.getByAddress(new byte[] {127, 0, 0, 1}), 0);
        return server;
    }

    @Test public void platformTrustAndHostnameChecksHappenBeforeAnyBearerLeaves() throws Exception {
        var untrusted = new HeldCertificate.Builder().addSubjectAlternativeName(HOST).build();
        try (var server = start(untrusted)) {
            var transport = loopback(server.getPort(), null);
            assertThrows(SSLHandshakeException.class, () -> transport.current(TOKEN));
            assertEquals(0, server.getRequestCount());
        }
        var wrong = new HeldCertificate.Builder().addSubjectAlternativeName("localhost").build();
        try (var server = start(wrong)) {
            var transport = loopback(server.getPort(), wrong);
            assertThrows(SSLPeerUnverifiedException.class, () -> transport.current(TOKEN));
            assertEquals(0, server.getRequestCount());
        }
    }

    @Test public void requestsStayOnTheDeclaredAuthorityEvenForRedirectAndRetryResponses() throws Exception {
        checkRequests(true);
        checkRequests(false);
    }

    private static void checkRequests(boolean http1) throws Exception {
        var certificate = new HeldCertificate.Builder().addSubjectAlternativeName(HOST).build();
        try (var origin = start(certificate, http1); var other = start(certificate, http1)) {
            var transport = loopback(origin.getPort(), certificate);
            for (String target : new String[] {"https://" + HOST + ":" + other.getPort(),
                "http://" + HOST + ":" + other.getPort(), "https://other.lab.test:" + other.getPort()}) {
                origin.enqueue(new MockResponse().setResponseCode(target.startsWith("http:") ? 308 : 307)
                    .setHeader("Location", target + "/api/v1/session"));
                assertThrows(IOException.class, () -> transport.current(TOKEN));
            }
            origin.enqueue(new MockResponse().setResponseCode(503).setHeader("Retry-After", "0")
                .setHeader("Set-Cookie", "ignored=1; Secure; Path=/"));
            origin.enqueue(new MockResponse().setResponseCode(200).setBody("{}"));
            assertEquals(503, transport.resumeSession(TOKEN).status());
            assertEquals(200, transport.current(TOKEN).status());
            assertEquals(0, other.getRequestCount());
            assertEquals(5, origin.getRequestCount());
            for (int i = 0; i < 5; i++) {
                var request = origin.takeRequest();
                // HTTP/2 carries the origin in :authority. MockWebServer's
                // reconstructed URL uses the local listener for both protocols.
                var authority = request.getHeader(http1 ? "Host" : ":authority");
                assertEquals(HOST + ":" + origin.getPort(), authority);
                assertEquals("127.0.0.1", request.getRequestUrl().host());
                assertEquals(origin.getPort(), request.getRequestUrl().port());
                assertEquals("/api/v1/session", request.getPath());
                assertEquals("Bearer " + TOKEN, request.getHeader("Authorization"));
                assertNull(request.getHeader("Cookie"));
            }
        }
    }
}
