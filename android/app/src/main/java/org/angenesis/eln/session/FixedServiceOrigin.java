package org.angenesis.eln.session;

import java.io.IOException;
import java.net.IDN;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.regex.Pattern;

/** One native API origin and its instance partition, supplied together by the controlled build. */
final class FixedServiceOrigin {
    private static final String HTTPS = "https://";
    private static final Pattern INSTANCE = Pattern.compile(
        "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");
    private static final Pattern LABEL = Pattern.compile("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?");

    private final String origin;
    private final String instanceId;

    private FixedServiceOrigin(String origin, String instanceId) {
        this.origin = origin;
        this.instanceId = instanceId;
    }

    // Only the native host may supply build constants. Never take an address from the bridge.
    static FixedServiceOrigin fromBuildConfig(boolean debug, String origin, String instanceId) throws IOException {
        if (debug || instanceId == null || !INSTANCE.matcher(instanceId).matches() || !validOrigin(origin)) {
            throw new IOException("DEVICE_UNCONFIGURED");
        }
        return new FixedServiceOrigin(origin, instanceId);
    }

    String origin() { return origin; }
    String apiBase() { return origin + "/api/v1"; }
    String instanceId() { return instanceId; }

    // This key stays native. A public instance ID alone cannot authorize reuse
    // of a bearer, revocation tombstone or draft on a different host or port.
    String partitionId() throws IOException {
        try {
            var digest = MessageDigest.getInstance("SHA-256")
                .digest((origin + "\0" + instanceId).getBytes(StandardCharsets.UTF_8));
            var key = new StringBuilder("fixed-v1-");
            for (byte b : digest) key.append(Integer.toHexString(0x100 | (b & 0xff)), 1, 3);
            return key.toString();
        } catch (NoSuchAlgorithmException error) {
            throw new IOException("DEVICE_UNCONFIGURED", error);
        }
    }

    private static boolean validOrigin(String value) {
        if (value == null || !value.startsWith(HTTPS) || value.length() > HTTPS.length() + 253 + 6) return false;
        int colon = value.indexOf(':', HTTPS.length());
        if (colon >= 0) {
            String port = value.substring(colon + 1);
            if (!port.matches("[1-9][0-9]{0,4}") || port.equals("443") || Integer.parseInt(port) > 65535) {
                return false;
            }
        }

        // Private DNS is allowed. Address resolution and service authorization are outside this value.
        String host = value.substring(HTTPS.length(), colon < 0 ? value.length() : colon);
        if (host.length() > 253 || host.endsWith(".localhost") || host.endsWith(".local")
                || host.equals("localhost.localdomain") || host.equals("localhost4.localdomain4")
                || host.equals("localhost6.localdomain6")) return false;
        String[] labels = host.split("\\.", -1);
        // Numeric endings include abbreviated, octal and hexadecimal IPv4 forms accepted by URL parsers.
        if (labels.length < 2 || labels[labels.length - 1].matches("[0-9]+|0x[0-9a-f]*")) return false;
        for (String label : labels) {
            if (!LABEL.matcher(label).matches()) return false;
            // IDN conversion is local. An invalid ASCII-encoded label is returned unchanged.
            if (label.startsWith("xn--") && IDN.toUnicode(label, IDN.USE_STD3_ASCII_RULES).equals(label)) {
                return false;
            }
        }
        return true;
    }
}
