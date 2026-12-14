package com.missyao.claudeworkbench;

import java.io.IOException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/** 纯 JVM 测试。模拟 TS_LOCK 和主线程队列，不启动代理。 */
public final class TailscaleActionsTest {
    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static Runnable next(LinkedBlockingQueue<Runnable> ui) throws Exception {
        Runnable task = ui.poll(3, TimeUnit.SECONDS);
        check(task != null, "missing UI callback");
        return task;
    }

    public static void main(String[] args) throws Exception {
        TailscaleActions actions = new TailscaleActions();
        LinkedBlockingQueue<Runnable> ui = new LinkedBlockingQueue<>();
        StringBuilder shown = new StringBuilder();
        Object engineLock = new Object();
        CountDownLatch entered = new CountDownLatch(1);
        Thread main = Thread.currentThread();
        synchronized (engineLock) {
            actions.submit(false, () -> {
                check(Thread.currentThread() != main, "stop ran on UI");
                entered.countDown();
                synchronized (engineLock) { /* 模拟等待启动释放锁 */ }
            }, ui::add, error -> {
                check(error == null, "unexpected stop failure");
                shown.append("stopped");
            });
            check(entered.await(3, TimeUnit.SECONDS), "stop worker not dispatched");
            check(ui.isEmpty(), "stop announced before engine lock released");
        }
        next(ui).run();
        check("stopped".contentEquals(shown), "missing stop confirmation");

        // 启动已经返回但消息还在主线程队列时点停止，不显示过时的成功。
        actions.submit(true, () -> {}, ui::add, error -> shown.append("stale-success"));
        Runnable oldSuccess = next(ui);
        actions.submit(false, () -> {}, ui::add, error -> shown.append("-off"));
        oldSuccess.run();
        next(ui).run();
        check("stopped-off".contentEquals(shown), "stale success after stop");

        // 模拟仍在等待网络的启动，按下停止后马上重新启用。
        CountDownLatch started = new CountDownLatch(1), resume = new CountDownLatch(1);
        StringBuilder order = new StringBuilder();
        long beforeStop = actions.lastStop();
        actions.submit(true, () -> {
            order.append('A');
            started.countDown();
            check(resume.await(3, TimeUnit.SECONDS), "UI blocked during start");
            check(actions.lastStop() != beforeStop, "stop request lost across re-enable");
            throw new IOException("old startup failed");
        }, ui::add, error -> shown.append("stale-failure"));
        check(started.await(3, TimeUnit.SECONDS), "missed start");
        actions.submit(false, () -> order.append('B'), ui::add, error -> shown.append("stale-stop"));
        actions.submit(true, () -> order.append('C'), ui::add, error -> {
            check(error == null, "failed to restart");
            shown.append("-on");
        });
        resume.countDown();
        for (int i = 0; i < 3; i++) next(ui).run();
        check("ABC".contentEquals(order), "incorrect engine order");
        check("stopped-off-on".contentEquals(shown), "obsolete result changed final state");

        IOException expected = new IOException("current failure");
        actions.submit(true, () -> { throw expected; }, ui::add, error -> {
            check(error == expected, "current failure not delivered");
            shown.append("-failed");
        });
        next(ui).run();
        check("stopped-off-on-failed".contentEquals(shown), "missing failure");
        System.out.println("Passed background stop, ordered restart, stale callbacks and failure checks.");
    }
}
