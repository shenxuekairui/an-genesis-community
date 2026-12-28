package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.angenesis.eln.session.SessionFence;
import org.angenesis.eln.session.SessionFence.Lease;
import org.angenesis.eln.session.SessionFence.Partition;
import org.junit.Test;

public class SendLeaseTest {
    private final Partition owner = new Partition("server", "synthetic", "workspace");
    private final SendLease pending = SendLease.pending(owner, UUID.randomUUID());
    private final SessionFence fence = new SessionFence();

    private Lease login(Partition partition) throws IOException {
        return fence.activate(fence.lock(), partition, 5000, 100);
    }

    @Test public void manualAndBackgroundWakeupsContendForOneOperation() throws Exception {
        var active = login(owner);
        var row = new AtomicReference<>(pending);
        var barrier = new CyclicBarrier(2);
        var workers = Executors.newFixedThreadPool(2);
        try {
            // Model a conditional database update. Both contenders see the same initial row.
            java.util.concurrent.Callable<Boolean> claim = () -> {
                var observed = row.get();
                var next = observed.acquire(active, 100, 10, 0, 20);
                barrier.await(5, TimeUnit.SECONDS);
                return next != null && row.compareAndSet(observed, next);
            };
            var manual = workers.submit(claim);
            var background = workers.submit(claim);
            assertNotEquals(manual.get(10, TimeUnit.SECONDS), background.get(10, TimeUnit.SECONDS));
            assertEquals(1, row.get().attempt());
            assertNull(row.get().acquire(active, 4000, 29, 0, 20));
            assertTrue(row.get().owns(row.get(), active, 4000, 29));
        } finally {
            workers.shutdownNow();
        }
    }

    @Test public void expiredOrReleasedWorkersCannotCommitOrReleaseTheirSuccessors() throws Exception {
        var active = login(owner);
        var first = pending.acquire(active, 100, 10, 0, 20);
        assertFalse(first.owns(first, active, 120, 30));
        var second = first.acquire(active, 120, 30, 0, 20);
        assertEquals(first.operation(), second.operation());
        assertFalse(second.owns(first, active, 121, 31));
        assertNull(second.release(first, active, 121, 31));
        var idle = second.release(second, active, 121, 31);
        assertFalse(idle.owns(second, active, 121, 31));
        var third = idle.acquire(active, 121, 31, 0, 19);
        assertEquals(second.untilElapsedMs(), third.untilElapsedMs());
        assertFalse(third.owns(second, active, 121, 31));
        assertTrue(third.owns(third, active, 121, 31));
        var other = SendLease.pending(owner, UUID.randomUUID()).acquire(active, 100, 10, 0, 20);
        assertFalse(first.owns(other, active, 100, 10));
    }

    @Test public void logoutAndReloginNeverReviveATicketOrBypassTheServerDelay() throws Exception {
        var first = pending.acquire(login(owner), 100, 500, 0, 1000);
        fence.lock();
        assertThrows(IOException.class, () -> fence.current(200));
        assertFalse(first.owns(first, null, 200, 600));
        for (var other : new Partition[] {
            new Partition("elsewhere", "synthetic", "workspace"),
            new Partition("server", "other", "workspace"),
            new Partition("server", "synthetic", "other")
        }) {
            var switched = login(other);
            assertNull(first.acquire(switched, 200, 600, 0, 100));
            assertFalse(first.owns(first, switched, 200, 600));
        }
        var again = login(owner);
        assertFalse(first.owns(first, again, 200, 600));
        assertNull(first.acquire(again, 200, 1, 201, 100));
        var restored = first.acquire(again, 201, 2, 201, 100);
        assertEquals(first.operation(), restored.operation());
        assertTrue(restored.owns(restored, again, 201, 2));
        assertFalse(restored.owns(first, again, 201, 2));
        assertEquals("SendLease[redacted]", restored.toString());
    }

    @Test public void badTimingOrSessionExpiryCannotAcquireOrAcknowledge() throws Exception {
        var active = login(owner);
        assertNull(pending.acquire(active, 5000, 10, 0, 10));
        assertNull(pending.acquire(active, 100, Long.MAX_VALUE, 0, 1));
        assertNull(pending.acquire(active, 100, 10, 0, 0));
        assertNull(pending.acquire(active, 100, -1, 0, 1));
        assertNull(pending.acquire(active, 100, 10, -1, 1));
        var ticket = pending.acquire(active, 4999, 10, 0, 10);
        assertFalse(ticket.owns(ticket, active, 5000, 11));
        assertNull(ticket.release(ticket, active, 5000, 11));
        var exhausted = new SendLease(owner, pending.operation(), Long.MAX_VALUE, null, 0);
        assertNull(exhausted.acquire(active, 100, 1, 0, 1));
        assertThrows(IllegalArgumentException.class, () -> new SendLease(owner, pending.operation(), 1, null, 1));
    }
}
