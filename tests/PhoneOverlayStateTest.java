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
        expect(true, "b", "2 个任务运行中", null);
        TaskStatus.endAction(b2);
        expect(true, "b", "2 个任务运行中", null);
        TaskStatus.endAction(b1);
        expect(true, "", "", null); // the end of B cannot expose a control for the visible A
        TaskStatus.setViewed("");
        expect(true, "a", "2 个任务运行中", null);
        TaskStatus.endAction(a);
        expect(true, "", "", null); // no timer/grace after the tool ends

        TaskStatus.Action anonymous = TaskStatus.beginAction("", "读取屏幕");
        expect(true, "", "", null); // an un-attributed request never controls the first runner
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
        TaskStatus.engineStopped();
        expect(false, "", "", null);
        System.out.println("Passed overlay visibility, exact tool lifetime, independent completions, and stale delivery.");
    }
}
