package com.missyao.claudeworkbench;

import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

/** JVM tests: compile together with PhoneControlPolicy.java, no Android device required. */
public final class PhoneControlPolicyTest {
    private static void check(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }

    private static void cancelled(PhoneControlPolicy.Request r) {
        try {
            r.check();
            throw new AssertionError("stale request still active");
        } catch (IllegalStateException expected) {
        }
    }

    private static void checkActions() throws Exception {
        PhoneControlPolicy.Requests queue = new PhoneControlPolicy.Requests();
        PhoneControlPolicy.Request old = queue.begin("a");
        queue.pause(true);
        PhoneControlPolicy.Request duringPause = queue.begin("b");
        queue.pause(false);
        cancelled(old);
        cancelled(duringPause);
        queue.end(old);
        queue.end(duringPause);
        PhoneControlPolicy.Request first = queue.begin("a"), second = queue.begin("b");
        queue.cancel("a");
        cancelled(first);
        second.check();
        queue.cancel(null);
        cancelled(second);
        queue.end(first);
        queue.end(second);
        AtomicInteger calls = new AtomicInteger();
        FutureTask<Integer> queued = new FutureTask<>(calls::incrementAndGet);
        try {
            PhoneControlPolicy.await(queued, 0, TimeUnit.MILLISECONDS);
            throw new AssertionError("expected timeout");
        } catch (TimeoutException expected) {
            queued.run();
            check(queued.isCancelled() && calls.get() == 0, "queued click ran after timeout");
        }
        FutureTask<Integer> normal = new FutureTask<>(calls::incrementAndGet);
        normal.run();
        check(PhoneControlPolicy.await(normal, 0, TimeUnit.MILLISECONDS) == 1, "normal click");
    }

    private static void checkMatches() {
        check(PhoneControlPolicy.rank("保存", true, "保存", "保存", "操作") == 2, "duplicate labels");
        check(PhoneControlPolicy.rank("保存", true, "保存到", "", "") == 0, "strict match");
        check(PhoneControlPolicy.rank("保存", false, "保存到", "", "") == 1, "substring");
        check(PhoneControlPolicy.rank("搜索", true, "", "", "搜索") == 2, "hint");
        PhoneControlPolicy.Matches<String> matches = new PhoneControlPolicy.Matches<>();
        matches.add("first", 1, false);
        matches.add("second", 1, false);
        check(matches.ambiguous, "ambiguous substrings");
        matches.add("exact", 2, false);
        matches.add(new String("exact"), 2, true);
        matches.add("other", 1, false);
        check(!matches.ambiguous && matches.sensitive && "exact".equals(matches.target),
            "same parent deduplicated and sensitive child retained");
        matches.add("different", 2, false);
        check(matches.ambiguous, "two distinct exact matches");
    }

    private static void checkRiskAndFocus() {
        for (int score : new int[]{0, 1}) {
            for (boolean riskyFirst : new boolean[]{true, false}) {
                PhoneControlPolicy.Matches<String> m = new PhoneControlPolicy.Matches<>();
                if (riskyFirst) m.add("a", score, true);
                m.add("b", 1, false);
                m.add(new String("a"), 2, false);
                if (!riskyFirst) m.add("a", score, true);
                check(m.sensitive && !m.ambiguous && "a".equals(m.target), "same parent's risk lost");
            }
        }
        PhoneControlPolicy.Matches<String> safe = new PhoneControlPolicy.Matches<>();
        safe.add("unrelated", 1, true);
        safe.add("selected", 2, false);
        safe.add("another", 1, true);
        check(!safe.sensitive && !safe.ambiguous, "unrelated match blocked a safe target");
        PhoneControlPolicy.Matches<String> fields = new PhoneControlPolicy.Matches<>();
        fields.addEditable("a", false);
        fields.addEditable(new String("a"), false);
        check(!fields.ambiguous && "a".equals(fields.target), "single field");
        fields.addEditable("b", false);
        check(fields.ambiguous, "multiple fields without focus");
        fields.addEditable("b", true);
        fields.addEditable("c", false);
        check(!fields.ambiguous && "b".equals(fields.target), "focused field should win");
        fields.addEditable("a", true);
        check(fields.ambiguous, "conflicting focus");
    }

    private static void checkScreen() {
        PhoneControlPolicy.Scan scan = new PhoneControlPolicy.Scan();
        scan.inspect("普通控件", true);
        check(!scan.visit(true) && scan.truncated && !scan.incomplete, "no unnecessary extra scan");
        scan = new PhoneControlPolicy.Scan();
        scan.inspect("输入 123456 以继续", true);
        check(scan.visit(true), "screen marker may follow the result limit");
        scan.inspect("验证码", false);
        check(!scan.visit(true) && scan.truncated && !scan.incomplete, "stop at marker");
        check(!scan.redact("输入 123456 以继续").contains("123456"), "embedded OTP exposed");
        scan = new PhoneControlPolicy.Scan();
        scan.inspect("OTP", true);
        check(!scan.redact("4567").contains("4567"), "English OTP");
        scan = new PhoneControlPolicy.Scan();
        scan.inspect("2026年", true);
        check("2026年".equals(scan.redact("2026年")), "safe complete screen changed");
        for (int i = 0; i < PhoneControlPolicy.Scan.EXTRA_LIMIT; i++) {
            check(scan.visit(true), "early tail limit");
        }
        check(!scan.visit(true) && scan.incomplete, "tail scan not bounded");
        check(!scan.redact("123456").contains("123456"), "incomplete scan must mask candidate");
        for (String value : new String[]{"2026年", "2026-12-22", "价格 1288 元", "型号 ABC123456"}) {
            check(value.equals(scan.redact(value)), "ordinary field changed on partial screen: " + value);
        }
        scan.inspect("验证码", false);
        check(!scan.redact("输入 123456 以继续").contains("123456"), "known OTP screen takes priority");
    }

    public static void main(String[] args) throws Exception {
        checkActions();
        checkMatches();
        checkRiskAndFocus();
        checkScreen();
        System.out.println("Passed phone control cancellation, timeout, matching and bounded redaction checks.");
    }
}
