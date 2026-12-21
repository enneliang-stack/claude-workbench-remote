package com.missyao.claudeworkbench;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;

import org.json.JSONObject;
import org.json.JSONTokener;
import org.json.JSONException;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.StandardCopyOption;
import java.util.Arrays;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * 手机本机模式的配置：DeepSeek 地址/Key/模型、工作区、存储权限。
 * Key 只存在 App 私有目录和 proot 的 /root/.claude/settings.json 里。
 */
public final class LocalConfig {
    private static final String PREFS = "local";
    // 新进程启动时 startServer 总会同步。热进入只处理本进程里尚未落到 CLI 的设置。
    private static volatile long settingsRevision;
    private static volatile long appliedRevision;

    public static final String DEFAULT_BASE_URL = "https://api.deepseek.com/anthropic";
    public static final String DEFAULT_MODEL = "deepseek-flash[1m]";
    public static final String DEFAULT_EFFORT = "low";
    private static final int AUTO_COMPACT_WINDOW = 545000;

    private LocalConfig() {
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static String apiKey(Context c) {
        return prefs(c).getString("api_key", "").trim();
    }

    public static String baseUrl(Context c) {
        String v = prefs(c).getString("base_url", DEFAULT_BASE_URL).trim();
        return v.isEmpty() ? DEFAULT_BASE_URL : v;
    }

    public static String model(Context c) {
        String v = prefs(c).getString("model", DEFAULT_MODEL).trim();
        return v.isEmpty() ? DEFAULT_MODEL : v;
    }

    public static String effort(Context c) {
        return prefs(c).getString("effort", DEFAULT_EFFORT).trim();
    }

    /** 2.3.0 起手机端默认低档位；老用户从 max 迁移一次。 */
    public static void ensureDefaultEffort(Context c) {
        SharedPreferences p = prefs(c);
        if (!p.getBoolean("effort_default_low_v230", false)) {
            p.edit()
                .putString("effort", DEFAULT_EFFORT)
                .putBoolean("effort_default_low_v230", true)
                .apply();
        }
    }

    public static boolean isConfigured(Context c) {
        return !apiKey(c).isEmpty();
    }

    public static synchronized void save(Context c, String apiKey, String baseUrl, String model, String effort) {
        prefs(c).edit()
            .putString("api_key", apiKey == null ? "" : apiKey.trim())
            .putString("base_url", baseUrl == null ? DEFAULT_BASE_URL : baseUrl.trim())
            .putString("model", model == null ? DEFAULT_MODEL : model.trim())
            .putString("effort", effort == null ? "" : effort.trim())
            .apply();
        settingsRevision++;
    }

    static boolean settingsChanged() {
        return appliedRevision != settingsRevision;
    }

    public static boolean tsEnabled(Context c) {
        return prefs(c).getBoolean("ts_enabled", false);
    }

    public static void setTsEnabled(Context c, boolean enabled) {
        prefs(c).edit().putBoolean("ts_enabled", enabled).apply();
    }

    public static String tsAuthKey(Context c) {
        return prefs(c).getString("ts_auth_key", "").trim();
    }

    public static String tsPcUrl(Context c) {
        return prefs(c).getString("ts_pc_url", "").trim();
    }

    /**
     * 内置 tsnet 的中继策略：
     * 空 = 智能（有全局 IPv6 时自动，IPv4-only 时用 2/SFO）；
     * 2 = 始终强制 SFO；其他数字 = 强制该区域。
     */
    public static String tsDerp(Context c) {
        return prefs(c).getString("ts_derp", "").trim();
    }

    public static void setTsDerp(Context c, String derp) {
        prefs(c).edit().putString("ts_derp", derp == null ? "" : derp.trim()).apply();
    }

    /** 正在运行的 tsproxy 实际使用的 DERP（空字符串=自动）；缺失表示未知。 */
    public static String tsDerpEffective(Context c) {
        return prefs(c).getString("ts_derp_effective", null);
    }

    public static void setTsDerpEffective(Context c, String derp) {
        prefs(c).edit().putString("ts_derp_effective", derp == null ? "" : derp.trim()).apply();
    }

    public static void clearTsDerpEffective(Context c) {
        prefs(c).edit().remove("ts_derp_effective").apply();
    }

    /** 2.4.103 起空值代表智能策略；把旧版默认的 "2" 迁移成空一次。 */
    public static void ensureDerpPolicy(Context c) {
        SharedPreferences p = prefs(c);
        if (p.getBoolean("ts_derp_policy_v1", false)) return;
        String current = p.getString("ts_derp", "").trim();
        SharedPreferences.Editor e = p.edit();
        if ("2".equals(current)) e.putString("ts_derp", "");
        e.putBoolean("ts_derp_policy_v1", true).apply();
    }

    public static void saveTs(Context c, String authKey, String pcUrl) {
        prefs(c).edit()
            .putString("ts_auth_key", authKey == null ? "" : authKey.trim())
            .putString("ts_pc_url", pcUrl == null ? "" : pcUrl.trim())
            .apply();
    }

    /** 内置代理要连的电脑 origin，例如 http://100.x.x.x:4711 或 https://xxx.ts.net */
    public static String tsTargetUrl(Context c) {
        try {
            Uri u = Uri.parse(tsPcUrl(c));
            if (u.getScheme() == null || u.getHost() == null) return "";
            int port = u.getPort();
            return u.getScheme() + "://" + u.getHost() + (port > 0 ? ":" + port : "");
        } catch (Exception e) {
            return "";
        }
    }

    /** WebView 实际加载的本地代理地址，路径/查询/电脑 token 原样保留。 */
    public static String tsLocalUrl(Context c) {
        try {
            Uri u = Uri.parse(tsPcUrl(c));
            if (u.getHost() == null) return "";
            String path = u.getEncodedPath();
            if (path == null || path.isEmpty() || "/".equals(path)) path = "/m/index.html";
            String query = u.getEncodedQuery();
            return "http://127.0.0.1:" + LocalEngine.TS_PROXY_PORT + path
                + (query == null || query.isEmpty() ? "" : "?" + query);
        } catch (Exception e) {
            return "";
        }
    }

    /** 上次探活出的控制面可用 IPv4（逗号分隔）。 */
    public static String tsControlIps(Context c) {
        return prefs(c).getString("ts_control_ips", "");
    }

    public static String tsControlIpsNet(Context c) {
        return prefs(c).getString("ts_control_ips_net", "");
    }

    public static long tsControlIpsAt(Context c) {
        return prefs(c).getLong("ts_control_ips_at", 0);
    }

    public static void saveTsControlIps(Context c, String net, String ips) {
        prefs(c).edit()
            .putString("ts_control_ips", ips == null ? "" : ips)
            .putString("ts_control_ips_net", net == null ? "" : net)
            .putLong("ts_control_ips_at", System.currentTimeMillis())
            .apply();
    }

    public static boolean hasAllFilesAccess(Context c) {
        if (Build.VERSION.SDK_INT >= 30) {
            return Environment.isExternalStorageManager();
        }
        return c.checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE)
            == android.content.pm.PackageManager.PERMISSION_GRANTED;
    }

