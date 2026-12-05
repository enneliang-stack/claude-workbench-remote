package com.missyao.claudeworkbench;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.Locale;

final class ApkUpdateDownload {
    interface Progress { void update(int percent); }

    private volatile boolean canceled;
    private volatile HttpURLConnection connection;

    boolean isCanceled() { return canceled; }

    void cancel() {
        if (canceled) return;
        canceled = true;
        HttpURLConnection active = connection;
        // Android 的断连可能等待 socket。按钮和 Activity 销毁都在 UI 线程触发。
        if (active != null) new Thread(() -> {
            try { active.disconnect(); } catch (RuntimeException ignored) {
                // 正在收尾的连接可能已经关闭，下载线程仍会检查取消标记。
            }
        }, "cancel-apk-download").start();
    }

    private void checkCanceled() throws IOException {
        if (canceled) throw new IOException("已取消");
    }

    File fetch(String address, File dir, String sha, Progress progress) throws Exception {
        checkCanceled();
        HttpURLConnection con = (HttpURLConnection) new URL(address).openConnection();
        File part = null;
        connection = con;
        try {
            checkCanceled();
            con.setConnectTimeout(15000);
            con.setReadTimeout(60000);
            con.setInstanceFollowRedirects(true);
            con.setRequestProperty("User-Agent", "ClaudeWorkbench/2.4 (Android)");
            con.setRequestProperty("Accept", "application/octet-stream");
            int code = con.getResponseCode();
            if (code != 200) throw new IOException("HTTP " + code);
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long total = con.getContentLengthLong();
            long got = 0;
            int lastPct = -1;
            part = File.createTempFile(".update-", ".part", dir);
            try (InputStream in = con.getInputStream(); FileOutputStream out = new FileOutputStream(part)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) {
                    checkCanceled();
                    out.write(buf, 0, n);
                    digest.update(buf, 0, n);
                    got += n;
                    if (total > 0) {
                        int pct = (int) Math.min(99, got * 100 / total);
                        if (pct != lastPct) { lastPct = pct; progress.update(pct); }
                    }
                }
            }
            checkCanceled();
            if (total >= 0 && got != total) throw new IOException("下载内容不完整");
            if (sha != null && !sha.isEmpty()) {
                StringBuilder hex = new StringBuilder(64);
                for (byte b : digest.digest()) hex.append(String.format(Locale.ROOT, "%02x", b));
                if (!sha.equalsIgnoreCase(hex.toString())) throw new IOException("SHA-256 校验失败");
            }
            File ready = part;
            part = null;
            return ready;
        } finally {
            connection = null;
            if (part != null) part.delete();
            con.disconnect();
        }
    }

    // 在 UI 线程与取消按钮按先后顺序提交；只发布完整且校验通过的文件。
    void publish(File ready, File target) throws IOException {
        checkCanceled();
        try {
            Files.move(ready.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING);
        } catch (AtomicMoveNotSupportedException e) {
            Files.move(ready.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }
}
