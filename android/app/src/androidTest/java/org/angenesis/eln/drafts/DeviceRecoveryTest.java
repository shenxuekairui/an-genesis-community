package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import android.system.Os;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.DataInputStream;
import java.io.File;
import java.io.IOException;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.UUID;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Synthetic only. Never open the application's live draft database or account. */
@RunWith(AndroidJUnit4.class)
public final class DeviceRecoveryTest {
    private static String id() { return UUID.randomUUID().toString(); }
    private final String run = "n03-" + id();
    private final String name = run + ".db";
    private final SessionFence fence = new SessionFence();
    private final SessionFence.Partition owner = new SessionFence.Partition("synthetic", id(), id());
    private final Set<File> directories = new LinkedHashSet<>();
    private Context app;
    private File root;
    private File original;
    private DraftDatabase database;
    private String partition;

    @Before public void isolate() throws Exception {
        app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("org.angenesis.eln.debug", app.getPackageName());
        assertFalse(app.getDatabasePath(name).exists());
        File fresh = new File(app.getNoBackupFilesDir().getCanonicalFile(), run);
        assertTrue(fresh.mkdir());
        root = fresh;
    }

    @After public void clean() throws Exception {
        if (root == null) return;
        if (database != null) database.close();
        if (app.getDatabasePath(name).exists()) assertTrue(app.deleteDatabase(name));
        if (original != null) {
            assertEquals(original.getParentFile(), original.getParentFile().getCanonicalFile());
            for (File path : new File[]{original, new File(original.getPath() + ".part"),
                    new File(original.getPath() + ".ready")}) {
                if (path.exists()) assertTrue(path.delete());
            }
        }
        for (File dir : directories) if (dir.exists()) assertTrue(dir.delete());
        assertTrue(root.delete());
        assertFalse(app.getDatabasePath(name).exists());
    }

    private DraftStore reopen(SessionFence.Partition account, String stop) throws IOException {
        if (database != null) database.close();
        database = DraftDatabase.open(app, name, DraftDatabase.FROM_1, DraftDatabase.FROM_2);
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), account, now + 60_000, now);
        return new DraftStore(database, root, fence, lease, (base, hash) -> {
            partition = hash;
            directories.add(new File(base, hash));
            return new OriginalFiles(base, hash);
        }, point -> {
            if (stop.equals(point)) throw new IOException("interrupted-" + stop);
        });
    }

    @Test public void recoverSealedOriginalAndLostReplyAcrossAccountSwitch() throws Exception {
        byte[] bytes = {97, 98, 99};
        var store = reopen(owner, "sealed");
        try (var slot = store.intake().begin(0, "synthetic.bin", "application/octet-stream")) {
            String key = database.journal().slots(partition).get(0).id;
            original = new File(new File(root, partition), key);
            try (var sink = slot.openOutput()) { sink.write(bytes); }
            try {
                slot.commit();
                fail("Expected a sealed slot with no acknowledgement");
            } catch (IOException failure) {
                assertEquals("interrupted-sealed", failure.getMessage());
            }
        }

        assertFalse(original.exists());
        assertTrue(new File(original.getPath() + ".part").isFile());
        var resumed = reopen(owner, "reply");
        var items = resumed.recover();
        assertEquals(1, items.size());
        assertEquals("ready", items.get(0).state());
        var receipt = items.get(0).receipt();
        assertEquals(original.getName(), receipt.localFileId());
        assertEquals(bytes.length, receipt.bytes());
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", receipt.sha256());
        assertFalse(original.exists());
        File part = new File(original.getPath() + ".part");
        File marker = new File(original.getPath() + ".ready");
        assertTrue(marker.isFile());
        assertEquals(0L, marker.length());
        assertEquals(1L, Os.lstat(part.getPath()).st_nlink);
        assertEquals(1L, Os.lstat(marker.getPath()).st_nlink);
        try (var in = new DataInputStream(resumed.openOriginal(receipt.localFileId()))) {
            byte[] actual = new byte[bytes.length];
            in.readFully(actual);
            assertArrayEquals(bytes, actual);
            assertEquals(-1, in.read());
        }

        String draft = id();
        var file = new JSONObject().put("localFileId", receipt.localFileId()).put("name", receipt.name())
            .put("bytes", receipt.bytes()).put("sha256", receipt.sha256()).put("mediaType", receipt.mediaType());
        var input = new JSONObject().put("draftId", draft).put("expectedVersion", 0)
            .put("files", new JSONArray().put(file)).put("text", "合成记录").put("external", new JSONArray());
        try {
            resumed.save(input);
            fail("Expected a committed revision with no reply");
        } catch (IOException failure) {
            assertEquals("interrupted-reply", failure.getMessage());
        }
        String operation = resumed.history(draft).get(0).operationId();
        var other = reopen(new SessionFence.Partition("synthetic", id(), id()), "");
        assertTrue(other.ids().isEmpty());
        assertTrue(other.recover().isEmpty());
        assertTrue(other.history(draft).isEmpty());
        try {
            resumed.ids();
            fail("Old worker survived account switch");
        } catch (IOException failure) {
            assertEquals("STALE_SESSION", failure.getMessage());
        }
        var again = reopen(owner, "");
        assertEquals(operation, again.save(input).operationId());
        assertEquals(1, again.history(draft).size());
        assertTrue(again.history(draft).get(0).missing().isEmpty());
        assertEquals(items, again.recover());
    }
}
