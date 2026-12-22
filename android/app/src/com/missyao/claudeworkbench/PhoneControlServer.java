package com.missyao.claudeworkbench;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.Path;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.regex.Pattern;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.Executor;

/**
 * 手机控制 HTTP 服务：只监听 127.0.0.1，随机 token。
 * proot 里的 phone-mcp.js 读取 data/phone-control.json 后调用这里。
 */
public final class PhoneControlServer {
    private static final String PREFS = "phone_control";
    private static final String PREF_ENABLED = "enabled";
    private static final int DEFAULT_UI_NODES = 240;
    private static final int MAX_UI_NODES = 600;
    private static final int MAX_TREE = 1800;
    private static final int MAX_BODY = 2 * 1024 * 1024;
    private static final Pattern SENSITIVE_DIGITS =
        Pattern.compile("(?<!\\d)(?:\\d[ -]?){12,18}\\d(?!\\d)");
    private static final Object LOCK = new Object();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Executor MAIN_EXEC = command -> {
        MAIN.post(command);
    };
    private static final AccessibilityService.GestureResultCallback AI_GESTURE_CALLBACK =
        new AccessibilityService.GestureResultCallback() {
            @Override
            public void onCompleted(GestureDescription gestureDescription) {
                FloatingControl.endAiGesture();
            }

            @Override
            public void onCancelled(GestureDescription gestureDescription) {
                FloatingControl.endAiGesture();
            }
        };

    private static AccessibilityService service;
    private static Context appContext;
    private static ServerSocket serverSocket;
    private static Thread acceptThread;
    private static String token = "";
    private static int port = 0;

    private static final PhoneControlPolicy.Requests REQUESTS = new PhoneControlPolicy.Requests();
    // 每个连接由独立工作线程处理，投递到主线程前捕获本次请求。
    private static final ThreadLocal<PhoneControlPolicy.Request> CURRENT = new ThreadLocal<>();
    private static volatile boolean refreshingRun;
    // App 手机页当前是否停在一个对话上（由 WebView 的 JS 桥接上报）。
    private static volatile String phoneChatConv = "";
    // App 的 Activity 是否在前台；后台时 WebView 的可见状态可能残留，不能据此清完成提示。
    private static volatile boolean appForeground = false;
    // App 当前是否停留在手机端 WebView（而不是主页/电脑端）。
    private static volatile boolean phoneModeVisible = false;
    private static List<AppEntry> cachedApps;
    private static long cachedAppsAt = 0;

    public interface ResultCallback {
        void onResult(boolean ok, String message);
    }

    private PhoneControlServer() {
    }

    public static boolean isEnabled(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(PREF_ENABLED, false);
    }

    public static void setEnabled(Context c, boolean enabled) {
        c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(PREF_ENABLED, enabled).apply();
        appContext = c.getApplicationContext();
        if (enabled) {
            clearPause();
            TaskStatus.clearActions();
            if (service != null) start(service);
            else writeConfig(c, false, 0, "");
        } else {
            stop();
        }
    }

    public static boolean isRunning() {
        synchronized (LOCK) {
            return serverSocket != null && !serverSocket.isClosed();
        }
    }

    public static boolean isAccessibilityConnected() {
        return service != null;
    }

    /** 是否已通过 ADB 一次性授予 WRITE_SECURE_SETTINGS（授予后可自动保持无障碍）。 */
    public static boolean canAutoEnableAccessibility(Context c) {
        return c != null && c.checkSelfPermission("android.permission.WRITE_SECURE_SETTINGS")
            == PackageManager.PERMISSION_GRANTED;
    }

