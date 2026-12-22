package com.missyao.claudeworkbench;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

/** 不依赖 Android 的手机控制判定，可在 JVM 上独立回归。 */
final class PhoneControlPolicy {
    private PhoneControlPolicy() {}

    // 请求只在一次操作期间有效。用户插话后即使立即恢复，也不能执行先前排队的动作。
    static final class Request {
        final String id;
        volatile boolean cancelled;
        Request(String id) { this.id = id; }

        void check() {
            if (cancelled) throw new IllegalStateException("手机操作已暂停或停止，请重新确认当前界面");
        }
    }

    static final class Requests {
        private final List<Request> active = new ArrayList<>();
        private volatile boolean paused;

        boolean isPaused() { return paused; }

        synchronized Request begin(String id) {
            Request r = new Request(id);
            r.cancelled = paused;
            if (!paused) active.add(r);
            return r;
        }

        synchronized void end(Request r) { active.remove(r); }

        synchronized void pause(boolean value) {
            paused = value;
            if (value) cancel(null);
        }

        synchronized void cancel(String id) {
            for (Request r : active) {
                if (id == null || id.equals(r.id)) r.cancelled = true;
            }
        }
    }

    // cancel(false) 阻止还没开始的任务，不打断正在运行的 Android 主线程。
    static <T> T await(FutureTask<T> task, long timeout, TimeUnit unit)
            throws TimeoutException, InterruptedException, ExecutionException {
        try {
            return task.get(timeout, unit);
        } catch (TimeoutException | InterruptedException e) {
            task.cancel(false);
            throw e;
        }
    }

    private static final Pattern OTP = Pattern.compile("(?<!\\d)\\d{4,8}(?!\\d)");
    private static final Pattern OTP_MARK = Pattern.compile(
            "验证码|校验码|动态码|\\botp\\b|verification[ -]code|one[ -]time[ -](?:code|password)",
            Pattern.CASE_INSENSITIVE);

    static final class Scan {
        // 仅在返回内容含疑似验证码且未见标识时，额外检查有限个节点。
        static final int EXTRA_LIMIT = 64;
        int visited, extra;
        boolean truncated, incomplete, marker, digits;

        boolean visit(boolean full) {
            if (full) {
                truncated = true;
                if (marker || !digits) return false;
                if (extra >= EXTRA_LIMIT) { incomplete = true; return false; }
                extra++;
            }
            visited++;
            return true;
        }

        void inspect(String value, boolean included) {
            if (value.isEmpty()) return;
            if (!marker && OTP_MARK.matcher(value).find()) marker = true;
            if (included && !digits && OTP.matcher(value).find()) digits = true;
        }

        String redact(String value) {
            // 确认是验证码页时也遮盖句中数字。普通页面只因树不全而存疑时，
            // 只保护独立数字，保留日期、价格、型号等含上下文的正常信息。
            if (marker) return OTP.matcher(value).replaceAll("[验证码已隐藏]");
            if (incomplete && OTP.matcher(value.trim()).matches()) return "[验证码已隐藏]";
            return value;
        }
    }

    // 优先完全匹配任一字段，同时保留旧工具对组合文案的匹配。
    static int rank(String query, boolean exact, String text, String desc, String hint) {
        String combined = (text + " " + desc + " " + hint).trim();
        if (query.equals(text.trim()) || query.equals(desc.trim()) || query.equals(hint.trim())
                || query.equals(combined)) return 2;
        if (exact) return 0;
        if (query.equalsIgnoreCase(text.trim()) || query.equalsIgnoreCase(desc.trim())
                || query.equalsIgnoreCase(hint.trim())) return 2;
        return combined.toLowerCase(Locale.ROOT).contains(query.toLowerCase(Locale.ROOT)) ? 1 : 0;
    }

    static final class Matches<T> {
        T target;
        int rank;
        boolean ambiguous;
        boolean sensitive;

        // 同一父控件的多个文案可分别命中不同分数，仅按目标归并风险。
        private final HashSet<T> riskyTargets = new HashSet<>();

        void addEditable(T candidate, boolean focused) {
            add(candidate, focused ? 2 : 1, false);
        }

        void add(T candidate, int score, boolean risky) {
            if (risky) {
                riskyTargets.add(candidate);
                if (candidate.equals(target)) sensitive = true;
            }
            if (score <= 0 || score < rank) return;
            if (score > rank) {
                target = candidate;
                rank = score;
                ambiguous = false;
                sensitive = riskyTargets.contains(candidate);
            } else {
                if (!candidate.equals(target)) ambiguous = true;
                sensitive |= riskyTargets.contains(candidate);
            }
        }
    }
}
