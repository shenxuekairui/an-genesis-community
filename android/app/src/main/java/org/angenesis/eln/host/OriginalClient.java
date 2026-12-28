package org.angenesis.eln.host;

import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.HashMap;
import org.angenesis.eln.drafts.DeviceDraftsPlugin;

public final class OriginalClient extends BridgeWebViewClient {
    public OriginalClient(Bridge bridge) { super(bridge); }

    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        String path = request.getUrl().getPath();
        if (path == null || !path.startsWith(OriginalRoute.PREFIX)) {
            return super.shouldInterceptRequest(view, request);
        }
        var headers = new HashMap<String, String>();
        headers.put("Cache-Control", "private, no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Cross-Origin-Resource-Policy", "same-origin");
        headers.put("Content-Security-Policy", "default-src 'none'; sandbox");
        var route = OriginalRoute.parse(request.getUrl().toString(), request.isForMainFrame(),
            request.getMethod(), request.getRequestHeaders());
        if (route != null) {
            try {
                var stream = DeviceDraftsPlugin.openOriginal(view.getContext().getApplicationContext(),
                    route.generation(), route.original());
                return new WebResourceResponse("application/octet-stream", null, 200, "OK", headers, stream);
            } catch (IOException | RuntimeException failure) {
                if (OriginalRoute.failureStatus(failure) == 401) {
                    return new WebResourceResponse("application/octet-stream", null, 401, "Unauthorized",
                        headers, new ByteArrayInputStream(new byte[0]));
                }
                // Do not disclose membership, filesystem details or exception text.
            }
        }
        return new WebResourceResponse("application/octet-stream", null, 404, "Not Found",
            headers, new ByteArrayInputStream(new byte[0]));
    }
}
