package org.angenesis.eln.drafts;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class OriginalFilesTest {
    @Rule public final TemporaryFolder sandbox = new TemporaryFolder();
    private static final String SPACE = "a".repeat(64);
    private static final String ID = "00000000-0000-4000-8000-000000000001";
    private static final byte[] ABC = {97, 98, 99};
    private static final OriginalFiles.Digest EXPECTED = new OriginalFiles.Digest(3,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    private OriginalFiles files;
    private Path part;
    private Path published;

    @Before public void create() throws IOException {
        files = HostFiles.create(sandbox.getRoot(), SPACE);
        Path directory = sandbox.getRoot().toPath().resolve(SPACE);
        part = directory.resolve(ID + ".part");
        published = directory.resolve(ID);
    }

    private void stage(OriginalFiles store) throws IOException {
        OriginalFiles.Writer out = store.create(ID);
        assertThrows(IOException.class, out::digest);
        out.write(97);
        out.write(ABC, 1, 2);
        out.close();
        out.close();
        assertEquals(EXPECTED, out.digest());
        assertThrows(IOException.class, () -> out.write(1));
    }

    @Test public void stagedBytesArePrivateAndRetryDoesNotOverwrite() throws IOException {
        stage(files);
        assertFalse(files.verified(ID, EXPECTED));
        assertThrows(IOException.class, () -> files.open(ID));
        assertThrows(IOException.class, () -> files.create(ID));
        files.publish(ID, EXPECTED);
        assertFalse(Files.exists(part));
        HostFiles.create(sandbox.getRoot(), SPACE).publish(ID, EXPECTED);
        assertTrue(files.verified(ID, EXPECTED));
        assertThrows(IOException.class, () -> files.create(ID));
        try (var in = files.open(ID)) {
            assertArrayEquals(ABC, in.readAllBytes());
        }
        OriginalFiles other = HostFiles.create(sandbox.getRoot(), "b".repeat(64));
        assertFalse(other.verified(ID, EXPECTED));
        assertThrows(IOException.class, () -> other.open(ID));
    }

    @Test public void corruptionAndCompetingTargetPreserveBothCopies() throws IOException {
        stage(files);
        Files.write(part, new byte[]{97, 98, 100});
        assertThrows(IOException.class, () -> files.publish(ID, EXPECTED));
        assertFalse(Files.exists(published));
        assertTrue(Files.exists(part));
        Files.write(part, ABC);
        Files.write(published, new byte[]{0});
        assertThrows(IOException.class, () -> files.publish(ID, EXPECTED));
        assertFalse(files.verified(ID, EXPECTED));
        assertArrayEquals(ABC, Files.readAllBytes(part));
        assertArrayEquals(new byte[]{0}, Files.readAllBytes(published));
    }

    @Test public void rejectsPathsAndUnexpectedLinks() throws IOException {
        assertThrows(IOException.class, () -> HostFiles.create(sandbox.getRoot(), "../" + SPACE));
        assertThrows(IOException.class, () -> files.create("../" + ID));
        assertThrows(IOException.class, () -> files.open(ID + ".part"));
        assertThrows(IOException.class, () -> files.create(ID.replace("4000", "2000")));
        stage(files);
        Files.createLink(part.resolveSibling("unexpected"), part);
        assertThrows(IOException.class, () -> files.publish(ID, EXPECTED));
        assertFalse(Files.exists(published));
        assertTrue(Files.exists(part));
    }

    @Test public void interruptedPublicationCanResumeFromAnExactLinkPair() throws IOException {
        HostFiles failing = new HostFiles() {
            @Override public void syncDirectory(File dir) throws IOException {
                if (Files.exists(published)) throw new IOException("Injected directory sync failure");
            }
        };
        OriginalFiles interrupted = new OriginalFiles(sandbox.getRoot(), SPACE, failing);
        stage(interrupted);
        assertThrows(IOException.class, () -> interrupted.publish(ID, EXPECTED));
        assertTrue(Files.isSameFile(part, published));
        assertThrows(IOException.class, () -> files.open(ID));
        files.publish(ID, EXPECTED);
        assertFalse(Files.exists(part));
        assertTrue(files.verified(ID, EXPECTED));
    }

    @Test public void cameraCanRecoverSealedV17BytesWithoutAnyHardLink() throws IOException {
        stage(files);
        var device = new HostFiles() {
            @Override public boolean tryLink(File staged, File file) { return false; }
        };
        OriginalFiles fixed = new OriginalFiles(sandbox.getRoot(), SPACE, device);
        assertFalse(fixed.verified(ID, EXPECTED));
        assertThrows(IOException.class, () -> fixed.open(ID));
        fixed.publish(ID, EXPECTED);
        OriginalFiles reopened = new OriginalFiles(sandbox.getRoot(), SPACE, device);
        reopened.publish(ID, EXPECTED);
        assertTrue(reopened.verified(ID, EXPECTED));
        assertThrows(IOException.class, () -> reopened.create(ID));
        try (var input = reopened.open(ID)) {
            assertArrayEquals(ABC, input.readAllBytes());
        }
    }

    @Test public void sealedRetrySurvivesMarkerSyncFailureAndStillRequiresOriginalDigest() throws IOException {
        Path marker = part.resolveSibling(ID + ".ready");
        var disk = new HostFiles() {
            @Override public boolean tryLink(File staged, File file) { return false; }
            @Override public void syncDirectory(File directory) throws IOException {
                if (Files.exists(marker)) throw new IOException("interrupted marker sync");
            }
        };
        OriginalFiles device = new OriginalFiles(sandbox.getRoot(), SPACE, disk);
        stage(device);
        assertThrows(IOException.class, () -> device.publish(ID, EXPECTED));
        assertArrayEquals(ABC, Files.readAllBytes(part));
        assertTrue(Files.exists(marker));
        Files.write(part, new byte[]{97, 98, 100});
        assertFalse(files.verified(ID, EXPECTED));
        assertThrows(IOException.class, () -> files.publish(ID, EXPECTED));
        Files.write(part, ABC);
        files.publish(ID, EXPECTED);
        assertTrue(files.verified(ID, EXPECTED));
        Files.write(published, ABC);
        assertThrows(IOException.class, () -> files.open(ID));
        assertThrows(IOException.class, () -> files.publish(ID, EXPECTED));
        assertArrayEquals(ABC, Files.readAllBytes(published));
        assertArrayEquals(ABC, Files.readAllBytes(part));
    }

    @Test public void markerNeverSubstitutesForMissingOrAliasedBytes() throws IOException {
        var disk = new HostFiles() {
            @Override public boolean tryLink(File staged, File file) { return false; }
        };
        OriginalFiles device = new OriginalFiles(sandbox.getRoot(), SPACE, disk);
        stage(device);
        device.publish(ID, EXPECTED);
        Path alias = part.resolveSibling("alias");
        Files.createLink(alias, part);
        assertThrows(IOException.class, () -> device.open(ID));
        assertThrows(IOException.class, () -> device.publish(ID, EXPECTED));
        Files.delete(alias);
        Files.delete(part);
        assertThrows(IOException.class, () -> device.open(ID));
        assertThrows(IOException.class, () -> device.create(ID));
    }

    @Test public void failedFlushCannotYieldADigestOrLosePartialBytes() throws IOException {
        HostFiles failing = new HostFiles() {
            @Override public FileOutputStream create(File file) throws IOException {
                Files.createFile(file.toPath());
                return new FileOutputStream(file, true) {
                    @Override public void flush() throws IOException {
                        throw new IOException("Injected flush failure");
                    }
                };
            }
        };
        var out = new OriginalFiles(sandbox.getRoot(), SPACE, failing).create(ID);
        out.write(ABC);
        assertThrows(IOException.class, out::close);
        assertThrows(IOException.class, out::close);
        assertThrows(IOException.class, out::digest);
        assertArrayEquals(ABC, Files.readAllBytes(part));
    }
}
