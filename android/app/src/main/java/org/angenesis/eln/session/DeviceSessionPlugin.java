package org.angenesis.eln.session;

import android.app.AlertDialog;
import android.text.InputType;
import android.view.WindowManager;
import android.widget.EditText;
import android.widget.LinearLayout;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.angenesis.eln.drafts.DeliveryWorker;
import org.json.JSONObject;

@CapacitorPlugin(name = "DeviceSession")
public class DeviceSessionPlugin extends Plugin {
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private static final SessionFence FENCE = new SessionFence();
    private AlertDialog prompt;
    private final AtomicBoolean prompting = new AtomicBoolean();

    /** Native workers share the exact lock used on session transition. Never sent to JavaScript. */
    public static SessionFence sessionFence() { return FENCE; }

    private DeviceVault vault() throws IOException {
        return new DeviceVault(getContext(), DeviceEndpoint.configured().partitionId());
    }

    private DeviceVault pending() throws IOException {
        return new DeviceVault(getContext(), DeviceEndpoint.configured().partitionId() + ":revoke");
    }

    // A pending revocation is a tombstone, never an offline sign-in credential.
    private boolean finishLogout(DeviceVault active) throws Exception {
        String saved = pending().load();
        if (saved == null) return true;
        active.clear();
        var payload = new JSONObject(saved);
        if (expiry(payload) > System.currentTimeMillis()) {
            int status = DeviceTransport.configured().logout(token(payload)).status();
            if (status != 204 && status != 401) return false;
        }
        pending().clear();
        return true;
    }

    private static String userField(JSONObject source, String key) throws Exception {
        String value = source.getString(key);
        if (!UUID.fromString(value).toString().equals(value)) throw new IOException("INVALID_SESSION");
        return value;
    }

    private static SessionFence.Partition partition(JSONObject session) throws Exception {
        return new SessionFence.Partition(DeviceEndpoint.configured().partitionId(),
            userField(session, "userId"), userField(session, "spaceId"));
    }

    private static long expiry(JSONObject payload) throws Exception {
        var parser = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
        parser.setTimeZone(TimeZone.getTimeZone("UTC"));
        parser.setLenient(false);
        return parser.parse(payload.getString("expiresAt")).getTime();
    }

    private static String token(JSONObject payload) throws Exception {
        String value = payload.getString("token");
        if (!value.matches("[A-Za-z0-9_-]{43}")) throw new IOException("INVALID_TOKEN");
        return value;
    }

    private void activate(PluginCall call, UUID ticket, JSONObject payload, boolean persist, boolean fresh) throws Exception {
        var session = payload.getJSONObject("session");
        var identity = partition(session);
        long deadline = expiry(payload);
        token(payload);
        JSObject view = new JSObject();
        view.put("userId", identity.userId());
        view.put("spaceId", identity.spaceId());
        view.put("canInvite", session.getBoolean("canInvite"));
        view.put("aiEnabled", session.getBoolean("aiEnabled"));
        Object rawPrompt = session.get("promptBytes");
        if (!(rawPrompt instanceof Long || rawPrompt instanceof Integer)) throw new IOException("INVALID_SESSION");
        long promptBytes = ((Number) rawPrompt).longValue();
        if (promptBytes < 0 || promptBytes > 9_007_199_254_740_991L) throw new IOException("INVALID_SESSION");
        view.put("promptBytes", promptBytes);
        Object rawLimit = session.get("maxFileBytes");
        if (!(rawLimit instanceof Long || rawLimit instanceof Integer)) throw new IOException("INVALID_SESSION");
        long maxFileBytes = session.getLong("maxFileBytes");
        if (maxFileBytes <= 0 || maxFileBytes > 9_007_199_254_740_991L) throw new IOException("INVALID_SESSION");
        view.put("maxFileBytes", maxFileBytes);
        SessionFence.Lease active;
        var app = getContext().getApplicationContext();
        synchronized (FENCE) {
            FENCE.require(ticket);
            var store = vault();
            if (!fresh) {
                FENCE.requireResumable();
                String existing = store.load();
                if (existing == null || !token(payload).equals(token(new JSONObject(existing)))) {
                    throw new IOException("SESSION_EXPIRED");
                }
            }
            long now = System.currentTimeMillis();
            if (deadline <= now) throw new IOException("SESSION_EXPIRED");
            if (persist) store.save(payload.toString());
            active = fresh ? FENCE.activate(ticket, identity, deadline, now, maxFileBytes, promptBytes)
                : FENCE.resume(ticket, identity, deadline, now, maxFileBytes, promptBytes);
            DeliveryWorker.activated(active, persist);
            call.resolve(view);
        }
        DeliveryWorker.recover(app, active);
    }

