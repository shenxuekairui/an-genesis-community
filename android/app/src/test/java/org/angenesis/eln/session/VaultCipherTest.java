package org.angenesis.eln.session;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;

import java.security.GeneralSecurityException;
import java.util.Arrays;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.junit.Test;

public class VaultCipherTest {
    private static final String INSTANCE = "synthetic-a";
    private static final String JSON = "{\"label\":\"测试 🧪\",\"version\":1}";

    private static SecretKey ephemeralKey() throws GeneralSecurityException {
        KeyGenerator generator = KeyGenerator.getInstance("AES");
        generator.init(256);
        return generator.generateKey();
    }

    @Test
    public void freshIvForEachWriteAndExactUtf8RoundTrip() throws GeneralSecurityException {
        SecretKey key = ephemeralKey();
        byte[] first = VaultCipher.seal(key, INSTANCE, JSON);
        byte[] second = VaultCipher.seal(key, INSTANCE, JSON);
        assertFalse(Arrays.equals(first, second));
        assertEquals(JSON, VaultCipher.open(key, INSTANCE, first));
        assertEquals(JSON, VaultCipher.open(key, INSTANCE, second));
    }

    @Test
    public void wrongInstanceOrKeyCannotReadCredential() throws GeneralSecurityException {
        SecretKey key = ephemeralKey();
        SecretKey other = ephemeralKey();
        byte[] sealed = VaultCipher.seal(key, INSTANCE, JSON);
        assertThrows(GeneralSecurityException.class, () -> VaultCipher.open(key, "synthetic-b", sealed));
        assertThrows(GeneralSecurityException.class, () -> VaultCipher.open(other, INSTANCE, sealed));
        assertThrows(GeneralSecurityException.class, () -> VaultCipher.seal(key, "", JSON));
    }

    @Test
    public void rejectsChangedVersionIvPayloadTagAndTruncation() throws GeneralSecurityException {
        SecretKey key = ephemeralKey();
        byte[] sealed = VaultCipher.seal(key, INSTANCE, JSON);
        for (int index : new int[]{0, 1, 13, sealed.length - 1}) {
            byte[] altered = sealed.clone();
            altered[index] ^= 1;
            assertThrows(GeneralSecurityException.class, () -> VaultCipher.open(key, INSTANCE, altered));
        }
        for (int length : new int[]{0, 12, 29, sealed.length - 1, VaultCipher.MAX_ENVELOPE_BYTES + 1}) {
            byte[] invalid = Arrays.copyOf(sealed, length);
            assertThrows(GeneralSecurityException.class, () -> VaultCipher.open(key, INSTANCE, invalid));
        }
        assertThrows(GeneralSecurityException.class, () -> VaultCipher.seal(key, INSTANCE, ""));
        assertThrows(GeneralSecurityException.class, () -> VaultCipher.seal(key, INSTANCE, "测".repeat(22000)));
    }
}
