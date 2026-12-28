package com.missyao.claudeworkbench;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Set;

/** 手机本机网页与两个后台轮询共用任务状态，按服务进程与事件序号去重。 */
public final class TaskStatus {
    private static int localRunning;
    private static boolean legacyPageRunning;
    private static String legacyPageId = "";
    private static long epoch, revision = -1;
    private static boolean awaitBaselineLiveEnd;
    private static long engineGeneration = 1;
    private static boolean engineStopped;
    private static final Set<String> runningIds = new LinkedHashSet<>();
    private static final LinkedHashMap<String, PendingEnds> pending = new LinkedHashMap<>();
    private static String viewedId = "";
    private static String currentStatus = "";
    private static String currentStatusId = "";
    private static String currentStatusTurn = "";
    private static int statusSeq = -1;
    // 当前这一轮已经用过手机操作（由手机端快照上报），整轮保留插话/停止小窗
    private static final Set<String> phoneUsed = new LinkedHashSet<>();
    private static final List<Action> actions = new ArrayList<>();

    private static final class PendingEnds {
        End latest;
        int seenCompleted, seenFailed, seenStopped;
    }

    static final class End {
        final String id, outcome;
        final int completed, failed, stopped;
        private final PendingEnds group;

        End(String id, String outcome, PendingEnds group) {
            this.id = id;
            this.outcome = outcome;
            this.group = group;
            End previous = group.latest;
            completed = (previous == null ? 0 : previous.completed) + ("completed".equals(outcome) ? 1 : 0);
            failed = (previous == null ? 0 : previous.failed) + ("failed".equals(outcome) ? 1 : 0);
            stopped = (previous == null ? 0 : previous.stopped) + ("stopped".equals(outcome) ? 1 : 0);
        }
        String text() {
            if ("failed".equals(outcome)) return "任务出错";
            return "stopped".equals(outcome) ? "任务已停止" : "任务已完成";
        }
    }

    static final class Action {
        final String id, text;
        Action(String id, String text) { this.id = id; this.text = text; }
    }

    static final class Overlay {
        final String controlId, text;
        final End completion;
        Overlay(String controlId, String text, End completion) {
            this.controlId = controlId;
            this.text = text;
            this.completion = completion;
        }
    }

    private TaskStatus() {}

    public static synchronized void onPageState(JSONObject o) {
        if (engineStopped || o == null || o.optBoolean("remote")) return;
        JSONObject snapshot = o.optJSONObject("snapshot");
        if (snapshot != null) {
            applySnapshot(snapshot, !o.optBoolean("running"));
            return;
        }
        if (epoch != 0) return;
        String id = o.optString("id", "");
        if (o.optBoolean("running")) {
            legacyPageRunning = true;
            legacyPageId = id;
        } else if (!id.isEmpty() && legacyPageId.equals(id)) {
            legacyPageRunning = false;
            // 老服务只有明确的网页结束事件带有结果，计数降到零无法证明成功。
            String outcome = o.optString("outcome", "");
            if (!outcome.isEmpty()) {
                recordEnd(id, outcome);
                legacyPageId = "";
            }
        }
    }

    static synchronized long pollingGeneration() {
        return engineStopped ? 0 : engineGeneration;
    }

    static synchronized void onLocalSnapshot(long generation, JSONObject snapshot) {
        if (!engineStopped && generation == engineGeneration) applySnapshot(snapshot, false);
    }

