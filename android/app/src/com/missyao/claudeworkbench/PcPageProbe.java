package com.missyao.claudeworkbench;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

final class PcPageProbe {
    private static final byte[][] MARKERS = {
        "id=\"listScreen\"".getBytes(StandardCharsets.UTF_8),
        "id=\"app\"".getBytes(StandardCharsets.UTF_8),
        "Claude 工作台".getBytes(StandardCharsets.UTF_8)
    };
    private static final ScheduledThreadPoolExecutor deadlines = new ScheduledThreadPoolExecutor(1, job -> {
        Thread t = new Thread(job, "pc-probe-timeout");
        t.setDaemon(true);
        return t;
    });
    static {
        deadlines.setRemoveOnCancelPolicy(true);
        deadlines.setKeepAliveTime(10, TimeUnit.SECONDS);
        deadlines.allowCoreThreadTimeOut(true);
    }

    private PcPageProbe() { }

    static long latency(String url, int connectMs, int readMs) {
        HttpURLConnection con = null;
        long started = System.nanoTime();
        try {
            con = (HttpURLConnection) new URL(url).openConnection();
            con.setConnectTimeout(connectMs);
            con.setReadTimeout(readMs);
            con.setInstanceFollowRedirects(true);
            con.setRequestProperty("User-Agent", "ClaudeWorkbench/2.1 (Android)");
            con.setRequestProperty("Accept-Encoding", "identity");
            int code = con.getResponseCode();
            if (code < 200 || code >= 400) return -1;
            try (InputStream in = con.getInputStream()) {
                return readPage(in, started, readMs, con::disconnect);
            }
        } catch (Exception e) {
            return -1;
        } finally {
            if (con != null) con.disconnect();
        }
    }

    static long readPage(InputStream in, long started, int readMs, Runnable abort) throws IOException {
        byte[] buf = new byte[8192];
        int size = 0;
        long first = -1;
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(readMs);
        ScheduledFuture<?> timeout = null;
        try {
            while (size < buf.length) {
                int n = in.read(buf, size, buf.length - size);
                long now = System.nanoTime();
                if (n <= 0 || now > deadline) return -1;
                if (first < 0) first = TimeUnit.NANOSECONDS.toMillis(now - started);
                // 搜索新数据及可能跨越边界的签名。登录页里的 token 不是工作台标记。
                for (byte[] marker : MARKERS) {
                    for (int i = Math.max(0, size - marker.length + 1); i + marker.length <= size + n; i++) {
                        int j = 0;
                        while (j < marker.length && buf[i + j] == marker[j]) j++;
                        if (j == marker.length) return first;
                    }
                }
                size += n;
                if (timeout == null && size < buf.length) {
                    // 分段慢传仍共用第一次正文读取的预算；不能让每个分段再等一个 readMs。
                    timeout = deadlines.schedule(abort, Math.max(0, deadline - now), TimeUnit.NANOSECONDS);
                }
            }
            return -1;
        } finally {
            if (timeout != null) timeout.cancel(false);
        }
    }
}
