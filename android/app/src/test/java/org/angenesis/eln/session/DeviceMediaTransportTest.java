package org.angenesis.eln.session;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.util.Collections;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import okhttp3.Protocol;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import okhttp3.mockwebserver.SocketPolicy;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import okio.Buffer;
import okio.ByteString;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class DeviceMediaTransportTest {
    private static final String TOKEN = "M".repeat(43);
    private static final UUID SOURCE = UUID.randomUUID(), FILE = UUID.randomUUID(), RECORD = UUID.randomUUID();
    private static final UUID CREATE = UUID.randomUUID(), UPLOAD = UUID.randomUUID(), NOTE = UUID.randomUUID();
    private final MockWebServer server = new MockWebServer();
    private DeviceTransport transport;

    @Before public void start() throws IOException {
        var cert = new HeldCertificate.Builder().commonName("localhost").addSubjectAlternativeName("localhost").build();
        var tls = new HandshakeCertificates.Builder().heldCertificate(cert).build();
        server.setProtocols(Collections.singletonList(Protocol.HTTP_1_1));
        server.useHttps(tls.sslSocketFactory(), false);
        server.start(InetAddress.getByAddress(new byte[] {127, 0, 0, 1}), 0);
        transport = new DeviceTransport(server.getPort(), ByteString.encodeUtf8(cert.certificatePem()).base64());
    }

    @After public void close() throws IOException { server.shutdown(); }

    private RecordedRequest take(String method, String path, UUID key) throws InterruptedException {
        var request = server.takeRequest(2, TimeUnit.SECONDS);
        assertNotNull(request);
        assertEquals(method, request.getMethod());
        assertEquals("/api/v1" + path, request.getPath());
        assertEquals("Bearer " + TOKEN, request.getHeader("Authorization"));
        assertEquals("application/json", request.getHeader("Accept"));
        assertEquals("no-store", request.getHeader("Cache-Control"));
        assertEquals(key == null ? null : key.toString(), request.getHeader("Idempotency-Key"));
        assertNull(request.getHeader("Cookie"));
        if ("GET".equals(method)) assertEquals(0, request.getBodySize());
        if ("POST".equals(method)) assertEquals("application/json; charset=utf-8", request.getHeader("Content-Type"));
        return request;
    }

    @Test public void fixedJsonRoutesPreserveOperationKeysAndUnicode() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(503).setHeader("Retry-After", "0").setBody("busy"));
        assertEquals(new DeviceTransport.Reply(503, "busy", "0"), transport.deliverySession(TOKEN));
        take("GET", "/session", null);
        String source = "{\"kind\":\"text\",\"text\":\"合成 🧪\"}";
        String note = "{\"kind\":\"note\",\"body\":\"合成\",\"sourceRefs\":[{\"sourceId\":\"" + SOURCE + "\",\"version\":1}]}";
        String receipt = "{\"sourceId\":\"" + SOURCE + "\",\"version\":1,\"files\":[]}";
        String history = "{\"items\":[]}";
        server.enqueue(new MockResponse().setResponseCode(201).setBody(receipt)
            .setHeader("Set-Cookie", "other=synthetic; Path=/; Secure"));
        server.enqueue(new MockResponse().setBody(receipt));
        server.enqueue(new MockResponse().setBody(source));
        server.enqueue(new MockResponse().setResponseCode(201).setBody("{}"));
        server.enqueue(new MockResponse().setBody(history).setHeader("Retry-After", "42"));

        assertEquals(new DeviceTransport.Reply(201, receipt, null), transport.createSource(TOKEN, CREATE, source));
        assertEquals(new DeviceTransport.Reply(200, receipt, null), transport.sourceReceipt(TOKEN, SOURCE));
        assertEquals(new DeviceTransport.Reply(200, source, null), transport.sourceDetail(TOKEN, SOURCE));
        assertEquals(new DeviceTransport.Reply(201, "{}", null), transport.createRecord(TOKEN, NOTE, note));
        assertEquals(new DeviceTransport.Reply(200, history, null), transport.recordHistory(TOKEN, RECORD));
        assertEquals(source, take("POST", "/sources", CREATE).getBody().readUtf8());
        take("GET", "/sources/" + SOURCE + "/receipt?version=1", null);
        take("GET", "/sources/" + SOURCE + "?version=1", null);
        assertEquals(note, take("POST", "/records", NOTE).getBody().readUtf8());
        take("GET", "/records/" + RECORD + "/revisions", null);
        assertEquals("Reply[status=429]", new DeviceTransport.Reply(429, TOKEN, "private").toString());
    }

    @Test public void searchUsesOnlyTheFixedReadRouteAndPreservesTheExactUtf8Body() throws Exception {
        String query = "{\"query\":\"合成 🧪 /records?cursor=别处&mode=smart\",\"mode\":\"literal\",\"limit\":10}";
        String page = "{\"items\":[{\"label\":\"" + "A".repeat(65537) + "\"}]}";
        server.enqueue(new MockResponse().setBody(page));
        server.enqueue(new MockResponse().setResponseCode(503).setHeader("Retry-After", "0").setBody("busy"));
        server.enqueue(new MockResponse().setResponseCode(401).setBody("private"));
        assertEquals(new DeviceTransport.Reply(200, page, null), transport.search(TOKEN, query));
        assertEquals(new DeviceTransport.Reply(503, "busy", "0"), transport.search(TOKEN, query));
        assertEquals(new DeviceTransport.Reply(401, "", null), transport.search(TOKEN, query));
        assertEquals(3, server.getRequestCount());
        for (int i = 0; i < 3; i++) {
            assertEquals(query, take("POST", "/search", null).getBody().readUtf8());
        }
    }

    @Test public void searchRejectsRedirectsAndOverBudgetResponsesEvenWithoutContentLength() throws Exception {
        String query = "{\"query\":\"合成\"}";
        server.enqueue(new MockResponse().setResponseCode(307).setHeader("Location", "/api/v1/sources"));
        server.enqueue(new MockResponse().setChunkedBody("x".repeat(1048577), 8192));
        assertEquals("DEVICE_REDIRECT", assertThrows(IOException.class, () -> transport.search(TOKEN, query)).getMessage());
        assertEquals("DEVICE_RESPONSE", assertThrows(IOException.class, () -> transport.search(TOKEN, query)).getMessage());
        assertEquals(2, server.getRequestCount());
    }

    private static class Original extends ByteArrayInputStream {
        int closes;
        Original(byte[] bytes) { super(bytes); }
        @Override public int read(byte[] target, int offset, int size) {
            assertTrue(size <= 8192);
            return super.read(target, offset, Math.min(701, size));
        }
        @Override public void reset() { throw new AssertionError("replayed original"); }
        @Override public void close() throws IOException { closes++; }
    }

    @Test public void putsExactBinaryWithKnownLengthOnceEvenOnZeroSecondBackoff() throws Exception {
        byte[] bytes = new byte[131075];
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) i;
        var original = new Original(bytes);
        server.enqueue(new MockResponse().setResponseCode(503).setHeader("Retry-After", "0").setBody("busy"));
        server.enqueue(new MockResponse().setBody("{}"));
        var result = transport.uploadOriginal(TOKEN, UPLOAD, SOURCE, FILE, original, bytes.length);
        assertEquals(new DeviceTransport.Reply(503, "busy", "0"), result);
        assertEquals(1, original.closes);
        assertEquals(1, server.getRequestCount());
        var path = "/sources/" + SOURCE + "/files/" + FILE;
        var put = take("PUT", path, UPLOAD);
        assertEquals("application/octet-stream", put.getHeader("Content-Type"));
        assertEquals(String.valueOf(bytes.length), put.getHeader("Content-Length"));
        assertNull(put.getHeader("Transfer-Encoding"));
        assertArrayEquals(bytes, put.getBody().readByteArray());
        assertEquals(200, transport.uploadOriginal(TOKEN, UPLOAD, SOURCE, FILE, new Original(new byte[0]), 0).status());
        assertEquals("0", take("PUT", path, UPLOAD).getHeader("Content-Length"));
    }

    @Test public void progressingOriginalOutlivesTheCommandDeadlineWithoutReplay() throws Exception {
        // Pace the producer so the socket receives one complete segment every
        // half second. Delaying the response instead would test read stalls.
        byte[] bytes = new byte[32 * 8192];
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) (i / 8192);
        var original = new ByteArrayInputStream(bytes) {
            int closes;
            @Override public int read(byte[] target, int offset, int size) {
                try {
                    TimeUnit.MILLISECONDS.sleep(500);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new AssertionError(interrupted);
                }
                return super.read(target, offset, Math.min(8192, size));
            }
            @Override public void close() { closes++; }
        };
        server.enqueue(new MockResponse().setBody("{}"));
        long started = System.nanoTime();
        var reply = transport.uploadOriginal(TOKEN, UPLOAD, SOURCE, FILE, original, bytes.length);
        assertTrue(System.nanoTime() - started > TimeUnit.SECONDS.toNanos(15));
        assertEquals(new DeviceTransport.Reply(200, "{}", null), reply);
        assertEquals(1, original.closes);
        assertEquals(1, server.getRequestCount());
        var received = take("PUT", "/sources/" + SOURCE + "/files/" + FILE, UPLOAD);
        assertArrayEquals(bytes, received.getBody().readByteArray());
    }

    @Test public void invalidRequestsNeverReachTheServer() {
        var wrong = new UUID(0, 0);
        assertThrows(IOException.class, () -> transport.createSource(TOKEN, wrong, "{}"));
        assertThrows(IOException.class, () -> transport.createSource(TOKEN, CREATE, "汉".repeat(22000)));
        assertThrows(IOException.class, () -> transport.createRecord(TOKEN, NOTE, "\ud800"));
        assertThrows(IOException.class, () -> transport.search(TOKEN + "\r\n", "{}"));
        assertThrows(IOException.class, () -> transport.search(TOKEN, "汉".repeat(22000)));
        assertThrows(IOException.class, () -> transport.search(TOKEN, "\ud800"));
        assertThrows(IOException.class, () -> transport.recordHistory(TOKEN, null));
        assertThrows(IOException.class, () -> transport.sourceReceipt(TOKEN + "\r\n", SOURCE));
        for (long size : new long[] {-1, 0, Long.MAX_VALUE}) {
            var original = new Original(new byte[] {1});
            assertThrows(IOException.class, () -> transport.uploadOriginal(TOKEN, UPLOAD, SOURCE, FILE, original, size));
            assertEquals(1, original.closes);
        }
        assertEquals(0, server.getRequestCount());
    }

    @Test public void refusesShortLongOrStalledOriginals() {
        for (var original : new Original[] {
            new Original(new byte[16383]), new Original(new byte[16385]),
            new Original(new byte[0]) {
                @Override public int read(byte[] target, int offset, int size) { return 0; }
            },
        }) {
            server.enqueue(new MockResponse());
            var error = assertThrows(IOException.class,
                () -> transport.uploadOriginal(TOKEN, UPLOAD, SOURCE, FILE, original, 16384));
            assertEquals("ORIGINAL_LENGTH", error.getMessage());
            assertEquals(1, original.closes);
        }
    }

    @Test public void readsDenialsFromHeadersDespiteBrokenBodiesAndFileCloseErrors() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(401).setBody(new Buffer().writeByte(0xff)));
        server.enqueue(new MockResponse().setResponseCode(403).setBody("incomplete")
            .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY));
        var original = new Original(new byte[] {1}) {
            @Override public void close() throws IOException { throw new IOException("close"); }
        };
        assertEquals(new DeviceTransport.Reply(401, "", null),
            transport.uploadOriginal(TOKEN, UPLOAD, SOURCE, FILE, original, 1));
        assertEquals(new DeviceTransport.Reply(403, "", null), transport.recordHistory(TOKEN, RECORD));
    }

    @Test public void leavesRetrySchedulingToOutboxEvenOnGetOverflowAndBadBody() throws Exception {
        String huge = "9".repeat(30);
        String date = "Wed, 06 Nov 2030 08:49:37 GMT";
        server.enqueue(new MockResponse().setResponseCode(503).setHeader("Retry-After", "0").setBody("busy"));
        server.enqueue(new MockResponse().setResponseCode(503).setHeader("Retry-After", huge));
        server.enqueue(new MockResponse().setResponseCode(429).setHeader("Retry-After", date)
            .setBody(new Buffer().writeByte(0xff)));
        server.enqueue(new MockResponse().setResponseCode(409).setHeader("Retry-After", "600").setBody("conflict"));
        assertEquals(new DeviceTransport.Reply(503, "busy", "0"), transport.sourceReceipt(TOKEN, SOURCE));
        assertEquals(new DeviceTransport.Reply(503, "", huge), transport.createRecord(TOKEN, NOTE, "{}"));
        assertEquals(new DeviceTransport.Reply(429, "", date), transport.recordHistory(TOKEN, RECORD));
        assertEquals(new DeviceTransport.Reply(409, "conflict", null), transport.createSource(TOKEN, CREATE, "{}"));
        assertEquals(4, server.getRequestCount());
    }

    @Test public void refusesRedirectsInvalidUtf8AndOversizeBodies() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(307).setHeader("Location", "/wrong"));
        server.enqueue(new MockResponse().setBody(new Buffer().writeByte(0xff)));
        server.enqueue(new MockResponse().setChunkedBody("x".repeat(65537), 4096));
        server.enqueue(new MockResponse().setBody("x".repeat(65537)));
        server.enqueue(new MockResponse().setBody("x".repeat(1048577)));
        assertThrows(IOException.class, () -> transport.createSource(TOKEN, CREATE, "{}"));
        assertThrows(IOException.class, () -> transport.createRecord(TOKEN, NOTE, "{}"));
        assertThrows(IOException.class, () -> transport.sourceReceipt(TOKEN, SOURCE));
        assertEquals(65537, transport.recordHistory(TOKEN, RECORD).body().length());
        assertThrows(IOException.class, () -> transport.recordHistory(TOKEN, RECORD));
        assertEquals(5, server.getRequestCount());
    }
}