    private static void applySnapshot(JSONObject snapshot, boolean liveEnd) {
        if (snapshot == null || !snapshot.optBoolean("ok")) return;
        long incomingEpoch = snapshot.optLong("epoch");
        long incomingRevision = snapshot.optLong("revision", -1);
        if (incomingEpoch == 0) {
            if (epoch == 0) {
                localRunning = Math.max(0, snapshot.optInt("count", snapshot.optBoolean("running") ? 1 : 0));
                readRunningIds(snapshot);
                if (localRunning == 0) legacyPageRunning = false;
            }
            return;
        }
        if (incomingRevision < 0 || incomingEpoch < epoch) return;
        long floor = revision;
        if (incomingEpoch != epoch) {
            // 首次轮询仅建立基线。若此序号的实时结束随后才送达，仍可接收一次。
            pending.clear();
            if (epoch != 0) clearActions();
            resetDynamic();
            epoch = incomingEpoch;
            awaitBaselineLiveEnd = !liveEnd;
            floor = liveEnd ? incomingRevision - 1 : incomingRevision;
        } else if (incomingRevision == revision && liveEnd && awaitBaselineLiveEnd) {
            floor = revision - 1;
            awaitBaselineLiveEnd = false;
        } else if (incomingRevision <= revision) {
            // 同一版本的重复轮询：不重复处理结束事件，但当前状态/手机操作标记要继续刷新
            if (incomingRevision == revision) updateDynamic(snapshot);
            return;
        } else {
            awaitBaselineLiveEnd = false;
        }
        legacyPageRunning = false;
        localRunning = Math.max(0, snapshot.optInt("count"));
        readRunningIds(snapshot);
        updateDynamic(snapshot);
        JSONArray ends = snapshot.optJSONArray("ends");
        for (int i = 0; ends != null && i < ends.length(); i++) {
            JSONObject end = ends.optJSONObject(i);
            if (end != null && end.optLong("revision") > floor && end.optLong("revision") <= incomingRevision) {
                recordEnd(end.optString("id"), end.optString("outcome"));
            }
        }
        revision = incomingRevision;
    }

    /** 更新轮询快照里的动态信息（不随 run_start/run_end 修订号变化） */
    private static void updateDynamic(JSONObject snapshot) {
        if (snapshot.has("statusTurn")) {
            String turn = snapshot.optString("statusTurn", "");
            int seq = snapshot.optInt("statusSeq", 0);
            // 同一轮里按事件序号单调更新；新一轮（turnId 变化）、线程结束或多任务时直接采用
            if (!turn.isEmpty() && turn.equals(currentStatusTurn) && seq < statusSeq) return;
            currentStatusTurn = turn;
            statusSeq = seq;
        }
        if (snapshot.has("status")) {
            currentStatus = snapshot.optString("status", "");
            currentStatusId = snapshot.optString("id", "");
        }
        if (snapshot.has("phoneUsedIds")) {
            JSONArray ids = snapshot.optJSONArray("phoneUsedIds");
            phoneUsed.clear();
            for (int i = 0; ids != null && i < ids.length(); i++) {
                String id = ids.optString(i, "");
                if (!id.isEmpty()) phoneUsed.add(id);
            }
        }
    }

    private static void readRunningIds(JSONObject snapshot) {
        runningIds.clear();
        JSONArray ids = snapshot.optJSONArray("runningIds");
        if (ids != null) {
            for (int i = 0; i < ids.length(); i++) {
                String id = ids.optString(i, "");
                if (!id.isEmpty()) runningIds.add(id);
            }
        } else if (localRunning > 0 && !snapshot.optString("id").isEmpty()) {
            runningIds.add(snapshot.optString("id"));
        }
    }

    private static void recordEnd(String id, String outcome) {
        if (!outcome.equals("failed") && !outcome.equals("stopped") && !outcome.equals("completed")) return;
        if (!id.isEmpty() && !runningIds.contains(id)) {
            actions.removeIf(a -> id.equals(a.id));
        }
        if (!id.isEmpty() && id.equals(viewedId)) return;
        PendingEnds group = pending.computeIfAbsent(id, key -> new PendingEnds());
        group.latest = new End(id, outcome, group);
    }

    static synchronized void setViewed(String id) {
        viewedId = id;
        if (!id.isEmpty()) pending.remove(id);
    }

    static synchronized void acknowledge(End end) {
        if (end == null || pending.get(end.id) != end.group) return;
        PendingEnds group = end.group;
        if (end == group.latest) { pending.remove(end.id); return; }
        // A reply or tap acknowledges just the results shown when the action started.
        group.seenCompleted = Math.max(group.seenCompleted, end.completed);
        group.seenFailed = Math.max(group.seenFailed, end.failed);
        group.seenStopped = Math.max(group.seenStopped, end.stopped);
    }

    public static synchronized boolean isRunning() {
        return localRunning > 0 || legacyPageRunning;
    }

