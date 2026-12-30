package com.missyao.claudeworkbench;

import android.app.Dialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.Settings;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.File;
import java.io.DataInputStream;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.channels.Channels;
import java.nio.channels.FileChannel;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.List;
import java.util.Date;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 手机端下载管理：只操作 App 自己的 external files/downloads/shared 目录，
 * 打开时通过 DownloadProvider 的 content:// 授权给查看器。
 */
public class DownloadsBridge {
    private final MainActivity activity;
    // 索引是全局文件，可能同时存在多个 DownloadsBridge 实例（页面桥和更新下载流程）。
    private static final Object INDEX_LOCK = new Object();
    private static final Object DRAFT_LOCK = new Object();
    private static final int MAX_DRAFT_BYTES = 8 * 1024 * 1024;
    private static final Set<String> reservedNames = new HashSet<>();
    private static final ConcurrentHashMap<String, CompletableFuture<String>> activeDownloads = new ConcurrentHashMap<>();

    public DownloadsBridge(MainActivity activity) {
        this.activity = activity;
    }

    /** 只请求当前工作台的表格横屏预览，不允许网页任意指定屏幕方向。 */
    public void setTableFullscreen(boolean open) {
        activity.runOnUiThread(() -> activity.setTableFullscreen(open));
    }

    /** 手机端页面右下角的「返回主页」按钮 */
    public void goHome() {
        activity.runOnUiThread(activity::showHome);
    }

    /** 手机本机模式：打开原生「手机端配置」窗口修改 API Key */
    public boolean openApiKeySettings() {
        activity.runOnUiThread(activity::openPhoneConfigFromPage);
        return true;
    }

    /** 手机本机模式：余额弹窗里列出已保存的 Key（只返回尾号和标识） */
    public String listApiKeys() {
        return activity.listPhoneApiKeys();
    }

    /** 手机本机模式：切换当前 API Key，并同步到正在运行的本机服务 */
    public boolean switchApiKey(String id) {
        return activity.switchPhoneApiKey(id);
    }

    /** 手机本机模式：当前 Key 的脱敏信息（类型、尾号、非官方地址/模型） */
    public String apiKeyInfo() {
        return activity.phoneApiKeyInfo();
    }

    /** 手机本机模式：删除本机已保存的非当前 Key */
    public String deleteApiKey(String id) {
        return activity.deletePhoneApiKey(id);
    }

    /** 手机本机模式：异步验证并保存 Key（含已勾选模型与计费设置），结果通过 __wbPhoneBridgeResult 回传 */
    public boolean saveApiKey(String callbackId, String key, String provider, String baseUrl, String model,
                              String modelsJson, String billingJson) {
        return activity.savePhoneApiKeyAsync(callbackId, key, provider, baseUrl, model, modelsJson, billingJson);
    }

    /** 手机本机模式：更新当前非官方 Key 的计费设置与已勾选模型，不重新验证 Key */
    public boolean updateRelayBilling(String callbackId, String modelsJson, String billingJson) {
        return activity.updatePhoneRelayBillingAsync(callbackId, modelsJson, billingJson);
    }

    /** 手机本机模式：异步获取非官方接口模型列表 */
    public boolean fetchRelayModels(String callbackId, String baseUrl, String key) {
        return activity.fetchPhoneRelayModelsAsync(callbackId, baseUrl, key);
    }

    /** 手机本机模式：异步查询非官方接口余额 */
    public boolean relayBalance(String callbackId) {
        return activity.phoneRelayBalanceAsync(callbackId);
    }

    /** App 内远程电脑页的「重连」：让原生重新探测地址并重建 WebView。 */
    public boolean reconnectPc() {
        return activity.reconnectPcFromPage();
    }

    /** 电脑页同步当前可用的局域网/Tailscale 地址，供原生下次在局域网内直连。 */
    public void rememberPcUrls(String urls) {
        if (urls == null || urls.length() > 8192) return;
        activity.rememberPcUrlsFromPage(urls);
    }

