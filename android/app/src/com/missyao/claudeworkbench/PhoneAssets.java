package com.missyao.claudeworkbench;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** 两个 APK 资源目录轮流准备。data、workspace、Alpine 和旧版平铺资源均在目录外。 */
final class PhoneAssets {
    private static final Pattern MODULE = Pattern.compile("require\\(['\"]\\./([\\w./-]+)['\"]\\)");
    private static final Pattern SCRIPT = Pattern.compile("(?:src|href)=['\"]/([\\w./-]+)(?:\\?[^'\"<>]*)?['\"]");
    private static final Pattern IMPORT = Pattern.compile("import\\(['\"]/([\\w./-]+)(?:\\?[^'\"]*)?['\"]\\)");

    private PhoneAssets() { }

    interface Prepare {
        void write(File dir) throws IOException;
    }

    // 只用于 phone 顶层。根文件系统由 installRootfs 直接读取，无需再放入资源目录。
    static boolean shouldCopy(String name, boolean forInstall) {
        if (name.startsWith("alpine-minirootfs-") && name.endsWith(".tar.gz")) return false;
        return forInstall || !(name.equals("apk") || name.equals("claude-musl.tgz"));
    }

    static boolean hasInstallers(File dir) {
        if (new File(dir, "claude-musl.tgz").length() == 0) return false;
        String[] packages = new File(dir, "apk").list((d, name) -> name.endsWith(".apk"));
        return packages != null && packages.length > 0;
    }

    // 旧版完整包可能在轮换前后的两个目录都留下副本。只清理安装器的文件。
    static void removeInstallers(File slots, File legacy, String rootfs) {
        if (Files.isSymbolicLink(slots.toPath())) return;
        for (File dir : new File[]{new File(slots, "a"), new File(slots, "b"), new File(slots, "incoming"), legacy}) {
            if (!dir.isDirectory() || Files.isSymbolicLink(dir.toPath())) continue;
            new File(dir, "claude-musl.tgz").delete();
            new File(dir, rootfs).delete();
            File packages = new File(dir, "apk");
            if (Files.isSymbolicLink(packages.toPath())) continue;
            File[] files = packages.listFiles();
            if (files == null) continue;
            for (File file : files) {
                String name = file.getName();
                if (name.endsWith(".apk") || name.equals("APKINDEX.tar.gz")) file.delete();
            }
            packages.delete(); // 非空目录会保留。
        }
    }

    static synchronized File active(File slots, File legacy) throws IOException {
        try {
            String slot = text(new File(slots, "current"));
            if (slot.equals("a") || slot.equals("b")) {
                File dir = new File(slots, slot);
                if (new File(dir, "ready").isFile()) return dir;
            }
        } catch (NoSuchFileException firstInstall) { /* 检查是否已有完整候选。 */ }
        File recovered = null;
        for (String slot : new String[]{"a", "b"}) {
            File dir = new File(slots, slot), ready = new File(dir, "ready");
            if (!ready.isFile()) continue;
            try { validate(dir); } catch (IOException incomplete) { continue; }
            if (recovered == null || ready.lastModified() > new File(recovered, "ready").lastModified())
                recovered = dir;
        }
        if (recovered == null) return legacy;
        // 就算磁盘已满不能修复指针，本次仍可使用验证过的目录。
        try { select(slots, recovered.getName()); } catch (IOException ignored) { }
        return recovered;
    }

    static String text(File file) throws IOException {
        return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
    }

    static List<String> bindings(File legacy, File active) throws IOException {
        List<String> args = new ArrayList<>();
        if (active.equals(legacy)) return args;
        Files.createDirectories(legacy.toPath());
        File[] files = active.listFiles();
        if (files == null) throw new IOException("手机端资源目录无法读取");
        for (File file : files) {
            String name = file.getName();
            if (name.equals("data") || name.equals("ready")) continue;
            // 旧包没有 turn-meta.js，全新安装甚至没有 server.js。显式提供嵌套 bind 的目标，
            // 不依赖某一版 proot 自动创建 guest 路径，也不截断旧文件。
            File target = new File(legacy, name);
            if (file.isDirectory()) Files.createDirectories(target.toPath());
            else if (!target.isFile() && !target.createNewFile() && !target.isFile())
                throw new IOException("挂载目标不可用：" + name);
            args.add("-b");
            args.add(file.getAbsolutePath() + ":/opt/workbench/" + name);
        }
        return args;
    }

    private static void require(File root, String name) throws IOException {
        File f = new File(root, name);
        if (!f.isFile() || f.length() == 0) throw new IOException("缺少手机资源：" + name);
    }

    private static void dependencies(File root, String source, Pattern pattern) throws IOException {
        Matcher m = pattern.matcher(text(new File(root, source)));
        while (m.find()) require(root, m.group(1));
    }

    static void validate(File dir) throws IOException {
        require(dir, "server.js");
        require(dir, "start.sh");
        require(dir, "phone-mcp.js");
        require(dir, "phone-mcp.json");
        require(dir, "tsproxy");
        File ui = new File(dir, "public");
        require(ui, "m.html");
        require(ui, "m.js");
        require(ui, "m.css");
        // 旧完整包还没有引用定位和计划任务脚本，按这一版自身实际引用校验。
        dependencies(dir, "server.js", MODULE);
        dependencies(ui, "m.html", SCRIPT);
        dependencies(ui, "m.js", IMPORT);
        // KaTeX 是按需加载的，页面标签无法覆盖这些依赖。允许回退到还没有公式模块的旧版。
        if (new File(ui, "reply-markup.js").exists()) {
            require(ui, "reply-markup.js");
            require(ui, "katex.min.js");
            require(ui, "katex.min.css");
            require(ui, "katex-LICENSE.txt");
        }
    }

    static synchronized void install(File slots, File old, Prepare prepare) throws IOException {
        Files.createDirectories(slots.toPath());
        String name = old.equals(new File(slots, "a")) ? "b" : "a";
        File next = new File(slots, name);
        File stage = new File(slots, "incoming");
        // 上次进程若在复制过程中退出，current 仍指向旧目录。
        clear(stage);
        Files.createDirectory(stage.toPath());
        try {
            prepare.write(stage);
            validate(stage);
            clear(next);
            Files.move(stage.toPath(), next.toPath(), StandardCopyOption.ATOMIC_MOVE);
            Files.createFile(new File(next, "ready").toPath());
            select(slots, name);
        } catch (IOException failed) {
            try { clear(stage); } catch (IOException cleanup) { failed.addSuppressed(cleanup); }
            throw failed;
        }
    }

    private static void select(File slots, String slot) throws IOException {
        File tmp = new File(slots, "current.tmp");
        try {
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(slot.getBytes(StandardCharsets.UTF_8));
                out.getFD().sync();
            }
            Files.move(tmp.toPath(), new File(slots, "current").toPath(),
                StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally { tmp.delete(); }
    }

    private static void clear(File dir) throws IOException {
        if (dir.isDirectory() && !Files.isSymbolicLink(dir.toPath())) {
            File[] entries = dir.listFiles();
            if (entries == null) throw new IOException("无法读取手机资源目录");
            for (File entry : entries) clear(entry);
        }
        Files.deleteIfExists(dir.toPath());
    }
}
