package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class SourceSnapshotTest {
    private static final String SOURCE = "00000000-0000-4000-8000-000000000001";
    private static final String A = "00000000-0000-4000-8000-000000000002";
    private static final String B = "00000000-0000-4000-8000-000000000003";
    private static final String X = "00000000-0000-4000-8000-000000000004";
    private static final String Y = "00000000-0000-4000-8000-000000000005";
    private static final String AT = "2024-02-29T23:59:59.123Z";
    private static final String TEXT = "{\"kind\":\"text\",\"text\":\"  合成🧪\\r\\n\"}";
    private static final String EXTERNAL = "{\"kind\":\"external\",\"locator\":\" 目录/1 \","
        + "\"details\":{\"filename\":\"同名.bin\",\"device\":\"本机\",\"note\":\"原始\"}}";
    private static final String FILE = "{\"localFileId\":\"" + A + "\",\"name\":\"同名.bin\",\"bytes\":3,"
        + "\"mediaType\":\"application/octet-stream\",\"sha256\":\""
        + "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\"}";
    private static final String MANAGED = "{\"kind\":\"managed\",\"files\":[" + FILE + "," + FILE.replace(A, B) + "]}";
    private static final String FIRST = "{\"fileId\":\"" + X + "\",\"state\":\"verified\",\"localFileId\":\"" + A + "\"}";
    private static final String SECOND = FIRST.replace(A, B).replace(X, Y);
    private static final String ROWS = FIRST + "," + SECOND;
    private static final SourceProof.Receipt EMPTY = new SourceProof.Receipt(SOURCE, Collections.emptyList());
    private static final SourceProof.Receipt PAIR = new SourceProof.Receipt(SOURCE,
        Arrays.asList(new SourceProof.Slot(A, X, true), new SourceProof.Slot(B, Y, true)));

    private static String detail(String source, String rows) {
        return "{\"sourceId\":\"" + SOURCE + "\",\"version\":1,\"parentVersion\":null,\"createdAt\":\""
            + AT + "\",\"note\":null,\"source\":" + source + ",\"files\":[" + rows + "]}";
    }

    private static void reject(String request, SourceProof.Receipt receipt, String detail) {
        var error = assertThrows(IOException.class, () -> SourceSnapshot.verify(request, receipt, detail));
        assertEquals("INVALID_SOURCE_RECEIPT", error.getMessage());
        assertNull(error.getCause());
    }

    @Test public void preservesExactTextRegardlessOfObjectOrderOrEscaping() throws Exception {
        String view = detail("{\"text\":\"  合成🧪\\r\\n\",\"kind\":\"text\"}", "");
        SourceSnapshot.verify(TEXT, EMPTY, view);
        SourceSnapshot.verify(TEXT, EMPTY, view.replace("  合成", "\\u0020 合成"));
        reject(TEXT, EMPTY, view.replace("  合成", "合成"));
        reject(TEXT, EMPTY, view.replace("\\r\\n", "\\n"));
        reject(TEXT, EMPTY, view.replace("\"text\":", "\"extra\":false,\"text\":"));
        reject(TEXT, EMPTY, view.replace("\"text\":", "\"other\":"));
        reject(TEXT, EMPTY, detail(TEXT, FIRST));
        reject(TEXT, PAIR, detail(TEXT, ROWS));
    }

    @Test public void comparesNestedLocationMetadataWithoutNormalizingIt() throws Exception {
        String view = detail(EXTERNAL, "");
        SourceSnapshot.verify(EXTERNAL, EMPTY, view);
        reject(EXTERNAL, EMPTY, view.replace(" 目录/1 ", "目录/1"));
        reject(EXTERNAL, EMPTY, view.replace("本机", "异机"));
        reject(EXTERNAL, EMPTY, view.replace("原始", "更改"));
        reject(EXTERNAL, EMPTY, view.replace("\"filename\"", "\"unknown\""));
        reject(EXTERNAL, EMPTY, view.replace("\"details\":", "\"details\":null,\"details\":"));
    }

    @Test public void sameNameAndHashDoNotPermitReorderingOrMetadataDrift() throws Exception {
        String view = detail(MANAGED, ROWS);
        SourceSnapshot.verify(MANAGED, PAIR, view);
        reject(MANAGED, PAIR, detail(MANAGED.replace(FILE + "," + FILE.replace(A, B),
            FILE.replace(A, B) + "," + FILE), ROWS));
        reject(MANAGED, PAIR, view.replace("ba78", "aa78"));
        reject(MANAGED, PAIR, view.replace("同名.bin", "异名.bin"));
        reject(MANAGED, PAIR, view.replace("application/octet-stream", "image/jpeg"));
        reject(MANAGED, PAIR, view.replace("\"bytes\":3", "\"bytes\":3.0"));
        reject(MANAGED, PAIR, view.replace("\"bytes\":3", "\"bytes\":\"3\""));
    }

    @Test public void requiresAlignedUniqueVerifiedSlotsAndReceipt() {
        for (String bad : Arrays.asList(SECOND + "," + FIRST, FIRST, ROWS + "," + FIRST, ROWS.replace(X, Y),
            ROWS.replace(B, A), ROWS.replace(X, SOURCE), ROWS.replace("verified", "pending"),
            ROWS.replace("\"fileId\":", "\"unknown\":0,\"fileId\":"))) {
            reject(MANAGED, PAIR, detail(MANAGED, bad));
        }
        var pending = new SourceProof.Receipt(SOURCE, Arrays.asList(
            new SourceProof.Slot(A, X, false), new SourceProof.Slot(B, Y, true)));
        reject(MANAGED, pending, detail(MANAGED, ROWS));
        reject(MANAGED, EMPTY, detail(MANAGED, ""));
        reject(MANAGED, null, detail(MANAGED, ROWS));
    }

    @Test public void checksOptionalDuplicateMetadataWithoutChangingIdentity() throws Exception {
        String duplicates = "\"duplicates\":[{\"fileId\":\"" + X + "\",\"matches\":[\"" + Y + "\"]}],";
        String view = "{" + duplicates + detail(MANAGED, ROWS).substring(1);
        SourceSnapshot.verify(MANAGED, PAIR, view);
        reject(MANAGED, PAIR, view.replace("\"matches\":", "\"extra\":0,\"matches\":"));
        reject(MANAGED, PAIR, view.replace("[\"" + Y + "\"]", "[false]"));
        reject(MANAGED, PAIR, view.replace("\"matches\":", "\"other\":"));
        reject(MANAGED, PAIR, view.replace(duplicates, "\"duplicates\":null,"));
    }

    @Test public void requiresFirstVersionExactShapeAndStrictTypes() {
        String view = detail(TEXT, "");
        for (String bad : Arrays.asList(view.replace(SOURCE, X), view.replace("\"version\":1", "\"version\":2"),
            view.replace("\"version\":1", "\"version\":\"1\""), view.replace("\"parentVersion\":null", "\"parentVersion\":1"),
            view.replace("\"parentVersion\":null,", ""), view.replace("\"note\":null", "\"note\":0"),
            view.replace("\"note\":null", "\"other\":null"), view.replace("\"note\":", "\"extra\":0,\"note\":"),
            view + "secret", "{}", null)) {
            reject(TEXT, EMPTY, bad);
        }
    }

    @Test public void requiresCanonicalUtcAndRealGregorianDate() throws Exception {
        String view = detail(TEXT, "");
        SourceSnapshot.verify(TEXT, EMPTY, view.replace(AT, "2000-02-29T00:00:00.000Z"));
        SourceSnapshot.verify(TEXT, EMPTY, view.replace(AT, "+010000-01-01T00:00:00.000Z"));
        for (String bad : Arrays.asList("2023-02-29T23:59:59.123Z", "1900-02-29T23:59:59.123Z",
            "2024-02-29T23:59:59Z", "2024-02-29T24:00:00.000Z", "2024-02-29T23:59:59.123+00:00",
            "+002024-02-29T23:59:59.123Z", "+275760-09-13T00:00:00.001Z", "-271821-04-19T23:59:59.999Z")) {
            reject(TEXT, EMPTY, view.replace(AT, bad));
        }
    }
}
