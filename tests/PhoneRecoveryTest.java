package com.missyao.claudeworkbench;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.stream.Stream;
import org.json.JSONException;
import org.json.JSONObject;

public class PhoneRecoveryTest {
    private static void check(boolean condition, String reason) {
        if (!condition) throw new AssertionError(reason);
    }

    private static void config(Path tmp) throws Exception {
        File f = tmp.resolve("config.json").toFile();
        char[] large = new char[1024 * 1024 + 10];
        Arrays.fill(large, 'x');
        String value = new String(large);
        LocalConfig.updateJson(f, root -> root.put("custom", value));
        LocalConfig.updateJson(f, root -> root.put("managed", 1));
        JSONObject result = new JSONObject(PhoneAssets.text(f));
        check(value.equals(result.getString("custom")) && result.getInt("managed") == 1, "large config");
        Files.setLastModifiedTime(f.toPath(), FileTime.fromMillis(100000));
        FileTime old = Files.getLastModifiedTime(f.toPath());
        LocalConfig.updateJson(f, root -> root.put("managed", 1));
        check(Files.getLastModifiedTime(f.toPath()).equals(old), "no-op rewrote file");
        for (byte[] corrupt : new byte[][] {new byte[0], new byte[]{(byte) 0xff},
                "{\"unfinished\":".getBytes(StandardCharsets.UTF_8), "{} extra".getBytes(StandardCharsets.UTF_8)}) {
            Files.write(f.toPath(), corrupt);
            try {
                LocalConfig.updateJson(f, root -> root.put("managed", 1));
                throw new AssertionError("accepted damaged config");
            } catch (IOException | JSONException expected) { }
            check(Arrays.equals(corrupt, Files.readAllBytes(f.toPath())), "damaged original changed");
        }
        Files.write(f.toPath(), "{}".getBytes(StandardCharsets.UTF_8));
        AtomicBoolean otherWriter = new AtomicBoolean();
        LocalConfig.updateJson(f, root -> {
            if (!otherWriter.getAndSet(true)) {
                try { Files.write(f.toPath(), "{\"external\":1}".getBytes(StandardCharsets.UTF_8)); }
                catch (IOException e) { throw new AssertionError(e); }
            }
            root.put("managed", 1);
        });
        check(new JSONObject(PhoneAssets.text(f)).getInt("external") == 1, "external update lost");
    }

    private static void probe() throws Exception {
        byte[] good = ("<html><head>page</head><div id=\"app\">").getBytes(StandardCharsets.UTF_8);
        InputStream split = new ByteArrayInputStream(good) {
            int reads;
            @Override public synchronized int read(byte[] b, int off, int len) {
                if (++reads == 2) {
                    try { Thread.sleep(100); } catch (InterruptedException e) { throw new AssertionError(e); }
                }
                return super.read(b, off, Math.min(len, 2));
            }
        };
        long start = System.nanoTime();
        long latency = PcPageProbe.readPage(split, start, 2000, () -> {});
        long total = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
        check(latency >= 0 && total - latency >= 80, "fragmented page/first-body timing");
        check(PcPageProbe.readPage(new ByteArrayInputStream("<input name=token>".getBytes(StandardCharsets.UTF_8)),
            System.nanoTime(), 1000, () -> {}) == -1, "login page");
        byte[] tooLate = new byte[8300];
        System.arraycopy(good, 0, tooLate, 8200, good.length);
        check(PcPageProbe.readPage(new ByteArrayInputStream(tooLate),
            System.nanoTime(), 1000, () -> {}) == -1, "bounded bytes");
        CountDownLatch aborted = new CountDownLatch(1);
        InputStream stalled = new ByteArrayInputStream(good) {
            @Override public synchronized int read(byte[] b, int off, int len) {
                if (pos == 0) return super.read(b, off, 1);
                try { check(aborted.await(2, TimeUnit.SECONDS), "slow fragment never timed out"); }
                catch (InterruptedException e) { throw new AssertionError(e); }
                return super.read(b, off, len);
            }
        };
        check(PcPageProbe.readPage(stalled, System.nanoTime(), 100, aborted::countDown) == -1, "late marker");
    }

