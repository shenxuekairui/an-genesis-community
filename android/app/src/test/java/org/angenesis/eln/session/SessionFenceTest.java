package org.angenesis.eln.session;

import static org.junit.Assert.*;
import java.io.IOException;
import org.junit.Test;

public class SessionFenceTest {
    private final SessionFence fence = new SessionFence();
    private final SessionFence.Partition a = new SessionFence.Partition("test", "A", "space-a");
    private final SessionFence.Partition b = new SessionFence.Partition("test", "B", "space-b");

    @Test public void lateCompletionCannotReactivateOldAccountOrEarlierLogin() throws Exception {
        var ticket = fence.lock();
        var first = fence.activate(ticket, a, 100, 1);
        var second = fence.activate(fence.lock(), b, 100, 1);
        assertThrows(IOException.class, () -> fence.activate(ticket, a, 100, 2));
        assertThrows(IOException.class, () -> fence.check(first, 2));
        assertEquals(second, fence.current(2));
        var third = fence.activate(fence.lock(), a, 100, 3);
        assertThrows(IOException.class, () -> fence.check(first, 3));
        assertEquals(a, third.partition());
    }

    @Test public void oldDeliveryCannotCancelSignInBetweenLockAndActivation() throws Exception {
        var old = fence.activate(fence.lock(), a, 100, 1);
        var switching = fence.lock();
        assertThrows(IOException.class, () -> fence.current(2));
        assertThrows(IOException.class, () -> fence.check(old, 2));
        var fresh = fence.activate(switching, b, 100, 3);
        assertEquals(fresh, fence.current(3));
        assertThrows(IOException.class, () -> fence.check(old, 100));
        assertEquals(fresh, fence.current(4));
    }

    @Test public void expiryAndRestartInvalidateEvenMatchingIds() throws Exception {
        var original = fence.activate(fence.lock(), a, 10, 1);
        var other = new SessionFence();
        other.activate(other.lock(), a, 10, 1);
        assertThrows(IOException.class, () -> other.check(original, 2));
        assertThrows(IOException.class, () -> fence.check(original, 10));
        assertThrows(IOException.class, () -> fence.current(1));
        assertThrows(IOException.class, () -> fence.activate(fence.lock(), a, 10, 10));
    }
}
