package com.missyao.claudeworkbench;

import android.webkit.JavascriptInterface;
import java.util.UUID;

/**
 * Android 会把 Java 接口注入所有子框架。仅在受信的工作台主文档中安装带本页凭据的调用包装。
 * 预览 iframe 可以运行自己的脚本，但没有本页凭据。凭据不经过 URL、服务器或本机存储。
 */
final class PageBridge {
    private final MainActivity activity;
    private final DownloadsBridge delegate;
    private volatile String key;

    PageBridge(MainActivity activity) {
        this.activity = activity;
        delegate = new DownloadsBridge(activity);
    }

    void reset() { key = null; }

    String install(String page) {
        if (key == null) key = UUID.randomUUID().toString();
        // evaluateJavascript 仅在顶层执行。排队期间如已导航，拒绝给新文档安装旧凭据。
        return "(function(n,k,u){if(!n||window.AndroidDownloads||window!==top||location.href.split('#')[0]!==new URL(u).href.split('#')[0]"
            + "||!document.getElementById('listScreen'))return;"
            + "var api={};Object.keys(n).forEach(function(m){if(m!=='attach'&&typeof n[m]==='function')"
            + "api[m]=function(...args){return n[m](k,...args)};});"
            + "if(!api.loadDraft)return;window.AndroidDownloads=api;"
            + "window.dispatchEvent(new Event('workbench-bridge-ready'));"
            + "})(window.WorkbenchNative,'" + key + "'," + org.json.JSONObject.quote(page) + ");";
    }

    @JavascriptInterface public void attach() { activity.runOnUiThread(activity::bindWorkbenchPage); }
    private boolean valid(String k) { return k != null && k.equals(key); }

    @JavascriptInterface public void setTableFullscreen(String k, boolean open) { if (valid(k)) delegate.setTableFullscreen(open); }
    @JavascriptInterface public void goHome(String k) { if (valid(k)) delegate.goHome(); }
    @JavascriptInterface public boolean openApiKeySettings(String k) { return valid(k) && delegate.openApiKeySettings(); }
    @JavascriptInterface public String listApiKeys(String k) { return valid(k) ? delegate.listApiKeys() : null; }
    @JavascriptInterface public boolean switchApiKey(String k, String id) { return valid(k) && delegate.switchApiKey(id); }
    @JavascriptInterface public String apiKeyInfo(String k) { return valid(k) ? delegate.apiKeyInfo() : null; }
    @JavascriptInterface public String deleteApiKey(String k, String id) { return valid(k) ? delegate.deleteApiKey(id) : null; }
    @JavascriptInterface public boolean saveApiKey(String k, String cbId, String key, String provider, String baseUrl, String model,
                                                   String modelsJson, String billingJson) {
        return valid(k) && delegate.saveApiKey(cbId, key, provider, baseUrl, model, modelsJson, billingJson);
    }
    @JavascriptInterface public boolean updateRelayBilling(String k, String cbId, String modelsJson, String billingJson) {
        return valid(k) && delegate.updateRelayBilling(cbId, modelsJson, billingJson);
    }
    @JavascriptInterface public boolean fetchRelayModels(String k, String cbId, String baseUrl, String key) {
        return valid(k) && delegate.fetchRelayModels(cbId, baseUrl, key);
    }
    @JavascriptInterface public boolean relayBalance(String k, String cbId) { return valid(k) && delegate.relayBalance(cbId); }
    @JavascriptInterface public boolean reconnectPc(String k) { return valid(k) && delegate.reconnectPc(); }
    @JavascriptInterface public void rememberPcUrls(String k, String urls) { if (valid(k)) delegate.rememberPcUrls(urls); }
    @JavascriptInterface public String listQuoteBuckets(String k, String ownerIds) { return valid(k) ? delegate.listQuoteBuckets(ownerIds) : null; }
    @JavascriptInterface public String loadDraft(String k, String id) { return valid(k) ? delegate.loadDraft(id) : null; }
    @JavascriptInterface public boolean saveDraft(String k, String id, String json) { return valid(k) && delegate.saveDraft(id, json); }
    @JavascriptInterface public void deleteDraft(String k, String id) { if (valid(k)) delegate.deleteDraft(id); }
    @JavascriptInterface public void phoneSent(String k) { if (valid(k)) delegate.phoneSent(); }
    @JavascriptInterface public void phoneChatVisible(String k, String id) { if (valid(k)) delegate.phoneChatVisible(id); }
    @JavascriptInterface public void phoneChatEntered(String k, String id) { if (valid(k)) delegate.phoneChatEntered(id); }
    @JavascriptInterface public void phoneChatHidden(String k) { if (valid(k)) delegate.phoneChatHidden(); }
    @JavascriptInterface public void taskState(String k, String json) { if (valid(k)) delegate.taskState(json); }
    @JavascriptInterface public boolean openLocal(String k, String path, String name) { return valid(k) && delegate.openLocal(path, name); }
    @JavascriptInterface public boolean openLocalLocation(String k, String path) { return valid(k) && delegate.openLocalLocation(path); }
    @JavascriptInterface public boolean openLocalFolder(String k, String path) { return valid(k) && delegate.openLocalFolder(path); }
    @JavascriptInterface public String list(String k) { return valid(k) ? delegate.list() : null; }
    @JavascriptInterface public String listOrNull(String k) { return valid(k) ? delegate.listOrNull() : null; }
    @JavascriptInterface public void download(String k, String url, String source, String name) { if (valid(k)) delegate.download(url, source, name); }
    @JavascriptInterface public void saveImage(String k, String source) { if (valid(k)) delegate.saveImage(source); }
    @JavascriptInterface public boolean open(String k, String path) { return valid(k) && delegate.open(path); }
    @JavascriptInterface public boolean delete(String k, String path) { return valid(k) && delegate.delete(path); }
}