    @PluginMethod
    public void login(PluginCall call) {
        // No username, password, URL or partition is ever read from the WebView.
        if (!prompting.compareAndSet(false, true)) {
            call.reject("SESSION_BUSY");
            return;
        }
        var ticket = lockAndRetire();
        getActivity().runOnUiThread(() -> {
            if (getActivity().isFinishing() || getActivity().isDestroyed()) {
                prompting.set(false);
                call.reject("CANCELLED");
                return;
            }
            var fields = new LinearLayout(getActivity());
            fields.setOrientation(LinearLayout.VERTICAL);
            int gap = (int) (20 * getContext().getResources().getDisplayMetrics().density);
            fields.setPadding(gap, gap, gap, 0);
            var login = new EditText(getActivity());
            login.setHint("账号");
            login.setSingleLine();
            login.setSaveEnabled(false);
            var password = new EditText(getActivity());
            password.setHint("密码");
            password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            password.setSaveEnabled(false);
            fields.addView(login);
            fields.addView(password);
            prompt = new AlertDialog.Builder(getActivity()).setTitle("登录内部测试账号")
                .setView(fields).setNegativeButton("取消", (dialog, which) -> call.reject("CANCELLED"))
                .setOnCancelListener(dialog -> call.reject("CANCELLED"))
                .setPositiveButton("登录", (dialog, which) -> {
                    String account = login.getText().toString();
                    String secret = password.getText().toString();
                    password.getText().clear();
                    WORKER.execute(() -> signIn(call, ticket, account, secret));
                }).create();
            prompt.setOnDismissListener(dialog -> {
                password.getText().clear();
                login.getText().clear();
                prompt = null;
                prompting.set(false);
            });
            prompt.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            prompt.show();
        });
    }

    private void signIn(PluginCall call, UUID ticket, String login, String password) {
        try {
            FENCE.require(ticket);
            var store = vault();
            if (!finishLogout(store)) throw new IOException("REVOCATION_PENDING");
            if (store.load() != null) {
                call.reject("LOGOUT_REQUIRED");
                return;
            }
            var client = DeviceTransport.configured();
            var body = new JSONObject().put("login", login).put("password", password);
            var result = client.login(body.toString());
            if (result.status() != 201) {
                call.reject(result.status() == 429 ? "RATE_LIMITED" : "LOGIN_FAILED");
                return;
            }
            var payload = new JSONObject(result.body());
            try {
                activate(call, ticket, payload, true, true);
            } catch (Exception failure) {
                client.logout(token(payload));
                throw failure;
            }
        } catch (Exception error) {
            call.reject("LOGIN_FAILED");
        }
    }

    @PluginMethod
    public void current(PluginCall call) { resume(call, true); }

    @PluginMethod
    public void offline(PluginCall call) { resume(call, false); }

    private static void rejectSaved(DeviceVault store) throws IOException {
        // All interactive vault operations run on WORKER. Keep the fence
        // closed even if the OS cannot persist a lock marker.
        synchronized (FENCE) {
            FENCE.rejectGrant();
            store.clear();
        }
    }

    private void resume(PluginCall call, boolean online) {
        var ticket = lockAndRetire();
        WORKER.execute(() -> {
            try {
                FENCE.require(ticket);
                var store = vault();
                if (pending().load() != null && (!online || !finishLogout(store))) {
                    call.reject("REVOCATION_PENDING");
                    return;
                }
                var saved = store.load();
                if (saved == null) {
                    call.reject("SESSION_EXPIRED");
                    return;
                }
                var payload = new JSONObject(saved);
                if (expiry(payload) <= System.currentTimeMillis()) {
                    store.clear();
                    call.reject("SESSION_EXPIRED");
                    return;
                }
                if (online) {
                    var result = DeviceTransport.configured().resumeSession(token(payload));
                    if (result.status() == 401 || result.status() == 403) {
                        rejectSaved(store);
                        call.reject("SESSION_EXPIRED");
                        return;
                    }
                    if (result.status() != 200) throw new IOException("SESSION_UNAVAILABLE");
                    var updated = new JSONObject(result.body());
                    if (!partition(updated).equals(partition(payload.getJSONObject("session")))) {
                        rejectSaved(store);
                        call.reject("SESSION_MISMATCH");
                        return;
                    }
                    payload.put("session", updated);
                }
                activate(call, ticket, payload, online, false);
            } catch (Exception error) {
                call.reject("SESSION_UNAVAILABLE");
            }
        });
    }

    @PluginMethod
    public void logout(PluginCall call) {
        synchronized (FENCE) {
            lockAndRetire();
            FENCE.rejectGrant();
        }
        WORKER.execute(() -> {
            try {
                var store = vault();
                String saved = null;
                try { saved = store.load(); } catch (IOException unavailable) { /* still lock on key failure */ }
                boolean queued = false;
                try {
                    if (saved != null) pending().save(saved);
                    queued = pending().load() != null;
                } catch (IOException failure) { /* lock even if the revocation queue is full */ }
                store.clear();
                boolean revoked = false;
                if (queued) {
                    try { revoked = finishLogout(store); }
                    catch (Exception offline) { /* retry before a future online session */ }
                }
                var response = new JSObject();
                response.put("remoteRevoked", revoked);
                call.resolve(response);
            } catch (Exception error) {
                call.reject("LOCAL_LOCK_FAILED");
            }
        });
    }

    private UUID lockAndRetire() {
        synchronized (FENCE) {
            UUID ticket = FENCE.lock();
            DeliveryWorker.retire(getContext().getApplicationContext());
            return ticket;
        }
    }

    @Override protected void handleOnResume() {
        super.handleOnResume();
        var app = getContext().getApplicationContext();
        try {
            var lease = FENCE.current(System.currentTimeMillis());
            WORKER.execute(() -> DeliveryWorker.recover(app, lease));
        } catch (IOException locked) {
            // An explicit login or offline unlock is required first.
        }
    }

    @Override protected void handleOnDestroy() {
        lockAndRetire();
        if (prompt != null && prompt.isShowing()) prompt.cancel();
        prompt = null;
        super.handleOnDestroy();
    }
}
