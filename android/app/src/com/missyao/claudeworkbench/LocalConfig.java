package com.missyao.claudeworkbench;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;
import org.json.JSONException;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.StandardCopyOption;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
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
    private static final int MAX_KEYS = 20;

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

    private static void put(JSONObject o, String name, Object value) {
        try {
            o.put(name, value);
        } catch (Exception ignored) {
        }
    }

    /** 与电脑端一致：deepseek.com 及其子域名视为官方接口。 */
    public static boolean isOfficialBase(String base) {
        try {
            URL u = new URL(String.valueOf(base == null ? "" : base).trim());
            String host = u.getHost();
            if (host == null) return false;
            host = host.toLowerCase(Locale.ROOT);
            return host.equals("deepseek.com") || host.endsWith(".deepseek.com");
        } catch (Exception e) {
            return false;
        }
    }

    /** 与电脑端一致：Key 标识取 SHA-256 前 12 位，界面只看到尾号，不把完整 Key 发回页面。 */
    private static String sha12(String text) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] hash = md.digest(text.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(12);
            for (int i = 0; i < 6; i++) {
                int v = hash[i] & 0xff;
                sb.append(Character.forDigit(v >> 4, 16)).append(Character.forDigit(v & 15, 16));
            }
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private static String keyId(String key) {
        return sha12(key);
    }

    private static String keyId(String key, String baseUrl) {
        return baseUrl == null || baseUrl.isEmpty() ? sha12(key) : sha12(baseUrl + "\0" + key);
    }

    private static String keyHint(String key) {
        return key.length() >= 8 ? "尾号 " + key.substring(key.length() - 4) : "";
    }

    /** 一条已保存的 Key：官方 Key 沿用默认地址和当前官方模型；非官方 Key 记录接口地址、模型、已勾选模型列表与计费设置。 */
    private static final class KeyEntry {
        final String key;
        final String provider;
        final String baseUrl;
        final String model;
        final List<String> models;
        final JSONObject billing;

        KeyEntry(String key, String provider, String baseUrl, String model) {
            this(key, provider, baseUrl, model, null, null);
        }

        KeyEntry(String key, String provider, String baseUrl, String model, JSONArray modelsInput, JSONObject billingInput) {
            this.key = key;
            this.provider = provider;
            this.baseUrl = baseUrl;
            this.model = model;
            if ("relay".equals(provider)) {
                JSONArray norm = PhoneKeyTools.normalizeRelayModels(modelsInput, model);
                List<String> list = new ArrayList<>();
                for (int i = 0; i < norm.length(); i++) {
                    String item = norm.optString(i, "").trim();
                    if (!item.isEmpty() && !list.contains(item)) list.add(item);
                }
                this.models = list;
                this.billing = PhoneKeyTools.normalizeRelayBilling(billingInput);
            } else {
                this.models = new ArrayList<>();
                this.billing = null;
            }
        }

        boolean relay() {
            return "relay".equals(provider);
        }

        String id() {
            return relay() ? keyId(key, baseUrl) : keyId(key);
        }

        JSONArray modelsJson() {
            JSONArray arr = new JSONArray();
            for (String item : models) {
                if (item != null && !item.isEmpty()) arr.put(item);
            }
            return arr;
        }
    }

    private static JSONObject copyJson(JSONObject value) {
        if (value == null) return new JSONObject();
        try {
            return new JSONObject(value.toString());
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private static KeyEntry currentEntry(String key, String base, String model) {
        String cleanKey = key == null ? "" : key.trim();
        if (cleanKey.isEmpty() || cleanKey.length() > 512 || PhoneKeyTools.containsSpaceOrControl(cleanKey)) return null;
        String b = base == null ? "" : base.trim();
        String m = model == null ? "" : model.trim();
        if (b.isEmpty()) b = DEFAULT_BASE_URL;
        if (m.isEmpty()) m = DEFAULT_MODEL;
        if (isOfficialBase(b)) return new KeyEntry(cleanKey, "official", DEFAULT_BASE_URL, "");
        PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(b);
        if (norm.error.isEmpty() && m.length() <= 200 && !PhoneKeyTools.containsSpaceOrControl(m)) {
            return new KeyEntry(cleanKey, "relay", norm.value, m);
        }
        return new KeyEntry(cleanKey, "official", DEFAULT_BASE_URL, "");
    }

    private static List<KeyEntry> savedEntries(SharedPreferences p) {
        String currentKey = p.getString("api_key", "").trim();
        String currentBase = p.getString("base_url", DEFAULT_BASE_URL).trim();
        String currentModel = p.getString("model", DEFAULT_MODEL).trim();
        if (currentBase.isEmpty()) currentBase = DEFAULT_BASE_URL;
        if (currentModel.isEmpty()) currentModel = DEFAULT_MODEL;
        KeyEntry active = currentEntry(currentKey, currentBase, currentModel);
        LinkedHashMap<String, KeyEntry> map = new LinkedHashMap<>();
        try {
            JSONArray stored = new JSONArray(p.getString("api_keys", "[]"));
            for (int i = 0; i < stored.length() && map.size() < MAX_KEYS; i++) {
                Object item = stored.opt(i);
                String key = "";
                String provider = "official";
                String base = "";
                String model = "";
                JSONArray storedModels = null;
                JSONObject storedBilling = null;
                if (item instanceof JSONObject) {
                    JSONObject o = (JSONObject) item;
                    key = o.optString("key", "").trim();
                    if ("relay".equals(o.optString("provider", ""))) {
                        provider = "relay";
                        base = o.optString("baseUrl", "").trim();
                        model = o.optString("model", "").trim();
                        storedModels = o.optJSONArray("models");
                        storedBilling = o.optJSONObject("billing");
                    }
                } else if (item instanceof String) {
                    String legacy = ((String) item).trim();
                    if (legacy.isEmpty()) continue;
                    if (active != null && legacy.equals(active.key)) {
                        key = active.key;
                        provider = active.provider;
                        base = active.baseUrl;
                        model = active.model;
                    } else {
                        key = legacy;
                    }
                } else {
                    continue;
                }
                if (key.isEmpty() || key.length() > 512 || PhoneKeyTools.containsSpaceOrControl(key)) continue;
                KeyEntry entry;
                if ("relay".equals(provider)) {
                    PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(base);
                    PhoneKeyTools.TextCheck clean = PhoneKeyTools.cleanRelayModel(model);
                    if (!norm.error.isEmpty() || !clean.error.isEmpty()) continue;
                    entry = new KeyEntry(key, "relay", norm.value, clean.value, storedModels, storedBilling);
                } else {
                    entry = new KeyEntry(key, "official", DEFAULT_BASE_URL, "");
                }
                String id = entry.id();
                if (!id.isEmpty() && !map.containsKey(id)) map.put(id, entry);
            }
        } catch (Exception ignored) { /* 损坏的列表按空处理，仍会补入当前 Key */ }
        if (active != null) {
            String activeId = active.id();
            if (!activeId.isEmpty() && !map.containsKey(activeId)) {
                LinkedHashMap<String, KeyEntry> next = new LinkedHashMap<>();
                next.put(activeId, active);
                for (Map.Entry<String, KeyEntry> e : map.entrySet()) {
                    if (next.size() >= MAX_KEYS) break;
                    if (!next.containsKey(e.getKey())) next.put(e.getKey(), e.getValue());
                }
                return new ArrayList<>(next.values());
            }
        }
        return new ArrayList<>(map.values());
    }

    private static JSONArray entriesJson(List<KeyEntry> entries) {
        JSONArray arr = new JSONArray();
        for (KeyEntry entry : entries) {
            JSONObject o = new JSONObject();
            put(o, "key", entry.key);
            put(o, "provider", entry.relay() ? "relay" : "official");
            if (entry.relay()) {
                put(o, "baseUrl", entry.baseUrl);
                put(o, "model", entry.model);
                put(o, "models", entry.modelsJson());
                put(o, "billing", copyJson(entry.billing));
            }
            arr.put(o);
        }
        return arr;
    }

    /** 当前 Key 的脱敏信息：只返回尾号、类型；非官方 Key 附带接口地址与模型。 */
    public static synchronized String apiKeyInfoJson(Context c) {
        JSONObject root = new JSONObject();
        put(root, "ok", true);
        String key = apiKey(c);
        if (key.isEmpty()) {
            put(root, "configured", false);
            put(root, "hint", "");
            put(root, "provider", "");
            return root.toString();
        }
        String base = baseUrl(c);
        String model = model(c);
        boolean official = isOfficialBase(base);
        put(root, "configured", true);
        put(root, "hint", keyHint(key));
        put(root, "provider", official ? "official" : "relay");
        if (!official) {
            PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(base);
            put(root, "baseUrl", norm.error.isEmpty() ? norm.value : base);
            put(root, "model", model);
            KeyEntry active = currentEntry(key, base, model);
            KeyEntry stored = null;
            if (active != null) {
                String id = active.id();
                for (KeyEntry entry : savedEntries(prefs(c))) {
                    if (id.equals(entry.id())) {
                        stored = entry;
                        break;
                    }
                }
            }
            KeyEntry meta = stored != null ? stored : active;
            JSONArray models = meta != null
                ? PhoneKeyTools.normalizeRelayModels(meta.modelsJson(), model)
                : PhoneKeyTools.normalizeRelayModels(null, model);
            put(root, "models", models);
            put(root, "billing", meta != null && meta.billing != null
                ? copyJson(meta.billing) : PhoneKeyTools.normalizeRelayBilling(null));
        }
        return root.toString();
    }

    public static String activeKeyId(Context c) {
        String key = apiKey(c);
        if (key.isEmpty()) return "";
        KeyEntry current = currentEntry(key, baseUrl(c), model(c));
        return current == null ? "" : current.id();
    }

    /** 余额弹窗切换菜单使用的列表（JSON 字符串）：只含 id、尾号、类型和是否为当前 Key，不含完整密钥。 */
    public static synchronized String apiKeysJson(Context c) {
        SharedPreferences p = prefs(c);
        List<KeyEntry> entries = savedEntries(p);
        String activeId = activeKeyId(c);
        JSONObject root = new JSONObject();
        JSONArray list = new JSONArray();
        for (KeyEntry entry : entries) {
            String id = entry.id();
            JSONObject item = new JSONObject();
            put(item, "id", id);
            put(item, "hint", keyHint(entry.key));
            put(item, "active", !activeId.isEmpty() && id.equals(activeId));
            put(item, "provider", entry.relay() ? "relay" : "official");
            if (entry.relay()) {
                put(item, "baseUrl", entry.baseUrl);
                put(item, "model", entry.model);
                put(item, "models", entry.modelsJson());
                put(item, "billing", copyJson(entry.billing));
            }
            list.put(item);
        }
        put(root, "activeId", activeId);
        put(root, "keys", list);
        return root.toString();
    }

    /** 切换当前 Key：恢复该 Key 对应的接口地址与模型（官方 Key 保留当前官方模型）；只接受本机已保存的标识。 */
    public static synchronized boolean switchApiKey(Context c, String id) {
        if (id == null || id.isEmpty()) return false;
        SharedPreferences p = prefs(c);
        List<KeyEntry> entries = savedEntries(p);
        KeyEntry target = null;
        for (KeyEntry entry : entries) {
            if (id.equals(entry.id())) {
                target = entry;
                break;
            }
        }
        if (target == null) return false;
        String currentKey = p.getString("api_key", "").trim();
        String currentBase = baseUrl(c);
        String currentModel = model(c);
        String newBase;
        String newModel;
        if (target.relay()) {
            newBase = target.baseUrl;
            newModel = target.model;
        } else {
            newBase = DEFAULT_BASE_URL;
            newModel = isOfficialBase(currentBase) && !currentModel.isEmpty() ? currentModel : DEFAULT_MODEL;
        }
        if (currentKey.equals(target.key) && currentBase.equals(newBase) && currentModel.equals(newModel)) {
            return true;
        }
        p.edit()
            .putString("api_key", target.key)
            .putString("base_url", newBase)
            .putString("model", newModel)
            .putString("api_keys", entriesJson(entries).toString())
            .apply();
        settingsRevision++;
        return true;
    }

    /** 切换同步失败时把配置恢复到切换前的 Key/地址/模型。 */
    public static synchronized boolean restoreActive(Context c, String id, String baseUrl, String model) {
        if (id == null || id.isEmpty()) return false;
        SharedPreferences p = prefs(c);
        List<KeyEntry> entries = savedEntries(p);
        KeyEntry target = null;
        for (KeyEntry entry : entries) {
            if (id.equals(entry.id())) {
                target = entry;
                break;
            }
        }
        if (target == null) return false;
        String b = baseUrl == null || baseUrl.trim().isEmpty() ? DEFAULT_BASE_URL : baseUrl.trim();
        String m = model == null || model.trim().isEmpty() ? DEFAULT_MODEL : model.trim();
        p.edit()
            .putString("api_key", target.key)
            .putString("base_url", b)
            .putString("model", m)
            .putString("api_keys", entriesJson(entries).toString())
            .apply();
        settingsRevision++;
        return true;
    }

    /** 保存并切换到新 Key；官方 Key 使用官方地址和默认模型（当前已是官方接口时保留自定义官方模型）。 */
    public static synchronized void saveKey(Context c, String apiKey, String provider, String baseUrl,
                                            String model, JSONArray models, JSONObject billing) {
        SharedPreferences p = prefs(c);
        String cleanKey = apiKey == null ? "" : apiKey.trim();
        String curBase = baseUrl(c);
        String curModel = model(c);
        String eff = effort(c);
        String prov;
        String newBase;
        String newModel;
        if ("relay".equals(provider)) {
            PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(baseUrl);
            PhoneKeyTools.TextCheck clean = PhoneKeyTools.cleanRelayModel(model);
            if (norm.error.isEmpty() && clean.error.isEmpty()) {
                prov = "relay";
                newBase = norm.value;
                newModel = clean.value;
            } else {
                prov = "official";
                newBase = DEFAULT_BASE_URL;
                newModel = DEFAULT_MODEL;
            }
        } else {
            prov = "official";
            newBase = DEFAULT_BASE_URL;
            newModel = isOfficialBase(curBase) && !curModel.isEmpty() ? curModel : DEFAULT_MODEL;
        }
        List<KeyEntry> previous = savedEntries(p);
        // 原生配置窗口只改 Key/地址/模型时不丢失网页弹窗里保存过的多模型与计费设置
        JSONArray useModels = models;
        JSONObject useBilling = billing;
        if ("relay".equals(prov) && !cleanKey.isEmpty() && useModels == null && useBilling == null) {
            String id = keyId(cleanKey, newBase);
            for (KeyEntry old : previous) {
                if (id.equals(old.id())) {
                    useModels = old.modelsJson();
                    useBilling = copyJson(old.billing);
                    break;
                }
            }
        }
        KeyEntry entry = new KeyEntry(cleanKey, prov, newBase, newModel,
            "relay".equals(prov) ? useModels : null, "relay".equals(prov) ? useBilling : null);
        List<KeyEntry> next = new ArrayList<>();
        if (!cleanKey.isEmpty()) next.add(entry);
        String newId = entry.id();
        for (KeyEntry old : previous) {
            if (next.size() >= MAX_KEYS) break;
            if (!newId.isEmpty() && newId.equals(old.id())) continue;
            boolean duplicate = false;
            for (KeyEntry kept : next) {
                if (kept.id().equals(old.id())) {
                    duplicate = true;
                    break;
                }
            }
            if (!duplicate) next.add(old);
        }
        p.edit()
            .putString("api_key", cleanKey)
            .putString("api_keys", entriesJson(next).toString())
            .putString("base_url", newBase)
            .putString("model", newModel)
            .putString("effort", eff)
            .apply();
        settingsRevision++;
    }

    public static synchronized void saveKey(Context c, String apiKey, String provider, String baseUrl, String model) {
        saveKey(c, apiKey, provider, baseUrl, model, null, null);
    }

    /** 更新当前非官方 Key 的计费设置与已勾选模型（不改接口地址和默认模型）。 */
    public static synchronized boolean updateRelayBilling(Context c, JSONArray modelsInput, JSONObject billingInput) {
        SharedPreferences p = prefs(c);
        String key = apiKey(c);
        if (key.isEmpty() || key.length() > 512 || PhoneKeyTools.containsSpaceOrControl(key)) return false;
        String rawBase = baseUrl(c);
        if (isOfficialBase(rawBase)) return false;
        PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(rawBase);
        if (!norm.error.isEmpty()) return false;
        String currentModel = model(c);
        PhoneKeyTools.TextCheck clean = PhoneKeyTools.cleanRelayModel(currentModel);
        if (!clean.error.isEmpty()) return false;
        List<KeyEntry> entries = savedEntries(p);
        String id = keyId(key, norm.value);
        JSONArray models = modelsInput;
        if (models == null) {
            for (KeyEntry entry : entries) {
                if (id.equals(entry.id())) {
                    models = entry.modelsJson();
                    break;
                }
            }
        }
        KeyEntry updated = new KeyEntry(key, "relay", norm.value, clean.value, models, billingInput);
        List<KeyEntry> next = new ArrayList<>();
        next.add(updated);
        for (KeyEntry entry : entries) {
            if (next.size() >= MAX_KEYS) break;
            if (id.equals(entry.id())) continue;
            next.add(entry);
        }
        p.edit().putString("api_keys", entriesJson(next).toString()).apply();
        return true;
    }

    /** 删除本机已保存的非当前 Key；返回与电脑端接口同形的 JSON 字符串。 */
    public static synchronized String deleteApiKey(Context c, String id) {
        JSONObject out = new JSONObject();
        String cleanId = id == null ? "" : id.trim();
        if (!cleanId.matches("[a-f0-9]{12}")) {
            put(out, "ok", false);
            put(out, "error", "API Key 标识无效");
            return out.toString();
        }
        SharedPreferences p = prefs(c);
        List<KeyEntry> entries = savedEntries(p);
        String activeId = activeKeyId(c);
        int index = -1;
        for (int i = 0; i < entries.size(); i++) {
            if (cleanId.equals(entries.get(i).id())) {
                index = i;
                break;
            }
        }
        if (index < 0) {
            put(out, "ok", false);
            put(out, "error", "找不到这个 API Key，请刷新列表后重试。");
            return out.toString();
        }
        if (activeId.equals(cleanId)) {
            put(out, "ok", false);
            put(out, "error", "当前正在使用的 Key 不能删除，请先切换到其他 Key。");
            return out.toString();
        }
        entries.remove(index);
        p.edit().putString("api_keys", entriesJson(entries).toString()).apply();
        put(out, "ok", true);
        put(out, "activeId", activeId);
        return out.toString();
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
