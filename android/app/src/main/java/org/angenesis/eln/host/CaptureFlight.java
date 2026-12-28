package org.angenesis.eln.host;

import java.io.IOException;
import org.angenesis.eln.session.SessionFence;

// The activity thread alone changes ownership. A worker checks the volatile
// identity before and during import; a later capture never revives a cancelled one.
final class CaptureFlight<T> {
    private enum Waiting { NONE, PERMISSION, PICKER }
    private volatile T active;
    private Waiting waiting = Waiting.NONE;
    private String generation;
    private String requestId;

    boolean begin(T call) { return begin(call, null, null); }

    boolean begin(T call, String generation, String requestId) {
        if (call == null || active != null) return false;
        this.generation = generation;
        this.requestId = requestId;
        active = call;
        return true;
    }

    T active() { return active; }
    boolean owns(T call) { return call != null && active == call; }

    boolean matches(String generation, String requestId) {
        return active != null && generation != null && generation.equals(this.generation) &&
            requestId != null && !requestId.isEmpty() && requestId.equals(this.requestId);
    }

    void prompt(T call) { if (owns(call)) waiting = Waiting.PERMISSION; }
    void pick(T call) { if (owns(call)) waiting = Waiting.PICKER; }
    boolean permission(T call) { return returned(call, Waiting.PERMISSION); }
    boolean picked(T call) { return returned(call, Waiting.PICKER); }

    private boolean returned(T call, Waiting kind) {
        if (waiting != kind) return false;
        if (call == null) end(active);
        if (!owns(call)) return false;
        waiting = Waiting.NONE;
        return true;
    }

    boolean cancelled(T call, SessionFence fence, SessionFence.Lease lease, long now) {
        if (!owns(call)) return true;
        try { fence.check(lease, now); }
        catch (IOException revoked) { return true; }
        return !owns(call);
    }

    boolean end(T call) {
        if (!owns(call)) return false;
        active = null;
        generation = null;
        requestId = null;
        waiting = Waiting.NONE;
        return true;
    }
}
