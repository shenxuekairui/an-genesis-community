package org.angenesis.eln;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;

final class HealthCheck {
    private HealthCheck() {}

    static String fetch(HttpURLConnection connection) throws IOException {
        try {
            connection.setConnectTimeout(3000);
            connection.setReadTimeout(3000);
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            if (connection.getResponseCode() != 200) throw new IOException("HEALTH_STATUS");
            try (var input = connection.getInputStream()) {
                var bytes = new ByteArrayOutputStream();
                var buffer = new byte[256];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (bytes.size() + count > 1024) throw new IOException("HEALTH_SIZE");
                    bytes.write(buffer, 0, count);
                }
                return bytes.toString(StandardCharsets.UTF_8.name());
            }
        } finally {
            connection.disconnect();
        }
    }
}
