package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.app.AlertDialog;
import android.content.Context;
import android.os.Looper;
import android.widget.EditText;
import androidx.appcompat.app.AppCompatActivity;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.IOException;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.session.DeviceSessionPlugin;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowAlertDialog;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class BridgeTest {
    private static String id() { return UUID.randomUUID().toString(); }
    private final SessionFence fence = DeviceSessionPlugin.sessionFence();
    private final SessionFence.Partition user = new SessionFence.Partition("development", id(), id());

    private static class Call extends PluginCall {
        final CompletableFuture<JSObject> reply = new CompletableFuture<>();

        Call(JSObject data) { super(null, "synthetic", id(), "test", data); }
        @Override public void resolve(JSObject result) { reply.complete(result); }
        @Override public void reject(String error) { reply.complete(new JSObject().put("error", error)); }
        JSObject result() throws Exception { return reply.get(30, TimeUnit.SECONDS); }
    }

    private void activate() throws IOException {
        long now = System.currentTimeMillis();
        fence.activate(fence.lock(), user, now + 600_000, now);
    }

    @Test public void realPluginEnvelopesBindToOnlyOneLogin() throws Exception {
        Context app = RuntimeEnvironment.getApplication();
        try (var db = DraftDatabase.open(app)) {
            var plugin = new DeviceDraftsPlugin() {
                @Override public Context getContext() { return app; }
                @Override DraftStore currentStore(Context context, SessionFence.Lease lease) throws IOException {
                    return new DraftStore(db, context.getNoBackupFilesDir(), fence, lease, HostFiles::create, p -> {});
                }
            };
            activate();
            var wrong = new Call(new JSObject().put("userId", user.userId()).put("spaceId", id()));
            plugin.bind(wrong);
            assertEquals("STALE_SESSION", wrong.result().getString("error"));
            var bind = new Call(new JSObject().put("userId", user.userId()).put("spaceId", user.spaceId()));
            plugin.bind(bind);
            String ticket = bind.result().getString("generation");
            String draft = id();
            var input = new JSObject().put("draftId", draft).put("expectedVersion", 0)
                .put("text", "合成输入").put("files", new JSONArray()).put("external", new JSONArray());
            var save = new Call(new JSObject().put("generation", ticket).put("input", input));
            plugin.save(save);
            assertEquals(1, save.result().getInt("version"));
            assertEquals(3, save.result().length());
            var load = new Call(new JSObject().put("generation", ticket).put("draftId", draft));
            plugin.history(load);
            var row = load.result().getJSONArray("revisions").getJSONObject(0);
            assertEquals("合成输入", row.getJSONObject("input").getString("text"));
            assertEquals(save.result().getString("operationId"), row.getString("operationId"));
            var ids = new Call(new JSObject().put("generation", ticket));
            plugin.ids(ids);
            assertEquals(draft, ids.result().getJSONArray("ids").getString(0));
            var invalid = new Call(new JSObject().put("generation", ticket).put("input", input.put("debug", "secret")));
            plugin.save(invalid);
            assertEquals("INVALID_DRAFT", invalid.result().getString("error"));
            activate();
            var late = new Call(new JSObject().put("generation", ticket).put("draftId", draft));
            plugin.history(late);
            assertEquals("STALE_SESSION", late.result().getString("error"));
            assertEquals(1, late.result().length());
        } finally { fence.lock(); }
    }

    @Test public void secondLoginCannotInvalidateFirstDialogAndCancelErasesFields() throws Exception {
        try (var controller = Robolectric.buildActivity(AppCompatActivity.class).setup()) {
            var activity = controller.get();
            var plugin = new DeviceSessionPlugin() {
                @Override public AppCompatActivity getActivity() { return activity; }
                @Override public Context getContext() { return activity; }
            };
            var first = new Call(new JSObject());
            plugin.login(first);
            AlertDialog dialog = ShadowAlertDialog.getLatestAlertDialog();
            var container = (android.view.ViewGroup) Shadows.shadowOf(dialog).getView();
            var password = (EditText) container.getChildAt(1);
            password.setText("synthetic");
            activate();
            var before = fence.current(System.currentTimeMillis());
            var second = new Call(new JSObject());
            plugin.login(second);
            assertEquals("SESSION_BUSY", second.result().getString("error"));
            fence.check(before, System.currentTimeMillis());
            dialog.cancel();
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            assertEquals("CANCELLED", first.result().getString("error"));
            assertEquals(0, password.length());
        } finally { fence.lock(); }
    }
}
