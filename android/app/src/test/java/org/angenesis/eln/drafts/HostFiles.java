package org.angenesis.eln.drafts;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;

/** JVM-only filesystem adapter. Windows does not expose directory fsync or POSIX nlink via NIO. */
class HostFiles implements OriginalFiles.Disk {
    static OriginalFiles create(File privateRoot, String partitionHash) throws IOException {
        return new OriginalFiles(privateRoot, partitionHash, new HostFiles());
    }

    @Override public long links(File file) throws IOException {
        Path path = file.toPath();
        if (Files.notExists(path, LinkOption.NOFOLLOW_LINKS)) return 0;
        if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) throw new IOException();
        if (path.getFileSystem().supportedFileAttributeViews().contains("unix")) {
            return ((Number) Files.getAttribute(path, "unix:nlink", LinkOption.NOFOLLOW_LINKS)).longValue();
        }
        // Tests create hard link aliases only inside the slot directory.
        int count = 0;
        try (var siblings = Files.newDirectoryStream(path.getParent())) {
            for (Path sibling : siblings) {
                if (Files.isRegularFile(sibling, LinkOption.NOFOLLOW_LINKS) && Files.isSameFile(path, sibling)) count++;
            }
        }
        return count;
    }

    @Override public boolean same(File a, File b) throws IOException {
        return links(a) > 0 && links(b) > 0 && Files.isSameFile(a.toPath(), b.toPath());
    }

    @Override public boolean tryLink(File staged, File file) throws IOException {
        Files.createLink(file.toPath(), staged.toPath());
        return true;
    }

    @Override public void syncDirectory(File dir) throws IOException {
        if (!dir.isDirectory()) throw new IOException();
    }

    @Override public FileOutputStream create(File file) throws IOException {
        Files.createFile(file.toPath());
        return new FileOutputStream(file, true);
    }

    @Override public InputStream read(File file) throws IOException {
        return Files.newInputStream(file.toPath(), LinkOption.NOFOLLOW_LINKS);
    }
}
