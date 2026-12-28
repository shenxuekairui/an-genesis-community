package org.angenesis.eln.session;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

/** Standalone JVM peer for the synthetic Node TLS test. Never print request or response data. */
public final class SessionInterop {
    private SessionInterop() {}

    private static void require(boolean ok) throws IOException {
        if (!ok) throw new IOException();
    }

    // Only the known K1 fixture fields are read here. Session itself is a flat object.
    static String extract(String json, String field, String valuePattern) throws IOException {
        var matcher = Pattern.compile("\"" + field + "\"\\s*:\\s*" + valuePattern).matcher(json);
        require(matcher.find());
        String value = matcher.group(1);
        require(!matcher.find());
        return value;
    }

    private static void checkIdentity(String json, String user, String space) throws IOException {
        String uuid = "\"([0-9a-f-]{36})\"";
        require(extract(json, "userId", uuid).equals(user));
        require(extract(json, "spaceId", uuid).equals(space));
    }

    private static String login(DeviceTransport transport, String credentials, String user, String space)
        throws IOException {
        var receipt = transport.login(credentials);
        require(receipt.status() == 201);
        checkIdentity(extract(receipt.body(), "session", "(\\{[^{}]*\\})"), user, space);
        String token = extract(receipt.body(), "token", "\"([A-Za-z0-9_-]{43})\"");
        var current = transport.current(token);
        require(current.status() == 200);
        checkIdentity(current.body(), user, space);
        return token;
    }

    public static void main(String[] args) {
        try {
            var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
            var transport = new DeviceTransport(Integer.parseInt(input.readLine()), input.readLine());
            String alphaCredentials = input.readLine();
            String alphaUser = input.readLine();
            String alphaSpace = input.readLine();
            String betaCredentials = input.readLine();
            String betaUser = input.readLine();
            String betaSpace = input.readLine();
            require(!alphaUser.equals(betaUser) && !alphaSpace.equals(betaSpace));
            String alpha = login(transport, alphaCredentials, alphaUser, alphaSpace);
            var media = MediaInterop.deliver(transport, alpha);
            // Only synthetic identifiers are shared with the Web verifier.
            System.out.println("READY " + media.source() + " " + media.file() + " " + media.recordId());
            System.out.flush();
            require("CONTINUE".equals(input.readLine()));
            require(transport.current(alpha).status() == 401);
            media.denied(transport, alpha, 401);
            String beta = login(transport, betaCredentials, betaUser, betaSpace);
            require(!alpha.equals(beta));
            media.denied(transport, beta, 404);
            require(transport.logout(beta).status() == 204);
            require(transport.current(beta).status() == 401);
            System.out.println("PASSED");
            System.out.flush();
        } catch (Exception | LinkageError failure) {
            // A nonzero exit is the only failure diagnostic exposed to the parent.
            System.exit(1);
        }
    }
}
