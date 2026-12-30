package com.missyao.claudeworkbench;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.InterruptedIOException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.zip.GZIPInputStream;
import java.util.zip.InflaterInputStream;

/**
 * 手机本机模式的非官方 API Key 工具：地址/模型校验、模型列表、保存前验证、余额查询。
 * 行为与电脑端 server.js 对应逻辑保持一致；不保存密钥，密钥由调用方从 LocalConfig 传入。
 */
final class PhoneKeyTools {
    private static final int MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

    private PhoneKeyTools() {
    }

    static final class TextCheck {
        final String value;
        final String error;

        TextCheck(String value, String error) {
            this.value = value;
            this.error = error;
        }
    }

    private static final class Response {
        final int status;
        final String body;

        Response(int status, String body) {
            this.status = status;
            this.body = body;
        }

        boolean ok() {
            return status >= 200 && status < 300;
        }
    }

    // ------------------------------------------------------------ 本地格式校验

    static TextCheck normalizeRelayBaseUrl(String value) {
        String text = value == null ? "" : value.trim();
        if (text.isEmpty()) return new TextCheck("", "请填写接口地址（Base URL）。");
        if (!text.matches("(?i)^https?://.*")) return new TextCheck("", "接口地址需要以 http:// 或 https:// 开头。");
        URL url;
        try {
            url = new URL(text);
        } catch (Exception e) {
            return new TextCheck("", "接口地址格式不正确。");
        }
        String protocol = url.getProtocol() == null ? "" : url.getProtocol().toLowerCase(Locale.ROOT);
        String host = url.getHost() == null ? "" : url.getHost();
        if (!("http".equals(protocol) || "https".equals(protocol)) || host.isEmpty()) {
            return new TextCheck("", "接口地址格式不正确。");
        }
        String userInfo = url.getUserInfo();
        if (userInfo != null && !userInfo.isEmpty()) {
            return new TextCheck("", "接口地址里不要包含用户名或密码。");
        }
        StringBuilder origin = new StringBuilder(protocol).append("://").append(host);
        int port = url.getPort();
        if (port > 0 && !(("http".equals(protocol) && port == 80) || ("https".equals(protocol) && port == 443))) {
            origin.append(':').append(port);
        }
        String path = url.getPath() == null ? "" : url.getPath();
        path = path.replaceAll("/+$", "");
        path = path.replaceAll("(?i)/v1/messages$", "").replaceAll("(?i)/v1$", "").replaceAll("/+$", "");
        String baseUrl = origin + path;
        if (LocalConfig.isOfficialBase(baseUrl)) {
            return new TextCheck("", "这是 DeepSeek 官方地址，请切换到「官方 Key」并只填 Key。");
        }
        if (baseUrl.length() > 300) return new TextCheck("", "接口地址太长。");
        return new TextCheck(baseUrl, "");
    }

    static TextCheck cleanRelayModel(String value) {
        String model = value == null ? "" : value.trim();
        if (model.isEmpty()) return new TextCheck("", "请填写模型 ID。");
        if (model.length() > 200 || containsSpaceOrControl(model)) {
            return new TextCheck("", "模型 ID 格式不正确，不能包含空格或换行。");
        }
        return new TextCheck(model, "");
    }

    /** 非官方 Key 只要求非空、不超过 512 字符且不含空白/控制字符。 */
    static String relayKeyError(String key) {
        String text = key == null ? "" : key.trim();
        if (text.isEmpty()) return "请先粘贴 API Key。";
        if (text.length() > 512 || containsSpaceOrControl(text)) return "Key 格式看起来不对：不能包含空格或换行。";
        return "";
    }

    /** 官方 Key 与电脑端一致：sk- 开头，后面至少 10 位字母数字/下划线/连字符。 */
    static String officialKeyError(String key) {
        String text = key == null ? "" : key.trim();
        if (text.isEmpty()) return "请先粘贴 API Key。";
        if (text.length() > 512 || !text.matches("sk-[A-Za-z0-9_-]{10,}")) {
            return "Key 格式看起来不对，DeepSeek 的 Key 通常以 sk- 开头。";
        }
        return "";
    }

