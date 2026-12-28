package org.angenesis.eln.host;

import static org.junit.Assert.*;

import androidx.appcompat.app.AppCompatActivity;
import java.util.ArrayList;
import java.util.List;
import org.angenesis.eln.camera.CameraErrorCode;
import org.angenesis.eln.camera.CameraSessionPhase;
import org.angenesis.eln.camera.CameraShotResult;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class CameraHostTest {
    @Test public void fatalShotIsNotReplacedByGenericCameraCancellation() {
        for (var code : List.of(CameraErrorCode.SESSION_EXPIRED, CameraErrorCode.STALE_SESSION)) {
            var errors = new ArrayList<String>();
            var activity = Robolectric.buildActivity(AppCompatActivity.class).get();
            var host = new CameraHost(activity, null, "test", false, files -> fail("unexpected completion"), errors::add);
            host.events.onShotCompleted(CameraShotResult.failed(1, 0, false, code, null, 0), null);
            host.close();
            assertEquals(List.of(code.name()), errors);
        }
    }

    @Test public void permissionLossWhileOpenIsReportedAsDenied() {
        var errors = new ArrayList<String>();
        var activity = Robolectric.buildActivity(AppCompatActivity.class).get();
        var host = new CameraHost(activity, null, "test", false, files -> fail("unexpected completion"), errors::add);
        host.events.onPhaseChanged(CameraSessionPhase.PERMISSION_BLOCKED, null, null);
        host.close();
        assertEquals(List.of("CAMERA_DENIED"), errors);
    }
}
