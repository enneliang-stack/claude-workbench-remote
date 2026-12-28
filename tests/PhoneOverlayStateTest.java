package com.missyao.claudeworkbench;

import org.json.JSONArray;
import org.json.JSONObject;

// JVM regression fixture for the reducer shared by the Android WebView and both native pollers.
public final class PhoneOverlayStateTest {
    private static JSONObject snapshot(long revision, String... ids) throws Exception {
        JSONArray running = new JSONArray();
        for (String id : ids) running.put(id);
        return new JSONObject().put("ok", true).put("epoch", 100).put("revision", revision)
                .put("count", ids.length).put("runningIds", running).put("ends", new JSONArray());
    }

    private static void end(JSONObject snapshot, int rev, String id, String outcome) throws Exception {
        snapshot.getJSONArray("ends").put(new JSONObject().put("revision", rev).put("id", id).put("outcome", outcome));
    }

    private static JSONObject dynamic(long revision, String[] ids, String turn, int seq, String status,
                                      String... used) throws Exception {
        JSONObject s = snapshot(revision, ids);
        s.put("epoch", 200);
        s.put("statusTurn", turn);
        s.put("statusSeq", seq);
        s.put("status", status);
        JSONArray arr = new JSONArray();
        for (String id : used) arr.put(id);
        s.put("phoneUsedIds", arr);
        return s;
    }

    private static TaskStatus.Overlay expect(boolean foreground, String left, String right, String completion) {
        TaskStatus.Overlay result = TaskStatus.overlay(foreground);
        if (!left.equals(result.controlId) || !right.equals(result.text)
                || (completion == null ? result.completion != null
                    : (result.completion == null || !completion.equals(result.completion.id)))) {
            throw new AssertionError("unexpected visible controls: " + result.controlId + " / " + result.text
                    + " / " + (result.completion == null ? null : result.completion.id));
        }
        return result;
    }