    static boolean containsSpaceOrControl(String text) {
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (Character.isWhitespace(c) || Character.isSpaceChar(c) || c <= 0x1f || c == 0x7f) return true;
        }
        return false;
    }

    // ------------------------------------------------------------ JSON 小工具

    private static JSONObject put(JSONObject o, String key, Object value) {
        try {
            o.put(key, value);
        } catch (Exception ignored) {
        }
        return o;
    }

    private static JSONObject errorJson(String error) {
        return put(new JSONObject(), "error", error);
    }

    private static JSONObject failure(String state, String message) {
        JSONObject o = new JSONObject();
        put(o, "ok", false);
        put(o, "state", state);
        put(o, "message", message);
        return o;
    }

    private static JSONObject unsupported(String message) {
        JSONObject o = new JSONObject();
        put(o, "ok", false);
        put(o, "unsupported", true);
        put(o, "error", message);
        return o;
    }

    private static String relayHttpError(int status) {
        if (status == 401) return "API Key 无效（HTTP 401），请检查后重试。";
        if (status == 403) return "接口拒绝访问（HTTP 403）：Key 权限不足或账户余额不足。";
        if (status == 404) return "接口返回 404：模型不存在或接口地址不正确。";
        if (status == 429) return "接口请求过于频繁（HTTP 429），请稍后重试。";
        if (status >= 500) return "接口暂时不可用（HTTP " + status + "），请稍后重试。";
        return "验证失败（HTTP " + status + "）。";
    }

    private static boolean isTimeout(Exception e) {
        if (e instanceof SocketTimeoutException) return true;
        if (e instanceof InterruptedIOException) return true;
        String message = e.getMessage();
        return message != null && message.toLowerCase(Locale.ROOT).contains("timed out");
    }

    private static Object parseAny(String text) {
        if (text == null) return null;
        String t = text.trim();
        try {
            if (t.startsWith("[")) return new JSONArray(t);
            if (t.startsWith("{")) return new JSONObject(t);
        } catch (Exception ignored) {
        }
        return null;
    }

    private static JSONObject parseObject(String text) {
        Object parsed = parseAny(text);
        return parsed instanceof JSONObject ? (JSONObject) parsed : null;
    }

    private static String clip(String text, int max) {
        if (text == null) return "";
        return text.length() > max ? text.substring(0, max) : text;
    }

    private static String cleanSpaces(String text) {
        return text == null ? "" : text.replaceAll("\\s+", " ").trim();
    }

    private static String errorDetail(String body) {
        Object parsed = parseAny(body);
        if (parsed instanceof JSONObject) {
            JSONObject o = (JSONObject) parsed;
            String msg = "";
            Object err = o.opt("error");
            if (err instanceof JSONObject) msg = ((JSONObject) err).optString("message", "");
            else if (err instanceof String) msg = (String) err;
            if (msg.isEmpty()) msg = o.optString("message", "");
            if (!msg.isEmpty()) return clip(cleanSpaces(msg), 160);
        }
        return clip(cleanSpaces(body), 160);
    }

    private static double optFinite(JSONObject o, String name, double fallback) {
        if (o == null) return fallback;
        Object v = o.opt(name);
        if (v instanceof Number) {
            double d = ((Number) v).doubleValue();
            return Double.isNaN(d) || Double.isInfinite(d) ? fallback : d;
        }
        if (v instanceof String) {
            try {
                double d = Double.parseDouble(((String) v).trim());
                return Double.isNaN(d) || Double.isInfinite(d) ? fallback : d;
            } catch (Exception ignored) {
            }
        }
        return fallback;
    }

    private static boolean arrayContains(JSONArray list, String value) {
        if (list == null || value == null) return false;
        for (int i = 0; i < list.length(); i++) {
            if (value.equals(list.optString(i, ""))) return true;
        }
        return false;
    }

    // ------------------------------------------------------------ HTTP

    private static Map<String, String> apiHeaders(String key) {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Authorization", "Bearer " + key);
        headers.put("Accept", "application/json");
        headers.put("Accept-Encoding", "gzip");
        return headers;
    }

    private static byte[] readLimited(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = in.read(buf)) >= 0) {
            if (n == 0) continue;
            total += n;
            if (total > limit) throw new IOException("响应过大");
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    private static Response request(String url, String method, Map<String, String> headers,
                                    String body, int connectTimeoutMs, int readTimeoutMs) throws IOException {
        HttpURLConnection con = null;
        try {
            con = (HttpURLConnection) new URL(url).openConnection();
            con.setRequestMethod(method);
            con.setInstanceFollowRedirects(false);
            con.setConnectTimeout(connectTimeoutMs);
            con.setReadTimeout(readTimeoutMs);
            con.setUseCaches(false);
            if (headers != null) {
                for (Map.Entry<String, String> entry : headers.entrySet()) {
                    con.setRequestProperty(entry.getKey(), entry.getValue());
                }
            }
            if ("POST".equals(method) && body != null) {
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                con.setDoOutput(true);
                con.setFixedLengthStreamingMode(bytes.length);
                con.setRequestProperty("Content-Type", "application/json");
                try (OutputStream os = con.getOutputStream()) {
                    os.write(bytes);
                }
            }
            int status = con.getResponseCode();
            InputStream raw = null;
            if (status >= 400) {
                raw = con.getErrorStream();
            } else {
                try {
                    raw = con.getInputStream();
                } catch (IOException e) {
                    if (status < 300) throw e;
                    raw = con.getErrorStream();
                }
            }
            String text = "";
            if (raw != null) {
                InputStream in = raw;
                String encoding = con.getContentEncoding();
                String enc = encoding == null ? "" : encoding.toLowerCase(Locale.ROOT);
                if (enc.contains("gzip")) in = new GZIPInputStream(raw);
                else if (enc.contains("deflate")) in = new InflaterInputStream(raw);
                try {
                    text = new String(readLimited(in, MAX_RESPONSE_BYTES), StandardCharsets.UTF_8);
                } finally {
                    try {
                        in.close();
                    } catch (Exception ignored) {
                    }
                }
            }
            return new Response(status, text);
        } finally {
            if (con != null) con.disconnect();
        }
    }

    // ------------------------------------------------------------ 模型列表与验证

    private static JSONArray extractModelArray(Object parsed) {
        Object list = null;
        if (parsed instanceof JSONArray) list = parsed;
        else if (parsed instanceof JSONObject) {
            JSONObject o = (JSONObject) parsed;
            if (o.opt("data") instanceof JSONArray) list = o.opt("data");
            else if (o.opt("models") instanceof JSONArray) list = o.opt("models");
        }
        if (!(list instanceof JSONArray)) return null;
        JSONArray source = (JSONArray) list;
        JSONArray ids = new JSONArray();
        HashSet<String> seen = new HashSet<>();
        for (int i = 0; i < source.length(); i++) {
            Object item = source.opt(i);
            String id = "";
            if (item instanceof String) id = ((String) item).trim();
            else if (item instanceof JSONObject) {
                JSONObject o = (JSONObject) item;
                id = o.optString("id", "").trim();
                if (id.isEmpty()) id = o.optString("name", "").trim();
            }
            if (!id.isEmpty() && seen.add(id)) ids.put(id);
        }
        return ids;
    }

    private static JSONObject fetchRelayModelList(String baseUrl, String key) throws IOException {
        Response res = request(baseUrl + "/v1/models", "GET", apiHeaders(key), null, 10000, 15000);
        if (!res.ok()) {
            JSONObject out = new JSONObject();
            put(out, "ok", false);
            put(out, "status", res.status);
            return out;
        }
        JSONArray models = extractModelArray(parseAny(res.body));
        JSONObject out = new JSONObject();
        if (models == null) {
            put(out, "ok", false);
            put(out, "status", res.status);
            put(out, "bad", true);
            return out;
        }
        put(out, "ok", true);
        put(out, "models", models);
        put(out, "status", res.status);
        return out;
    }

    /** 与电脑端「获取模型」一致：读取接口的 /v1/models，返回 {ok,models} 或 {ok:false,error}。 */
    static JSONObject modelCatalog(String baseUrl, String key) {
        try {
            JSONObject r = fetchRelayModelList(baseUrl, key);
            JSONArray models = r.optJSONArray("models");
            if (r.optBoolean("ok") && models != null && models.length() > 0) {
                JSONObject out = new JSONObject();
                put(out, "ok", true);
                put(out, "models", models);
                return out;
            }
            if (r.optBoolean("ok") || r.optBoolean("bad")) {
                return errorJson("接口没有返回可用模型，请手动填写模型 ID。");
            }
            int status = r.optInt("status", 0);
            if (status == 404 || status == 405) return errorJson("这个接口不支持获取模型列表，请手动填写模型 ID。");
            return errorJson(relayHttpError(status));
        } catch (Exception e) {
            return errorJson(isTimeout(e) ? "获取模型超时，请稍后重试或手动填写模型 ID。"
                : "无法连接接口地址，请检查地址和网络后重试。");
        }
    }

    /** 保存前验证非官方 Key：先查模型列表，缺失或没有所选模型时再发一条最小 Anthropic Messages 请求。 */
    static JSONObject probeRelayKey(String baseUrl, String key, String model) {
        String probeModel = model == null ? "" : model.replaceAll("\\[[^\\]]*\\]$", "").trim();
        if (probeModel.isEmpty()) probeModel = model == null ? "" : model;
        JSONArray listed = null;
        try {
            JSONObject r = fetchRelayModelList(baseUrl, key);
            JSONArray models = r.optJSONArray("models");
            if (r.optBoolean("ok") && models != null && models.length() > 0) listed = models;
            else if (!r.optBoolean("ok") && r.optInt("status", 0) == 401) {
                return failure("Invalid", relayHttpError(401));
            }
        } catch (Exception e) {
            if (isTimeout(e)) return failure("Timeout", "验证超时，接口响应太慢，请稍后重试。");
            return failure("Network", "无法连接接口地址，请检查地址和网络后重试。");
        }
        if (listed != null && (arrayContains(listed, probeModel) || arrayContains(listed, model))) {
            JSONObject ok = new JSONObject();
            put(ok, "ok", true);
            put(ok, "state", "Ok");
            put(ok, "message", "验证成功，可以开始使用了。");
            return ok;
        }
        try {
            String body = "{\"model\":" + JSONObject.quote(probeModel)
                + ",\"max_tokens\":16,\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}]}";
            Map<String, String> headers = apiHeaders(key);
            headers.put("anthropic-version", "2023-06-01");
            Response res = request(baseUrl + "/v1/messages", "POST", headers, body, 10000, 45000);
            if (!res.ok()) {
                if (res.status == 404 && listed != null) {
                    StringBuilder sample = new StringBuilder();
                    for (int i = 0; i < listed.length() && i < 8; i++) {
                        if (i > 0) sample.append('、');
                        sample.append(listed.optString(i, ""));
                    }
                    if (listed.length() > 8) sample.append(" 等");
                    return failure("Invalid", "接口返回 404：模型「" + model + "」不可用。可用模型：" + sample);
                }
                String detail = errorDetail(res.body);
                String base = relayHttpError(res.status);
                return failure(res.status >= 500 ? "Failed" : "Invalid", detail.isEmpty() ? base : base + "（" + detail + "）");
            }
            Object payload = parseAny(res.body);
            if (payload instanceof JSONObject) {
                JSONObject p = (JSONObject) payload;
                if ("message".equals(p.optString("type", "")) || p.opt("content") instanceof JSONArray) {
                    JSONObject ok = new JSONObject();
                    put(ok, "ok", true);
                    put(ok, "state", "Ok");
                    put(ok, "message", "验证成功，可以开始使用了。");
                    return ok;
                }
            }
            return failure("Failed", "接口返回的不是 Anthropic Messages 格式，请确认地址兼容 Claude Code 协议。");
        } catch (Exception e) {
            if (isTimeout(e)) return failure("Timeout", "验证超时，接口响应太慢，请稍后重试。");
            return failure("Network", "无法连接接口地址，请检查地址和网络后重试。");
        }
    }

    /** 官方 Key 验证：GET https://api.deepseek.com/user/balance，与安装器脚本一致。 */
    static JSONObject testOfficialKey(String key) {
        Response res;
        try {
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Authorization", "Bearer " + key);
            headers.put("Accept", "application/json");
            headers.put("Accept-Encoding", "gzip");
            res = request("https://api.deepseek.com/user/balance", "GET", headers, null, 10000, 20000);
        } catch (Exception e) {
            return failure("Network", "无法连接 DeepSeek 服务器，请检查网络后重试。");
        }
        if (res.status == 401 || res.status == 403) {
            return failure("Invalid", "API Key 无效（HTTP " + res.status + "），请检查后重试。");
        }
        if (!res.ok()) {
            return failure("Invalid", "验证失败（HTTP " + res.status + "），请稍后重试。");
        }
        JSONObject body = parseObject(res.body);
        if (body == null) return failure("Invalid", "验证失败（HTTP " + res.status + "），请稍后重试。");
        JSONObject out = new JSONObject();
        boolean available = !body.has("is_available") || body.optBoolean("is_available", true);
        put(out, "ok", true);
        put(out, "state", available ? "Ok" : "NoBalance");
        put(out, "message", available ? "验证成功，可以开始使用了。" : "验证通过，但账户余额不足，请先充值。");
        String balance = "";
        JSONArray infos = body.optJSONArray("balance_infos");
        if (infos != null && infos.length() > 0) {
            JSONObject first = infos.optJSONObject(0);
            if (first != null) {
                String total = first.optString("total_balance", "").trim();
                if (!total.isEmpty()) balance = (first.optString("currency", "").trim() + " " + total).trim();
            }
        }
        put(out, "balance", balance);
        return out;
    }

    // ------------------------------------------------------------ 非官方余额
    // 与电脑端 server.js 一致：统一成结构化额度项（items），自动识别 new-api 系中转站与常见厂商官方余额接口，
    // 仅请求 baseUrl 同源的只读 GET 接口。输出 { ok, source, items, display } 或 { ok:false, unsupported?, error }。

    private static final class BalanceCurrency {
        final String currency;
        final String symbol;
        final double rate;
        final double perUnit;

        BalanceCurrency(String currency, String symbol, double rate, double perUnit) {
            this.currency = currency;
            this.symbol = symbol;
            this.rate = rate;
            this.perUnit = perUnit;
        }
    }

    private static Double relayBalanceNumber(Object value) {
        if (value instanceof Number) {
            double d = ((Number) value).doubleValue();
            return Double.isNaN(d) || Double.isInfinite(d) ? null : d;
        }
        if (value instanceof String) {
            String s = ((String) value).trim();
            if (s.isEmpty()) return null;
            try {
                double d = Double.parseDouble(s);
                return Double.isNaN(d) || Double.isInfinite(d) ? null : d;
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    private static double roundBalanceAmount(double value) {
        return Math.round(value * 1000000d) / 1000000d;
    }

    private static BalanceCurrency relayBalanceCurrency(JSONObject status) {
        double perUnit = optFinite(status, "quota_per_unit", 0);
        if (perUnit <= 0) perUnit = 500000;
        String type = status == null ? "USD" : status.optString("quota_display_type", "USD").trim().toUpperCase(Locale.ROOT);
        if (type.isEmpty()) type = "USD";
        if ("CNY".equals(type)) {
            double r = optFinite(status, "usd_exchange_rate", 0);
            return new BalanceCurrency("CNY", "¥", r > 0 ? r : 1, perUnit);
        }
        if ("CUSTOM".equals(type)) {
            String custom = status == null ? "" : status.optString("custom_currency_symbol", "").trim();
            double r = optFinite(status, "custom_currency_exchange_rate", 0);
            return new BalanceCurrency("CUSTOM", custom.isEmpty() ? "¤" : custom, r > 0 ? r : 1, perUnit);
        }
        if ("USD".equals(type)) return new BalanceCurrency("USD", "$", 1, perUnit);
        return new BalanceCurrency("POINT", "", 1, 1);
    }

    private static String relayMoneyText(double amount, String symbol) {
        if (symbol == null || symbol.isEmpty()) {
            return String.format(Locale.US, "%,d", Math.round(amount)) + " 点";
        }
        int digits = (amount != 0 && Math.abs(amount) < 0.01) ? 4 : 2;
        return symbol + String.format(Locale.US, "%." + digits + "f", amount);
    }

    /** 有总额的金额项换算剩余百分比；总额缺失或小于剩余时返回 -1（不显示百分比）。 */
    private static int relayMoneyPercent(JSONObject item) {
        if (item == null) return -1;
        Double remaining = relayBalanceNumber(item.opt("remaining"));
        Double total = relayBalanceNumber(item.opt("total"));
        if (remaining == null || total == null || total <= 0 || remaining < 0) return -1;
        long pct = Math.round((remaining / total) * 100);
        return (int) Math.max(0, Math.min(100, pct));
    }

    private static JSONObject moneyJson(double remaining, String currency, String symbol, Double total) {
        JSONObject item = new JSONObject();
        put(item, "kind", "money");
        put(item, "remaining", remaining);
        put(item, "currency", currency);
        put(item, "symbol", symbol);
        if (total != null && total > 0) put(item, "total", total);
        return item;
    }

    private static JSONObject relayMoneyItem(double quota, BalanceCurrency cur, Double totalQuota) {
        double remaining = roundBalanceAmount((quota / cur.perUnit) * cur.rate);
        Double total = null;
        if (totalQuota != null && totalQuota > 0) {
            double totalAmount = roundBalanceAmount((totalQuota / cur.perUnit) * cur.rate);
            if (totalAmount > 0 && remaining <= totalAmount) total = totalAmount;
        }
        return moneyJson(remaining, cur.currency, cur.symbol, total);
    }

    private static JSONObject relayExpiryItem(Object value) {
        Double n = relayBalanceNumber(value);
        if (n == null || n <= 0) return null;
        double ms = n < 1e11 ? n * 1000 : n; // 秒级时间戳
        if (ms > 8.64e15) return null;
        java.text.SimpleDateFormat fmt = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        fmt.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        JSONObject item = new JSONObject();
        put(item, "kind", "expiry");
        put(item, "expiresAt", fmt.format(new java.util.Date((long) ms)));
        return item;
    }

    private static String relayBalanceDate(String iso) {
        if (iso == null || iso.isEmpty()) return "";
        try {
            java.text.SimpleDateFormat in = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
            in.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
            java.text.SimpleDateFormat out = new java.text.SimpleDateFormat("yyyy-MM-dd", Locale.US);
            return out.format(in.parse(iso));
        } catch (Exception e) {
            return "";
        }
    }

    private static String relayItemText(JSONObject item) {
        String kind = item == null ? "" : item.optString("kind", "");
        if ("money".equals(kind)) {
            Double remaining = relayBalanceNumber(item.opt("remaining"));
            String text = relayMoneyText(remaining == null ? 0 : remaining, item.optString("symbol", ""));
            int pct = relayMoneyPercent(item);
            return pct < 0 ? text : text + " · 余 " + pct + "%";
        }
        if ("percent".equals(kind)) {
            String label = item.optString("label", "");
            return (label.isEmpty() ? "" : label + " ") + "余 " + Math.round(optFinite(item, "remainingPercent", 0)) + "%";
        }
        if ("count".equals(kind)) {
            String label = item.optString("label", "");
            return (label.isEmpty() ? "" : label + " ") + Math.round(optFinite(item, "used", 0)) + " / "
                + Math.round(optFinite(item, "limit", 0)) + " 次";
        }
        if ("unlimited".equals(kind)) return "不限量";
        if ("expiry".equals(kind)) return "有效期至 " + relayBalanceDate(item.optString("expiresAt", ""));
        return "";
    }

    private static JSONObject relayBalanceResult(String source, JSONArray items) {
        JSONArray list = new JSONArray();
        if (items != null) {
            for (int i = 0; i < items.length(); i++) {
                Object it = items.opt(i);
                if (it instanceof JSONObject) list.put(it);
            }
        }
        if (list.length() == 0) return unsupported("中转站没有返回可用的余额。");
        StringBuilder display = new StringBuilder();
        for (int i = 0; i < list.length(); i++) {
            String text = relayItemText(list.optJSONObject(i));
            if (text.isEmpty()) continue;
            if (display.length() > 0) display.append(" · ");
            display.append(text);
        }
        JSONObject out = new JSONObject();
        put(out, "ok", true);
        put(out, "source", source);
        put(out, "items", list);
        put(out, "display", display.toString());
        return out;
    }

    private static String originOf(String baseUrl) {
        try {
            URL u = new URL(baseUrl == null ? "" : baseUrl.trim());
            String protocol = u.getProtocol() == null ? "" : u.getProtocol().toLowerCase(Locale.ROOT);
            String host = u.getHost();
            if (host == null || host.isEmpty()) return "";
            if (!("http".equals(protocol) || "https".equals(protocol))) return "";
            int port = u.getPort();
            boolean defaultPort = ("http".equals(protocol) && port == 80) || ("https".equals(protocol) && port == 443);
            return protocol + "://" + host + (port > 0 && !defaultPort ? ":" + port : "");
        } catch (Exception e) {
            return "";
        }
    }

    private static boolean hostMatches(String host, String domain) {
        return host.equals(domain) || host.endsWith("." + domain);
    }

    /** OpenRouter：GET /api/v1/key（limit 为 null 表示不限量）。解析失败返回 null，由调用方回退 new-api 探测。 */
    private static JSONObject probeOpenRouterBalance(String root, Map<String, String> headers) throws IOException {
        Response res = request(root + "/api/v1/key", "GET", headers, null, 10000, 10000);
        if (res.status == 401) return errorJson("OpenRouter API Key 无效（HTTP 401），请检查后重试。");
        if (!res.ok()) return errorJson("OpenRouter 余额查询失败（HTTP " + res.status + "）。");
        JSONObject payload = parseObject(res.body);
        JSONObject data = payload == null ? null : payload.optJSONObject("data");
        if (data == null) return null;
        if (!data.has("limit") && !data.has("limit_remaining") && !data.has("usage")) return null;
        Object limitRaw = data.opt("limit");
        if (limitRaw == null || limitRaw == JSONObject.NULL) {
            JSONArray items = new JSONArray();
            JSONObject item = new JSONObject();
            put(item, "kind", "unlimited");
            items.put(item);
            return relayBalanceResult("openrouter", items);
        }
        Double limit = relayBalanceNumber(limitRaw);
        if (limit == null || limit < 0) return null;
        Double remaining = relayBalanceNumber(data.opt("limit_remaining"));
        Double usage = relayBalanceNumber(data.opt("usage"));
        Double available = remaining != null ? remaining : (usage != null ? limit - usage : null);
        if (available == null) return null;
        JSONArray items = new JSONArray();
        items.put(moneyJson(roundBalanceAmount(available), "USD", "$", limit > 0 ? roundBalanceAmount(limit) : null));
        return relayBalanceResult("openrouter", items);
    }

    /** Moonshot / Kimi 开放平台：GET /v1/users/me/balance。 */
    private static JSONObject probeMoonshotBalance(String root, Map<String, String> headers) throws IOException {
        Response res = request(root + "/v1/users/me/balance", "GET", headers, null, 10000, 10000);
        if (res.status == 401) return errorJson("Moonshot API Key 无效（HTTP 401），请检查后重试。");
        if (!res.ok()) return errorJson("Moonshot 余额查询失败（HTTP " + res.status + "）。");
        JSONObject payload = parseObject(res.body);
        JSONObject data = payload == null ? null : payload.optJSONObject("data");
        if (data == null) return null;
        Double available = relayBalanceNumber(data.opt("available_balance"));
        if (available == null) return null;
        JSONArray items = new JSONArray();
        items.put(moneyJson(roundBalanceAmount(available), "CNY", "¥", null));
        return relayBalanceResult("moonshot", items);
    }

    /** 硅基流动：GET /v1/user/info，优先 totalBalance，缺失时退回 balance / chargeBalance。 */
    private static JSONObject probeSiliconFlowBalance(String root, Map<String, String> headers) throws IOException {
        Response res = request(root + "/v1/user/info", "GET", headers, null, 10000, 10000);
        if (res.status == 401) return errorJson("硅基流动 API Key 无效（HTTP 401），请检查后重试。");
        if (!res.ok()) return errorJson("硅基流动余额查询失败（HTTP " + res.status + "）。");
        JSONObject payload = parseObject(res.body);
        JSONObject data = payload == null ? null : payload.optJSONObject("data");
        if (data == null) return null;
        Double amount = relayBalanceNumber(data.opt("totalBalance"));
        if (amount == null) amount = relayBalanceNumber(data.opt("balance"));
        if (amount == null) amount = relayBalanceNumber(data.opt("chargeBalance"));
        if (amount == null) return null;
        JSONArray items = new JSONArray();
        items.put(moneyJson(roundBalanceAmount(amount), "CNY", "¥", null));
        return relayBalanceResult("siliconflow", items);
    }

    /** new-api 系中转站：GET /api/usage/token/ 与公开的 /api/status。 */
    private static JSONObject probeNewApiBalance(String root, Map<String, String> headers) throws IOException {
        Response res = request(root + "/api/usage/token/", "GET", headers, null, 10000, 10000);
        JSONObject statusData = null;
        try {
            Map<String, String> statusHeaders = new LinkedHashMap<>();
            statusHeaders.put("Accept", "application/json");
            statusHeaders.put("Accept-Encoding", "gzip");
            Response sr = request(root + "/api/status", "GET", statusHeaders, null, 8000, 8000);
            if (sr.ok()) {
                JSONObject so = parseObject(sr.body);
                if (so != null) statusData = so.optJSONObject("data");
            }
        } catch (Exception ignored) {
        }
        if (res.status == 404 || res.status == 405 || res.status == 501) {
            return unsupported("这个中转站不支持余额查询接口。");
        }
        if (res.status == 401) return errorJson("中转站 API Key 无效（HTTP 401），请检查后重试。");
        if (res.status == 403) return errorJson("中转站拒绝查询余额（HTTP 403）。");
        if (!res.ok()) return errorJson("中转站余额查询失败（HTTP " + res.status + "）。");
        JSONObject payload = parseObject(res.body);
        if (payload == null) return unsupported("这个中转站不支持余额查询接口。");
        JSONObject data = payload.optJSONObject("data");
        Object code = payload.opt("code");
        boolean okFlag = Boolean.TRUE.equals(code) || Boolean.TRUE.equals(payload.opt("success"));
        if (code instanceof Number) {
            double d = ((Number) code).doubleValue();
            if (d == 0 || d == 200) okFlag = true;
        }
        if (!okFlag || data == null) {
            String msg = payload.optString("message", "").trim();
            if (msg.length() > 80) msg = msg.substring(0, 80);
            return msg.isEmpty() ? unsupported("这个中转站不支持余额查询接口。")
                : errorJson("中转站余额查询失败：" + msg);
        }
        BalanceCurrency cur = relayBalanceCurrency(statusData);
        JSONObject expiry = relayExpiryItem(data.opt("expires_at"));
        JSONArray items = new JSONArray();
        JSONObject userQuota = data.optJSONObject("user_quota");
        if (userQuota != null) {
            Double quota = relayBalanceNumber(userQuota.opt("total_available"));
            if (quota == null) return unsupported("中转站没有返回可用的余额。");
            items.put(relayMoneyItem(quota, cur, null));
        } else if (data.optBoolean("unlimited_quota", false)) {
            JSONObject item = new JSONObject();
            put(item, "kind", "unlimited");
            items.put(item);
        } else {
            Double quota = relayBalanceNumber(data.opt("total_available"));
            if (quota == null) return unsupported("中转站没有返回可用的余额。");
            items.put(relayMoneyItem(quota, cur, relayBalanceNumber(data.opt("total_granted"))));
        }
        if (expiry != null) items.put(expiry);
        return relayBalanceResult("new-api", items);
    }

    /** 非官方 Key 查余额：按接口地址自动识别站点类型，命中厂商就用官方查询接口，否则按 new-api 系中转站查询。 */
    static JSONObject relayBalance(String baseUrl, String key) {
        String root = originOf(baseUrl);
        if (root.isEmpty()) return unsupported("接口地址无效。");
        String host = "";
        try {
            String h = new URL(baseUrl.trim()).getHost();
            if (h != null) host = h.toLowerCase(Locale.ROOT);
        } catch (Exception ignored) {
        }
        Map<String, String> headers = apiHeaders(key);
        JSONObject vendor = null;
        try {
            if (hostMatches(host, "openrouter.ai")) {
                vendor = probeOpenRouterBalance(root, headers);
            } else if (hostMatches(host, "api.moonshot.cn") || hostMatches(host, "api.moonshot.ai")) {
                vendor = probeMoonshotBalance(root, headers);
            } else if (hostMatches(host, "api.siliconflow.cn") || hostMatches(host, "api.siliconflow.com")) {
                vendor = probeSiliconFlowBalance(root, headers);
            }
        } catch (Exception e) {
            return errorJson(isTimeout(e) ? "中转站余额查询超时，请稍后重试。"
                : "无法连接中转站查询余额，请检查网络后重试。");
        }
        if (vendor != null) return vendor;
        try {
            return probeNewApiBalance(root, headers);
        } catch (Exception e) {
            return errorJson(isTimeout(e) ? "中转站余额查询超时，请稍后重试。"
                : "无法连接中转站查询余额，请检查网络后重试。");
        }
    }
    // ------------------------------------------------------------ 非官方 Key 多模型与计费设置

    static final int RELAY_MODELS_MAX = 100;

    private static String cleanRelayGroup(String value) {
        StringBuilder sb = new StringBuilder();
        String text = value == null ? "" : value;
        for (int i = 0; i < text.length() && sb.length() < 80; i++) {
            char c = text.charAt(i);
            if (c <= 0x1f || c == 0x7f) continue;
            sb.append(c);
        }
        return sb.toString().trim();
    }

    private static Double strictNumber(Object value) {
        if (value instanceof Number) {
            double d = ((Number) value).doubleValue();
            return Double.isNaN(d) || Double.isInfinite(d) ? null : d;
        }
        if (value instanceof String) {
            String s = ((String) value).trim();
            if (s.isEmpty()) return null;
            try {
                double d = Double.parseDouble(s);
                return Double.isNaN(d) || Double.isInfinite(d) ? null : d;
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    private static Double relayPricingNumber(Object value) {
        Double n = strictNumber(value);
        return n != null && n >= 0 ? n : null;
    }

    private static Object parseJsonValue(String json) {
        String text = json == null ? "" : json.trim();
        if (text.isEmpty() || "null".equals(text)) return null;
        try {
            return new JSONTokener(text).nextValue();
        } catch (Exception e) {
            return null;
        }
    }

    /** 与电脑端 normalizeRelayModels 一致：容错地去重并确保默认模型在列表里。 */
    static JSONArray normalizeRelayModels(JSONArray value, String primary) {
        JSONArray out = new JSONArray();
        if (value != null) {
            for (int i = 0; i < value.length() && out.length() < RELAY_MODELS_MAX; i++) {
                Object item = value.opt(i);
                if (!(item instanceof String)) continue;
                TextCheck clean = cleanRelayModel((String) item);
                if (!clean.error.isEmpty() || arrayContains(out, clean.value)) continue;
                out.put(clean.value);
            }
        }
        TextCheck p = cleanRelayModel(primary);
        if (p.error.isEmpty() && !arrayContains(out, p.value)) {
            JSONArray next = new JSONArray();
            next.put(p.value);
            int limit = Math.min(out.length(), RELAY_MODELS_MAX - 1);
            for (int i = 0; i < limit; i++) next.put(out.optString(i, ""));
            out = next;
        }
        return out;
    }

    /** 解析页面传来的模型列表 JSON；空值按未提供处理，返回 {models:[...]} 或 {error}。 */
    static JSONObject parseRelayModels(String json, String primary) {
        String text = json == null ? "" : json.trim();
        if (text.isEmpty() || "null".equals(text)) {
            JSONArray one = new JSONArray();
            one.put(primary == null ? "" : primary);
            return put(new JSONObject(), "models", one);
        }
        Object parsed = parseJsonValue(text);
        if (!(parsed instanceof JSONArray)) return errorJson("模型列表格式不正确。");
        JSONArray source = (JSONArray) parsed;
        JSONArray models = new JSONArray();
        for (int i = 0; i < source.length(); i++) {
            Object item = source.opt(i);
            if (!(item instanceof String)) return errorJson("模型列表格式不正确。");
            TextCheck clean = cleanRelayModel((String) item);
            if (!clean.error.isEmpty()) return errorJson(clean.error);
            if (!arrayContains(models, clean.value)) models.put(clean.value);
            if (models.length() > RELAY_MODELS_MAX) {
                return errorJson("模型数量过多，最多保存 " + RELAY_MODELS_MAX + " 个。");
            }
        }
        if (models.length() == 0) return errorJson("请至少勾选一个模型。");
        TextCheck p = cleanRelayModel(primary);
        if (p.error.isEmpty() && !arrayContains(models, p.value)) {
            if (models.length() >= RELAY_MODELS_MAX) {
                return errorJson("模型数量过多，最多保存 " + RELAY_MODELS_MAX + " 个。");
            }
            JSONArray next = new JSONArray();
            next.put(p.value);
            for (int i = 0; i < models.length(); i++) next.put(models.optString(i, ""));
            models = next;
        }
        return put(new JSONObject(), "models", models);
    }

    /** 与电脑端 normalizeRelayBilling 一致：容错读取已保存/返回的计费设置。 */
    static JSONObject normalizeRelayBilling(JSONObject value) {
        JSONObject auto = new JSONObject();
        put(auto, "mode", "auto");
        if (value == null) return auto;
        String mode = value.optString("mode", "");
        if ("manual".equals(mode)) {
            JSONObject src = value.optJSONObject("rates");
            if (src == null) src = new JSONObject();
            JSONObject rates = new JSONObject();
            String[] fields = {"input", "cacheRead", "cacheWrite", "output"};
            boolean any = false;
            double max = 0;
            for (String field : fields) {
                Double n = relayPricingNumber(src.opt(field));
                if (n == null) return auto;
                put(rates, field, n);
                if (n > 0) any = true;
                if (n > max) max = n;
            }
            if (!any || max > 1e9) return auto;
            JSONObject out = new JSONObject();
            put(out, "mode", "manual");
            put(out, "currency", "USD".equals(value.opt("currency")) ? "USD" : "CNY");
            put(out, "rates", rates);
            return out;
        }
        if ("official_multiplier".equals(mode)) {
            Double m = strictNumber(value.opt("multiplier"));
            if (m == null || m <= 0 || m > 1000) return auto;
            JSONObject out = new JSONObject();
            put(out, "mode", "official_multiplier");
            put(out, "multiplier", Math.round(m * 1e6) / 1e6);
            return out;
        }
        String group = value.isNull("group") ? "" : (value.opt("group") instanceof String ? cleanRelayGroup((String) value.opt("group")) : "");
        JSONObject out = new JSONObject();
        put(out, "mode", "auto");
        if (!group.isEmpty()) put(out, "group", group);
        return out;
    }

    /** 校验页面传来的计费设置 JSON；返回 {billing:{...}} 或 {error}。 */
    static JSONObject parseRelayBilling(String json, boolean required) {
        String text = json == null ? "" : json.trim();
        Object parsed = parseJsonValue(text);
        if (parsed == null && !text.isEmpty() && !"null".equals(text)) {
            return errorJson("计费设置格式不正确。");
        }
        if (parsed == null) {
            if (required) return errorJson("缺少计费设置。");
            JSONObject out = new JSONObject();
            JSONObject auto = new JSONObject();
            put(auto, "mode", "auto");
            put(out, "billing", auto);
            return out;
        }
        if (!(parsed instanceof JSONObject)) return errorJson("计费设置格式不正确。");
        JSONObject value = (JSONObject) parsed;
        String mode = value.optString("mode", "");
        if ("manual".equals(mode)) {
            JSONObject src = value.optJSONObject("rates");
            if (src == null) src = new JSONObject();
            JSONObject rates = new JSONObject();
            boolean any = false;
            for (String field : new String[]{"input", "cacheRead", "cacheWrite", "output"}) {
                Double n = strictNumber(src.opt(field));
                if (n == null || n < 0 || n > 1e9) {
                    return errorJson("手动单价需要填写有效的非负数字（每百万 token）。");
                }
                put(rates, field, n);
                if (n > 0) any = true;
            }
            if (!any) return errorJson("手动单价不能全部为 0。");
            JSONObject billing = new JSONObject();
            put(billing, "mode", "manual");
            put(billing, "currency", "USD".equals(value.opt("currency")) ? "USD" : "CNY");
            put(billing, "rates", rates);
            return put(new JSONObject(), "billing", billing);
        }
        if ("official_multiplier".equals(mode)) {
            Double m = strictNumber(value.opt("multiplier"));
            if (m == null || m <= 0 || m > 1000) {
                return errorJson("官方价倍率需要是大于 0 且不超过 1000 的数字。");
            }
            JSONObject billing = new JSONObject();
            put(billing, "mode", "official_multiplier");
            put(billing, "multiplier", Math.round(m * 1e6) / 1e6);
            return put(new JSONObject(), "billing", billing);
        }
        if (!"auto".equals(mode)) return errorJson("计费方式无效。");
        Object g = value.opt("group");
        if (g != null && g != JSONObject.NULL && !(g instanceof String)) return errorJson("站点分组格式不正确。");
        String group = g instanceof String ? cleanRelayGroup((String) g) : "";
        JSONObject billing = new JSONObject();
        put(billing, "mode", "auto");
        if (!group.isEmpty()) put(billing, "group", group);
        return put(new JSONObject(), "billing", billing);
    }
}
