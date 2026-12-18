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

        File settings = tmp.resolve("root/.claude/settings.json").toFile();
        LocalConfig.updateJson(settings, root -> root.put("env", new JSONObject().put("other", 33)));
        LocalConfig.writeSettings(tmp.toFile(), "old", "https://old.invalid", "first", "max");
        LocalConfig.writeSettings(tmp.toFile(), "new", "https://new.invalid", "second[1m]", "");
        JSONObject env = new JSONObject(PhoneAssets.text(settings)).getJSONObject("env");
        check("new".equals(env.getString("ANTHROPIC_AUTH_TOKEN"))
                && "https://new.invalid".equals(env.getString("ANTHROPIC_BASE_URL"))
                && "second[1m]".equals(env.getString("ANTHROPIC_MODEL"))
                && "second".equals(env.getString("ANTHROPIC_DEFAULT_HAIKU_MODEL"))
                && !env.has("CLAUDE_CODE_EFFORT_LEVEL") && env.getInt("other") == 33,
            "refresh did not replace defaults while preserving custom settings");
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

        List<String> urls = Arrays.asList("first", "faster");
        long before = System.nanoTime();
        check(PcPageProbe.fastest(urls, url -> -1) == null, "failed URLs");
        check(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - before) < 1500, "waited after all failed");
        CountDownLatch first = new CountDownLatch(1);
        before = System.nanoTime();
        String winner = PcPageProbe.fastest(urls, url -> {
            if (url.equals("first")) {
                first.countDown();
                return 60;
            }
            try {
                check(first.await(1, TimeUnit.SECONDS), "missing first probe");
                Thread.sleep(30);
            } catch (InterruptedException e) { throw new AssertionError(e); }
            return 5;
        });
        check("faster".equals(winner), "discarded better TTFB");
        check(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - before) < 320, "waited after all completed");
        CountDownLatch release = new CountDownLatch(1);
        before = System.nanoTime();
        try {
            check("first".equals(PcPageProbe.fastest(urls, url -> {
                if (url.equals("first")) return 6;
                try { release.await(3, TimeUnit.SECONDS); }
                catch (InterruptedException e) { throw new AssertionError(e); }
                return 1;
            })), "unbounded slow candidate");
            long elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - before);
            check(elapsed >= 130 && elapsed < 1100, "lost bounded TTFB comparison window");
        } finally { release.countDown(); }
        CountDownLatch slow = new CountDownLatch(1);
        before = System.nanoTime();
        try {
            check("proxy".equals(PcPageProbe.withWarmProxy(() -> {
                try { slow.await(2, TimeUnit.SECONDS); } catch (InterruptedException ignored) {}
                return null;
            }, () -> "proxy")), "ready proxy lost to stalled direct");
            check(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - before) < 1000, "proxy waited for direct timeout");
            check("direct".equals(PcPageProbe.withWarmProxy(() -> "direct", () -> null)), "lost direct fallback");
            check(PcPageProbe.withWarmProxy(() -> null, () -> null) == null, "expected original retry path");
        } finally { slow.countDown(); }
    }

    private static void reinstall(Path tmp) throws Exception {
        Path root = tmp.resolve("reinstall"), home = root.resolve("alpine/root"), data = root.resolve("phone/data");
        Path history = home.resolve(".claude/projects/conversation.jsonl");
        Path backup = root.resolve("reset-backup");
        File base = root.toFile();
        PhoneMaintenance.prepareReinstall(base);
        check(!PhoneMaintenance.pending(base), "fresh install has a pending restore");
        Files.createDirectories(history.getParent());
        Files.createDirectories(data.resolve("uploads"));
        Files.write(history, new byte[]{11});
        Files.write(home.resolve(".claude.json"), new byte[]{12});
        String[] state = {"state.json", "turn-meta.json", "turn-meta.json.pending", "quote-positions.json", "uploads/a"};
        for (String name : state) Files.write(data.resolve(name), new byte[]{13});
        Files.write(root.resolve("phone/legacy-cli"), new byte[]{1});
        PhoneMaintenance.prepareReinstall(base);
        check(PhoneMaintenance.pending(base) && !Files.exists(history), "missing backup");
        check(!Files.exists(root.resolve("phone/legacy-cli")), "stale CLI marker");
        Files.delete(home);
        PhoneMaintenance.prepareReinstall(base); // Retry with no installed root.
        check(Files.exists(backup.resolve(".claude.json")), "lost the only remaining copy");
        Files.createDirectories(home);
        Files.move(backup.resolve(".claude"), home.resolve(".claude")); // Interrupted restore.
        PhoneMaintenance.prepareReinstall(base);
        PhoneMaintenance.restoreHistory(base);
        PhoneMaintenance.restoreHistory(base);
        check(!PhoneMaintenance.pending(base), "restore still pending");
        check(Arrays.equals(Files.readAllBytes(history), new byte[]{11}), "lost CLI history");
        check(Arrays.equals(Files.readAllBytes(home.resolve(".claude.json")), new byte[]{12}), "lost project info");
        for (String name : state)
            check(Arrays.equals(Files.readAllBytes(data.resolve(name)), new byte[]{13}), "lost " + name);
        // A previous app version could leave a partially restored project tree.
        Path partial = backup.resolve(".claude/projects");
        Files.createDirectories(partial);
        Files.write(partial.resolve("conversation.jsonl"), new byte[]{99});
        Files.write(partial.resolve("missing.jsonl"), new byte[]{15});
        PhoneMaintenance.restoreHistory(base);
        check(Arrays.equals(Files.readAllBytes(history), new byte[]{11}), "overwrote current history");
        check(Files.exists(history.resolveSibling("missing.jsonl")), "did not merge old backup");
        try (Stream<Path> files = Files.list(root)) {
            check(files.anyMatch(p -> Files.exists(p.resolve(".claude/projects/conversation.jsonl"))),
                "discarded old conflicting copy");
        }
    }

    private static void cli(Path tmp) throws Exception {
        Path bin = tmp.resolve("bin/claude"), download = tmp.resolve("cli.part");
        Files.createDirectories(bin.getParent());
        Path candidate = bin.resolveSibling("claude.update-new");
        Files.write(bin, new byte[]{1});
        for (boolean failVerify : new boolean[]{true, false}) {
            Files.write(download, new byte[]{2});
            AtomicBoolean ran = new AtomicBoolean();
            try {
                PhoneMaintenance.publishCli(download.toFile(), bin.toFile(), () -> {
                    ran.set(true);
                    check(Arrays.equals(Files.readAllBytes(bin), new byte[]{1}), "removed live CLI too early");
                    if (failVerify) throw new IOException("not executable");
                    Files.delete(candidate); // Simulate failure between validation and rename.
                    return "ok";
                });
                throw new AssertionError("accepted bad CLI");
            } catch (IOException expected) { }
            check(ran.get(), "CLI did not reach validation");
            check(Arrays.equals(Files.readAllBytes(bin), new byte[]{1}), "lost old CLI");
            check(!Files.exists(download) && !Files.exists(candidate), "left temporary binary");
        }
        Files.write(download, new byte[]{3});
        PhoneMaintenance.publishCli(download.toFile(), bin.toFile(), () -> "ok");
        check(Arrays.equals(Files.readAllBytes(bin), new byte[]{3}), "failed to publish verified CLI");
    }

    private static void unpack(File apk, File dir, boolean forInstall) throws IOException {
        try (ZipFile z = new ZipFile(apk)) {
            for (ZipEntry entry : Collections.list(z.entries())) {
                String prefix = "assets/phone/";
                if (!entry.getName().startsWith(prefix) || entry.isDirectory()) continue;
                String name = entry.getName().substring(prefix.length());
                if (!PhoneAssets.shouldCopy(name.split("/", 2)[0], forInstall)) continue;
                Path target = dir.toPath().resolve(name).normalize();
                if (!target.startsWith(dir.toPath())) throw new IOException("invalid asset path");
                Files.createDirectories(target.getParent());
                try (InputStream in = z.getInputStream(entry)) { Files.copy(in, target); }
            }
        }
    }

    private static void assets(Path tmp, File full, File slim) throws Exception {
        File legacy = tmp.resolve("phone").toFile(), slots = tmp.resolve("phone-assets").toFile();
        unpack(full, legacy, false);
        String rootfs = "alpine-minirootfs-3.24.2-aarch64.tar.gz";
        for (String name : new String[]{"apk", "claude-musl.tgz", rootfs})
            check(!new File(legacy, name).exists(), "installer copied on normal launch: " + name);
        File setup = tmp.resolve("setup").toFile();
        unpack(full, setup, true);
        check(PhoneAssets.hasInstallers(setup), "full installation missing offline packages");
        check(!new File(setup, rootfs).exists(), "duplicated Alpine archive");
        PhoneAssets.validate(setup);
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
        PhoneAssets.install(slots, legacy, next -> unpack(slim, next, false));
        File first = PhoneAssets.active(slots, legacy);
        check(!PhoneAssets.hasInstallers(first), "slim package classified as full");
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
        for (String missing : new String[]{"quote-locator.js", "katex.min.css"}) {
            if (missing.startsWith("katex.") && !new File(first, "public/reply-markup.js").isFile()) continue;
            try {
                PhoneAssets.install(slots, first, next -> {
                    unpack(slim, next, false);
                    Files.delete(new File(next, "public/" + missing).toPath());
                });
                throw new AssertionError("published a package missing " + missing);
            } catch (IOException expected) {
                check(expected.getMessage().contains(missing), "unexpected validation error: " + expected);
            }
            check(PhoneAssets.active(slots, legacy).equals(first), "bad package became active");
        }
        PhoneAssets.validate(first);
        PhoneAssets.install(slots, first, next -> unpack(slim, next, false));
        check(!PhoneAssets.active(slots, legacy).equals(first), "second activation");
        PhoneAssets.validate(first);
        // 旧版覆盖安装后主备目录都可能有副本。模拟复制中断和非安装文件并存。
        File second = PhoneAssets.active(slots, legacy);
        File incoming = new File(slots, "incoming");
        for (File dir : new File[]{first, second, incoming, legacy}) {
            Path path = dir.toPath();
            Files.createDirectories(path.resolve("apk"));
            Files.write(path.resolve("apk/nodejs.apk"), new byte[]{1});
            Files.write(path.resolve("apk/APKINDEX.tar.gz"), new byte[]{2});
            Files.write(path.resolve("claude-musl.tgz"), new byte[]{3});
            Files.write(path.resolve(rootfs), new byte[]{4});
            check(PhoneAssets.hasInstallers(dir), "missing simulated installers");
        }
        Files.write(data.toPath().resolveSibling("photo.apk"), new byte[]{5});
        Files.write(legacy.toPath().resolve("apk/keep.txt"), new byte[]{6});
        PhoneAssets.removeInstallers(slots, legacy, rootfs);
        PhoneAssets.removeInstallers(slots, legacy, rootfs);
        for (File dir : new File[]{first, second, incoming, legacy}) {
            for (String name : new String[]{"apk/nodejs.apk", "apk/APKINDEX.tar.gz", "claude-musl.tgz", rootfs})
                check(!new File(dir, name).exists(), "installer left behind: " + name);
        }
        check(PhoneAssets.active(slots, legacy).equals(second), "cleanup changed active slot");
        PhoneAssets.validate(first);
        PhoneAssets.validate(second);
        check(new File(legacy, "apk/keep.txt").isFile(), "unrelated file deleted");
        check(new File(legacy, "data/photo.apk").isFile(), "attachment deleted");
        check(Arrays.equals(new byte[]{42}, Files.readAllBytes(data.toPath())), "runtime data changed");
    }

    public static void main(String[] args) throws Exception {
        Path tmp = Files.createTempDirectory("workbench-native-test-");
        try {
            config(tmp);
            probe();
            reinstall(tmp);
            cli(tmp);
            assets(tmp, new File(args[0]), new File(args[1]));
            System.out.println("PASS config, probe, reinstall, CLI replacement, full/slim asset upgrade and rollback");
        } finally {
            try (Stream<Path> paths = Files.walk(tmp)) {
                for (Path path : (Iterable<Path>) paths.sorted(Comparator.reverseOrder())::iterator)
                    Files.delete(path);
            }
        }
    }
}
