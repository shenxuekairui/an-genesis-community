package org.angenesis.eln.session;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class VaultCipher {
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final byte VERSION = 1;
    private static final int IV_BYTES = 12;
    private static final int TAG_BITS = 128;
    private static final int MAX_JSON_BYTES = 64 * 1024;
    static final int MAX_ENVELOPE_BYTES = 1 + IV_BYTES + TAG_BITS / 8 + MAX_JSON_BYTES;

    private VaultCipher() {}

    private static void bind(Cipher cipher, String instanceId) throws GeneralSecurityException {
        if (instanceId == null || instanceId.isEmpty()) {
            throw new GeneralSecurityException("Missing instance");
        }
        cipher.updateAAD("org.angenesis.eln/session/v1:".getBytes(StandardCharsets.UTF_8));
        cipher.updateAAD(instanceId.getBytes(StandardCharsets.UTF_8));
    }

    static byte[] seal(SecretKey key, String instanceId, String json) throws GeneralSecurityException {
        byte[] plain = json.getBytes(StandardCharsets.UTF_8);
        try {
            if (plain.length == 0 || plain.length > MAX_JSON_BYTES) {
                throw new GeneralSecurityException("Invalid credential size");
            }
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            // AndroidKeyStore must generate the IV for every encryption.
            cipher.init(Cipher.ENCRYPT_MODE, key);
            bind(cipher, instanceId);
            byte[] iv = cipher.getIV();
            if (iv == null || iv.length != IV_BYTES) {
                throw new GeneralSecurityException("Unexpected IV length");
            }
            byte[] encrypted = cipher.doFinal(plain);
            return ByteBuffer.allocate(1 + IV_BYTES + encrypted.length)
                    .put(VERSION).put(iv).put(encrypted).array();
        } finally {
            Arrays.fill(plain, (byte) 0);
        }
    }

    static String open(SecretKey key, String instanceId, byte[] envelope) throws GeneralSecurityException {
        if (envelope.length <= 1 + IV_BYTES + TAG_BITS / 8
                || envelope.length > MAX_ENVELOPE_BYTES || envelope[0] != VERSION) {
            throw new GeneralSecurityException("Invalid credential envelope");
        }
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, envelope, 1, IV_BYTES));
        bind(cipher, instanceId);
        byte[] plain = cipher.doFinal(envelope, 1 + IV_BYTES, envelope.length - 1 - IV_BYTES);
        try {
            return new String(plain, StandardCharsets.UTF_8);
        } finally {
            Arrays.fill(plain, (byte) 0);
        }
    }
}
