package org.angenesis.eln;

import android.os.Bundle;
import androidx.activity.OnBackPressedCallback;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle state) {
        SplashScreen.installSplashScreen(this);
        registerPlugin(InstallationPlugin.class);
        registerPlugin(org.angenesis.eln.session.DeviceSessionPlugin.class);
        registerPlugin(org.angenesis.eln.drafts.DeviceDraftsPlugin.class);
        registerPlugin(org.angenesis.eln.host.DeviceCapturePlugin.class);
        registerPlugin(org.angenesis.eln.drafts.DeviceDeliveryPlugin.class);
        registerPlugin(org.angenesis.eln.drafts.DevicePhotoAiPlugin.class);
        super.onCreate(state);
        if (getBridge() != null) {
            getBridge().setWebViewClient(new org.angenesis.eln.host.OriginalClient(getBridge()));
        }
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                // The editor decides whether a discard confirmation is needed.
                // Keep the task alive at the root, even before JS has mounted.
                if (getBridge() == null || getBridge().getWebView() == null) {
                    moveTaskToBack(true);
                    return;
                }
                getBridge().getWebView().evaluateJavascript(
                    "window.dispatchEvent(new Event('eln-device-back',{cancelable:true}))",
                    result -> {
                        if ("true".equals(result) && !isFinishing() && !isDestroyed()) {
                            moveTaskToBack(true);
                        }
                    });
            }
        });
    }
}
