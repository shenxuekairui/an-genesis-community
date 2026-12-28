package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.session.DeviceSessionPlugin;
import org.angenesis.eln.session.SessionFence;
import org.junit.After;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeviceDeliveryPluginTest {
    private static String id() { return UUID.randomUUID().toString(); }
    private final SessionFence fence = DeviceSessionPlugin.sessionFence();
    private final DeviceDeliveryPlugin plugin = new DeviceDeliveryPlugin() {
        @Override public Context getContext() { return RuntimeEnvironment.getApplication(); }
    };

    private static class Call extends PluginCall {
        final CompletableFuture<String> reply = new CompletableFuture<>();
        Call(JSObject data) { super(null, "synthetic", id(), "test", data); }
        @Override public void resolve(JSObject result) { reply.complete("resolved"); }
        @Override public void reject(String error) { reply.complete(error); }
        String result() throws Exception { return reply.get(30, TimeUnit.SECONDS); }
    }

    private SessionFence.Lease activate(boolean verified) throws Exception {
        var owner = new SessionFence.Partition("synthetic", id(), id());
        var lease = fence.activate(fence.lock(), owner, Long.MAX_VALUE, System.currentTimeMillis());
        DeliveryWorker.activated(lease, verified);
        return lease;
    }

    @After public void retire() {
        fence.lock();
        DeliveryWorker.retire(RuntimeEnvironment.getApplication());
    }

    private static JSObject operation(String generation) {
        return new JSObject().put("generation", generation).put("operationId", id());
    }

    private static Call edit(String generation) {
        return new Call(operation(generation).put("baseVersion", 1).put("baseRevisionId", id()).put("body", "合成修改"));
    }

    private void assertCloudDenied(String generation) throws Exception {
        var photo = new Call(new JSObject().put("generation", generation).put("action", "models"));
        new DevicePhotoAiPlugin() {
            @Override public Context getContext() { return RuntimeEnvironment.getApplication(); }
        }.request(photo);
        assertEquals("STALE_SESSION", photo.result());
        var search = new Call(new JSObject().put("generation", generation).put("query", "合成").put("mode", "literal"));
        plugin.searchCatalog(search);
        assertEquals("STALE_SESSION", search.result());
        var catalog = new Call(new JSObject().put("generation", generation).put("recordId", id()).put("latest", true));
        plugin.catalogHistory(catalog);
        assertEquals("STALE_SESSION", catalog.result());
        var confirmed = new Call(operation(generation));
        plugin.confirmedHistory(confirmed);
        assertEquals("STALE_SESSION", confirmed.result());
        var send = edit(generation);
        plugin.sendBodyEdit(send);
        assertEquals("STALE_SESSION", send.result());
    }

    @Test
    public void offlineUnlockRejectsCloudCallsButKeepsLocalLookupAndQueue() throws Exception {
        var offline = activate(false);
        String generation = offline.generation().toString();
        assertCloudDenied(generation);
        var local = new Call(operation(generation));
        plugin.currentBodyEdit(local);
        // There is no confirmed receipt for this random operation in the local journal.
        assertEquals("EDIT_UNAVAILABLE", local.result());
        fence.check(offline, System.currentTimeMillis());
        assertTrue(DeliveryWorker.accepts(offline, true));
    }

    @Test
    public void verifiedReplacementCannotAuthorizePreviousGeneration() throws Exception {
        var old = activate(false);
        var verified = activate(true);
        assertCloudDenied(old.generation().toString());
        var send = edit(verified.generation().toString());
        plugin.sendBodyEdit(send);
        // The verified request reaches the receipt check, but cannot send an unknown operation.
        assertEquals("EDIT_UNAVAILABLE", send.result());
        fence.check(verified, System.currentTimeMillis());
    }
}