    /** 手机页草稿：按会话 id 存在 App 私有目录，和页面 origin 无关。 */
    private File draftFile(String id) {
        String safe = id == null ? "" : id.replaceAll("[^A-Za-z0-9._-]", "_");
        if (safe.isEmpty()) return null;
        File dir = new File(activity.getFilesDir(), "drafts");
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) return null;
        return new File(dir, safe + ".json");
    }

    /** 只返回当前工作台已知会话的引用键，不扫描草稿内容或暴露其他工作台的会话列表。 */
    public String listQuoteBuckets(String ownerIds) {
        try {
            JSONArray ids = new JSONArray(ownerIds);
            Set<String> owners = new HashSet<>();
            for (int i = 0; i < ids.length(); i++) owners.add(ids.getString(i));
            File dir = new File(activity.getFilesDir(), "drafts");
            if (!dir.exists()) return "[]";
            String[] names = dir.list();
            if (names == null) return "";
            JSONArray keys = new JSONArray();
            String prefix = "quote-links.";
            for (String name : names) {
                if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
                String key = name.substring(0, name.length() - 5);
                int dot = key.lastIndexOf('.');
                if (dot > prefix.length() && dot == key.length() - 2
                        && owners.contains(key.substring(prefix.length(), dot))) keys.put(key);
            }
            return keys.toString();
        } catch (JSONException | SecurityException e) {
            return ""; // 让网页沿用旧版逐键查询
        }
    }

    public String loadDraft(String id) {
        File f = draftFile(id);
        if (f == null || !f.isFile()) return "";
        synchronized (DRAFT_LOCK) {
            try (FileChannel channel = FileChannel.open(f.toPath());
                 DataInputStream in = new DataInputStream(Channels.newInputStream(channel))) {
                long length = channel.size();
                if (length > MAX_DRAFT_BYTES) return "";
                byte[] buf = new byte[(int) length];
                in.readFully(buf);
                return new String(buf, StandardCharsets.UTF_8);
            } catch (Exception e) {
                return "";
            }
        }
    }

    public boolean saveDraft(String id, String json) {
        File f = draftFile(id);
        if (f == null || json == null) return false;
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_DRAFT_BYTES) return false;
        File tmp = null;
        try {
            tmp = File.createTempFile("draft-", ".tmp", f.getParentFile());
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(bytes);
                out.getFD().sync();
            }
            synchronized (DRAFT_LOCK) {
                Files.move(tmp.toPath(), f.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            }
            return true;
        } catch (Exception e) {
            return false;
        } finally {
            if (tmp != null) tmp.delete();
        }
    }

    public void deleteDraft(String id) {
        File f = draftFile(id);
        if (f != null) {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
    }

    /** 悬浮窗插话后，手机端页面发送成功时通知控制层恢复自动化。 */
    public void phoneSent() {
        PhoneControlServer.clearPause();
    }

    /** 手机端聊天页当前显示的对话；用于“任务已完成”悬浮窗在用户查看后消失。 */
    public void phoneChatVisible(String id) {
        PhoneControlServer.onPhoneChatVisible(id);
    }

    public void phoneChatEntered(String id) {
        PhoneControlServer.onPhoneChatEntered(id);
    }

    public void phoneChatHidden() {
        PhoneControlServer.onPhoneChatHidden();
    }

    /** 页面（手机本机或远程电脑页）上报当前任务是否在跑，用于通知栏和悬浮窗。 */
    public void taskState(String json) {
        try {
            TaskStatus.onPageState(new JSONObject(json));
            FloatingControl.requestRefresh();
            EngineService.notifyTaskStatusChanged(activity);
        } catch (Exception ignored) {
        }
    }

    /** 直接打开手机本机文件（/sdcard、/workspace 等），不复制到下载目录。 */
    public boolean openLocal(String path, String name) {
        final Uri uri = DownloadProvider.localUri(activity, path);
        if (uri == null) return false;
        String display = name != null && !name.isEmpty() ? name : path;
        final String mimeType = DownloadProvider.mimeOf(display);
        activity.runOnUiThread(() -> {
            // 优先直接用 WPS/vivo Office/Word 这类文档应用打开，
            // 跳过“在文件管理中显示”这种会转去 Google 的入口。
            if (tryPreferredViewer(uri, mimeType)) return;
            if (showOpenChooser(uri, mimeType)) return;
            Toast.makeText(activity, "没有能打开这个文件的应用", Toast.LENGTH_LONG).show();
        });
        return true;
    }

    private Intent localViewIntent(Uri uri, String mimeType) {
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, mimeType);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.setClipData(ClipData.newRawUri("", uri));
        return intent;
    }

    private boolean tryPreferredViewer(Uri uri, String mimeType) {
        try {
            PackageManager pm = activity.getPackageManager();
            List<ResolveInfo> apps = pm.queryIntentActivities(localViewIntent(uri, mimeType), 0);
            for (ResolveInfo ri : apps) {
                if (ri == null || ri.activityInfo == null || ri.activityInfo.name == null) continue;
                String pkg = ri.activityInfo.packageName == null
                    ? "" : ri.activityInfo.packageName.toLowerCase();
                String label = String.valueOf(ri.loadLabel(pm)).toLowerCase();
                if (pkg.equals(activity.getPackageName())) continue;
                if (pkg.contains("documentsui") || pkg.contains("nbu.files")
                        || pkg.contains("intentresolver") || pkg.contains("browser")
                        || pkg.contains("chrome") || pkg.contains("lark")
                        || pkg.contains("filemanager") || pkg.contains("filebrowser")
                        || label.contains("文件") || label.contains("浏览器")
                        || label.contains("飞书") || label.contains("google")) continue;
                if (label.contains("wps") || label.contains("office")
                        || label.contains("word") || label.contains("文档")
                        || label.contains("办公") || label.contains("vivo")) {
                    Intent direct = localViewIntent(uri, mimeType);
                    direct.setComponent(new ComponentName(
                        ri.activityInfo.packageName, ri.activityInfo.name));
                    activity.startActivity(direct);
                    return true;
                }
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    private boolean showOpenChooser(Uri uri, String mimeType) {
        try {
            activity.startActivity(Intent.createChooser(localViewIntent(uri, mimeType), "打开文件"));
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** 打开手机自己的文件管理器（尽量选非 Google 的），让用户直接看到生成目录。 */
    public boolean openLocalLocation(String path) {
        String p = path == null ? "" : path.trim();
        if (p.endsWith("/") && p.length() > 1) p = p.substring(0, p.length() - 1);
        final String target = p;
        activity.runOnUiThread(() -> showLocalFolderDialog(target));
        return true;
    }

    /** 直接在 App 里列出这个本机文件夹，点文件就打开；不依赖系统文件管理器的深链接。 */
    private void showLocalFolderDialog(String path) {
        String p = path == null ? "" : path.trim();
        File dir = DownloadProvider.resolveLocalDir(activity, p);
        if (dir == null) {
            int slash = p.lastIndexOf('/');
            if (slash > 0) {
                p = p.substring(0, slash);
                dir = DownloadProvider.resolveLocalDir(activity, p);
            }
        }
        if (dir == null) {
            Toast.makeText(activity, "文件夹不存在：" + p, Toast.LENGTH_LONG).show();
            return;
        }
        final String guestDir = p;
        File[] files = dir.listFiles();
        if (files == null) {
            Toast.makeText(activity, "无法读取文件夹：" + p, Toast.LENGTH_LONG).show();
            return;
        }
        Arrays.sort(files, (a, b) -> {
            if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
            return a.getName().compareToIgnoreCase(b.getName());
        });
        final List<File> entries = new ArrayList<>();
        final List<String> labels = new ArrayList<>();
        String parent = parentGuest(guestDir);
        if (parent != null) {
            entries.add(null);
            labels.add("⬆  上一级");
        }
        for (File f : files) {
            if (f.getName().startsWith(".")) continue;
            entries.add(f);
            labels.add((f.isDirectory() ? "📁  " : "📄  ") + f.getName()
                + (f.isDirectory() ? "  ·  文件夹" : "  ·  " + fmtSize(f.length())));
        }
        final Dialog[] holder = new Dialog[1];
        LinearLayout list = new LinearLayout(activity);
        list.setOrientation(LinearLayout.VERTICAL);
        list.setPadding(0, dp(2), 0, dp(2));
        if (entries.isEmpty()) {
            TextView empty = new TextView(activity);
            empty.setText("（空文件夹）");
            empty.setTextSize(13);
            empty.setTextColor(Color.rgb(154, 163, 173));
            empty.setPadding(dp(10), dp(12), dp(10), dp(12));
            list.addView(empty);
        }

        for (int i = 0; i < entries.size(); i++) {
            if (i > 0) {
                View line = new View(activity);
                line.setBackgroundColor(Color.rgb(38, 46, 56));
                LinearLayout.LayoutParams llp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, dp(1));
                llp.leftMargin = dp(10);
                llp.rightMargin = dp(10);
                list.addView(line, llp);
            }
            final int which = i;
            TextView row = new TextView(activity);
            row.setText(labels.get(i));
            row.setTextSize(13);
            row.setTextColor(Color.rgb(222, 225, 230));
            row.setPadding(dp(10), dp(12), dp(10), dp(12));
            row.setBackground(rowBackground());
            row.setClickable(true);
            row.setOnClickListener(v -> {
                if (holder[0] != null) holder[0].dismiss();
                File f = entries.get(which);
                if (f == null) {
                    showLocalFolderDialog(parent);
                    return;
                }
                String child = guestDir.endsWith("/")
                    ? guestDir + f.getName() : guestDir + "/" + f.getName();
                if (f.isDirectory()) showLocalFolderDialog(child);
                else openLocal(child, f.getName());
            });
            list.addView(row);
        }

        holder[0] = activity.showDarkDialog("位置", guestDir, list,
            null, null,
            "关闭", d -> true,
            null, null, Color.rgb(154, 163, 173), false, 0);
    }

    private StateListDrawable rowBackground() {
        GradientDrawable normal = new GradientDrawable();
        normal.setColor(Color.TRANSPARENT);
        normal.setCornerRadius(dp(8));
        GradientDrawable pressed = new GradientDrawable();
        pressed.setColor(Color.rgb(31, 38, 47));
        pressed.setCornerRadius(dp(8));
        StateListDrawable bg = new StateListDrawable();
        bg.addState(new int[]{android.R.attr.state_pressed}, pressed);
        bg.addState(new int[]{}, normal);
        return bg;
    }

    private int dp(int v) {
        return Math.round(v * activity.getResources().getDisplayMetrics().density);
    }

    private String parentGuest(String p) {
        int slash = p.lastIndexOf('/');
        if (slash <= 0) return null;
        String parent = p.substring(0, slash);
        if (parent.isEmpty()) return null;
        return DownloadProvider.resolveLocalDir(activity, parent) != null ? parent : null;
    }

    private static String fmtSize(long n) {
        if (n < 1024) return n + " B";
        if (n < 1024 * 1024) return String.format(java.util.Locale.ROOT, "%.1f KB", n / 1024.0);
        return String.format(java.util.Locale.ROOT, "%.1f MB", n / 1024.0 / 1024.0);
    }

    /** 在系统文件管理器里打开 /sdcard 下的文件夹；App 私有目录会提示不可见。 */
    public boolean openLocalFolder(String path) {
        String p = path == null ? "" : path.trim();
        if (p.endsWith("/") && p.length() > 1) p = p.substring(0, p.length() - 1);
        String rel = null;
        if (p.startsWith("/sdcard/")) {
            rel = p.substring("/sdcard/".length());
        } else if (p.startsWith("/storage/emulated/0/")) {
            rel = p.substring("/storage/emulated/0/".length());
        }
        if (rel != null && !rel.isEmpty()) {
            final Uri uri = DocumentsContract.buildDocumentUri(
                "com.android.externalstorage.documents", "primary:" + rel);
            activity.runOnUiThread(() -> {
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, "vnd.android.document/directory");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    activity.startActivity(intent);
                } catch (Exception e) {
                    Toast.makeText(activity, "没有能打开文件夹的应用", Toast.LENGTH_LONG).show();
                }
            });
            return true;
        }
        activity.runOnUiThread(() -> Toast.makeText(activity,
            "这个文件夹在 App 私有工作区，系统文件管理器看不到；可以用「打开」查看文件",
            Toast.LENGTH_LONG).show());
        return true;
    }

    private File dir() {
        File base = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (base == null) base = new File(activity.getFilesDir(), "downloads");
        File d = new File(base, "shared");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    private File indexFile() {
        return new File(dir(), "_index.json");
    }

    /**
     * Android 10+ 额外导出一份到系统「下载/Claude工作台」。
     * App 私有目录里的 content:// 很多查看器（尤其 Google 系）不肯读，
     * 导出公共副本后文件管理器和查看器都能直接打开。
     */
    private String exportToPublic(File src, String name) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return "";
        Uri uri = null;
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, DownloadProvider.mimeOf(name));
            values.put(MediaStore.MediaColumns.RELATIVE_PATH,
                Environment.DIRECTORY_DOWNLOADS + "/Claude工作台");
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            uri = activity.getContentResolver()
                .insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) return "";
            try (InputStream in = new FileInputStream(src);
                 OutputStream out = activity.getContentResolver().openOutputStream(uri)) {
                if (out == null) throw new IOException("无法写入系统下载目录");
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            activity.getContentResolver().update(uri, done, null, null);
            return uri.toString();
        } catch (Exception e) {
            if (uri != null) {
                try { activity.getContentResolver().delete(uri, null, null); } catch (Exception ignored) { }
            }
            return "";
        }
    }

    private void deletePublic(String publicUri) {
        if (publicUri == null || publicUri.isEmpty()) return;
        try {
            activity.getContentResolver().delete(Uri.parse(publicUri), null, null);
        } catch (Exception ignored) {
        }
    }

    // 调用者持有 INDEX_LOCK，覆盖读、恢复以及依赖本次读取的修改。
    private JSONArray readIndex() throws IOException {
        File f = indexFile();
        byte[] bytes;
        try {
            bytes = Files.readAllBytes(f.toPath());
        } catch (NoSuchFileException missing) {
            return new JSONArray();
        }
        try {
            JSONTokener tokener = new JSONTokener(new String(bytes, StandardCharsets.UTF_8));
            JSONArray arr = new JSONArray(tokener);
            if (tokener.nextClean() != 0) throw new JSONException("下载记录末尾无效");
            return arr;
        } catch (JSONException corrupt) {
            File dir = f.getParentFile();
            File[] files = dir.listFiles();
            if (files == null) throw new IOException("无法读取下载目录");
            JSONArray recovered = recoverIndexFromDir(files);
            preserveCorruptIndex(dir, files, bytes);
            if (!writeIndex(recovered)) throw new IOException("无法保存恢复后的下载记录");
            return recovered;
        }
    }

    private void preserveCorruptIndex(File dir, File[] files, byte[] bytes) throws IOException {
        // 恢复写盘失败后可再次尝试；已有的相同备份（含旧版本留下的）可继续使用。
        for (File file : files) {
            if (!file.getName().startsWith("_index.json.bad-") || file.length() != bytes.length
                    || !Files.isRegularFile(file.toPath(), LinkOption.NOFOLLOW_LINKS)) continue;
            try {
                if (Arrays.equals(bytes, Files.readAllBytes(file.toPath()))) return;
            } catch (IOException ignored) {
                // 这份备份不可读，继续找其他备份，必要时创建新副本。
            }
        }
        File bad = File.createTempFile("_index.json.bad-", ".bak", dir);
        try (FileOutputStream out = new FileOutputStream(bad)) {
            out.write(bytes);
            out.getFD().sync();
        } catch (IOException e) {
            bad.delete();
            throw e;
        }
    }

    private JSONArray recoverIndexFromDir(File[] files) throws IOException {
        JSONArray out = new JSONArray();
        Arrays.sort(files, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
        for (File f : files) {
            if (f.getName().startsWith("_index.json")) continue;
            try {
                BasicFileAttributes st = Files.readAttributes(f.toPath(), BasicFileAttributes.class);
                if (!st.isRegularFile()) continue;
                JSONObject o = new JSONObject();
                o.put("name", f.getName());
                o.put("path", f.getAbsolutePath());
                o.put("size", st.size());
                o.put("mtime", st.lastModifiedTime().toMillis());
                out.put(o);
            } catch (NoSuchFileException gone) {
                // 目录枚举后该文件已被移除。
            } catch (JSONException e) {
                throw new IOException(e);
            }
        }
        return out;
    }

    private boolean writeIndex(JSONArray arr) {
        File f = indexFile();
        File tmp = new File(f.getParentFile(), "_index.json.tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(arr.toString().getBytes(StandardCharsets.UTF_8));
            try {
                out.getFD().sync();
            } catch (Exception ignored) {
                // 有些文件系统不支持 fsync；数据已写完，继续 rename，不因此丢索引。
            }
        } catch (Exception ignored) {
            //noinspection ResultOfMethodCallIgnored
            if (tmp.isFile()) tmp.delete();
            return false;
        }
        try {
            try {
                Files.move(tmp.toPath(), f.toPath(),
                    StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp.toPath(), f.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException | SecurityException e) {
            tmp.delete();
            return false;
        }
        return true;
    }

    private String norm(String p) {
        if (p == null) return "";
        if (p.startsWith("/") && !p.startsWith("//")) return p;
        return p.replace('/', '\\').toLowerCase(java.util.Locale.ROOT);
    }

    // 外部下载目录可能忽略大小写；保留名必须避免两个不同来源并发写同一目标。
    private String reservationKey(File file) {
        return file.getAbsolutePath().toLowerCase(java.util.Locale.ROOT);
    }

    public String list() {
        // 已安装的旧版工作台页面仍需要 JSON 数组。
        String result = listOrNull();
        return result == null ? "[]" : result;
    }

    public String listOrNull() {
        synchronized (INDEX_LOCK) {
            try {
                JSONArray arr = readIndex();
                JSONArray out = new JSONArray();
                boolean changed = false;
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    File f = new File(o.optString("path"));
                    BasicFileAttributes st;
                    try {
                        st = Files.readAttributes(f.toPath(), BasicFileAttributes.class);
                    } catch (NoSuchFileException gone) {
                        continue;
                    }
                    if (!st.isRegularFile()) continue;
                    long mtime = st.lastModifiedTime().toMillis();
                    if (o.optLong("size", -1) != st.size() || o.optLong("mtime", -1) != mtime) {
                        o.put("size", st.size());
                        o.put("mtime", mtime);
                        changed = true;
                    }
                    out.put(o);
                }
                if (changed || out.length() != arr.length()) writeIndex(out);
                return out.toString();
            } catch (IOException | JSONException | SecurityException e) {
                return null;
            }
        }
    }

    public void download(String url, String source, String name) {
        final URL origin = activity.currentDownloadOrigin();
        String key = norm(source);
        CompletableFuture<String> result = new CompletableFuture<>();
        CompletableFuture<String> existing = activeDownloads.putIfAbsent(key, result);
        (existing == null ? result : existing).thenAccept(error -> notifyPage(source, error.isEmpty(), error));
        if (existing != null) return;
        new Thread(() -> {
            String error = "";
            try {
                downloadInternal(origin, url, source, name);
            } catch (Exception e) {
                error = e.getMessage() == null || e.getMessage().isEmpty() ? "下载失败" : e.getMessage();
            } finally {
                activeDownloads.remove(key, result);
                result.complete(error);
            }
        }, "workbench-download").start();
    }

    /** 图片查看器长按保存：把 data URL 或 http(s) 图片地址保存到手机相册。 */
    public void saveImage(String source) {
        final URL origin = activity.currentDownloadOrigin();
        new Thread(() -> {
            boolean ok = false;
            String message;
            try {
                byte[] data = ImageSaver.load(origin, source);
                String mime = ImageSaver.sniffImageType(data);
                if (mime == null) throw new IOException("不是有效的图片");
                boolean gallery = ImageSaver.save(activity, data, mime, new Date());
                ok = true;
                message = gallery ? "已保存到相册" : "已保存到 App 图片目录（开启存储权限后可存入相册）";
            } catch (Exception e) {
                message = e.getMessage() == null || e.getMessage().isEmpty() ? "保存失败" : e.getMessage();
            }
            notifyImageSaved(ok, message);
        }, "workbench-save-image").start();
    }

    private void downloadInternal(URL origin, String url, String source, String name) throws Exception {
        HttpURLConnection conn = null;
        File part = null;
        File target = null;
        String publicUri = "";
        try {
            conn = WorkbenchDownloadConnection.open(origin, url);
            int code = conn.getResponseCode();
            if (code != HttpURLConnection.HTTP_OK) {
                String detail = "";
                try (InputStream es = conn.getErrorStream()) {
                    if (es != null) {
                        byte[] b = new byte[300];
                        int n = es.read(b);
                        if (n > 0) detail = new String(b, 0, n, StandardCharsets.UTF_8);
                    }
                } catch (Exception ignored) {
                }
                throw new IOException("HTTP " + code + (detail.isEmpty() ? "" : "：" + detail));
            }

            File staging = new File(dir(), ".workbench-downloads");
            Files.createDirectories(staging.toPath());
            part = File.createTempFile("download-", ".part", staging);
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(part)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }
            long expected = conn.getContentLengthLong();
            if (expected >= 0 && part.length() != expected) throw new IOException("下载内容不完整");
            synchronized (INDEX_LOCK) {
                target = uniqueFile(name, source);
                reservedNames.add(reservationKey(target));
            }
            publicUri = exportToPublic(part, target.getName());
            synchronized (INDEX_LOCK) {
                JSONArray arr = readIndex();
                JSONArray next = new JSONArray();
                String oldPublic = "";
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    if (norm(o.optString("source")).equals(norm(source))) {
                        oldPublic = o.optString("publicUri");
                        continue;
                    }
                    next.put(o);
                }
                JSONObject o = new JSONObject();
                o.put("source", source);
                o.put("name", target.getName());
                o.put("path", target.getAbsolutePath());
                o.put("size", part.length());
                o.put("mtime", System.currentTimeMillis());
                if (!oldPublic.isEmpty() && publicUri.isEmpty()) throw new IOException("无法更新系统下载目录中的旧文件");
                if (!publicUri.isEmpty()) o.put("publicUri", publicUri);
                next.put(o);
                File previous = null;
                if (target.isFile()) {
                    previous = File.createTempFile("previous-", ".bak", staging);
                    try {
                        Files.copy(target.toPath(), previous.toPath(), StandardCopyOption.REPLACE_EXISTING,
                            StandardCopyOption.COPY_ATTRIBUTES);
                    } catch (IOException e) {
                        previous.delete();
                        throw e;
                    }
                }
                boolean installed = false;
                try {
                    Files.move(part.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                    installed = true;
                    if (!writeIndex(next)) throw new IOException("无法保存下载记录");
                } catch (Exception e) {
                    if (installed && previous != null) {
                        Files.move(previous.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                    } else if (installed) {
                        Files.delete(target.toPath());
                    } else if (previous != null) {
                        previous.delete();
                    }
                    throw e;
                }
                if (previous != null) previous.delete();
                if (!publicUri.isEmpty()) deletePublic(oldPublic);
                publicUri = ""; // 索引已提交，保留新的公共副本。
            }
        } finally {
            if (conn != null) conn.disconnect();
            if (part != null) part.delete();
            deletePublic(publicUri);
            if (target != null) synchronized (INDEX_LOCK) {
                reservedNames.remove(reservationKey(target));
            }
        }
    }

    private File uniqueFile(String name, String source) throws IOException {
        File d = dir();
        String safe = name == null ? "download"
            : name.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
        if (safe.isEmpty() || safe.equals(".") || safe.equals("..")) safe = "download";
        if (safe.regionMatches(true, 0, "_index.json", 0, 11) || safe.equalsIgnoreCase(".workbench-downloads")) {
            safe = "download-" + safe;
        }
        File f = new File(d, safe);

        // 先检查来源：原来分配过 (2) 的文件不会因基础名称空出来而改名。
        JSONArray arr = readIndex();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null || !norm(o.optString("source")).equals(norm(source))) continue;
            File old = checkedFile(o.optString("path"));
            if (old != null && !reservedNames.contains(reservationKey(old))) return old;
        }
        if (!f.exists() && !reservedNames.contains(reservationKey(f))) return f;

        int dot = safe.lastIndexOf('.');
        String base = dot > 0 ? safe.substring(0, dot) : safe;
        String ext = dot > 0 ? safe.substring(dot) : "";
        for (int i = 2; ; i++) {
            File n = new File(d, base + " (" + i + ")" + ext);
            if (!n.exists() && !reservedNames.contains(reservationKey(n))) return n;
        }
    }

    private File checkedFile(String path) {
        try {
            File d = dir();
            String base = d.getCanonicalPath() + File.separator;
            File f = new File(path);
            String canonical = f.getCanonicalPath();
            if (!canonical.startsWith(base) || !f.isFile()) return null;
            return f;
        } catch (Exception e) {
            return null;
        }
    }

    public boolean open(String path) {
        File f = checkedFile(path);
        if (f == null) return false;
        String name = f.getName();
        int dot = name.lastIndexOf('.');
        String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase() : "";
        final String mimeType = DownloadProvider.mimeOf(name);
        boolean isApk = "apk".equals(ext);

        String publicUri = "";
        synchronized (INDEX_LOCK) {
            try {
                JSONArray arr = readIndex();
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o != null && norm(o.optString("path")).equals(norm(path))) {
                        publicUri = o.optString("publicUri");
                        break;
                    }
                }
            } catch (IOException | SecurityException ignored) {
                // 索引暂时不可读时仍可用 App 自己的 URI 打开文件。
            }
        }
        if (!publicUri.isEmpty()) {
            try (android.os.ParcelFileDescriptor p =
                     activity.getContentResolver().openFileDescriptor(Uri.parse(publicUri), "r")) {
                if (p == null) publicUri = "";
            } catch (Exception e) {
                publicUri = "";
            }
        }
        Uri uri = publicUri.isEmpty()
            ? Uri.parse("content://com.missyao.claudeworkbench.files/" + Uri.encode(name))
            : Uri.parse(publicUri);
        activity.runOnUiThread(() -> {
            // 安装 APK 需要本 App 有“安装未知应用”权限，否则系统安装器会直接拒绝
            if (isApk && Build.VERSION.SDK_INT >= 26
                    && !activity.getPackageManager().canRequestPackageInstalls()) {
                try {
                    android.content.Intent settings = new android.content.Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + activity.getPackageName()));
                    activity.startActivity(settings);
                    Toast.makeText(activity,
                        "请允许「Claude 工作台」安装未知应用，再点一次打开",
                        Toast.LENGTH_LONG).show();
                } catch (Exception e) {
                    Toast.makeText(activity, "请在系统设置里允许安装未知应用", Toast.LENGTH_LONG).show();
                }
                return;
            }

            android.content.Intent intent = new android.content.Intent(android.content.Intent.ACTION_VIEW);
            intent.setDataAndType(uri, mimeType);
            intent.addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.setClipData(ClipData.newRawUri("", uri));

            try {
                if (isApk) {
                    activity.startActivity(intent);
                } else {
                    activity.startActivity(android.content.Intent.createChooser(intent, "打开文件"));
                }
            } catch (ActivityNotFoundException e) {
                if (isApk) {
                    try {
                        android.content.Intent installer = new android.content.Intent(
                            android.content.Intent.ACTION_INSTALL_PACKAGE);
                        installer.setData(uri);
                        installer.addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        installer.setClipData(ClipData.newRawUri("", uri));
                        activity.startActivity(installer);
                        return;
                    } catch (Exception ignored) {
                    }
                }
                Toast.makeText(activity, "没有能打开这个文件的应用", Toast.LENGTH_LONG).show();
            } catch (Exception e) {
                Toast.makeText(activity, "打开失败：" + e.getMessage(), Toast.LENGTH_LONG).show();
            }
        });
        return true;
    }

    public boolean delete(String path) {
        synchronized (INDEX_LOCK) {
            File f = checkedFile(path);
            if (f == null) return false;
            try {
                JSONArray arr = readIndex();
                JSONArray next = new JSONArray();
                String publicUri = "";
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o != null && norm(o.optString("path")).equals(norm(path))) {
                        publicUri = o.optString("publicUri");
                    } else {
                        next.put(arr.opt(i));
                    }
                }
                if (next.length() == arr.length()) return f.delete();
                File staging = new File(f.getParentFile(), ".workbench-downloads");
                Files.createDirectories(staging.toPath());
                File removed = File.createTempFile("deleted-", ".part", staging);
                try {
                    Files.move(f.toPath(), removed.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                } catch (IOException e) {
                    removed.delete();
                    throw e;
                }
                if (!writeIndex(next)) {
                    Files.move(removed.toPath(), f.toPath(), StandardCopyOption.ATOMIC_MOVE);
                    return false;
                }
                removed.delete();
                deletePublic(publicUri);
                return true;
            } catch (IOException | SecurityException e) {
                return false;
            }
        }
    }

    private void evaluateOnPage(String js) {
        activity.runOnUiThread(() -> {
            if (activity.webView != null) {
                activity.webView.evaluateJavascript(js, null);
            }
        });
    }

    private void notifyPage(String source, boolean ok, String error) {
        evaluateOnPage("window.__onDownloadComplete&&window.__onDownloadComplete(" +
            JSONObject.quote(source) + "," + ok + "," + JSONObject.quote(error) + ")");
    }

    private void notifyImageSaved(boolean ok, String message) {
        evaluateOnPage("window.__onImageSaved&&window.__onImageSaved(" +
            ok + "," + JSONObject.quote(message) + ")");
    }
}
