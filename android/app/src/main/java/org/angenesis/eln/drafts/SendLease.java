package org.angenesis.eln.drafts;

import java.util.Objects;
import java.util.UUID;
import org.angenesis.eln.session.SessionFence.Lease;
import org.angenesis.eln.session.SessionFence.Partition;

/**
 * One immutable snapshot per pending operation. Read, decide and replace in
 * the same transaction under the session fence. active must be the live
 * fence value, never a cached worker argument. Reconcile receipts on acquisition.
 */
record SendLease(Partition owner, UUID operation, long attempt, UUID generation, long untilElapsedMs) {
    SendLease {
        Objects.requireNonNull(owner);
        Objects.requireNonNull(operation);
        if (attempt < 0 || untilElapsedMs < 0 || (generation == null) != (untilElapsedMs == 0) ||
            (attempt == 0 && generation != null)) throw new IllegalArgumentException("INVALID_LEASE");
    }

    static SendLease pending(Partition owner, UUID operation) {
        return new SendLease(owner, operation, 0, null, 0);
    }

    private boolean allowed(Lease active, long now, long elapsed) {
        return active != null && active.generation() != null && owner.equals(active.partition()) &&
            now >= 0 && now < active.expiresAt() && elapsed >= 0;
    }

    // Session generations do not survive process death. The server's minimum
    // wait is wall time and remains binding even on restart or manual retry.
    SendLease acquire(Lease active, long now, long elapsed, long notBefore, long duration) {
        if (!allowed(active, now, elapsed) || notBefore < 0 || now < notBefore ||
            duration <= 0 || duration > Long.MAX_VALUE - elapsed || attempt == Long.MAX_VALUE ||
            (active.generation().equals(generation) && elapsed < untilElapsedMs)) return null;
        return new SendLease(owner, operation, attempt + 1, active.generation(), elapsed + duration);
    }

    // Check against the latest database row on each send and before applying
    // results. The same account signing in again must not revive an old worker.
    boolean owns(SendLease ticket, Lease active, long now, long elapsed) {
        return allowed(active, now, elapsed) && active.generation().equals(generation) &&
            elapsed < untilElapsedMs && equals(ticket);
    }

    SendLease release(SendLease ticket, Lease active, long now, long elapsed) {
        return owns(ticket, active, now, elapsed) ? new SendLease(owner, operation, attempt, null, 0) : null;
    }

    @Override public String toString() { return "SendLease[redacted]"; }
}
