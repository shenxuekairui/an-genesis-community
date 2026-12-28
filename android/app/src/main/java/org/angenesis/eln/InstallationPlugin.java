package org.angenesis.eln;

import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import org.angenesis.eln.session.DeviceTransport;
import org.json.JSONException;
import org.json.JSONObject;

@CapacitorPlugin(name = "Installation")
public class InstallationPlugin extends Plugin {
    @PluginMethod
    public void inspect(PluginCall call) {
        JSObject result = new JSObject();
        result.put("version", BuildConfig.VERSION_NAME);
        result.put("canAuthenticate", DeviceTransport.isConfigured());
        result.put("code", BuildConfig.VERSION_CODE);
        result.put("api", Build.VERSION.SDK_INT);
        result.put("canProbe", BuildConfig.DEBUG && !BuildConfig.DEV_HEALTH_URL.isEmpty());
        call.resolve(result);
    }

    // Only the fixed, anonymous development health check is exposed to the UI.
    @PluginMethod
    public void probe(PluginCall call) {
        if (!BuildConfig.DEBUG || BuildConfig.DEV_HEALTH_URL.isEmpty()) {
            call.unavailable();
            return;
        }
        try {
            var connection = (HttpURLConnection) new URL(BuildConfig.DEV_HEALTH_URL).openConnection();
            var health = new JSONObject(HealthCheck.fetch(connection));
            JSObject result = new JSObject();
            result.put("ok", "ok".equals(health.getString("status")) && "process".equals(health.getString("scope")));
            call.resolve(result);
        } catch (IOException | JSONException error) {
            call.reject("HEALTH_UNAVAILABLE");
        }
    }
}
