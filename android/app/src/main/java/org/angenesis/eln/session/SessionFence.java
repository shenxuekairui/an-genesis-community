package org.angenesis.eln.session;

import java.io.IOException;
import java.util.UUID;

/** Process-local fence. No lease from before a switch or a process death is reusable. */
public final class SessionFence {
    public record Partition(String instanceId, String userId, String spaceId) {}
    public record Lease(Partition partition, UUID generation, long expiresAt, long maxFileBytes, long promptBytes) {
        public Lease(Partition partition, UUID generation, long expiresAt, long maxFileBytes) {
            this(partition, generation, expiresAt, maxFileBytes, 25L * 1024 * 1024);
        }
    }

    private UUID generation = UUID.randomUUID();
    private Lease active;
    // Kept across re-verification of one credential, never across a fresh sign-in.
    private UUID grant = UUID.randomUUID();
    synchronized UUID grant() { return grant; }
    private boolean rejected;

    // A denial follows the grant across lock/resume, even if storage cleanup
    // fails. A pending ticket can still complete a fresh login.
    synchronized void rejectGrant() {
        rejected = true;
        if (active != null) lock();
    }

    synchronized void requireResumable() throws IOException {
        if (rejected) throw new IOException("SESSION_EXPIRED");
    }

    public synchronized UUID lock() {
        active = null;
        generation = UUID.randomUUID();
        return generation;
    }

    public synchronized Lease activate(UUID ticket, Partition partition, long expiry, long now) throws IOException {
        return activate(ticket, partition, expiry, now, 100L * 1024 * 1024);
    }

    public synchronized Lease activate(UUID ticket, Partition partition, long expiry, long now,
                                       long maxFileBytes) throws IOException {
        return activate(ticket, partition, expiry, now, maxFileBytes, 25L * 1024 * 1024);
    }

    public synchronized Lease activate(UUID ticket, Partition partition, long expiry, long now,
                                       long maxFileBytes, long promptBytes) throws IOException {
        Lease result = bind(ticket, partition, expiry, now, maxFileBytes, promptBytes);
        rejected = false;
        grant = UUID.randomUUID();
        return result;
    }

    synchronized Lease resume(UUID ticket, Partition partition, long expiry, long now,
                              long maxFileBytes, long promptBytes) throws IOException {
        requireResumable();
        return bind(ticket, partition, expiry, now, maxFileBytes, promptBytes);
    }

    private Lease bind(UUID ticket, Partition partition, long expiry, long now,
                       long maxFileBytes, long promptBytes) throws IOException {
        require(ticket);
        if (promptBytes < 0 || promptBytes > 9_007_199_254_740_991L) throw new IOException("INVALID_SESSION");
        if (maxFileBytes <= 0 || maxFileBytes > 9_007_199_254_740_991L) throw new IOException("INVALID_SESSION");
        if (expiry <= now) throw new IOException("SESSION_EXPIRED");
        active = new Lease(partition, generation, expiry, maxFileBytes, promptBytes);
        return active;
    }

    public synchronized void require(UUID ticket) throws IOException {
        if (!generation.equals(ticket)) throw new IOException("STALE_SESSION");
    }

    public synchronized Lease current(long now) throws IOException {
        // No active lease can also mean that a new sign-in is in flight. A stale
        // reader must not revoke that sign-in's ticket just by asking for a lease.
        if (active == null) throw new IOException("SESSION_EXPIRED");
        if (now >= active.expiresAt()) {
            lock();
            throw new IOException("SESSION_EXPIRED");
        }
        return active;
    }

    public synchronized void check(Lease lease, long now) throws IOException {
        if (active == null) throw new IOException("SESSION_EXPIRED");
        if (lease == null) throw new IOException("STALE_SESSION");
        require(lease.generation());
        if (!current(now).equals(lease)) throw new IOException("STALE_SESSION");
    }
}
