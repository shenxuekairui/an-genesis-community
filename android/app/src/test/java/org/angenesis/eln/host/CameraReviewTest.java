package org.angenesis.eln.host;

import java.io.IOException;
import org.junit.Test;

import static org.junit.Assert.*;

public class CameraReviewTest {
    @Test public void onlyTheLastCommittedOriginalCanPublishAPreview() {
        var selected = new CameraReview.Selection();
        var first = selected.select("first");
        assertTrue(selected.owns(first));
        assertNull(selected.select("first")); // A failed retake keeps the previous receipt.
        assertTrue(selected.owns(first));
        var second = selected.select("second");
        var replacement = selected.select("retake");
        assertFalse(selected.owns(first));
        assertFalse(selected.owns(second));
        assertTrue(selected.owns(replacement));
    }

    @Test public void dismissalAndPauseInvalidateEvenAReopenedCopyOfTheSamePhoto() {
        var selected = new CameraReview.Selection();
        var prior = selected.select("photo");
        selected.select(null);
        assertFalse(selected.owns(prior));
        var resumed = selected.select("photo");
        assertFalse(selected.owns(prior));
        assertTrue(selected.owns(resumed));
        selected.select(null);
        assertFalse(selected.owns(resumed));
    }

    @Test public void decodeIsBoundedForLandscapePortraitAndInvalidHeaders() throws Exception {
        assertEquals(1, CameraPhoto.sample(1600, 1200));
        assertEquals(2, CameraPhoto.sample(1200, 1601));
        assertEquals(4, CameraPhoto.sample(4032, 3024));
        assertEquals(8, CameraPhoto.sample(6000, 8000));
        assertTrue(1600L * CameraPhoto.sample(Integer.MAX_VALUE, 1) >= Integer.MAX_VALUE);
        assertThrows(IOException.class, () -> CameraPhoto.sample(-1, 100));
        assertThrows(IOException.class, () -> CameraPhoto.sample(100, 0));
    }

    @Test public void exifRotationAndMirroringAreAppliedOnceInDisplayCoordinates() {
        int[] degrees = {0, 0, 0, 180, 180, 90, 90, 270, 270};
        for (int orientation = 0; orientation < degrees.length; orientation++) {
            var transform = CameraPhoto.transform(orientation);
            assertEquals(degrees[orientation], transform.degrees());
            assertEquals(orientation == 2 || orientation == 4 || orientation == 5 || orientation == 7,
                    transform.mirrorAfterRotation());
        }
    }
}
