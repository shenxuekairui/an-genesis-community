package org.angenesis.eln;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class HealthCheckTest {
    private final MockWebServer server = new MockWebServer();

    @Before
    public void start() throws IOException {
        server.start(InetAddress.getLoopbackAddress(), 0);
    }

    @After
    public void stop() throws IOException {
        server.shutdown();
    }

    private String request(MockResponse response) throws IOException {
        server.enqueue(response);
        var endpoint = server.url("/healthz").url();
        return HealthCheck.fetch((HttpURLConnection) endpoint.openConnection());
    }

    @Test
    public void readsHealthResponse() throws IOException {
        String body = "{\"status\":\"ok\",\"scope\":\"process\"}";
        assertEquals(body, request(new MockResponse().setBody(body)));
    }

    @Test
    public void rejectsRedirects() {
        var redirect = new MockResponse().setResponseCode(302).setHeader("Location", "/other");
        assertThrows(IOException.class, () -> request(redirect));
        assertEquals(1, server.getRequestCount());
    }

    @Test
    public void rejectsOversizedResponses() {
        var oversized = new MockResponse().setBody("x".repeat(1025));
        assertThrows(IOException.class, () -> request(oversized));
    }
}
