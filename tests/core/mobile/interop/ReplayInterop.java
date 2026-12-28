package org.angenesis.eln.drafts;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.session.SessionFence;
import org.angenesis.eln.session.TestGrant;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

/** Synthetic AC35 rehearsal. Keep each fault on a fresh, attachment-only operation. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public final class ReplayInterop {
    @Test public void isolatedFaults() throws Exception {
        var app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            var in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
            try (var grant = new TestGrant(Integer.parseInt(in.readLine()), in.readLine(), in.readLine(),
                    in.readLine(), in.readLine())) {
                for (var fault : List.of("createSource", "midPut", "uploadOriginal")) {
                    for (int round = 0; round < 3; round++) {
                        assertEquals(fault, in.readLine());
                        var draft = UUID.randomUUID().toString();
                        String key;
                        long deadline;
                        var lease = grant.reopen();
                        try (var db = DraftDatabase.open(app)) {
                            var store = new DraftStore(db, app.getNoBackupFilesDir(), grant.fence, lease, HostFiles::create, p -> {});
                            var files = new JSONArray();
                            var batch = store.intake();
                            for (int i = 0; i < 2; i++) {
                                var bytes = Base64.getDecoder().decode(in.readLine());
                                try (var slot = batch.begin(i, "sample.txt", "text/plain")) {
                                    try (var sink = slot.openOutput()) { sink.write(bytes); }
                                    var file = slot.commit();
                                    files.put(new JSONObject().put("localFileId", file.localFileId()).put("name", file.name())
                                        .put("mediaType", file.mediaType()).put("bytes", file.bytes()).put("sha256", file.sha256()));
                                }
                            }
                            key = store.save(new JSONObject().put("draftId", draft).put("expectedVersion", 0)
                                .put("text", "").put("external", new JSONArray()).put("files", files)).operationId();
                            var queue = store.outbox();
                            queue.pin(key, false, draft, 1);
                            // Lose the managed source receipt, or interrupt the second PUT after slot one succeeded.
                            var sender = new DeliverySender(store, RoomInterop.lose(grant.channel(lease), fault, 1));
                            var failure = assertThrows(IOException.class, () -> sender.send(key, false));
                            assertEquals("NETWORK_INTERRUPTED", failure.getMessage());
                            var row = queue.history(null).items().stream().filter(r -> key.equals(r.operationId()))
                                .findFirst().orElseThrow();
                            assertEquals("waiting", row.state());
                            assertNull(row.recordId());
                            deadline = row.notBefore();
                            assertTrue(deadline > System.currentTimeMillis());
                            assertNull(sender.send(key, true));
                            assertNull(sender.send(key, false));
                        }
                        System.out.println("PAUSED " + fault);
                        assertEquals("RETRY", in.readLine());
                        long delay = deadline - System.currentTimeMillis();
                        assertTrue(delay < 3000);
                        if (delay >= 0) Thread.sleep(delay + 5);
                        var reopened = grant.reopen();
                        try (var db = DraftDatabase.open(app)) {
                            var store = new DraftStore(db, app.getNoBackupFilesDir(), grant.fence, reopened, HostFiles::create, p -> {});
                            var queue = store.outbox();
                            assertEquals(List.of(key), queue.pending());
                            var note = compete(store, grant, reopened, key, round == 1);
                            assertTrue(queue.pending().isEmpty());
                            assertEquals(note, queue.pin(key, false, draft, 1));
                            assertNull(new DeliverySender(store, grant.channel(reopened)).send(key, true));
                            System.out.println("DELIVERED " + note.recordId());
                        }
                    }
                }
            }
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    // Hold the first request at preflight. Returning null after delivery has finished
    // does not exercise contention. Alternate which caller owns the live Room lease.
    private static NoteProof.Receipt compete(DraftStore store, TestGrant grant, SessionFence.Lease lease,
                                             String key, boolean manualFirst) throws Exception {
        var claimed = new CountDownLatch(1);
        var proceed = new CountDownLatch(1);
        var channel = grant.channel(lease, () -> {
            claimed.countDown();
            try {
                assertTrue(proceed.await(5, TimeUnit.SECONDS));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new AssertionError(interrupted);
            }
        });
        var first = new FutureTask<>(() -> new DeliverySender(store, channel).send(key, manualFirst));
        new Thread(first).start();
        try {
            assertTrue(claimed.await(5, TimeUnit.SECONDS));
            var row = store.outbox().history(null).items().stream().filter(r -> key.equals(r.operationId()))
                .findFirst().orElseThrow();
            assertEquals("sending", row.state());
            assertNull(row.recordId());
            assertNull(new DeliverySender(store, grant.channel(lease)).send(key, !manualFirst));
        } finally {
            proceed.countDown();
        }
        var note = first.get(10, TimeUnit.SECONDS);
        assertNotNull(note);
        return note;
    }
}
