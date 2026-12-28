package org.angenesis.eln.host;

import static org.junit.Assert.*;
import org.junit.Test;
import org.angenesis.eln.session.SessionFence;

public class CaptureFlightTest {
    @Test public void reloadWhilePromptingReleasesOnlyTheLostPrompt() {
        var flight = new CaptureFlight<Object>();
        Object first = new Object(), second = new Object();
        assertTrue(flight.begin(first));
        flight.prompt(first);
        assertFalse(flight.begin(second));
        assertFalse(flight.permission(null));
        assertTrue(flight.begin(second));
        assertFalse(flight.permission(first));
        assertFalse(flight.permission(null));
        assertFalse(flight.end(first));
        assertSame(second, flight.active());
        assertTrue(flight.end(second));
        assertFalse(flight.end(second));
    }

    @Test public void deniedOrGrantedPromptCannotFreeALaterPicker() {
        var flight = new CaptureFlight<Object>();
        Object first = new Object(), second = new Object();
        assertTrue(flight.begin(first));
        flight.prompt(first);
        assertTrue(flight.permission(first));
        assertFalse(flight.permission(null));
        assertTrue(flight.owns(first));
        assertTrue(flight.end(first));
        assertTrue(flight.begin(second));
        assertFalse(flight.permission(null));
        assertSame(second, flight.active());
    }

    @Test public void resetDropsPickerAndLateResultCannotClaimOrCancelNewPicker() {
        var flight = new CaptureFlight<Object>();
        Object old = new Object(), next = new Object();
        assertTrue(flight.begin(old, "old", "1"));
        flight.pick(old);
        assertFalse(flight.permission(null));
        assertTrue(flight.owns(old));
        assertTrue(flight.end(old));
        assertTrue(flight.begin(next, "new", "1"));
        flight.pick(next);
        assertFalse(flight.matches("old", "1"));
        assertFalse(flight.matches("new", "2"));
        assertFalse(flight.picked(old));
        assertTrue(flight.picked(next));
        assertFalse(flight.picked(next));
        assertFalse(flight.picked(null));
        assertTrue(flight.owns(next));
        assertTrue(flight.matches("new", "1"));
        assertTrue(flight.end(next));
        assertFalse(flight.matches("new", "1"));
    }

    @Test public void lostPickerDoesNotPinBusyOrReleaseAnUnrelatedPermissionRequest() {
        var flight = new CaptureFlight<Object>();
        Object first = new Object(), second = new Object();
        assertTrue(flight.begin(first));
        flight.pick(first);
        assertFalse(flight.picked(null));
        assertTrue(flight.begin(second));
        flight.prompt(second);
        assertFalse(flight.picked(null));
        assertFalse(flight.picked(first));
        assertTrue(flight.permission(second));
        assertFalse(flight.permission(second));
        assertFalse(flight.matches("unbound", null));
        assertTrue(flight.end(second));
    }

    @Test public void importCancellationPersistsThroughRestartExpiryAndAccountSwitch() throws Exception {
        var fence = new SessionFence();
        var owner = new SessionFence.Partition("instance", "user-a", "space-a");
        var first = fence.activate(fence.lock(), owner, 100, 1);
        var flight = new CaptureFlight<Object>();
        Object old = new Object(), next = new Object();
        assertTrue(flight.begin(old));
        assertFalse(flight.cancelled(old, fence, first, 5));
        assertTrue(flight.end(old));
        assertTrue(flight.begin(next));
        assertTrue(flight.cancelled(old, fence, first, 6));
        assertFalse(flight.cancelled(next, fence, first, 6));
        var signingIn = fence.lock();
        assertTrue(flight.cancelled(next, fence, first, 7));
        var second = fence.activate(signingIn, new SessionFence.Partition("instance", "user-b", "space-b"), 50, 8);
        assertTrue(flight.cancelled(next, fence, first, 8));
        assertFalse(flight.cancelled(next, fence, second, 49));
        assertTrue(flight.cancelled(next, fence, second, 50));
    }
}