    /** proot 里 /sdcard 对应哪里：有全盘权限就用公共存储，否则用 App 专属外部目录。 */
    public static File externalRoot(Context c) {
        if (Build.VERSION.SDK_INT >= 30 && Environment.isExternalStorageManager()) {
            return Environment.getExternalStorageDirectory();
        }
        File ext = c.getExternalFilesDir(null);
        return ext != null ? ext : new File(c.getFilesDir(), "linux/workspace");
    }

    interface ConfigEdit {
        void apply(JSONObject root) throws JSONException;
    }

    private static byte[] readConfig(File file) throws IOException {
        try {
            return Files.readAllBytes(file.toPath());
        } catch (NoSuchFileException missing) {
            return null;
        }
    }

    static void updateJson(File original, ConfigEdit edit) throws IOException, JSONException {
        // 已有符号链接仍指向原来的文件，避免用 rename 把链接本身覆盖。
        File file = original.getCanonicalFile();
        Files.createDirectories(file.getParentFile().toPath());
        for (int attempt = 0; attempt < 3; attempt++) {
            byte[] before = readConfig(file);
            JSONObject root = new JSONObject();
            if (before != null) {
                String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(before)).toString();
                JSONTokener parser = new JSONTokener(text);
                try {
                    root = new JSONObject(parser);
                    if (parser.nextClean() != 0) throw new JSONException("trailing data");
                } catch (JSONException malformed) {
                    // Android JSONTokener 的原始异常可能包含整份配置和 API Key。
                    throw new IOException("配置格式无效，已保留原文件：" + file.getName());
                }
            }
            String previous = root.toString();
            edit.apply(root);
            if (before != null && previous.equals(root.toString())) return;
            File tmp = File.createTempFile(".workbench-config-", ".tmp", file.getParentFile());
            try {
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    out.write(root.toString(2).getBytes(StandardCharsets.UTF_8));
                    out.getFD().sync();
                }
                // CLI 也维护项目记录，准备临时文件期间有新写入就用最新内容重新合并。
                if (!Arrays.equals(before, readConfig(file))) continue;
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING);
                return;
            } finally {
                tmp.delete();
            }
        }
        throw new IOException("配置正在被其他进程更新：" + file.getName());
    }

    private static String haikuModel(String model) {
        String m = model == null ? "" : model.trim();
        int i = m.indexOf('[');
        if (i > 0) m = m.substring(0, i).trim();
        return m.isEmpty() ? "deepseek-flash" : m;
    }

    /** 写入 proot 里的 ~/.claude/settings.json，Claude Code 和本地服务端都读这一份。 */
    public static void writeClaudeSettings(Context c, File alpineDir) throws IOException, JSONException {
        long revision;
        String key, base, model, effort;
        synchronized (LocalConfig.class) {
            revision = settingsRevision;
            key = apiKey(c);
            base = baseUrl(c);
            model = model(c);
            effort = effort(c);
        }
        writeSettings(alpineDir, key, base, model, effort);
        appliedRevision = revision;
    }

    static void writeSettings(File alpineDir, String key, String base, String model, String effort)
            throws IOException, JSONException {
        File file = new File(new File(alpineDir, "root/.claude"), "settings.json");
        updateJson(file, root -> {
            JSONObject env = root.optJSONObject("env");
            if (env == null) {
                env = new JSONObject();
                root.put("env", env);
            }
            env.put("ANTHROPIC_BASE_URL", base);
            env.put("ANTHROPIC_AUTH_TOKEN", key);
            env.put("ANTHROPIC_MODEL", model);
            env.put("ANTHROPIC_DEFAULT_OPUS_MODEL", model);
            env.put("ANTHROPIC_DEFAULT_SONNET_MODEL", model);
            env.put("ANTHROPIC_DEFAULT_HAIKU_MODEL", haikuModel(model));
            env.put("ANTHROPIC_SMALL_FAST_MODEL", haikuModel(model));
            env.put("CLAUDE_CODE_SUBAGENT_MODEL", haikuModel(model));
            env.remove("ANTHROPIC_API_KEY");
            env.put("CLAUDE_CODE_AUTO_COMPACT_WINDOW", String.valueOf(AUTO_COMPACT_WINDOW));
            env.put("DISABLE_AUTOUPDATER", "1");
            env.put("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
            // Alpine 用系统 ripgrep（musl），避免官方内置 ripgrep 的 glibc 依赖
            env.put("USE_BUILTIN_RIPGREP", "0");
            if (effort.isEmpty()) env.remove("CLAUDE_CODE_EFFORT_LEVEL");
            else env.put("CLAUDE_CODE_EFFORT_LEVEL", effort);
            // 与电脑端一致：终端直接运行 claude 时按规范模型名读取各自的自动压缩窗口，
            // Flash 和 Pro 两档都对齐，避免只命中 Flash 或沿用旧值。
            JSONObject modelSettings = root.optJSONObject("modelSettings");
            if (modelSettings == null && !root.has("modelSettings")) {
                modelSettings = new JSONObject();
                root.put("modelSettings", modelSettings);
            }
            if (modelSettings != null) {
                for (String name : new String[]{"deepseek-flash", "deepseek-v4-pro"}) {
                    JSONObject setting = modelSettings.optJSONObject(name);
                    if (setting == null) {
                        if (modelSettings.has(name)) continue;
                        setting = new JSONObject();
                        modelSettings.put(name, setting);
                    }
                    setting.put("autoCompactWindow", AUTO_COMPACT_WINDOW);
                }
            }
            // 服务端通过临时 --settings 跳过 WebFetch 域名预检，个人配置保持原样。
        });
    }

    /** 预置首次启动引导，避免 headless 模式卡在欢迎/信任界面。 */
    public static void writeClaudeJson(Context c, File alpineDir) throws IOException, JSONException {
        File file = new File(alpineDir, "root/.claude.json");
        updateJson(file, root -> {
            root.put("hasCompletedOnboarding", true);
            root.put("hasSeenTasksHint", true);
            if (!root.has("theme")) root.put("theme", "dark");
            if (!root.has("numStartups")) root.put("numStartups", 1);
            JSONObject projects = root.optJSONObject("projects");
            if (projects == null) {
                projects = new JSONObject();
                root.put("projects", projects);
            }
            for (String dir : new String[]{"/workspace", "/sdcard"}) {
                JSONObject p = projects.optJSONObject(dir);
                if (p == null) {
                    p = new JSONObject();
                    projects.put(dir, p);
                }
                p.put("hasTrustDialogAccepted", true);
                p.put("hasCompletedProjectOnboarding", true);
            }
        });
    }
}