    private static void unpack(File apk, File dir) throws IOException {
        try (ZipFile z = new ZipFile(apk)) {
            for (ZipEntry entry : Collections.list(z.entries())) {
                String prefix = "assets/phone/";
                if (!entry.getName().startsWith(prefix) || entry.isDirectory()) continue;
                String name = entry.getName().substring(prefix.length());
                if (name.startsWith("apk/") || name.endsWith(".tgz") || name.endsWith(".tar.gz")) continue;
                Path target = dir.toPath().resolve(name).normalize();
                if (!target.startsWith(dir.toPath())) throw new IOException("invalid asset path");
                Files.createDirectories(target.getParent());
                try (InputStream in = z.getInputStream(entry)) { Files.copy(in, target); }
            }
        }
    }

    private static void assets(Path tmp, File full, File slim) throws Exception {
        File legacy = tmp.resolve("phone").toFile(), slots = tmp.resolve("phone-assets").toFile();
        unpack(full, legacy);
        File data = new File(legacy, "data/gui-token.json");
        Files.createDirectories(data.getParentFile().toPath());
        Files.write(data.toPath(), new byte[]{42});
        PhoneAssets.validate(legacy);
        check(PhoneAssets.active(slots, legacy).equals(legacy), "legacy selection");
        try {
            PhoneAssets.install(slots, legacy, next -> { throw new IOException("simulated disk full"); });
            throw new AssertionError("disk full unexpectedly succeeded");
        } catch (IOException expected) { }
        check(PhoneAssets.active(slots, legacy).equals(legacy), "old package lost on copy failure");
        PhoneAssets.validate(legacy);
        Files.createDirectories(new File(slots, "incoming").toPath());
        Files.write(new File(slots, "incoming/abandoned").toPath(), new byte[]{0});
        PhoneAssets.install(slots, legacy, next -> unpack(slim, next));
        File first = PhoneAssets.active(slots, legacy);
        check(!first.equals(legacy) && !new File(first, "abandoned").exists(), "interrupted stage");
        Files.write(new File(slots, "current").toPath(), "broken".getBytes(StandardCharsets.UTF_8));
        check(PhoneAssets.active(slots, legacy).equals(first), "damaged pointer");
        Files.delete(new File(slots, "current").toPath());
        check(PhoneAssets.active(slots, legacy).equals(first), "lost pointer");
        File freshRoot = tmp.resolve("fresh-phone").toFile();
        for (File root : new File[]{legacy, freshRoot}) {
            List<String> mounts = PhoneAssets.bindings(root, first);
            for (File f : first.listFiles()) {
                if (f.getName().equals("ready")) continue;
                File guest = new File(root, f.getName());
                check(guest.exists() && guest.isDirectory() == f.isDirectory(), "absent guest mount " + guest);
                check(mounts.contains(f.getAbsolutePath() + ":/opt/workbench/" + f.getName()), "binding " + f);
            }
            check(mounts.stream().noneMatch(m -> m.endsWith(":/opt/workbench/data")), "data rebound");
            check(new File(root, "start.sh").isFile(), "start.sh guest mount");
        }
        try {
            PhoneAssets.install(slots, first, next -> {
                unpack(slim, next);
                Files.delete(new File(next, "public/quote-locator.js").toPath());
            });
            throw new AssertionError("published a package with a missing dependency");
        } catch (IOException expected) { }
        check(PhoneAssets.active(slots, legacy).equals(first), "bad package became active");
        PhoneAssets.validate(first);
        PhoneAssets.install(slots, first, next -> unpack(slim, next));
        check(!PhoneAssets.active(slots, legacy).equals(first), "second activation");
        PhoneAssets.validate(first);
        check(Arrays.equals(new byte[]{42}, Files.readAllBytes(data.toPath())), "runtime data changed");
    }

    public static void main(String[] args) throws Exception {
        Path tmp = Files.createTempDirectory("workbench-native-test-");
        try {
            config(tmp);
            probe();
            assets(tmp, new File(args[0]), new File(args[1]));
            System.out.println("PASS config, probe, full/slim asset upgrade and rollback");
        } finally {
            try (Stream<Path> paths = Files.walk(tmp)) {
                for (Path path : (Iterable<Path>) paths.sorted(Comparator.reverseOrder())::iterator)
                    Files.delete(path);
            }
        }
    }
}
