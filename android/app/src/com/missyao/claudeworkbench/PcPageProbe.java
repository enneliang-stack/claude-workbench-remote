package com.missyao.claudeworkbench;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.ToLongFunction;
import java.util.function.Supplier;
import java.util.concurrent.atomic.AtomicReference;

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

    // 直连探测结束（包括全失败），或已预热的代理先验证成功时返回。
    // 快速代理探测只读，不启动/停止代理。失败后的完整重试仍归调用方负责。
    static String withWarmProxy(Supplier<String> direct, Supplier<String> warm) {
        AtomicReference<String> winner = new AtomicReference<>();
        CountDownLatch ready = new CountDownLatch(1);
        Thread probe = new Thread(() -> {
            try {
                String url = warm.get();
                if (url != null && winner.compareAndSet(null, url)) ready.countDown();
            } catch (RuntimeException ignored) { /* 走原有回退 */ }
        }, "pc-proxy-check");
        Thread configured = new Thread(() -> {
            try {
                winner.compareAndSet(null, direct.get());
            } finally { ready.countDown(); }
        }, "pc-direct-check");
        probe.setDaemon(true);
        configured.setDaemon(true);
        configured.start();
        probe.start();
        try { ready.await(); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        finally {
            probe.interrupt();
            configured.interrupt();
        }
        return winner.get();
    }

    static String fastest(List<String> urls, ToLongFunction<String> probe) {
        if (urls.isEmpty()) return null;
        if (urls.size() == 1) {
            String url = urls.get(0);
            return probe.applyAsLong(url) >= 0 ? url : null;
        }
        class Result {
            String url;
            long ms = Long.MAX_VALUE;
        }
        Result best = new Result();
        CountDownLatch firstOrDone = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(urls.size());
        for (String url : urls) {
            Thread thread = new Thread(() -> {
                long ms = -1;
                try {
                    ms = probe.applyAsLong(url);
                    synchronized (best) {
                        if (ms >= 0 && ms < best.ms) {
                            best.ms = ms;
                            best.url = url;
                        }
                    }
                } finally {
                    done.countDown();
                    if (ms >= 0 || done.getCount() == 0) firstOrDone.countDown();
                }
            }, "pc-probe");
            thread.setDaemon(true);
            thread.start();
        }
        try {
            // 首个成功后最多留 180ms 比较其他地址的 TTFB。全部完成（包括全失败）就立即返回。
            if (firstOrDone.await(4, TimeUnit.SECONDS)) done.await(180, TimeUnit.MILLISECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
        synchronized (best) {
            return best.url;
        }
    }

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
