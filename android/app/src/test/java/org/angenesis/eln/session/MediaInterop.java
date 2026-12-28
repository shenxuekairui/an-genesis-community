package org.angenesis.eln.session;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.UUID;

/** A synthetic K2/K3 round trip through the same TLS endpoint as K1. */
record MediaInterop(UUID source, UUID file, UUID recordId) {
    private static void require(boolean ok) throws IOException {
        if (!ok) throw new IOException();
    }

    private static UUID field(String receipt, String field) throws IOException {
        return UUID.fromString(SessionInterop.extract(receipt, field, "\"([0-9a-f-]{36})\""));
    }

    static MediaInterop deliver(DeviceTransport transport, String token) throws Exception {
        byte[] original = new byte[65539];
        for (int i = 0; i < original.length; i++) original[i] = (byte) (i % 128);
        String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(original));
        UUID local = UUID.randomUUID();
        String managed = """
            {"kind":"managed","files":[{"localFileId":"%s","name":"原件.bin","bytes":%d,
            "sha256":"%s","mediaType":"application/octet-stream"}]}
            """.formatted(local, original.length, digest);
        UUID intent = UUID.randomUUID();
        var created = transport.createSource(token, intent, managed);
        require(created.status() == 201 && field(created.body(), "localFileId").equals(local));
        UUID source = field(created.body(), "sourceId");
        UUID file = field(created.body(), "fileId");
        var replay = transport.createSource(token, intent, managed);
        require(replay.status() == 201 && field(replay.body(), "sourceId").equals(source)
            && field(replay.body(), "fileId").equals(file));
        UUID upload = UUID.randomUUID();
        for (int attempt = 0; attempt < 2; attempt++) {
            var result = transport.uploadOriginal(token, upload, source, file,
                new ByteArrayInputStream(original), original.length);
            require(result.status() == 200 && field(result.body(), "fileId").equals(file));
        }
        var receipt = transport.sourceReceipt(token, source);
        require(receipt.status() == 200 && field(receipt.body(), "fileId").equals(file)
            && field(receipt.body(), "localFileId").equals(local) && receipt.body().contains("\"verified\""));
        var detail = transport.sourceDetail(token, source);
        require(detail.status() == 200 && field(detail.body(), "sourceId").equals(source)
            && detail.body().contains(digest) && detail.body().contains("原件.bin"));
        String note = """
            {"kind":"note","body":"合成图文","sourceRefs":[{"sourceId":"%s","version":1}]}
            """.formatted(source);
        UUID operation = UUID.randomUUID();
        var saved = transport.createRecord(token, operation, note);
        require(saved.status() == 201);
        UUID recordId = field(saved.body(), "recordId");
        var duplicate = transport.createRecord(token, operation, note);
        require(duplicate.status() == 201 && field(duplicate.body(), "recordId").equals(recordId)
            && field(saved.body(), "revisionId").equals(field(duplicate.body(), "revisionId")));
        var history = transport.recordHistory(token, recordId);
        require(history.status() == 200 && field(history.body(), "sourceId").equals(source)
            && history.body().contains("合成图文"));
        return new MediaInterop(source, file, recordId);
    }

    void denied(DeviceTransport transport, String token, int status) throws IOException {
        require(transport.sourceReceipt(token, source).status() == status);
        require(transport.sourceDetail(token, source).status() == status);
        require(transport.recordHistory(token, recordId).status() == status);
    }
}