    /**
     * 用 WRITE_SECURE_SETTINGS 把本应用的无障碍服务写回系统开关。
     * 普通安装拿不到这个权限；需要用户用一次 ADB 授权（见 pc\\授权无障碍自动保持.cmd）。
     */
    public static boolean ensureAccessibilityEnabled(Context c) {
        if (!canAutoEnableAccessibility(c)) return false;
        try {
            String flat = new ComponentName(c, PhoneAccessibilityService.class).flattenToString();
            android.content.ContentResolver cr = c.getContentResolver();
            String cur = Settings.Secure.getString(
                cr, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            boolean present = false;
            if (cur != null) {
                for (String s : cur.split(":")) {
                    if (flat.equalsIgnoreCase(s.trim())) {
                        present = true;
                        break;
                    }
                }
            }
            if (!present) {
                String next = (cur == null || cur.trim().isEmpty())
                    ? flat : cur + ":" + flat;
                Settings.Secure.putString(
                    cr, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, next);
            }
            if (Settings.Secure.getInt(
                    cr, Settings.Secure.ACCESSIBILITY_ENABLED, 0) != 1) {
                Settings.Secure.putInt(cr, Settings.Secure.ACCESSIBILITY_ENABLED, 1);
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    public static boolean isPaused() {
        return REQUESTS.isPaused();
    }

    static synchronized void setAppForeground(boolean visible) {
        appForeground = visible;
        updateViewedChat();
    }

    static synchronized void setPhoneModeVisible(boolean visible) {
        phoneModeVisible = visible;
        if (!visible) phoneChatConv = "";
        updateViewedChat();
    }

    static synchronized void onPhoneChatVisible(String id) {
        String next = id == null ? "" : id.trim();
        if (next.equals(phoneChatConv)) return;
        phoneChatConv = next;
        updateViewedChat();
    }

    static void onPhoneChatEntered(String id) { onPhoneChatVisible(id); }

    static void onPhoneChatHidden() { onPhoneChatVisible(""); }

    private static void updateViewedChat() {
        TaskStatus.setViewed(appForeground && phoneModeVisible ? phoneChatConv : "");
        FloatingControl.requestRefresh();
    }

    static synchronized TaskStatus.Overlay overlay() {
        return TaskStatus.overlay(appForeground);
    }

    public static void setPaused(boolean value) { REQUESTS.pause(value); }

    public static void clearPause() { setPaused(false); }

    /** 悬浮窗每秒查一次 Claude 是否还在跑，用来区分「进行中」和「已完成」。 */
    public static void refreshRunState() {
        final Context c = appContext;
        if (c == null || refreshingRun || !isRunning() || LocalEngine.currentPort() <= 0) return;
        final long generation = TaskStatus.pollingGeneration();
        if (generation == 0) return;
        refreshingRun = true;
        new Thread(() -> {
            try {
                JSONObject r = LocalEngine.phoneServerCall(c, "GET", "/api/phone/current", null, 1800);
                TaskStatus.onLocalSnapshot(generation, r);
                FloatingControl.requestRefresh();
            } catch (Exception ignored) {
                // 没有收到有效快照时保留上次状态。
            } finally {
                refreshingRun = false;
            }
        }, "phone-run-state").start();
    }

    static void stopConversation(String id) {
        final Context c = appContext;
        if (c == null || id == null || id.isEmpty()) return;
        REQUESTS.cancel(id);
        new Thread(() -> {
            try {
                LocalEngine.phoneServerCall(c, "POST", "/api/stop", new JSONObject().put("id", id), 3000);
            } catch (Exception e) {
                MAIN.post(() -> android.widget.Toast.makeText(c, "停止失败：" + e.getMessage(),
                    android.widget.Toast.LENGTH_SHORT).show());
            }
        }, "phone-stop").start();
    }

    /** 始终使用打开输入框时的会话，其他任务执行或完成不会改变目标。 */
    static void sendToConversation(String id, String text, boolean continueEnded, ResultCallback callback) {
        final Context c = appContext;
        final String msg = text == null ? "" : text.trim();
        if (c == null || id == null || id.isEmpty() || msg.isEmpty()) {
            callback.onResult(false, "缺少会话或消息内容");
            return;
        }
        new Thread(() -> {
            try {
                JSONObject body = new JSONObject().put("id", id).put("text", msg);
                boolean steer = !continueEnded || TaskStatus.isRunning(id);
                JSONObject result;
                try {
                    result = LocalEngine.phoneServerCall(c, "POST", steer ? "/api/steer" : "/api/chat", body, 120000);
                } catch (IOException e) {
                    String error = String.valueOf(e.getMessage());
                    // 仅在服务端明确拒收时切换发送方式；网络超时不能重发。
                    if (!continueEnded || !(steer ? error.contains("本轮刚刚结束") : error.contains("还在处理中"))) throw e;
                    steer = !steer;
                    result = LocalEngine.phoneServerCall(c, "POST", steer ? "/api/steer" : "/api/chat", body, 120000);
                }
                if (result != null && result.optBoolean("ok")) callback.onResult(true, steer ? "已插话" : "已发送");
                else callback.onResult(false, result == null ? "发送失败" : result.optString("error", "发送失败"));
            } catch (Exception e) {
                callback.onResult(false, "发送失败：" + e.getMessage());
            }
        }, "phone-message").start();
    }

    private static String actionTextFor(String path, JSONObject body) {
        switch (path) {
            case "/ui": return "读取屏幕";
            case "/tap": return "点击坐标";
            case "/tap_text": return "点击「" + body.optString("text", "") + "」";
            case "/type": return "输入文字";
            case "/swipe": return "滑动";
            case "/global": return "系统操作 " + body.optString("action", "");
            case "/open_app": return "打开「" + body.optString("name", "") + "」";
            case "/apps": return "读取 App 列表";
            case "/screenshot": return "截图";
            default: return "";
        }
    }

    public static void onAccessibilityConnected(AccessibilityService s) {
        service = s;
        appContext = s.getApplicationContext();
        if (isEnabled(appContext)) start(s);
        else writeConfig(appContext, false, 0, "");
    }

    public static void onAccessibilityDisconnected() {
        service = null;
        stop();
    }

    /** 首次使用时写一个 disabled 配置，让 MCP 桥能给出明确提示。 */
    public static void ensureConfigFile(Context c) {
        if (isRunning()) {
            writeConfig(c, true, port, token);
        } else if (!configFile(c).isFile()) {
            writeConfig(c, false, 0, "");
        }
    }

    public static void refreshConfig(Context c) {
        if (isRunning()) writeConfig(c, true, port, token);
        else if (!configFile(c).isFile()) writeConfig(c, false, 0, "");
    }

    private static void start(final AccessibilityService s) {
        appContext = s.getApplicationContext();
        new Thread(() -> startBlocking(s), "phone-control-start").start();
    }

    private static void startBlocking(AccessibilityService s) {
        synchronized (LOCK) {
            if (appContext == null || !isEnabled(appContext)) return;
            if (serverSocket != null && !serverSocket.isClosed()) return;
            try {
                ServerSocket ss = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
                ss.setReuseAddress(true);
                serverSocket = ss;
                port = ss.getLocalPort();
                token = randomToken();
                service = s;
                appContext = s.getApplicationContext();
                writeConfig(appContext, true, port, token);
                acceptThread = new Thread(() -> {
                    while (!ss.isClosed()) {
                        try {
                            Socket sock = ss.accept();
                            Thread t = new Thread(() -> handle(sock), "phone-ctrl");
                            t.setDaemon(true);
                            t.start();
                        } catch (IOException e) {
                            break;
                        }
                    }
                }, "phone-control-accept");
                acceptThread.setDaemon(true);
                acceptThread.start();
                LocalEngine.log(appContext, "[phone-control] 已启动 127.0.0.1:" + port);
            } catch (Exception e) {
                serverSocket = null;
                port = 0;
                token = "";
                LocalEngine.log(appContext, "[phone-control] 启动失败：" + e);
                if (appContext != null) writeConfig(appContext, false, 0, "");
            }
        }
    }

    private static void stop() {
        TaskStatus.clearActions();
        REQUESTS.cancel(null);
        clearPause();
        synchronized (LOCK) {
            try {
                if (serverSocket != null) serverSocket.close();
            } catch (Exception ignored) {
            }
            if (acceptThread != null) acceptThread.interrupt();
            serverSocket = null;
            acceptThread = null;
            port = 0;
            token = "";
            if (appContext != null) {
                writeConfig(appContext, false, 0, "");
                LocalEngine.log(appContext, "[phone-control] 已停止");
            }
        }
    }

    private static String randomToken() {
        byte[] b = new byte[24];
        new SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format("%02x", x));
        return sb.toString();
    }

    private static File configFile(Context c) {
        return new File(new File(LocalEngine.phoneDir(c), "data"), "phone-control.json");
    }

    private static void writeConfig(Context c, boolean enabled, int portValue, String tokenValue) {
        try {
            File f = configFile(c);
            File dir = f.getParentFile();
            if (dir != null) dir.mkdirs();
            JSONObject o = new JSONObject();
            o.put("enabled", enabled);
            o.put("port", portValue);
            o.put("token", tokenValue);
            o.put("updatedAt", System.currentTimeMillis());
            try (FileOutputStream out = new FileOutputStream(f)) {
                out.write(o.toString().getBytes(StandardCharsets.UTF_8));
            }
            try {
                f.setReadable(true, true);
                f.setWritable(true, true);
            } catch (Exception ignored) {
            }
        } catch (Exception ignored) {
        }
    }

    // ---------------------------------------------------------------- HTTP

    private static void handle(Socket socket) {
        Socket s = socket;
        TaskStatus.Action action = null;
        try {
            s.setSoTimeout(15000);
            InputStream in = new BufferedInputStream(s.getInputStream());
            ByteArrayOutputStream headBuf = new ByteArrayOutputStream();
            int b;
            // 只保留最近 3 个字节判断 \r\n\r\n，避免每读一字节就复制整个 header。
            int p1 = -1;
            int p2 = -1;
            int p3 = -1;
            while ((b = in.read()) >= 0) {
                headBuf.write(b);
                if (p3 == 13 && p2 == 10 && p1 == 13 && b == 10) break;
                p3 = p2;
                p2 = p1;
                p1 = b;
                if (headBuf.size() > 32768) break;
            }
            if (headBuf.size() == 0) return;
            String header = headBuf.toString("ISO-8859-1");
            String[] lines = header.split("\r\n");
            if (lines.length == 0) return;
            String[] first = lines[0].split(" ");
            if (first.length < 2) return;
            String method = first[0];
            String path = first[1];
            int q = path.indexOf('?');
            if (q >= 0) path = path.substring(0, q);

            int contentLength = 0;
            String auth = "";
            for (int i = 1; i < lines.length; i++) {
                int c = lines[i].indexOf(':');
                if (c < 0) continue;
                String k = lines[i].substring(0, c).trim().toLowerCase(Locale.US);
                String v = lines[i].substring(c + 1).trim();
                if (k.equals("content-length")) {
                    try {
                        contentLength = Integer.parseInt(v);
                    } catch (Exception ignored) {
                    }
                } else if (k.equals("authorization")) {
                    auth = v;
                }
            }
            if (contentLength > MAX_BODY) {
                respond(s.getOutputStream(), 413, error("请求体过大"));
                return;
            }
            byte[] bodyBytes = new byte[Math.max(0, contentLength)];
            int off = 0;
            while (off < bodyBytes.length) {
                int n = in.read(bodyBytes, off, bodyBytes.length - off);
                if (n < 0) break;
                off += n;
            }
            String bodyText = new String(bodyBytes, 0, off, StandardCharsets.UTF_8);
            if (!token.isEmpty() && !("Bearer " + token).equals(auth)) {
                respond(s.getOutputStream(), 401, error("未授权"));
                return;
            }
            if (token.isEmpty()) {
                respond(s.getOutputStream(), 503, error("手机控制未开启"));
                return;
            }
            JSONObject body = bodyText.trim().isEmpty() ? new JSONObject() : new JSONObject(bodyText);
            JSONObject result;
            if (!"POST".equals(method) && !"GET".equals(method)) {
                respond(s.getOutputStream(), 405, error("方法不支持"));
                return;
            }
            if (!"/status".equals(path)) {
                PhoneControlPolicy.Request request = REQUESTS.begin(body.optString("conversationId"));
                CURRENT.set(request);
                request.check();
            }
            String label = actionTextFor(path, body);
            if (!label.isEmpty()) {
                action = TaskStatus.beginAction(body.optString("conversationId"), label);
                FloatingControl.requestRefresh();
            }
            try {
                switch (path) {
                    case "/status":
                        result = status();
                        break;
                    case "/ui":
                        result = ui(body);
                        break;
                    case "/tap":
                        result = tap(body);
                        break;
                    case "/tap_text":
                        result = tapText(body);
                        break;
                    case "/type":
                        result = typeText(body);
                        break;
                    case "/swipe":
                        result = swipe(body);
                        break;
                    case "/global":
                        result = global(body);
                        break;
                    case "/open_app":
                        result = openApp(body);
                        break;
                    case "/apps":
                        result = apps();
                        break;
                    case "/screenshot":
                        result = screenshot();
                        break;
                    default:
                        result = error("未知接口：" + path);
                }
            } finally {
                if (action != null) {
                    TaskStatus.endAction(action);
                    FloatingControl.requestRefresh();
                }
            }
            if (CURRENT.get() != null) CURRENT.get().check();
            audit(path, body, result);
            respond(s.getOutputStream(), 200, result);
        } catch (TimeoutException e) {
            try {
                respond(s.getOutputStream(), 200, error("等待手机响应超时，结果未知，请先核实，不要重复操作")
                    .put("code", "unknown_result"));
            } catch (Exception ignored) {
            }
        } catch (Exception e) {
            try {
                respond(s.getOutputStream(), 200, error(String.valueOf(e.getMessage())));
            } catch (Exception ignored) {
            }
        } finally {
            PhoneControlPolicy.Request request = CURRENT.get();
            if (request != null) {
                REQUESTS.end(request);
                CURRENT.remove();
            }
            try {
                s.close();
            } catch (Exception ignored) {
            }
        }
    }

    private static void respond(OutputStream out, int code, JSONObject body) throws IOException {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        String status = code == 200 ? "OK" : code == 401 ? "Unauthorized" : code == 404 ? "Not Found" : "Error";
        String head = "HTTP/1.1 " + code + " " + status + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + bytes.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.ISO_8859_1));
        out.write(bytes);
        out.flush();
    }

    private static JSONObject error(String message) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", message == null ? "未知错误" : message);
        } catch (Exception ignored) {
        }
        return o;
    }

    private static void audit(String path, JSONObject body, JSONObject result) {
        if (appContext == null) return;
        try {
            String action = path;
            if ("/type".equals(path)) {
                action += " chars=" + String.valueOf(body.optString("text", "")).length();
            } else if ("/tap_text".equals(path)) {
                action += " text=" + body.optString("text", "");
            } else if ("/tap".equals(path)) {
                action += " @" + body.optInt("x") + "," + body.optInt("y");
            } else if ("/open_app".equals(path)) {
                action += " " + body.optString("name", "");
            } else if ("/global".equals(path)) {
                action += " " + body.optString("action", "");
            }
            LocalEngine.log(appContext, "[phone] " + action + " -> ok=" + result.optBoolean("ok", false));
        } catch (Exception ignored) {
        }
    }

    // ---------------------------------------------------------------- 工具

    private static AccessibilityService requireService() throws Exception {
        if (service == null) throw new Exception("无障碍服务未连接，请在系统设置里开启 Claude 工作台的手机控制");
        return service;
    }

    private static DisplayMetrics screenMetrics() {
        DisplayMetrics dm = new DisplayMetrics();
        try {
            android.hardware.display.DisplayManager mgr = (android.hardware.display.DisplayManager)
                    appContext.getSystemService(Context.DISPLAY_SERVICE);
            Display d = mgr != null ? mgr.getDisplay(Display.DEFAULT_DISPLAY) : null;
            if (d != null) d.getRealMetrics(dm);
            else dm.setTo(android.content.res.Resources.getSystem().getDisplayMetrics());
        } catch (Exception e) {
            dm.setTo(android.content.res.Resources.getSystem().getDisplayMetrics());
        }
        return dm;
    }

    private static <T> T onMain(Callable<T> callable) throws Exception {
        requireService();
        final PhoneControlPolicy.Request request = CURRENT.get();
        FutureTask<T> task = new FutureTask<>(() -> {
            if (request != null) request.check();
            return callable.call();
        });
        if (!MAIN.post(task)) throw new IllegalStateException("手机主线程不可用");
        try {
            return PhoneControlPolicy.await(task, 8, TimeUnit.SECONDS);
        } finally {
            if (task.isCancelled()) MAIN.removeCallbacks(task);
        }
    }

    private static AccessibilityNodeInfo root() throws Exception {
        return onMain(() -> requireService().getRootInActiveWindow());
    }

    private static JSONObject status() throws Exception {
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("enabled", true);
        o.put("accessibility", service != null);
        o.put("running", isRunning());
        o.put("port", port);
        o.put("paused", isPaused());
        String action = TaskStatus.currentAction();
        o.put("toolBusy", !action.isEmpty());
        o.put("claudeRunning", TaskStatus.isRunning());
        o.put("action", action);
        DisplayMetrics dm = screenMetrics();
        JSONObject screen = new JSONObject();
        screen.put("width", dm.widthPixels);
        screen.put("height", dm.heightPixels);
        o.put("screen", screen);
        AccessibilityNodeInfo r = root();
        if (r != null) {
            o.put("package", str(r.getPackageName()));
        }
        return o;
    }

    // 仅显式请求时短暂观察。最多取五次新窗口，等待在连接线程上，不重放动作。
    private static AccessibilityNodeInfo waitWindow(java.util.function.Predicate<AccessibilityNodeInfo> ready)
            throws Exception {
        long start = System.nanoTime();
        AccessibilityNodeInfo r = root();
        for (int i = 0; i < 4 && (r == null || !ready.test(r)); i++) {
            if (System.nanoTime() - start >= TimeUnit.MILLISECONDS.toNanos(1200)) break;
            Thread.sleep(250);
            r = root();
        }
        return r;
    }

    private static boolean hasText(AccessibilityNodeInfo root, String query) {
        try {
            List<AccessibilityNodeInfo> found = root.findAccessibilityNodeInfosByText(query);
            if (found != null) for (AccessibilityNodeInfo n : found) {
                if (n != null && n.isVisibleToUser() && !n.isPassword()
                        && (query.equals(str(n.getText()).trim())
                        || query.equals(str(n.getContentDescription()).trim()))) return true;
            }
        } catch (IllegalStateException ignored) {
            // 窗口正在切换。是否出现仍以最后一次实际返回的可见节点为准。
        }
        return false;
    }

    private static JSONObject ui(JSONObject body) throws Exception {
        String query = body == null ? "" : body.optString("wait_for", "").trim();
        if (query.length() > 160) return error("等待文字过长");
        AccessibilityNodeInfo r = query.isEmpty() ? root() : waitWindow(w -> hasText(w, query));
        if (r == null) {
            return error("当前没有可读窗口").put("code", "no_window")
                .put("nodes", new JSONArray()).put("count", 0);
        }
        JSONObject o = new JSONObject();
        o.put("ok", true);
        int max = body != null ? body.optInt("max_nodes", DEFAULT_UI_NODES) : DEFAULT_UI_NODES;
        if (max <= 0) max = DEFAULT_UI_NODES;
        max = Math.min(max, MAX_UI_NODES);
        DisplayMetrics dm = screenMetrics();
        JSONObject screen = new JSONObject();
        screen.put("width", dm.widthPixels);
        screen.put("height", dm.heightPixels);
        o.put("screen", screen);
        o.put("package", str(r.getPackageName()));
        JSONArray nodes = new JSONArray();
        PhoneControlPolicy.Scan scan = new PhoneControlPolicy.Scan();
        scan.visit(false);
        collect(r, nodes, 0, scan, max, dm);
        // 在判断整屏风险后再截断文字，避免只显示验证码前几位。
        boolean observed = false;
        for (int i = 0; i < nodes.length(); i++) {
            JSONObject item = nodes.getJSONObject(i);
            item.put("text", trunc(scan.redact(item.optString("text")), 160));
            if (item.has("desc")) item.put("desc", trunc(scan.redact(item.optString("desc")), 100));
            if (item.has("hint")) item.put("hint", trunc(scan.redact(item.optString("hint")), 80));
            if (!query.isEmpty() && (query.equals(item.optString("text").trim())
                    || query.equals(item.optString("desc").trim()))) observed = true;
        }
        if (!query.isEmpty()) o.put("waitMatched", observed);
        o.put("truncated", scan.truncated || scan.incomplete);
        o.put("scanIncomplete", scan.incomplete);
        o.put("nodes", nodes);
        o.put("count", nodes.length());
        return o;
    }

    private static void collect(AccessibilityNodeInfo node, JSONArray out, int depth,
                                PhoneControlPolicy.Scan scan, int max, DisplayMetrics dm) {
        if (node == null) { scan.incomplete = true; return; }
        // 密码框绝不把内容/提示交给模型，只告诉它「这里是密码框」。
        boolean password = node.isPassword();
        String text = password ? "" : str(node.getText());
        String desc = password ? "" : str(node.getContentDescription());
        String hint = password ? "" : (Build.VERSION.SDK_INT >= 26 ? str(node.getHintText()) : "");
        boolean included = out.length() < max && node.isVisibleToUser();
        Rect rect = new Rect();
        if (included) {
            node.getBoundsInScreen(rect);
            included = rect.intersect(0, 0, dm.widthPixels, dm.heightPixels);
        }
        scan.inspect(text, included);
        scan.inspect(desc, included);
        scan.inspect(hint, included);
        boolean clickable = node.isClickable();
        boolean editable = node.isEditable();
        boolean scrollable = node.isScrollable();
        boolean checkable = node.isCheckable();
        boolean interesting = !text.isEmpty() || !desc.isEmpty() || !hint.isEmpty()
                || clickable || editable || scrollable || checkable || node.isFocused()
                || node.isSelected();
        if (interesting && included && !rect.isEmpty()) {
            try {
                JSONObject o = new JSONObject();
                o.put("text", redactSensitiveDigits(text));
                if (!desc.isEmpty()) o.put("desc", redactSensitiveDigits(desc));
                if (!hint.isEmpty()) o.put("hint", redactSensitiveDigits(hint));
                o.put("id", trunc(str(node.getViewIdResourceName()), 100));
                o.put("cls", trunc(str(node.getClassName()), 80));
                o.put("bounds", rect.left + "," + rect.top + "," + rect.right + "," + rect.bottom);
                o.put("cx", (rect.left + rect.right) / 2);
                o.put("cy", (rect.top + rect.bottom) / 2);
                o.put("clickable", clickable);
                o.put("editable", editable);
                o.put("scrollable", scrollable);
                o.put("checkable", checkable);
                o.put("checked", node.isChecked());
                o.put("focused", node.isFocused());
                o.put("selected", node.isSelected());
                o.put("enabled", node.isEnabled());
                o.put("password", password);
                out.put(o);
            } catch (Exception ignored) {
                scan.incomplete = true;
            }
        }
        int n = node.getChildCount();
        for (int i = 0; i < n; i++) {
            if (depth >= 24 || scan.visited >= MAX_TREE) { scan.incomplete = true; break; }
            if (!scan.visit(out.length() >= max)) break;
            try {
                collect(node.getChild(i), out, depth + 1, scan, max, dm);
            } catch (Exception ignored) {
                scan.incomplete = true;
            }
        }
    }

    private static List<AccessibilityNodeInfo> allNodes() throws Exception {
        AccessibilityNodeInfo r = root();
        List<AccessibilityNodeInfo> list = new ArrayList<>();
        collectAll(r, list, 0, new int[]{0});
        return list;
    }

    private static void collectAll(AccessibilityNodeInfo node, List<AccessibilityNodeInfo> out, int depth, int[] count) {
        if (node == null || depth > 30 || count[0] >= MAX_TREE) return;
        count[0]++;
        out.add(node);
        int n = node.getChildCount();
        for (int i = 0; i < n; i++) {
            try {
                collectAll(node.getChild(i), out, depth + 1, count);
            } catch (Exception ignored) {
            }
        }
    }

    private static String nodeText(AccessibilityNodeInfo n) {
        if (n == null) return "";
        if (n.isPassword()) return "密码框";
        String t = str(n.getText());
        String d = str(n.getContentDescription());
        String h = Build.VERSION.SDK_INT >= 26 ? str(n.getHintText()) : "";
        return redactSensitiveDigits((t + " " + d + " " + h).trim());
    }

    /** 银行卡号、身份证号这类 13-19 位长数字不交给模型。 */
    private static String redactSensitiveDigits(String s) {
        if (s == null || s.isEmpty()) return s == null ? "" : s;
        return SENSITIVE_DIGITS.matcher(s).replaceAll("[数字已隐藏]");
    }

    private static void matchNodes(List<AccessibilityNodeInfo> nodes, String query, boolean exact,
                                   PhoneControlPolicy.Matches<AccessibilityNodeInfo> matches) {
        for (AccessibilityNodeInfo n : nodes) {
            if (n == null || !n.isVisibleToUser() || n.isPassword()) continue;
            String text = redactSensitiveDigits(str(n.getText()));
            String desc = redactSensitiveDigits(str(n.getContentDescription()));
            String hint = Build.VERSION.SDK_INT >= 26 ? redactSensitiveDigits(str(n.getHintText())) : "";
            int score = PhoneControlPolicy.rank(query, exact, text, desc, hint);
            // 精确模式的部分匹配只参与同一父控件的敏感判断，不作为点击候选。
            if (score == 0 && (!exact || PhoneControlPolicy.rank(query, false, text, desc, hint) == 0)) continue;
            AccessibilityNodeInfo parent = n.isEnabled() ? clickableAncestor(n) : null;
            // 同个可点击节点的图标、文字和描述只算一个目标。子节点和父节点都检查。
            AccessibilityNodeInfo target = parent != null ? parent : n;
            matches.add(target, score, sensitive(nodeText(n)) || sensitive(nodeText(target)));
        }
    }

    private static PhoneControlPolicy.Matches<AccessibilityNodeInfo> findNode(
            AccessibilityNodeInfo root, String query, boolean exact) throws Exception {
        PhoneControlPolicy.Matches<AccessibilityNodeInfo> matches = new PhoneControlPolicy.Matches<>();
        // 保留系统快速查询。仅在没有合适命中时，回退到带提示文字的树扫描。
        List<AccessibilityNodeInfo> found = null;
        try { found = root.findAccessibilityNodeInfosByText(query); } catch (Exception ignored) {
        }
        if (found != null) matchNodes(found, query, exact, matches);
        if (matches.target == null) {
            List<AccessibilityNodeInfo> nodes = new ArrayList<>();
            collectAll(root, nodes, 0, new int[]{0});
            matchNodes(nodes, query, exact, matches);
        }
        return matches;
    }

    private static AccessibilityNodeInfo clickableAncestor(AccessibilityNodeInfo n) {
        AccessibilityNodeInfo cur = n;
        for (int i = 0; i < 8 && cur != null; i++) {
            if (cur.isClickable()) return cur;
            cur = cur.getParent();
        }
        return null;
    }

    private static PhoneControlPolicy.Matches<AccessibilityNodeInfo> focusedEditable() throws Exception {
        PhoneControlPolicy.Matches<AccessibilityNodeInfo> fields = new PhoneControlPolicy.Matches<>();
        AccessibilityNodeInfo r = root();
        if (r == null) return fields;
        try {
            AccessibilityNodeInfo f = r.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            if (f != null && f.isEditable()) {
                fields.addEditable(f, true);
                return fields;
            }
        } catch (Exception ignored) {
        }
        List<AccessibilityNodeInfo> nodes = new ArrayList<>();
        collectAll(r, nodes, 0, new int[]{0});
        for (AccessibilityNodeInfo n : nodes) {
            if (n.isVisibleToUser() && n.isEditable()) fields.addEditable(n, n.isFocused());
        }
        return fields;
    }

    private static JSONObject tap(JSONObject body) throws Exception {
        int x = body.optInt("x", -1);
        int y = body.optInt("y", -1);
        if (x < 0 || y < 0) return error("缺少 x/y");
        DisplayMetrics dm = screenMetrics();
        if (x >= dm.widthPixels || y >= dm.heightPixels) return error("坐标超出屏幕");
        boolean ok = tapAt(x, y);
        JSONObject o = new JSONObject();
        o.put("ok", ok);
        o.put("x", x);
        o.put("y", y);
        if (!ok) o.put("error", "点按失败");
        return o;
    }

    private static boolean tapAt(int x, int y) throws Exception {
        boolean passThrough = onMain(() -> FloatingControl.beginAiGesture(x, y));
        if (passThrough) waitOverlayUpdate();
        try {
            return onMain(() -> {
                Path p = new Path();
                p.moveTo(x, y);
                GestureDescription.StrokeDescription stroke = new GestureDescription.StrokeDescription(p, 0, 40);
                GestureDescription g = new GestureDescription.Builder().addStroke(stroke).build();
                return dispatchGestureNow(g);
            });
        } catch (Exception e) {
            FloatingControl.endAiGesture();
            throw e;
        }
    }

    private static boolean swipeAt(int x1, int y1, int x2, int y2, int duration) throws Exception {
        boolean passThrough = onMain(() -> FloatingControl.beginAiGesture(x1, y1));
        if (passThrough) waitOverlayUpdate();
        try {
            return onMain(() -> {
                Path p = new Path();
                p.moveTo(x1, y1);
                p.lineTo(x2, y2);
                GestureDescription.StrokeDescription stroke = new GestureDescription.StrokeDescription(p, 0, Math.max(100, Math.min(2000, duration)));
                GestureDescription g = new GestureDescription.Builder().addStroke(stroke).build();
                return dispatchGestureNow(g);
            });
        } catch (Exception e) {
            FloatingControl.endAiGesture();
            throw e;
        }
    }

    /**
     * 落点压在插话/停止浮窗上时，FloatingControl 已把浮窗改成触摸穿透。
     * 等一小会让 WindowManager 的窗口标志生效，再派发手势；手势结束
     * （或 3.5 秒兜底）后恢复浮窗触摸。
     */
    private static void waitOverlayUpdate() {
        try {
            Thread.sleep(36);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static boolean dispatchGestureNow(GestureDescription g) throws Exception {
        boolean ok = requireService().dispatchGesture(g, AI_GESTURE_CALLBACK, null);
        if (!ok) FloatingControl.endAiGesture();
        return ok;
    }

    private static JSONObject tapText(JSONObject body) throws Exception {
        String text = body.optString("text", "").trim();
        if (text.isEmpty()) return error("缺少 text");
        if (sensitive(text)) return needsUser("目标文字涉及密码/支付/验证码，已交还用户");
        boolean exact = body.optBoolean("exact", false);
        AccessibilityNodeInfo r = root();
        if (r == null) return error("当前没有可读窗口").put("code", "no_window");
        PhoneControlPolicy.Matches<AccessibilityNodeInfo> matches = findNode(r, text, exact);
        AccessibilityNodeInfo node = matches.target;
        if (node == null) return error("没找到文字：" + redactSensitiveDigits(text));
        if (matches.sensitive) return needsUser("目标控件涉及密码/支付/验证码，已交还用户");
        if (matches.ambiguous) {
            return error("有多个匹配控件，未点击。请读取界面并明确目标").put("code", "ambiguous");
        }
        if (!node.isEnabled() || !node.isVisibleToUser()) return error("目标控件不可用，未点击");
        String matched = nodeText(node);
        DisplayMetrics dm = screenMetrics();
        Rect rect = new Rect();
        node.getBoundsInScreen(rect);
        if (!rect.intersect(0, 0, dm.widthPixels, dm.heightPixels) || rect.isEmpty()) {
            return error("目标控件不在屏幕内，未点击");
        }
        // 异常或超时无法判断是否已执行，绝不二次点按。仅明确拒绝时允许坐标回退。
        boolean clicked = onMain(() -> node.performAction(AccessibilityNodeInfo.ACTION_CLICK));
        String method = "click";
        if (!clicked) {
            Rect now = new Rect();
            if (!node.refresh() || !node.isVisibleToUser() || !node.isEnabled()
                    || !matched.equals(nodeText(node))) return error("目标已变化，未补点");
            node.getBoundsInScreen(now);
            if (!now.intersect(0, 0, dm.widthPixels, dm.heightPixels) || !rect.equals(now)) {
                return error("目标位置已变化，未补点");
            }
            method = "gesture";
            clicked = tapAt(rect.centerX(), rect.centerY());
        }
        JSONObject o = new JSONObject();
        o.put("ok", clicked);
        o.put("method", method);
        o.put("matched", trunc(matched, 200));
        o.put("bounds", rect.left + "," + rect.top + "," + rect.right + "," + rect.bottom);
        if (!clicked) o.put("error", "控件点击失败");
        return o;
    }

    private static JSONObject typeText(JSONObject body) throws Exception {
        String text = body.optString("text", "");
        if (text.isEmpty()) return error("缺少 text");
        PhoneControlPolicy.Matches<AccessibilityNodeInfo> fields = focusedEditable();
        if (fields.ambiguous) return error("有多个输入框，未写入。请先点选目标输入框").put("code", "ambiguous");
        AccessibilityNodeInfo node = fields.target;
        if (node == null) return error("没有找到输入框，请先用 phone_tap_text 点一下输入框");
        if (node.isPassword()) return needsUser("目标是密码框，已交还用户");
        if (!node.isVisibleToUser() || !node.isEnabled()) return error("目标输入框不可用，未写入");
        String targetText = nodeText(node);
        if (sensitive(targetText)) return needsUser("目标输入框涉及密码/验证码/支付，已交还用户");
        if (text.matches("[0-9]{4,8}") && screenContains("验证码")) {
            return needsUser("当前页面可能是验证码界面，已交还用户");
        }
        Bundle b = new Bundle();
        b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        boolean ok = onMain(() -> node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b));
        if (!ok) {
            try {
                onMain(() -> node.performAction(AccessibilityNodeInfo.ACTION_FOCUS));
                ok = onMain(() -> node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b));
            } catch (TimeoutException | InterruptedException e) {
                throw e;
            } catch (Exception ignored) {
            }
        }
        JSONObject o = new JSONObject();
        o.put("ok", ok);
        o.put("chars", text.length());
        if (!ok) o.put("error", "这个输入框不支持直接写入，请手动输入");
        return o;
    }

    private static JSONObject swipe(JSONObject body) throws Exception {
        int x1 = body.optInt("x1", -1), y1 = body.optInt("y1", -1);
        int x2 = body.optInt("x2", -1), y2 = body.optInt("y2", -1);
        if (x1 < 0 || y1 < 0 || x2 < 0 || y2 < 0) return error("缺少坐标");
        int duration = body.optInt("duration", 350);
        boolean ok = swipeAt(x1, y1, x2, y2, duration);
        JSONObject o = new JSONObject();
        o.put("ok", ok);
        if (!ok) o.put("error", "滑动失败");
        return o;
    }

    private static JSONObject global(JSONObject body) throws Exception {
        String action = body.optString("action", "").trim().toLowerCase(Locale.US);
        int code;
        switch (action) {
            case "back": code = AccessibilityService.GLOBAL_ACTION_BACK; break;
            case "home": code = AccessibilityService.GLOBAL_ACTION_HOME; break;
            case "recents": code = AccessibilityService.GLOBAL_ACTION_RECENTS; break;
            case "notifications": code = AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS; break;
            case "quick_settings":
            case "quick": code = AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS; break;
            default: return error("action 只能是 back/home/recents/notifications/quick_settings");
        }
        boolean ok = onMain(() -> requireService().performGlobalAction(code));
        JSONObject o = new JSONObject();
        o.put("ok", ok);
        o.put("action", action);
        if (!ok) o.put("error", "系统操作失败");
        return o;
    }

    private static JSONObject openApp(JSONObject body) throws Exception {
        String name = body.optString("name", "").trim();
        if (name.isEmpty()) return error("缺少 name");
        PackageManager pm = appContext.getPackageManager();
        String pkg = "";
        String label = "";
        if (name.contains(".")) {
            Intent direct = pm.getLaunchIntentForPackage(name);
            if (direct != null) {
                pkg = name;
                label = name;
            }
        }
        if (pkg.isEmpty()) {
            List<AppEntry> apps = installedApps(pm);
            String nl = name.toLowerCase(Locale.ROOT);
            PhoneControlPolicy.Matches<String> matches = new PhoneControlPolicy.Matches<>();
            for (AppEntry e : apps) {
                int score = e.pkg.equalsIgnoreCase(name) ? 3 : e.label.equalsIgnoreCase(name) ? 2
                        : e.label.toLowerCase(Locale.ROOT).contains(nl) ? 1 : 0;
                if (score > matches.rank) label = e.label;
                matches.add(e.pkg, score, false);
            }
            if (matches.ambiguous) {
                return error("有多个匹配的 App，未启动。请核对后使用完整包名").put("code", "ambiguous");
            }
            if (matches.target != null) pkg = matches.target;
        }
        if (pkg.isEmpty()) return error("没找到 App：" + name);
        Intent launch = pm.getLaunchIntentForPackage(pkg);
        if (launch == null) return error("这个 App 没有可启动界面：" + pkg);
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        onMain(() -> {
            appContext.startActivity(launch);
            return true;
        });
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("package", pkg);
        o.put("label", label);
        if (body.optBoolean("wait_foreground", false)) {
            final String expected = pkg;
            AccessibilityNodeInfo active = waitWindow(w -> expected.equals(str(w.getPackageName())));
            o.put("foreground", active != null && expected.equals(str(active.getPackageName())));
        }
        return o;
    }

    private static final class AppEntry {
        final String label;
        final String pkg;

        AppEntry(String label, String pkg) {
            this.label = label;
            this.pkg = pkg;
        }
    }

    private static List<AppEntry> installedApps(PackageManager pm) {
        long now = System.currentTimeMillis();
        if (cachedApps != null && now - cachedAppsAt < 60000) return cachedApps;
        List<AppEntry> out = new ArrayList<>();
        try {
            Intent intent = new Intent(Intent.ACTION_MAIN);
            intent.addCategory(Intent.CATEGORY_LAUNCHER);
            List<ResolveInfo> list = pm.queryIntentActivities(intent, 0);
            for (ResolveInfo ri : list) {
                if (ri.activityInfo == null || ri.activityInfo.packageName == null) continue;
                String label = str(ri.loadLabel(pm));
                if (label.isEmpty()) label = ri.activityInfo.packageName;
                out.add(new AppEntry(label, ri.activityInfo.packageName));
            }
        } catch (Exception ignored) {
        }
        Collections.sort(out, (a, b) -> a.label.compareTo(b.label));
        cachedApps = out;
        cachedAppsAt = now;
        return out;
    }

    private static JSONObject apps() {
        List<AppEntry> list = installedApps(appContext.getPackageManager());
        JSONArray arr = new JSONArray();
        for (int i = 0; i < list.size() && i < 200; i++) {
            try {
                JSONObject o = new JSONObject();
                o.put("label", list.get(i).label);
                o.put("package", list.get(i).pkg);
                arr.put(o);
            } catch (Exception ignored) {
            }
        }
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("apps", arr);
            o.put("count", arr.length());
        } catch (Exception ignored) {
        }
        return o;
    }

    private static JSONObject screenshot() throws Exception {
        if (Build.VERSION.SDK_INT < 30) return error("系统版本低于 Android 11，不支持无障碍截图");
        String blocked = captureBlockReason();
        if (blocked != null) {
            return needsUser("当前界面包含" + blocked + "，为避免截屏泄露已交还用户");
        }
        final CountDownLatch latch = new CountDownLatch(1);
        final String[] png = new String[1];
        final String[] err = new String[1];
        requireService().takeScreenshot(Display.DEFAULT_DISPLAY, MAIN_EXEC,
                new AccessibilityService.TakeScreenshotCallback() {
                    @Override
                    public void onSuccess(AccessibilityService.ScreenshotResult result) {
                        HardwareBuffer hb = null;
                        try {
                            hb = result.getHardwareBuffer();
                            Bitmap raw = Bitmap.wrapHardwareBuffer(hb, ColorSpace.get(ColorSpace.Named.SRGB));
                            if (raw == null) {
                                err[0] = "截图解码失败";
                                return;
                            }
                            Bitmap src = raw;
                            if (raw.getConfig() != Bitmap.Config.ARGB_8888) {
                                Bitmap copy = raw.copy(Bitmap.Config.ARGB_8888, false);
                                if (copy != null) src = copy;
                            }
                            int max = Math.max(src.getWidth(), src.getHeight());
                            Bitmap outBmp = src;
                            if (max > 1080) {
                                float scale = 1080f / max;
                                outBmp = Bitmap.createScaledBitmap(src,
                                        Math.max(1, Math.round(src.getWidth() * scale)),
                                        Math.max(1, Math.round(src.getHeight() * scale)), true);
                            }
                            ByteArrayOutputStream baos = new ByteArrayOutputStream();
                            outBmp.compress(Bitmap.CompressFormat.PNG, 75, baos);
                            byte[] bytes = baos.toByteArray();
                            if (bytes.length > 6 * 1024 * 1024) {
                                err[0] = "截图太大";
                            } else {
                                png[0] = Base64.encodeToString(bytes, Base64.NO_WRAP);
                            }
                            if (outBmp != src) outBmp.recycle();
                            if (src != raw) src.recycle();
                        } catch (Exception e) {
                            err[0] = String.valueOf(e.getMessage());
                        } finally {
                            if (hb != null) hb.close();
                            latch.countDown();
                        }
                    }

                    @Override
                    public void onFailure(int errorCode) {
                        err[0] = "截图失败（" + errorCode + "），当前界面可能禁止截屏";
                        latch.countDown();
                    }
                });
        if (!latch.await(10, TimeUnit.SECONDS)) return error("截图超时");
        if (err[0] != null) return error(err[0]);
        if (png[0] == null) return error("截图失败");
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("mime", "image/png");
        o.put("png", png[0]);
        return o;
    }

    private static boolean screenContains(String keyword) {
        try {
            for (AccessibilityNodeInfo n : allNodes()) {
                if (nodeText(n).contains(keyword)) return true;
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    /** 截图前检查：密码框、验证码、银行卡/转账/支付确认等界面不截图。 */
    private static String captureBlockReason() {
        String[] risky = {
            "验证码", "银行卡", "卡号", "CVV", "安全码", "身份证",
            "转账", "确认支付", "立即支付", "付款", "密码",
            "password", "passcode", "verification code", "otp",
            "bank card", "payment", "pay now", "transfer", "cvv"
        };
        try {
            for (AccessibilityNodeInfo n : allNodes()) {
                if (n.isPassword()) return "密码输入框";
                String text = nodeText(n).toLowerCase(Locale.ROOT);
                for (String w : risky) {
                    if (text.contains(w)) return w;
                }
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private static boolean sensitive(String text) {
        if (text == null) return false;
        String s = text.toLowerCase(Locale.ROOT);
        String[] words = {
                "密码", "支付", "付款", "转账", "验证码", "银行卡",
                "免密", "指纹支付", "面容支付", "确认支付", "立即支付",
                "确认购买", "提交订单",
                "password", "passcode", "verification code", "otp",
                "bank card", "payment", "pay now", "transfer", "cvv"
        };
        for (String w : words) if (s.contains(w)) return true;
        return false;
    }

    private static JSONObject needsUser(String reason) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("needsUser", true);
            o.put("error", reason);
        } catch (Exception ignored) {
        }
        return o;
    }

    private static String str(CharSequence s) {
        return s == null ? "" : s.toString();
    }

    private static String trunc(String s, int n) {
        if (s == null) return "";
        return s.length() <= n ? s : s.substring(0, n);
    }
}
