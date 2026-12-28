package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class ReceiptJsonTest {
    private static void reject(String raw) {
        var failure = assertThrows(IOException.class, () -> ReceiptJson.parse(raw));
        assertEquals("INVALID_RECEIPT", failure.getMessage());
        assertNull(failure.getCause());
    }

    @Test public void distinguishesNumericKindsStringsAndNulls() throws Exception {
        var doc = ReceiptJson.parse("{\"v\":[1,1.0,1e0,\"1\",null,false,{\"text\":\"🧪\\n 原文 \"}]} \n");
        var items = doc.getJSONArray("v");
        assertEquals(1L, items.opt(0));
        assertEquals(1.0, items.opt(1));
        assertEquals(1.0, items.opt(2));
        assertEquals("1", items.opt(3));
        assertSame(JSONObject.NULL, items.opt(4));
        assertEquals(false, items.opt(5));
        assertEquals("🧪\n 原文 ", items.getJSONObject(6).get("text"));
    }

    @Test public void rejectsDuplicateKeysAtAnyLevelIncludingEscapedAliases() {
        reject("{\"v\":null,\"v\":1}");
        reject("{\"items\":[{\"version\":1,\"\\u0076ersion\":2}]}");
        reject("{\"outer\":{\"private\":\"first\",\"private\":\"second\"}}");
    }

    @Test public void rejectsMalformedAndOversizedRepliesWithoutDisclosingContents() {
        for (String doc : new String[] {null, "", "[]", "null", "{}{}", "{} trailing", "{'x':1}",
            "{name:1}", "{\"name\":1,}", "{\"n\":1e10000}", "{\"n\":9223372036854775808}",
            "{\"x\":\"\\udfff\"}", "{\"\\udaff\":1}", "{\"x\":\"\\u0000\"}", "{\"x\":[1,]}",
            "{\"x\":" + "[".repeat(48) + "0" + "]".repeat(48) + "}", "{}" + " ".repeat(1024 * 1024)}) {
            reject(doc);
        }
    }

    @Test public void idsAreCanonicalV4Only() throws Exception {
        String valid = "00000000-0000-4000-a000-000000000001";
        assertEquals(valid, ReceiptJson.id(valid));
        for (Object id : new Object[] {null, JSONObject.NULL, 7L, "", valid + "\n", valid.toUpperCase(java.util.Locale.ROOT),
                valid.replace('4', '3'), valid.replace('a', '7')}) {
            assertThrows(IOException.class, () -> ReceiptJson.id(id));
        }
    }
}
