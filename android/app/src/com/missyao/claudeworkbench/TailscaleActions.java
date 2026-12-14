package com.missyao.claudeworkbench;

import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** 设置页的启停共用后台队列，Activity 重建也保持先后顺序。 */
final class TailscaleActions {
    interface Action { void run() throws Exception; }

    private final Executor worker = Executors.newSingleThreadExecutor(job -> {
        Thread t = new Thread(job, "tsnet-settings");
        t.setDaemon(true);
        return t;
    });
    private volatile long revision;
    private volatile long lastStop;

    long lastStop() { return lastStop; }

    // 提交和回调都在主线程。旧的失败回调不能再关闭用户刚启用的代理。
    void submit(boolean start, Action action, Executor ui, Consumer<Exception> finished) {
        long request = ++revision;
        if (!start) lastStop = request;
        worker.execute(() -> {
            // 必须执行已排队的停止，确保再次启用之前已清理旧进程。
            if (start && request != revision) return;
            Exception failure = null;
            try { action.run(); }
            catch (Exception e) { failure = e; }
            final Exception result = failure;
            ui.execute(() -> {
                if (request == revision) finished.accept(result);
            });
        });
    }
}