    static synchronized boolean isRunning(String id) {
        return runningIds.contains(id) || (legacyPageRunning && legacyPageId.equals(id));
    }

    static synchronized Action beginAction(String id, String text) {
        Action action = new Action(id, text);
        actions.add(action);
        return action;
    }

    static synchronized void endAction(Action action) {
        actions.remove(action);
    }

    static synchronized String currentAction() {
        return actions.isEmpty() ? "" : actions.get(actions.size() - 1).text;
    }

    static synchronized void clearActions() {
        actions.clear();
    }

    static synchronized void engineStopped() {
        engineStopped = true;
        engineGeneration++;
        // A stopped server's last SSE can arrive even after the next engine starts.
        revision = Long.MAX_VALUE;
        awaitBaselineLiveEnd = false;
        localRunning = 0;
        legacyPageRunning = false;
        legacyPageId = "";
        runningIds.clear();
        clearActions();
        resetDynamic();
    }

    /** 清空轮询快照带来的动态状态（当前状态文字与本轮手机操作标记） */
    private static void resetDynamic() {
        phoneUsed.clear();
        currentStatus = "";
        currentStatusId = "";
        currentStatusTurn = "";
        statusSeq = -1;
    }

    static synchronized void engineStarted() {
        engineStopped = false;
    }

    public static synchronized String notificationText() {
        int running = Math.max(localRunning, legacyPageRunning ? 1 : 0);
        int completed = 0, failed = 0, stopped = 0;
        for (PendingEnds group : pending.values()) {
            completed += group.latest.completed - group.seenCompleted;
            failed += group.latest.failed - group.seenFailed;
            stopped += group.latest.stopped - group.seenStopped;
        }
        List<String> parts = new ArrayList<>();
        if (running > 0) parts.add(running == 1 ? "任务运行中" : running + " 个任务运行中");
        if (completed > 0) parts.add(completed + " 个任务已完成");
        if (failed > 0) parts.add(failed + " 个任务出错");
        if (stopped > 0) parts.add(stopped + " 个任务已停止");
        return parts.isEmpty() ? "空闲中" : String.join(" · ", parts);
    }

    /** 单任务运行中显示当前状态；操作手机请求正在执行时立即显示“操作手机中” */
    private static String runningStatus(String id) {
        for (int i = actions.size() - 1; i >= 0; --i) {
            String aid = actions.get(i).id;
            if (aid.isEmpty() || aid.equals(id) || (!currentStatusId.isEmpty() && aid.equals(currentStatusId))) {
                return "操作手机中";
            }
        }
        if (!currentStatus.isEmpty()) return currentStatus;
        return "任务进行中";
    }

    static synchronized Overlay overlay(boolean appVisible) {
        // 在 App 页面里不显示任何任务浮层（状态条、插话/停止小窗、完成提示）
        if (appVisible) return new Overlay("", "", null);
        String controlId = "";
        for (int i = actions.size() - 1; i >= 0; --i) {
            String id = actions.get(i).id;
            if (!id.isEmpty() && !id.equals(viewedId)) { controlId = id; break; }
        }
        // 本轮用过手机操作的会话：即使正在思考/执行命令，整轮都保留插话/停止小窗
        if (controlId.isEmpty()) {
            for (String id : phoneUsed) {
                if (!id.isEmpty() && !id.equals(viewedId) && isRunning(id)) { controlId = id; break; }
            }
        }
        // While a phone tool is operating, the right-hand status is touch-through.
        // Completed conversations remain individually available when the tool releases the screen.
        if (!controlId.isEmpty()) {
            String text = pending.isEmpty() && localRunning <= 1 ? runningStatus(controlId) : notificationText();
            return new Overlay(controlId, text, null);
        }
        if (!isRunning() && pending.isEmpty()) return new Overlay("", "", null);
        End next = pending.isEmpty() ? null : pending.values().iterator().next().latest;
        String text = notificationText();
        if (next == null && localRunning <= 1) text = runningStatus("");
        if (!isRunning() && pending.size() == 1) text = next.text();
        return new Overlay("", text, next);
    }
}