    public static void main(String[] args) throws Exception {
        final long generation = TaskStatus.pollingGeneration();
        TaskStatus.onLocalSnapshot(generation, snapshot(0));
        TaskStatus.onLocalSnapshot(generation, snapshot(2, "a", "b"));
        expect(true, "", "", null); // home, conversation list and PC mode
        expect(false, "", "2 个任务运行中", null);
        TaskStatus.setViewed("a");
        TaskStatus.Action a = TaskStatus.beginAction("a", "读取屏幕");
        expect(true, "", "", null);
        TaskStatus.Action b1 = TaskStatus.beginAction("b", "点击");
        TaskStatus.Action b2 = TaskStatus.beginAction("b", "滑动");
        expect(true, "", "", null); // App 内不显示任何任务浮窗
        expect(false, "b", "2 个任务运行中", null);
        TaskStatus.endAction(b2);
        expect(false, "b", "2 个任务运行中", null);
        TaskStatus.endAction(b1);
        expect(false, "", "2 个任务运行中", null); // 旧快照没有 phoneUsedIds：工具结束即收起小窗
        TaskStatus.setViewed("");
        expect(false, "a", "2 个任务运行中", null);
        TaskStatus.endAction(a);
        expect(false, "", "2 个任务运行中", null); // no timer/grace after the tool ends

        TaskStatus.Action anonymous = TaskStatus.beginAction("", "读取屏幕");
        expect(false, "", "2 个任务运行中", null); // an un-attributed request never controls the first runner
        TaskStatus.endAction(anonymous);
        JSONObject oneDone = snapshot(3, "b");
        end(oneDone, 3, "a", "completed");
        TaskStatus.onLocalSnapshot(generation, oneDone);
        TaskStatus.onPageState(new JSONObject().put("running", false).put("snapshot", oneDone));
        expect(true, "", "", null);
        TaskStatus.End first = expect(false, "", "任务运行中 · 1 个任务已完成", "a").completion;
        b1 = TaskStatus.beginAction("b", "点击");
        expect(false, "b", "任务运行中 · 1 个任务已完成", null); // the running tool remains touch-through
        TaskStatus.endAction(b1);
        JSONObject bothDone = snapshot(4);
        end(bothDone, 3, "a", "completed");
        end(bothDone, 4, "b", "failed");
        TaskStatus.onLocalSnapshot(generation, bothDone);
        expect(false, "", "1 个任务已完成 · 1 个任务出错", "a");
        TaskStatus.acknowledge(first);
        expect(false, "", "任务出错", "b");
        TaskStatus.onLocalSnapshot(generation, oneDone); // out-of-order poll
        TaskStatus.setViewed("a");
        expect(true, "", "", null);
        expect(false, "", "任务出错", "b");
        TaskStatus.setViewed("b");
        expect(false, "", "", null);

        JSONObject third = snapshot(5, "c");
        TaskStatus.onLocalSnapshot(generation, third);
        TaskStatus.setViewed("c");
        TaskStatus.Action c = TaskStatus.beginAction("c", "读取屏幕");
        JSONObject stopped = snapshot(6);
        end(stopped, 6, "c", "stopped");
        TaskStatus.onLocalSnapshot(generation, stopped);
        TaskStatus.setViewed("");
        expect(false, "", "", null); // seen completion and lingering tool cannot reappear
        TaskStatus.endAction(c);

        // A reply from an older completion panel must leave later rounds of that chat unread.
        JSONObject oldResult = snapshot(7);
        end(oldResult, 7, "repeat", "completed");
        TaskStatus.onLocalSnapshot(generation, oldResult);
        TaskStatus.End oldPanel = expect(false, "", "任务已完成", "repeat").completion;
        JSONObject retryResult = snapshot(9);
        end(retryResult, 9, "repeat", "failed");
        TaskStatus.onLocalSnapshot(generation, retryResult);
        TaskStatus.End retryPanel = expect(false, "", "任务出错", "repeat").completion;
        JSONObject newestResult = snapshot(11);
        end(newestResult, 11, "repeat", "stopped");
        TaskStatus.onLocalSnapshot(generation, newestResult);
        TaskStatus.acknowledge(oldPanel);
        TaskStatus.acknowledge(oldPanel);
        if (!"1 个任务出错 · 1 个任务已停止".equals(TaskStatus.notificationText())) {
            throw new AssertionError("acknowledging the first round must preserve both newer results");
        }
        TaskStatus.acknowledge(retryPanel);
        TaskStatus.acknowledge(oldPanel);
        if (!"1 个任务已停止".equals(TaskStatus.notificationText())) {
            throw new AssertionError("out-of-order acknowledgements cannot clear or revive results");
        }
        TaskStatus.End newest = expect(false, "", "任务已停止", "repeat").completion;
        TaskStatus.acknowledge(newest);
        expect(false, "", "", null);
        JSONObject reopened = snapshot(13);
        end(reopened, 13, "repeat", "completed");
        TaskStatus.onLocalSnapshot(generation, reopened);
        TaskStatus.acknowledge(newest); // an old group cannot acknowledge a new group for the same id
        TaskStatus.acknowledge(expect(false, "", "任务已完成", "repeat").completion);
        expect(false, "", "", null);

        TaskStatus.onLocalSnapshot(generation, snapshot(14, "old"));
        TaskStatus.engineStopped();
        JSONObject late = snapshot(15, "old", "another");
        JSONObject latePage = new JSONObject().put("running", true).put("snapshot", late);
        TaskStatus.onLocalSnapshot(generation, late);
        TaskStatus.onPageState(latePage);
        if (TaskStatus.pollingGeneration() != 0) throw new AssertionError("polling still enabled after stop");
        expect(false, "", "", null);
        TaskStatus.engineStarted();
        final long restarted = TaskStatus.pollingGeneration();
        if (restarted == 0 || restarted == generation) throw new AssertionError("expected a fresh polling generation");
        TaskStatus.onLocalSnapshot(generation, late);
        TaskStatus.onPageState(latePage);
        expect(false, "", "", null);
        TaskStatus.onLocalSnapshot(restarted, snapshot(0, "new").put("epoch", 200));
        TaskStatus.onPageState(latePage);
        TaskStatus.onLocalSnapshot(generation, late);
        if (!TaskStatus.isRunning("new") || TaskStatus.isRunning("old")) throw new AssertionError("wrong engine state");
        expect(false, "", "任务进行中", null);

        // 运行状态文字：同一版本轮询也能刷新；本轮用过手机操作后整轮保留小窗
        TaskStatus.onLocalSnapshot(restarted, dynamic(21, new String[]{"x"}, "t1", 1, "正在思考"));
        expect(false, "", "正在思考", null);
        expect(true, "", "", null);
        TaskStatus.onLocalSnapshot(restarted, dynamic(21, new String[]{"x"}, "t1", 5, "操作手机中", "x"));
        expect(false, "x", "操作手机中", null);
        expect(true, "", "", null);
        TaskStatus.onLocalSnapshot(restarted, dynamic(21, new String[]{"x"}, "t1", 9, "正在思考", "x"));
        expect(false, "x", "正在思考", null); // 手机操作结束、模型继续思考时小窗仍在
        TaskStatus.onLocalSnapshot(restarted, dynamic(21, new String[]{"x"}, "t1", 7, "运行命令"));
        expect(false, "x", "正在思考", null); // 同一轮里旧序号的迟到轮询不能覆盖新状态
        TaskStatus.Action xAct = TaskStatus.beginAction("x", "点击");
        expect(false, "x", "操作手机中", null); // 手机控制请求执行中立即显示操作手机中
        TaskStatus.endAction(xAct);
        expect(false, "x", "正在思考", null);
        TaskStatus.onLocalSnapshot(restarted, dynamic(21, new String[]{"x"}, "t1", 12, "运行命令", "x"));
        expect(false, "x", "运行命令", null);
        TaskStatus.onLocalSnapshot(restarted, dynamic(22, new String[]{"x"}, "t2", 1, "正在思考"));
        expect(false, "", "正在思考", null); // 新一轮还没用过手机：小窗收起
        TaskStatus.onLocalSnapshot(restarted, dynamic(23, new String[]{}, "", 0, "", new String[0]));
        expect(false, "", "", null);

        TaskStatus.engineStopped();
        expect(false, "", "", null);
        System.out.println("Passed overlay visibility, status text, phone-use retention, independent completions, and stale delivery.");
    }
}
