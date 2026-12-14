package com.missyao.claudeworkbench;

import java.io.File;
import java.io.IOException;
import java.nio.file.DirectoryNotEmptyException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.StandardCopyOption;

/** 调用方负责互斥。重装时只移动同一私有目录下的文件，不复制整份历史或跟随软链接。 */
final class PhoneMaintenance {
    private PhoneMaintenance() { }

    private static final String[] HISTORY = {".claude", ".claude.json"};

    static boolean pending(File base) {
        return new File(base, "reset-backup").isDirectory();
    }

    static void prepareReinstall(File base) throws IOException {
        File home = new File(base, "alpine/root");
        File backup = new File(base, "reset-backup");
        if (home.isDirectory()) {
            // 兼容上次中断的重装和旧版留下的复制备份。先合并，不能清空唯一的备份。
            restoreHistory(base);
            Files.createDirectories(backup.toPath());
            for (String name : HISTORY) {
                File src = new File(home, name);
                if (!Files.notExists(src.toPath(), LinkOption.NOFOLLOW_LINKS))
                    Files.move(src.toPath(), new File(backup, name).toPath(), StandardCopyOption.ATOMIC_MOVE);
            }
        }
        // phone/data 里的对话索引、引用、轮次日志和附件与工作区原地保留。
        File phone = new File(base, "phone");
        for (String marker : new String[]{"asset-version", "legacy-cli", "cli-version"})
            Files.deleteIfExists(new File(phone, marker).toPath());
    }

    static void restoreHistory(File base) throws IOException {
        if (!pending(base)) return;
        File home = new File(base, "alpine/root");
        File backup = new File(base, "reset-backup");
        Files.createDirectories(home.toPath());
        for (String name : HISTORY) merge(new File(backup, name), new File(home, name));
        try {
            Files.delete(backup.toPath());
        } catch (DirectoryNotEmptyException conflict) {
            // 仅旧版部分恢复后才可能两边都有同名文件。保留正在使用的版本，旧副本单独留存。
            File archive = new File(base, "reset-backup-" + System.currentTimeMillis());
            Files.move(backup.toPath(), archive.toPath(), StandardCopyOption.ATOMIC_MOVE);
        }
    }

    private static void merge(File src, File dst) throws IOException {
        if (Files.notExists(src.toPath(), LinkOption.NOFOLLOW_LINKS)) return;
        if (Files.notExists(dst.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            Files.move(src.toPath(), dst.toPath(), StandardCopyOption.ATOMIC_MOVE);
        } else if (Files.isDirectory(src.toPath(), LinkOption.NOFOLLOW_LINKS)
                && Files.isDirectory(dst.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            File[] entries = src.listFiles();
            if (entries == null) throw new IOException("无法读取手机端对话备份");
            for (File file : entries) merge(file, new File(dst, file.getName()));
            try { Files.delete(src.toPath()); }
            catch (DirectoryNotEmptyException conflict) { /* 保留旧副本。 */ }
        }
    }

    interface VerifyCli {
        String run() throws Exception;
    }

    /** 候选与正式文件位于同一文件系统。验证或原子替换失败时原 CLI 始终可用。 */
    static String publishCli(File download, File bin, VerifyCli verify) throws Exception {
        File candidate = new File(bin.getParentFile(), "claude.update-new");
        try {
            Files.createDirectories(bin.getParentFile().toPath());
            Files.move(download.toPath(), candidate.toPath(), StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING);
            if (!candidate.setExecutable(true, false)) throw new IOException("无法设置 Claude Code 执行权限");
            String output = verify.run();
            Files.move(candidate.toPath(), bin.toPath(), StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING);
            return output;
        } finally {
            download.delete();
            candidate.delete();
        }
    }
}
