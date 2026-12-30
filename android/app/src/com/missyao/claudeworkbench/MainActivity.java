package com.missyao.claudeworkbench;

import android.Manifest;
import android.app.Activity;
import android.app.Dialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import android.text.InputType;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.text.style.UnderlineSpan;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileWriter;
import java.io.InputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class MainActivity extends Activity {
    public static final String EXTRA_SHOW_LOG = "show_log";
    public static final String EXTRA_INTERJECT = "interject";
    public static final String EXTRA_CONV_ID = "conv_id";
    private static final String PREFS = "remote";
    private static final String PREF_URL = "url";
    private static final String PREF_URLS = "urls";
    private static final String PREF_LAST_MODE = "last_mode";
    private static final String PREF_PC_RECONNECT = "pc_reconnect";
    private static final String UPDATE_MANIFEST_URL =
        "https://raw.githubusercontent.com/enneliang-stack/claude-workbench-remote/main/apk/update.json";
    private static final String UPDATE_MANIFEST_API =
        "https://api.github.com/repos/enneliang-stack/claude-workbench-remote/contents/apk/update.json?ref=main";

    private static final String HIDE_TIPS_JS =
        "(function(){try{if(document.getElementById('apkHideTips'))return;"
        + "var s=document.createElement('style');s.id='apkHideTips';"
        + "s.textContent='#httpsTip,#installTip{display:none!important}';"
        + "if(document.head)document.head.appendChild(s);}catch(e){}})()";
    /** App 内把页面的「重连」交给原生重新探测/重建 WebView，普通浏览器仍走 reload。 */
    private static final String RECONNECT_JS =
        "(function(){try{function bind(id){var b=document.getElementById(id);if(!b)return;"
        + "b.onclick=function(){try{if(window.AndroidDownloads&&AndroidDownloads.reconnectPc"
        + "&&AndroidDownloads.reconnectPc())return;}catch(e){}location.reload();};}"
        + "bind('reconnectBtn');bind('reconnectBtn2');}catch(e){}})()";
    private static final int REQ_FILE = 1001;
    private static final int REQ_NOTIFY = 1002;
    private static final int REQ_STORAGE = 1003;
    private static final int REQ_CAPTURE = 1004;

    // 颜色由 applyPalette() 根据主题设置，Activity 重建后生效。
    private static int BG;
    private static int CARD;
    private static int STROKE;
    private static int FG;
    private static int MUTED;
    private static int FAINT;
    private static int ORANGE;
    private static int GREEN;
    private static int RED;
    private static int BLUE;
    private static int CHIP_BG;
    private static int SUBTLE_BG;
    private static int LOG_BG;
    private static int LOG_TEXT;
    private static int BODY_TEXT;
    private static int PRIMARY_INK;
    private static final String PREF_THEME = "app_theme";

    private static boolean isLightTheme(Context c) {
        return !"dark".equals(c.getSharedPreferences(PREFS, MODE_PRIVATE)
            .getString(PREF_THEME, "light"));
    }

    private static void applyPalette(boolean light) {
        if (light) {
            BG = Color.rgb(247, 245, 240);
            CARD = Color.rgb(255, 253, 250);
            STROKE = Color.rgb(222, 216, 206);
            FG = Color.rgb(32, 30, 27);
            MUTED = Color.rgb(76, 71, 65);
            FAINT = Color.rgb(154, 145, 134);
            ORANGE = Color.rgb(196, 100, 67);
            GREEN = Color.rgb(63, 143, 104);
            RED = Color.rgb(196, 90, 90);
            BLUE = Color.rgb(79, 127, 174);
            CHIP_BG = 0xFFECE7DF;
            SUBTLE_BG = 0xFFF1EDE6;
            LOG_BG = 0xFFF3F0EA;
            LOG_TEXT = Color.rgb(60, 55, 49);
            BODY_TEXT = Color.rgb(60, 55, 49);
            PRIMARY_INK = Color.rgb(255, 253, 250);
        } else {
            BG = Color.rgb(11, 13, 16);
            CARD = Color.rgb(21, 26, 33);
            STROKE = Color.rgb(38, 46, 56);
            FG = Color.rgb(232, 230, 227);
            MUTED = Color.rgb(154, 163, 173);
            FAINT = Color.rgb(111, 120, 131);
            ORANGE = Color.rgb(240, 163, 94);
            GREEN = Color.rgb(76, 195, 138);
            RED = Color.rgb(224, 118, 107);
            BLUE = Color.rgb(110, 168, 254);
            CHIP_BG = 0xFF1B2028;
            SUBTLE_BG = 0xFF1A1F27;
            LOG_BG = 0xFF161A20;
            LOG_TEXT = Color.rgb(180, 186, 194);
            BODY_TEXT = Color.rgb(200, 205, 212);
            PRIMARY_INK = Color.rgb(27, 18, 12);
        }
    }

    WebView webView;
    private ProgressBar progress;
    private TextView loadingText;
    private LinearLayout errorView;
    private TextView errorTitle;
    private TextView errorNote;
    private Button errorTailscaleBtn;
    private LinearLayout homeView;
    private TextView homePcStatus;
    private TextView homePhoneStatus;
    private boolean bundledEnvironment;
    private TextView homeStorageStatus;
    private TextView homeControlStatus;
    private TextView homeOverlayStatus;
    private TextView importantUpdateBadge;
    private JSONObject importantUpdateInfo;
    private boolean checkingAppUpdate;
    private boolean showUpdateResult;
    private long appUpdateCheckAt;

    private ValueCallback<Uri[]> fileCallback;
    private Uri captureUri;
    private File captureFile;
    private final List<String> pcUrls = new ArrayList<>();
    private volatile int pcProbeGeneration = 0;
    private boolean pcProbing = false;
    private volatile String mode = "home"; // home | pc | phone
    private ConnectivityManager.NetworkCallback networkCallback;
    private String lastNetworkKey = "";
    private String pcNetworkKey = "";
    private boolean pcNetworkDirty = false;
    private boolean pcReconnectScheduled = false;
    private boolean pcReconnecting = false;
    private boolean resumed = false;
    private boolean lastNetworkValidated = true;
    private volatile Thread tsPrewarmThread;

    private final Runnable homeStatusPoll = new Runnable() {
        @Override
        public void run() {
            if (!"home".equals(mode)) return;
            refreshHomeStatus();
            handler.postDelayed(this, 3000);
        }
    };
    private String currentBaseHost = "";
    private volatile URL downloadOrigin;
    private PageBridge pageBridge;

    URL currentDownloadOrigin() { return downloadOrigin; }
    private int phonePort = 0;
    private boolean phoneStarting = false;
    private boolean cliVersionChecking;
    private String pendingPhoneConvId = "";
    private boolean setupShowing = false;
    private Dialog installDialog;
    private ApkUpdateDownload activeApkDownload;
    private Dialog settingsDialog;
    private Runnable settingsRefresh;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private WebPageLoad pageLoad;
    private final Runnable loadTimeout = () -> checkPageLoad(true);
    private final Runnable checkTimeout = () -> failUnlessLoadingScript("电脑端页面加载超时，WebView 未响应检查");
    private Runnable installPoll;

    private String pageThemeJs() {
        String theme = isLightTheme(this) ? "light" : "dark";
        return "(function(){try{document.documentElement.dataset.theme='" + theme
            + "';}catch(e){}})()";
    }

    /** 页面首屏解析时就能读到主题，避免加载/重连时先按默认深色闪一下。 */
    private void applyPageThemeCookie(String url) {
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setCookie(url, "wb_theme=" + (isLightTheme(this) ? "light" : "dark")
                + "; path=/; max-age=31536000; SameSite=Lax");
            cm.flush();
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        applyPalette(isLightTheme(this));
        installCrashHandler();
        try {
            createUi();
            maybePrewarmTailscale();
        } catch (Throwable t) {
            showCrash(t);
        }
    }

    private void createUi() {
        getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);
        int ui = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        if (Build.VERSION.SDK_INT >= 26) ui |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        getWindow().getDecorView().setSystemUiVisibility(
            isLightTheme(this) ? ui : (View.SYSTEM_UI_FLAG_VISIBLE));

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(BG);

        // 同一次运行中 APK 内容不变，刷新主页时无需反复列举内置资源。
        try { bundledEnvironment = LocalEngine.hasBundledEnvironment(this); }
        catch (java.io.IOException e) { LocalEngine.log(this, "读取内置环境信息失败：" + e.getMessage()); }
        homeView = buildHomeView();
        root.addView(homeView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        webView = new SelectionWebView(this);
        webView.setBackgroundColor(BG);
        webView.setVisibility(View.GONE);
        // 长按空白处时 WebView 也会触发系统长按振动；页面本身没有长按菜单，关掉这个反馈
        webView.setHapticFeedbackEnabled(false);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        // 页面缩放交给图片查看器的双指手势，避免 WebView 原生缩放抢走触摸
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        pageBridge = new PageBridge(this);
        webView.addJavascriptInterface(pageBridge, "WorkbenchNative");
        // App 更新后清一次 WebView 缓存，避免旧的 m.js/m.css 被缓存住（新页面也带 ?v=）。
        int assetTag = LocalEngine.assetVersion();
        SharedPreferences webPrefs = getSharedPreferences("web", MODE_PRIVATE);
        if (webPrefs.getInt("asset_version", 0) != assetTag) {
            try {
                webView.clearCache(true);
            } catch (Exception ignored) {
            }
            webPrefs.edit().putInt("asset_version", assetTag).apply();
        }

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(request.getUrl());
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                pageBridge.reset();
                restoreTableWindow();
                // 网页内的“重新加载”也要有自己的超时和回调，不继承上次剩余时间。
                if ("pc".equals(mode) && view.getVisibility() == View.VISIBLE
                        && (pageLoad == null || pageLoad.committed)
                        && WebPageLoad.samePage(url, view.getUrl())) startPageLoad();
                // 页面一开始加载就设主题，尽量赶在首屏绘制前。
                view.evaluateJavascript(pageThemeJs(), null);
            }

            @Override
            public void onLoadResource(WebView view, String url) {
                WebPageLoad load = pageLoad;
                if (load == null || !load.pc || load.scriptRequested || url == null) return;
                String path = Uri.parse(url).getPath();
                if (("/m.js".equals(path) || "/artifact-files.js".equals(path) || "/m.css".equals(path))
                        && isWorkbenchPage()) load.scriptRequested = true;
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                bindWorkbenchPage();
                if (pageLoad != null && WebPageLoad.samePage(url, view.getUrl())) pageLoad.committed = true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (view.getVisibility() != View.VISIBLE || !WebPageLoad.samePage(url, view.getUrl())) return;
                if (pageLoad != null) pageLoad.committed = true;
                bindWorkbenchPage();
                view.evaluateJavascript(HIDE_TIPS_JS, null);
                view.evaluateJavascript(pageThemeJs(), null);
                view.evaluateJavascript(RECONNECT_JS, null);
                checkPageLoad(false);
            }

            // 系统回收或渲染进程异常退出时，失效的 WebView 不能继续使用。
            // 回到主页，让用户主动重连；不要反复自动打开同一个异常页面。
            @Override
            public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                if (view != webView) return true;
                pageBridge.reset();
                cancelLoadTimeout();
                pcProbeGeneration++;
                mode = "home";
                if (view.getParent() instanceof ViewGroup) ((ViewGroup) view.getParent()).removeView(view);
                webView = null;
                view.destroy();
                if (!isFinishing() && !isDestroyed()) {
                    Toast.makeText(MainActivity.this, "页面已中断，请重新进入工作台", Toast.LENGTH_SHORT).show();
                    recreate();
                }
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame() || view.getVisibility() != View.VISIBLE
                        || !WebPageLoad.samePage(request.getUrl().toString(), view.getUrl())) return;
                if ("pc".equals(mode)) {
                    LocalEngine.log(MainActivity.this, "电脑端主页面加载错误，错误码 " + error.getErrorCode());
                }
                showLoadError();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                // <input capture>：直接调相机，结果通过私有 content URI 交回 WebView。
                if (params.isCaptureEnabled()) {
                    try {
                        File file = CaptureProvider.newCaptureFile(MainActivity.this);
                        Uri uri = CaptureProvider.uriFor(file);
                        Intent capture = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                        capture.putExtra(MediaStore.EXTRA_OUTPUT, uri);
                        capture.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                                | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        if (capture.resolveActivity(getPackageManager()) == null) {
                            throw new ActivityNotFoundException("no camera");
                        }
                        captureUri = uri;
                        captureFile = file;
                        startActivityForResult(capture, REQ_CAPTURE);
                        return true;
                    } catch (Exception e) {
                        cleanupCapture();
                        // 没有相机应用时退回文件选择器，不让页面卡住。
                    }
                }
                try {
                    Intent intent = params.createIntent();
                    String[] accept = params.getAcceptTypes();
                    boolean imageOnly = accept != null && accept.length > 0;
                    if (imageOnly) {
                        for (String a : accept) {
                            if (a == null || !a.toLowerCase().startsWith("image/")) {
                                imageOnly = false;
                                break;
                            }
                        }
                    }
                    intent.setType(imageOnly ? "image/*" : "*/*");
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(intent, REQ_FILE);
                    return true;
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    return false;
                }
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message,
                                       final android.webkit.JsResult result) {
                final boolean[] settled = {false};
                Dialog d = MainActivity.this.showDarkMessage("请确认", null, message,
                    "确定", dlg -> {
                        settled[0] = true;
                        result.confirm();
                        return true;
                    },
                    "取消", dlg -> {
                        settled[0] = true;
                        result.cancel();
                        return true;
                    },
                    null, null, MUTED, false);
                d.setCancelable(false);
                d.setOnDismissListener(dlg -> {
                    if (!settled[0]) result.cancel();
                });
                return true;
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message,
                                     final android.webkit.JsResult result) {
                final boolean[] settled = {false};
                Dialog d = MainActivity.this.showDarkMessage("提示", null, message,
                    "知道了", dlg -> {
                        settled[0] = true;
                        result.confirm();
                        return true;
                    },
                    null, null, null, null, MUTED, false);
                d.setCancelable(false);
                d.setOnDismissListener(dlg -> {
                    if (!settled[0]) result.confirm();
                });
                return true;
            }
        });

        root.addView(webView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        progress = new ProgressBar(this);
        FrameLayout.LayoutParams pp = new FrameLayout.LayoutParams(dp(96), dp(96));
        pp.gravity = Gravity.CENTER;
        root.addView(progress, pp);
        progress.setVisibility(View.GONE);

        loadingText = text("", 13, MUTED);
        loadingText.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.CENTER;
        lp.topMargin = dp(120);
        root.addView(loadingText, lp);
        loadingText.setVisibility(View.GONE);

        errorView = buildErrorView();
        errorView.setVisibility(View.GONE);
        root.addView(errorView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 主页左下角的重要更新提醒：只有 update.json 标记 important=true 且版本更高时才显示。
        importantUpdateBadge = text("", 12, ORANGE);
        importantUpdateBadge.setTypeface(Typeface.DEFAULT_BOLD);
        importantUpdateBadge.setGravity(Gravity.CENTER_VERTICAL);
        importantUpdateBadge.setPadding(dp(14), dp(9), dp(14), dp(9));
        importantUpdateBadge.setBackground(rounded(CARD, ORANGE, 999));
        importantUpdateBadge.setElevation(dp(5));
        importantUpdateBadge.setClickable(true);
        importantUpdateBadge.setFocusable(true);
        importantUpdateBadge.setVisibility(View.GONE);
        importantUpdateBadge.setOnClickListener(v -> {
            if (importantUpdateInfo != null) checkForUpdates();
        });
        FrameLayout.LayoutParams badgeLp = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        badgeLp.gravity = Gravity.BOTTOM | Gravity.START;
        badgeLp.leftMargin = dp(18);
        badgeLp.bottomMargin = dp(26);
        root.addView(importantUpdateBadge, badgeLp);

        setContentView(root);
        registerNetworkMonitor();
        loadPcUrls();
        LocalConfig.ensureDefaultEffort(this);
        LocalConfig.ensureDerpPolicy(this);
        PhoneControlServer.ensureConfigFile(this);
        showHome();
        refreshHomeStatus();
        boolean reconnectPc = getSharedPreferences(PREFS, MODE_PRIVATE)
            .getBoolean(PREF_PC_RECONNECT, false);
        if (reconnectPc) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putBoolean(PREF_PC_RECONNECT, false).apply();
            handler.postDelayed(this::openPcMode, 300);
        } else if (getIntent() != null && getIntent().getBooleanExtra(EXTRA_SHOW_LOG, false)) {
            handler.postDelayed(this::showLogDialog, 500);
        }
        if (!reconnectPc && getIntent() != null) {
            String conv = getIntent().getStringExtra(EXTRA_CONV_ID);
            if (conv != null && !conv.isEmpty()) {
                pendingPhoneConvId = conv;
                handler.postDelayed(this::openPhoneMode, 350);
            } else if (getIntent().getBooleanExtra(EXTRA_INTERJECT, false)) {
                handler.postDelayed(this::openPhoneMode, 350);
            }
        }
    }

    private void registerNetworkMonitor() {
        if (networkCallback != null) return;
        try {
            ConnectivityManager cm =
                (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return;
            lastNetworkKey = currentNetworkKey();
            lastNetworkValidated = isNetworkValidated();
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) {
                    handler.post(MainActivity.this::onNetworkMaybeChanged);
                }
                @Override public void onLost(Network network) {
                    handler.post(MainActivity.this::onNetworkMaybeChanged);
                }
                @Override public void onCapabilitiesChanged(Network network,
                                                            NetworkCapabilities caps) {
                    handler.post(MainActivity.this::onNetworkMaybeChanged);
                }
            };
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {
            networkCallback = null;
        }
    }

    private String currentNetworkKey() {
        try {
            ConnectivityManager cm =
                (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return "";
            Network n = cm.getActiveNetwork();
            if (n == null) return "none";
            NetworkCapabilities caps = cm.getNetworkCapabilities(n);
            if (caps == null) return "none";
            String type = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ? "wifi"
                : caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? "cell"
                : caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ? "eth"
                : caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ? "vpn" : "other";
            return type + ":" + n;
        } catch (Exception e) {
            return "";
        }
    }

    private void onNetworkMaybeChanged() {
        if (isFinishing() || isDestroyed()) return;
        String key = currentNetworkKey();
        if (key.isEmpty()) return;
        boolean validated = isNetworkValidated();
        boolean becameValidated = validated && !lastNetworkValidated;
        lastNetworkValidated = validated;
        boolean keyChanged = !key.equals(lastNetworkKey);
        if (!keyChanged && !becameValidated) return;

        if (keyChanged) {
            lastNetworkKey = key;
            // 短暂掉线后回到同一网络，不必重建页面，避免打断输入。
            pcNetworkDirty = !pcNetworkKey.isEmpty() && !key.equals(pcNetworkKey);
            if (!resumed || !"pc".equals(mode) || "none".equals(key)
                    || pcReconnectScheduled || pcReconnecting) {
                return;
            }
            pcReconnectScheduled = true;
            handler.postDelayed(() -> {
                pcReconnectScheduled = false;
                if (!"pc".equals(mode) || isFinishing() || isDestroyed()) return;
                String current = currentNetworkKey();
                if (!resumed || "none".equals(current)) return;
                if (pcNetworkKey.equals(current) && !current.isEmpty()) {
                    pcNetworkDirty = false;
                    if (!pcProbing && errorView.getVisibility() == View.VISIBLE) openPcMode();
                    return;
                }
                recreateForPcReconnect(false);
            }, 800);
            return;
        }

        // 同一个 Wi-Fi 从不认证变成已认证：只在连接失败页自动重试，
        // 不要打断已经正常打开的页面。
        if (becameValidated && "pc".equals(mode) && resumed
                && !pcProbing && !pcReconnecting
                && errorView != null && errorView.getVisibility() == View.VISIBLE) {
            LocalEngine.log(this, "网络认证完成，自动重试电脑端");
            openPcMode();
        }
    }

    private boolean isNetworkValidated() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            Network n = cm.getActiveNetwork();
            NetworkCapabilities caps = n == null ? null : cm.getNetworkCapabilities(n);
            return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
        } catch (Exception e) {
            return false;
        }
    }

    private void recreateForPcReconnect(boolean resetTailscale) {
        if (isFinishing() || isDestroyed() || pcReconnecting) return;
        pcReconnecting = true;
        final Runnable recreate = () -> {
            if (isFinishing() || isDestroyed()) return;
            getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                .putBoolean(PREF_PC_RECONNECT, true).apply();
            pcProbeGeneration++;
            pcProbing = false;
            recreate();
        };
        if (!resetTailscale) {
            recreate.run();
            return;
        }
        new Thread(() -> {
            try {
                LocalEngine.stopTailscaleProxy(MainActivity.this);
            } catch (Exception ignored) {
            }
            runOnUiThread(recreate);
        }, "pc-net-reconnect").start();
    }

    /** 页面里的「重连」在 App 内改走原生重建；返回 false 时页面仍会 location.reload。 */
    boolean reconnectPcFromPage() {
        if (!"pc".equals(mode)) return false;
        handler.post(() -> recreateForPcReconnect(true));
        return true;
    }

    // ---------------------------------------------------------------- 主页

    private LinearLayout buildHomeView() {
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setBackgroundColor(BG);
        page.setPadding(dp(22), dp(46), dp(22), dp(26));

        int markSize = dp(30);
        int markGap = dp(10);
        LinearLayout titleRow = new LinearLayout(this);
        titleRow.setOrientation(LinearLayout.HORIZONTAL);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);
        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.ic_star_mark);
        mark.setScaleType(ImageView.ScaleType.FIT_CENTER);
        mark.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        titleRow.addView(mark, new LinearLayout.LayoutParams(markSize, markSize));
        TextView title = text("Claude 工作台", 26, FG);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tp.leftMargin = markGap;
        titleRow.addView(title, tp);
        page.addView(titleRow);

        TextView sub = text("选择在这台手机上工作，或远程连接电脑", 13, MUTED);
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        sp.topMargin = dp(6);
        sp.leftMargin = markSize + markGap;
        page.addView(sub, sp);

        homePcStatus = text("", 12, BLUE);
        page.addView(card("电脑端", "远程连接你的电脑，使用完整仓库和工具链", BLUE,
            R.drawable.ic_home_pc, homePcStatus, this::openPcMode), marginTop(dp(26)));

        homePhoneStatus = text("", 12, ORANGE);
        page.addView(card("手机端", "直接在这台手机上运行 Claude Code", ORANGE,
            R.drawable.ic_home_phone, homePhoneStatus, this::openPhoneMode), marginTop(dp(14)));

        page.addView(buildHomeSettingsCard(), marginTop(dp(18)));

        TextView tip = text("手机端不依赖电脑；电脑端需要电脑开机并运行「远程访问」。\n"
            + (bundledEnvironment ? "完整包已内置手机端环境，首次安装需预留 1.8 GB 空间。"
                                  : "精简包首次安装环境需联网，请预留 1.8 GB 空间。"), 11, FAINT);
        tip.setLineSpacing(dp(3), 1f);
        page.addView(tip, marginTop(dp(18)));

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BG);
        scroll.addView(page, new ScrollView.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return new LinearLayout(this) {{
            setOrientation(LinearLayout.VERTICAL);
            addView(scroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }};
    }

    private TextView homeChip() {
        TextView t = text("", 10, MUTED);
        t.setPadding(dp(6), dp(3), dp(6), dp(3));
        t.setBackground(rounded(CHIP_BG, STROKE, 999));
        return t;
    }

    private void setStatusChip(TextView v, String label, int color) {
        if (v == null) return;
        String text = "● " + label;
        if (text.contentEquals(v.getText()) && color == v.getCurrentTextColor()) return;
        v.setVisibility(View.VISIBLE);
        v.setText(text);
        v.setTextColor(color);
        v.setBackground(rounded(
            Color.argb(20, Color.red(color), Color.green(color), Color.blue(color)),
            Color.argb(90, Color.red(color), Color.green(color), Color.blue(color)),
            999));
    }

    private LinearLayout buildHomeSettingsCard() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(14), dp(13), dp(12), dp(13));
        card.setBackground(rounded(CARD, STROKE, 16));
        card.setClickable(true);
        card.setFocusable(true);
        card.setOnClickListener(v -> showPhoneSettings());

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        TextView icon = text("⚙", 18, MUTED);
        icon.setGravity(Gravity.CENTER);
        icon.setBackground(rounded(CHIP_BG, STROKE, 12));
        top.addView(icon, new LinearLayout.LayoutParams(dp(38), dp(38)));

        LinearLayout main = new LinearLayout(this);
        main.setOrientation(LinearLayout.VERTICAL);
        main.setPadding(dp(11), 0, 0, 0);
        TextView title = text("设置与日志", 15, FG);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        main.addView(title);
        TextView sub = text("权限、运行环境与更新", 11, MUTED);
        sub.setPadding(0, dp(2), 0, 0);
        main.addView(sub);
        top.addView(main, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        TextView arrow = text("›", 20, FAINT);
        arrow.setPadding(dp(6), 0, 0, 0);
        top.addView(arrow);
        card.addView(top);

        LinearLayout chips = new LinearLayout(this);
        chips.setOrientation(LinearLayout.HORIZONTAL);
        chips.setGravity(Gravity.CENTER_VERTICAL);
        homeStorageStatus = homeChip();
        chips.addView(homeStorageStatus);
        homeControlStatus = homeChip();
        LinearLayout.LayoutParams c1 = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        c1.leftMargin = dp(6);
        chips.addView(homeControlStatus, c1);
        homeOverlayStatus = homeChip();
        LinearLayout.LayoutParams c2 = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        c2.leftMargin = dp(6);
        chips.addView(homeOverlayStatus, c2);
        card.addView(chips, marginTop(dp(10)));
        return card;
    }

    private LinearLayout card(String title, String subtitle, int accent, int iconRes,
                              TextView status, Runnable onClick) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(18), dp(16), dp(18), dp(14));
        card.setBackground(rounded(CARD, STROKE, 18));
        card.setClickable(true);
        card.setFocusable(true);
        card.setOnClickListener(v -> onClick.run());

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout titleWrap = new LinearLayout(this);
        titleWrap.setOrientation(LinearLayout.HORIZONTAL);
        titleWrap.setGravity(Gravity.CENTER_VERTICAL);
        TextView t = text(title, 20, FG);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        titleWrap.addView(t);
        if (iconRes != 0) {
            ImageView icon = new ImageView(this);
            icon.setImageResource(iconRes);
            icon.setColorFilter(accent);
            icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(dp(20), dp(20));
            ip.leftMargin = dp(7);
            titleWrap.addView(icon, ip);
        }
        row.addView(titleWrap, new LinearLayout.LayoutParams(0,
            ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        TextView arrow = text("›", 24, accent);
        row.addView(arrow);
        card.addView(row);

        TextView d = text(subtitle, 13, MUTED);
        d.setLineSpacing(dp(2), 1f);
        card.addView(d, marginTop(dp(5)));

        card.addView(status, marginTop(dp(10)));
        return card;
    }

    public void showHome() {
        restoreTableWindow();
        dismissSettingsDialog();
        mode = "home";
        downloadOrigin = null;
        PhoneControlServer.setPhoneModeVisible(false);
        PhoneControlServer.onPhoneChatHidden();
        pcProbeGeneration++;
        pcProbing = false;
        cancelLoadTimeout();
        if (webView != null) {
            webView.stopLoading();
            webView.setVisibility(View.GONE);
        }
        if (progress != null) progress.setVisibility(View.GONE);
        if (loadingText != null) loadingText.setVisibility(View.GONE);
        if (errorView != null) errorView.setVisibility(View.GONE);
        if (homeView != null) homeView.setVisibility(View.VISIBLE);
        updateImportantBadge();
        refreshHomeStatus();
        handler.removeCallbacks(homeStatusPoll);
        handler.postDelayed(homeStatusPoll, 3000);
    }

    private void refreshHomeStatusSoon() {
        handler.postDelayed(this::refreshHomeStatus, 400);
        handler.postDelayed(this::refreshHomeStatus, 1200);
    }

    private void refreshHomeStatus() {
        if (homePcStatus == null) return;
        if (pcUrls.isEmpty()) {
            homePcStatus.setText("未配置 · 点此粘贴电脑的远程地址");
        } else {
            String first = pcUrls.get(0);
            String host = "";
            try {
                host = Uri.parse(first).getHost();
            } catch (Exception ignored) {
            }
            String extra = pcUrls.size() > 1 ? "（共 " + pcUrls.size() + " 个，自动尝试）" : "";
            homePcStatus.setText("已配置 · " + (host == null ? first : host) + extra);
        }

        homePhoneStatus.setTextColor(
            LocalEngine.isRunning() && LocalEngine.currentPort() > 0 ? GREEN : ORANGE);
        if (LocalEngine.isInstalling()) {
            homePhoneStatus.setText("安装中 · 点此查看进度");
        } else if (!LocalConfig.isConfigured(this)) {
            homePhoneStatus.setText("未配置 · 点此填写 DeepSeek API Key");
        } else if (LocalEngine.isRunning() && LocalEngine.currentPort() > 0) {
            homePhoneStatus.setText("运行中 · 127.0.0.1:" + LocalEngine.currentPort());
        } else if (LocalEngine.isInstalled(this)) {
            homePhoneStatus.setText("已安装 · 点此启动");
        } else {
            homePhoneStatus.setText(bundledEnvironment ? "环境未安装 · 点此离线安装" : "环境未安装 · 点此联网安装");
        }

        boolean storageOk = LocalConfig.hasAllFilesAccess(this);
        setStatusChip(homeStorageStatus, storageOk ? "存储 已授权" : "存储 未授权",
            storageOk ? GREEN : ORANGE);
        if (PhoneControlServer.isRunning()) {
            setStatusChip(homeControlStatus, "控制 已开启", GREEN);
        } else if (PhoneControlServer.isEnabled(this)) {
            setStatusChip(homeControlStatus, "控制 待授权", ORANGE);
        } else {
            setStatusChip(homeControlStatus, "控制 未开启", ORANGE);
        }
        boolean overlayOk = Settings.canDrawOverlays(this);
        setStatusChip(homeOverlayStatus, overlayOk ? "悬浮窗 已授权" : "悬浮窗 未授权",
            overlayOk ? GREEN : ORANGE);
    }

    private void updateImportantBadge() {
        if (importantUpdateBadge == null) return;
        boolean show = "home".equals(mode) && importantUpdateInfo != null;
        if (show) {
            importantUpdateBadge.setText("重要更新 v"
                + importantUpdateInfo.optString("versionName", ""));
        }
        importantUpdateBadge.setVisibility(show ? View.VISIBLE : View.GONE);
    }

    // ---------------------------------------------------------------- 电脑端

    private void openPcMode() {
        dismissSettingsDialog();
        if (pcNetworkDirty) {
            pcNetworkDirty = false;
            // 先复用已经在跑且健康的 tsproxy；openPcMode 探活失败时会自己重启。
            recreateForPcReconnect(false);
            return;
        }
        if (pcUrls.isEmpty()) {
            String tsPc = LocalConfig.tsPcUrl(this);
            String normalized = normalizePcUrl(tsPc);
            if (normalized != null) {
                pcUrls.add(normalized);
                savePcUrls();
            } else {
                showSetupDialog();
                return;
            }
        }
        if (pcProbing) return;
        pcProbing = true;
        mode = "pc";
        showLoading("正在连接电脑端…");
        final int generation = ++pcProbeGeneration;
        final List<String> candidates = new ArrayList<>(pcUrls);
        new Thread(() -> {
            // 同网段已经可用时，外网是否通过系统验证不影响局域网直连。
            Thread pw = tsPrewarmThread;
            boolean lan = hasReachableLanCandidate(candidates);
            if (!lan && !LocalEngine.isTailscaleProxyRunning() && (pw == null || !pw.isAlive())) {
                waitForNetworkReady(1000);
                lan = hasReachableLanCandidate(candidates);
            }
            final boolean tsEnabled = LocalConfig.tsEnabled(MainActivity.this)
                && !LocalConfig.tsPcUrl(MainActivity.this).isEmpty();
            if (!lan && hasPrivateLanUrl(candidates) && hasLanTransportWithoutIpv4()) {
                lan = waitForLanCandidate(candidates, 1500);
            }
            if (generation != pcProbeGeneration || !"pc".equals(mode)) return;
            // 健康的同网段仍然优先，避免在家每次打开都启动代理。
            final boolean skipLan = !lan;
            String found = skipLan && tsEnabled
                ? raceWarmProxy(generation, () -> probeFastestPcUrl(candidates, generation, true))
                : probeFastestPcUrl(candidates, generation, skipLan);
            if (found == null && lan && generation == pcProbeGeneration) {
                found = tsEnabled
                    ? raceWarmProxy(generation, () -> retryLanCandidates(candidates, generation))
                    : retryLanCandidates(candidates, generation);
            }

            // 配置的地址都不通时，再等/启动内置 tsnet 代理（不依赖 Tailscale App）。
            if (found == null && tsEnabled) {
                LocalEngine.log(this, "配置地址都不可达，使用内置 Tailscale");
                found = startBuiltinAndProbe(generation);
            }
            final String target = found;
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                if (generation != pcProbeGeneration || !"pc".equals(mode)) return;
                pcProbing = false;
                if (target == null) {
                    showLoadError();
                    return;
                }
                promotePcUrl(target);
                showWebView(target, "pc");
            });
        }, "pc-probe").start();
    }

    private String raceWarmProxy(int generation, java.util.function.Supplier<String> direct) {
        if (!LocalEngine.isTailscaleProxyRunning()) startTailscalePrewarm();
        final Thread warming = tsPrewarmThread;
        return PcPageProbe.withWarmProxy(direct, () -> {
            try {
                if (warming != null && warming.isAlive()) warming.join(5000);
            } catch (InterruptedException cancelled) {
                Thread.currentThread().interrupt();
                return null;
            }
            if (generation != pcProbeGeneration || !"pc".equals(mode) ||
                    !LocalEngine.isTailscaleProxyRunning() || LocalEngine.tsDerpPolicyChanged(this)) return null;
            String local = LocalConfig.tsLocalUrl(this);
            return !local.isEmpty() && probePcUrl(local, 1000, 2000) ? local : null;
        });
    }

    /** 内置 Tailscale 刚连上时对端路径可能还没就绪，给几次短重试。 */
    private boolean probeBuiltinPc(int generation) {
        String local = LocalConfig.tsLocalUrl(this);
        if (local.isEmpty()) return false;
        // 第一次请求有时会卡在 tsnet 的首个 Dial 上；12 秒才超时会白等。
        // 5 秒超时 + 3 次重试，能更早触发第二次 Dial/握手。
        for (int i = 0; i < 3; i++) {
            if (generation != pcProbeGeneration || !"pc".equals(mode)) return false;
            if (probePcUrl(local, 2500, 5000)) return true;
            if (i < 2) {
                try {
                    Thread.sleep(1000);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return false;
                }
            }
        }
        return false;
    }

    /** 启动内置 Tailscale，再用它本机的 127.0.0.1:4720 探测电脑页面。 */
    private String startBuiltinAndProbe(int generation) {
        if (generation != pcProbeGeneration || !"pc".equals(mode)) return null;
        // 公网 Wi-Fi 的预热线程可能还在登录；等它，避免又起一个抢 4720。
        Thread prewarm = tsPrewarmThread;
        if (prewarm != null && prewarm.isAlive()) {
            try {
                prewarm.join(12000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return null;
            }
        }
        // 代理已经在跑：先看 DERP 策略是否随网络变了，再探活；都不行就重启。
        if (LocalEngine.isTailscaleProxyRunning()) {
            boolean policyChanged = LocalEngine.tsDerpPolicyChanged(MainActivity.this);
            if (!policyChanged && probeBuiltinPc(generation)) {
                return LocalConfig.tsLocalUrl(MainActivity.this);
            }
            // 这一轮可能已经被新的探测/重建取代，别去停别人正在用的代理。
            if (generation != pcProbeGeneration || !"pc".equals(mode)) return null;
            Boolean peerOnline = LocalEngine.tsPeerOnline(MainActivity.this);
            if (!policyChanged && peerOnline != null && !peerOnline) {
                // Tailscale 已连上，但电脑端不在线；再重启代理也帮不上，直接报错。
                LocalEngine.log(MainActivity.this, "内置 Tailscale 已连接，但电脑端不在线");
                return null;
            }
            LocalEngine.log(MainActivity.this, policyChanged
                ? "内置 Tailscale 的 DERP 策略随网络变化，重启代理"
                : "内置 Tailscale 探活失败，重启代理");
            try {
                LocalEngine.stopTailscaleProxy(MainActivity.this);
            } catch (Exception ignored) {
            }
        }
        runOnUiThread(() -> {
            if (generation == pcProbeGeneration && "pc".equals(mode) && loadingText != null) {
                loadingText.setText("正在启动内置 Tailscale…");
            }
        });
        try {
            LocalEngine.startTailscaleProxy(MainActivity.this,
                line -> LocalEngine.log(MainActivity.this, line));
            if (generation != pcProbeGeneration || !"pc".equals(mode)) return null;
            if (probeBuiltinPc(generation)) {
                runOnUiThread(() -> {
                    if (generation == pcProbeGeneration && "pc".equals(mode) && loadingText != null) {
                        loadingText.setText("正在打开电脑端…");
                    }
                });
                return LocalConfig.tsLocalUrl(MainActivity.this);
            }
        } catch (Exception e) {
            LocalEngine.log(MainActivity.this, "内置 Tailscale 启动失败（继续其它地址）：" + e);
        }
        return null;
    }

    /** 在后台提前启动内置 tsnet，和地址探测并行，省掉公网 Wi-Fi 的启动等待。 */
    private synchronized void startTailscalePrewarm() {
        if (isFinishing() || isDestroyed() || LocalEngine.isTailscaleProxyRunning()) return;
        Thread old = tsPrewarmThread;
        if (old != null && old.isAlive()) return;
        Thread t = new Thread(() -> {
            try {
                // 不在预热前等网络校验：tsnet 自己能等网卡/重试，
                // 多等 2.5 秒只会把首次连接整体往后推。
                LocalEngine.startTailscaleProxy(MainActivity.this,
                    line -> LocalEngine.log(MainActivity.this, line));
                LocalEngine.log(MainActivity.this, "内置 Tailscale 已预连接");
            } catch (Exception e) {
                LocalEngine.log(MainActivity.this, "内置 Tailscale 预连接失败：" + e);
            }
        }, "tsnet-prewarm");
        t.setDaemon(true);
        tsPrewarmThread = t;
        t.start();
    }

    /**
     * 上次用的是电脑端、当前又在蜂窝/非同网段 Wi-Fi：App 一打开就在后台预热内置 Tailscale。
     * 这样用户点「电脑端」时代理往往已经连好，不用再等 6 秒 tsnet 登录。
     */
    private void maybePrewarmTailscale() {
        try {
            String last = getSharedPreferences(PREFS, MODE_PRIVATE)
                .getString(PREF_LAST_MODE, "");
            if (!"pc".equals(last)) return;
            if (!LocalConfig.tsEnabled(this) || LocalConfig.tsPcUrl(this).isEmpty()) return;
            if (LocalEngine.isTailscaleProxyRunning()) return;
            // 有同网段 Wi-Fi/以太网时优先 LAN，不在打开 App 时就预热 Tailscale。
            if (hasPrivateLanUrl(pcUrls) && hasLanTransportWithoutIpv4()) return;
            boolean needTailscale = !hasReachableLanCandidate(pcUrls);
            if (!needTailscale) return;
            handler.postDelayed(this::startTailscalePrewarm, 100);
        } catch (Exception ignored) {
        }
    }

    /** 更新/刚启动时网络可能还没通过系统校验，先短暂等它就绪再探测电脑端。 */
    private void waitForNetworkReady(int timeoutMs) {
        long deadline = System.currentTimeMillis() + Math.max(0, timeoutMs);
        while (System.currentTimeMillis() < deadline) {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
                if (cm != null) {
                    Network n = cm.getActiveNetwork();
                    NetworkCapabilities caps = n == null ? null : cm.getNetworkCapabilities(n);
                    if (caps != null
                            && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                            && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                        return;
                    }
                }
            } catch (Exception ignored) {
            }
            try {
                Thread.sleep(250);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    /** 家里/局域网地址；同一局域网内优先直连，避免绕去内置 Tailscale。 */
    private boolean isPrivateLanUrl(String url) {
        try {
            String host = Uri.parse(url).getHost();
            if (host == null) return false;
            host = host.toLowerCase(Locale.US);
            if (host.equals("localhost")) return true;
            if (host.matches("\\d+\\.\\d+\\.\\d+\\.\\d+")) {
                String[] p = host.split("\\.");
                int a = Integer.parseInt(p[0]);
                int b = Integer.parseInt(p[1]);
                return a == 10 || (a == 172 && b >= 16 && b <= 31)
                    || (a == 192 && b == 168) || a == 127 || (a == 169 && b == 254);
            }
            return !host.contains(".") || host.endsWith(".local")
                || host.endsWith(".lan") || host.endsWith(".home");
        } catch (Exception e) {
            return false;
        }
    }

    /** 当前 Wi-Fi/以太网是否和某个配置的 LAN 地址在同一网段；纯蜂窝下为 false。 */
    private boolean hasReachableLanCandidate(List<String> urls) {
        for (String u : urls) {
            if (isPrivateLanUrl(u) && isOnSameSubnetAs(u)) return true;
        }
        return false;
    }

    private boolean hasPrivateLanUrl(List<String> urls) {
        for (String u : urls) {
            if (isPrivateLanUrl(u)) return true;
        }
        return false;
    }

    /** 有 Wi-Fi/以太网网卡但还没拿到 IPv4 地址（刚连接/切换中）。 */
    private boolean hasLanTransportWithoutIpv4() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            boolean sawLan = false;
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities caps = cm.getNetworkCapabilities(n);
                if (caps == null) continue;
                if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                        && !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) {
                    continue;
                }
                sawLan = true;
                LinkProperties lp = cm.getLinkProperties(n);
                if (lp == null) continue;
                for (LinkAddress la : lp.getLinkAddresses()) {
                    if (la.getAddress() instanceof Inet4Address) return false;
                }
            }
            return sawLan;
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean waitForLanCandidate(List<String> urls, int timeoutMs) {
        long deadline = System.currentTimeMillis() + Math.max(0, timeoutMs);
        while (true) {
            if (hasReachableLanCandidate(urls)) return true;
            if (System.currentTimeMillis() >= deadline) return false;
            try {
                Thread.sleep(150);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
    }

    /** 局域网地址首次探测失败后的短重试，避免偶发慢响应直接落到内置 Tailscale。 */
    private String retryLanCandidates(List<String> urls, int generation) {
        final List<String> lan = new ArrayList<>();
        for (String u : urls) {
            if (generation != pcProbeGeneration || !"pc".equals(mode)) return null;
            if (isPrivateLanUrl(u)) lan.add(u);
        }
        if (lan.isEmpty()) return null;
        LocalEngine.log(this, "局域网地址首次探测失败，正在重试");
        try {
            Thread.sleep(250);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        }
        return PcPageProbe.fastest(lan, url -> PcPageProbe.latency(url, 1800, 3000));
    }

    private boolean isOnSameSubnetAs(String url) {
        try {
            String host = Uri.parse(url).getHost();
            if (host == null) return false;
            boolean numeric = host.matches("\\d+\\.\\d+\\.\\d+\\.\\d+");
            long want = 0;
            if (numeric) {
                InetAddress target = InetAddress.getByName(host);
                if (!(target instanceof Inet4Address)) return true;
                want = ipv4ToLong(target);
            }
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return true;
            // 不能只看 activeNetwork：官方 Tailscale App 会占 VPN 通道，
            // 活动网络可能是 100.x 的 VPN，而不是 Wi-Fi。这里单独看 Wi-Fi/以太网。
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities caps = cm.getNetworkCapabilities(n);
                if (caps == null) continue;
                if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                        && !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) {
                    continue;
                }
                // 主机名/.local 无法在不确定网络的情况下解析，有局域网网卡就交给短超时探测。
                if (!numeric) return true;
                LinkProperties lp = cm.getLinkProperties(n);
                if (lp == null) continue;
                for (LinkAddress la : lp.getLinkAddresses()) {
                    InetAddress local = la.getAddress();
                    if (!(local instanceof Inet4Address)) continue;
                    int prefix = la.getPrefixLength();
                    if (prefix < 0 || prefix > 32) continue;
                    long mask = prefix == 0 ? 0L : (0xffffffffL << (32 - prefix)) & 0xffffffffL;
                    if ((ipv4ToLong(local) & mask) == (want & mask)) return true;
                }
            }
            // 未分到 IPv4 时由外层短暂等待；蜂窝或网段不匹配时跳过 LAN。
            return false;
        } catch (Exception e) {
            return true;
        }
    }

    private long ipv4ToLong(InetAddress a) {
        byte[] b = a.getAddress();
        if (b == null || b.length != 4) return 0L;
        return ((long) (b[0] & 0xff) << 24) | ((long) (b[1] & 0xff) << 16)
            | ((long) (b[2] & 0xff) << 8) | (long) (b[3] & 0xff);
    }

    private boolean probePcUrl(String url, int connectMs, int readMs) {
        return PcPageProbe.latency(url, connectMs, readMs) >= 0;
    }

    /** 并行探测配置的地址：首个成功后短暂收尾，选 TTFB 最低的一条。 */
    private String probeFastestPcUrl(List<String> urls, int generation, boolean skipPrivateLan) {
        final List<String> list = new ArrayList<>();
        for (String u : urls) {
            if (generation != pcProbeGeneration || !"pc".equals(mode)) break;
            if (skipPrivateLan && isPrivateLanUrl(u)) continue;
            list.add(u);
        }
        return PcPageProbe.fastest(list, url -> {
            boolean lan = isPrivateLanUrl(url);
            // Wi-Fi 从后台省电唤醒时首个请求可能超过 1.5 秒；给局域网更宽裕的读取时间。
            return PcPageProbe.latency(url, lan ? 1200 : 2000, 2500);
        });
    }

    private void promotePcUrl(String url) {
        String u = normalizePcUrl(url);
        if (u == null) return;
        try {
            if ("127.0.0.1".equals(Uri.parse(u).getHost())) return;
        } catch (Exception ignored) {
        }
        pcUrls.remove(u);
        pcUrls.add(0, u);
        while (pcUrls.size() > 8) pcUrls.remove(pcUrls.size() - 1);
        savePcUrls();
    }

    private void showSetupDialog() {
        showSetupDialog(false);
    }

    private void showSetupDialog(boolean fromSettings) {
        if (setupShowing) return;
        setupShowing = true;
        if (progress != null) progress.setVisibility(View.GONE);

        final EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI
            | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        input.setSingleLine(false);
        input.setMinLines(4);
        input.setGravity(Gravity.TOP | Gravity.START);
        input.setTextColor(FG);
        input.setHintTextColor(FAINT);
        input.setHint("每行一个地址，例如：\n"
            + "http://192.168.x.x:4711/m/index.html?token=...\n"
            + "http://100.x.x.x:4711/m/index.html?token=...");
        if (!pcUrls.isEmpty()) input.setText(joinPcUrls());
        FrameLayout wrap = new FrameLayout(this);
        wrap.addView(input, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        TextView intro = text("在电脑客户端点左上角的手机图标，再点「复制连接地址」，"
            + "把复制的内容整段粘贴到这里；可以带多行和说明文字，App 会提取所有 http/https 地址并自动尝试。\n\n"
            + "配置了 Tailscale 会复制两条：同一 Wi-Fi 一条、出门一条，换网络时不用重新填。", 11.5f, MUTED);
        intro.setLineSpacing(dp(3), 1f);
        box.addView(intro);
        LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ilp.topMargin = dp(10);
        box.addView(wrap, ilp);
        box.addView(linkLine("还没有电脑客户端？GitHub：",
            "https://github.com/enneliang-stack/claude-workbench-update", 8));

        Dialog dialog = showDarkDialog(fromSettings ? "电脑连接地址" : "连接电脑端",
            "可填多条地址，自动尝试", box,
            fromSettings ? "保存" : "连接", d -> {
                List<String> urls = extractPcUrls(input.getText().toString());
                if (urls.isEmpty()) {
                    input.setError("没有识别到 http/https 地址");
                    return false;
                }
                pcUrls.clear();
                pcUrls.addAll(urls);
                savePcUrls();
                refreshHomeStatus();
                if (fromSettings) {
                    if (settingsRefresh != null) settingsRefresh.run();
                    Toast.makeText(this, "已保存电脑连接地址", Toast.LENGTH_SHORT).show();
                } else {
                    handler.post(this::openPcMode);
                }
                return true;
            },
            "取消", d -> true,
            null, null, MUTED, false, 0);
        dialog.setCancelable(fromSettings);
        dialog.setOnDismissListener(d -> setupShowing = false);
        input.requestFocus();
    }

    private String pcAddressSummary() {
        if (pcUrls.isEmpty()) return "未配置，点此粘贴电脑地址";
        String host = "";
        try {
            host = Uri.parse(pcUrls.get(0)).getHost();
        } catch (Exception ignored) {
        }
        if (host == null || host.isEmpty()) host = pcUrls.get(0);
        return pcUrls.size() > 1
            ? "当前 " + host + " 等 " + pcUrls.size() + " 条"
            : "当前 " + host;
    }

    private void loadPcUrls() {
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        pcUrls.clear();
        String list = p.getString(PREF_URLS, "");
        for (String line : list.split("\\r?\\n")) {
            String u = normalizePcUrl(line);
            if (u != null && !pcUrls.contains(u)) pcUrls.add(u);
        }
        String old = normalizePcUrl(p.getString(PREF_URL, ""));
        if (old != null && !pcUrls.contains(old)) pcUrls.add(0, old);
    }

    private void savePcUrls() {
        SharedPreferences.Editor e = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
        e.putString(PREF_URLS, joinPcUrls());
        e.putString(PREF_URL, pcUrls.isEmpty() ? "" : pcUrls.get(0));
        e.apply();
    }

    private String joinPcUrls() {
        StringBuilder sb = new StringBuilder();
        for (String u : pcUrls) {
            if (sb.length() > 0) sb.append('\n');
            sb.append(u);
        }
        return sb.toString();
    }

    private List<String> extractPcUrls(String text) {
        List<String> out = new ArrayList<>();
        if (text == null) return out;
        Matcher m = Pattern.compile("https?://[^\\s\"'<>]+", Pattern.CASE_INSENSITIVE).matcher(text);
        while (m.find()) {
            String raw = m.group().replaceAll("[.,;!?，。；：！？）)\\]}]+$", "");
            String u = normalizePcUrl(raw);
            if (u != null && !out.contains(u)) out.add(u);
        }
        if (out.isEmpty()) {
            String t = text.trim();
            if (!t.isEmpty() && !t.contains("\n") && !t.contains(" ")) {
                String u = normalizePcUrl(t);
                if (u != null) out.add(u);
            }
        }
        return out;
    }

    private String normalizePcUrl(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty()) return null;
        String scheme = s.toLowerCase(Locale.ROOT);
        if (!scheme.startsWith("http://") && !scheme.startsWith("https://")) {
            String host = s.split("[/:]")[0];
            boolean local = host.startsWith("192.168.") || host.startsWith("10.")
                || host.startsWith("127.") || host.startsWith("100.")
                || host.equals("localhost")
                || host.matches("172\\.(1[6-9]|2[0-9]|3[01])\\..*");
            s = (local ? "http://" : "https://") + s;
        }
        try {
            Uri u = Uri.parse(s);
            if (u.getHost() == null || u.getHost().isEmpty()) return null;
        } catch (Exception e) {
            return null;
        }
        int q = s.indexOf('?');
        String base = q >= 0 ? s.substring(0, q) : s;
        String query = q >= 0 ? s.substring(q + 1) : "";
        String lower = base.toLowerCase(Locale.ROOT);
        if (!lower.contains("/m/") && !lower.endsWith("/m")) {
            base = base.replaceAll("/+$", "") + "/m/index.html?app=1";
            if (!query.isEmpty()) base += "&" + query;
            s = base;
        }
        return s;
    }

    /**
     * 电脑页加载后从服务端拿到当前最新的局域网/Tailscale 地址并同步到这里。
     * 用户如果当初只粘贴了 Tailscale 地址，在家连过一次后就会记住同网段局域网地址，
     * 下次打开 App 在局域网内直接走局域网，不再启动内置 Tailscale。
     */
    void rememberPcUrlsFromPage(String text) {
        if (text == null) return;
        final List<String> urls = extractPcUrls(text);
        if (urls.isEmpty()) return;
        handler.post(() -> {
            List<String> ordered = new ArrayList<>();
            for (String u : urls) {
                if (isPrivateLanUrl(u) && !ordered.contains(u)) ordered.add(u);
            }
            for (String u : urls) {
                if (!isPrivateLanUrl(u) && !ordered.contains(u)) ordered.add(u);
            }
            for (String u : pcUrls) {
                if (!ordered.contains(u)) ordered.add(u);
            }
            while (ordered.size() > 8) ordered.remove(ordered.size() - 1);
            if (ordered.equals(pcUrls)) return;
            pcUrls.clear();
            pcUrls.addAll(ordered);
            savePcUrls();
            LocalEngine.log(this, "已从电脑页同步连接地址，共 " + pcUrls.size() + " 条");
        });
    }

    // ---------------------------------------------------------------- 手机端

    private void openPhoneMode() {
        dismissSettingsDialog();
        if (!LocalConfig.isConfigured(this)) {
            showPhoneConfigDialog(true);
            return;
        }
        if (!LocalEngine.isInstalled(this)) {
            showInstallDialog();
            return;
        }
        ensureNotificationPermission();
        startPhoneMode();
    }

    private void startPhoneMode() {
        if (phoneStarting) return;
        if (LocalEngine.isRunning() && LocalEngine.currentPort() > 0) {
            phonePort = LocalEngine.currentPort();
            phoneStarting = true;
            mode = "phone";
            showLoading("正在检查手机端页面…");
            checkPhonePageThenShow(phonePort);
            return;
        }
        phoneStarting = true;
        mode = "phone";
        showLoading("正在启动手机端…");
        try {
            EngineService.start(this);
        } catch (Exception e) {
            phoneStarting = false;
            LocalEngine.log(this, "启动前台服务失败：" + e);
            showLoadError();
            return;
        }

        final long deadline = System.currentTimeMillis() + 70000;
        final Runnable[] poll = new Runnable[1];
        poll[0] = () -> {
            if (!"phone".equals(mode)) {
                phoneStarting = false;
                return;
            }
            if (LocalEngine.isRunning() && LocalEngine.currentPort() > 0) {
                phonePort = LocalEngine.currentPort();
                showLoading("正在检查手机端页面…");
                // 页面校验必须放后台线程，否则主线程网络请求会抛 NetworkOnMainThreadException。
                checkPhonePageThenShow(phonePort);
                return;
            }
            if (System.currentTimeMillis() > deadline) {
                phoneStarting = false;
                showLoadError();
                return;
            }
            handler.postDelayed(poll[0], 500);
        };
        handler.postDelayed(poll[0], 500);
    }

    /** 后台校验手机端页面，成功后再切 WebView；避免主线程网络异常。 */
    private void checkPhonePageThenShow(final int port) {
        new Thread(() -> {
            try {
                LocalEngine.refreshPhoneSettings(this, port);
            } catch (Exception e) {
                LocalEngine.log(this, "手机端配置同步失败：" + e.getClass().getSimpleName());
                runOnUiThread(() -> {
                    phoneStarting = false;
                    if (isFinishing() || isDestroyed() || !"phone".equals(mode)) return;
                    showLoadError();
                    errorNote.setText("手机端配置未能生效，原配置和正在执行的任务已保留。请检查配置后重试。");
                });
                return;
            }
            final boolean ok = LocalEngine.phonePageOk(MainActivity.this, port);
            final String probe = ok ? "" : LocalEngine.phonePageProbe(MainActivity.this, port);
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed() || !"phone".equals(mode)) {
                    phoneStarting = false;
                    return;
                }
                if (!ok) {
                    phoneStarting = false;
                    LocalEngine.log(this, "手机端页面校验失败：" + probe);
                    showLoadError();
                    return;
                }
                phoneStarting = false;
                phonePort = port;
                showWebView(phoneUrl(port), "phone");
            });
        }, "phone-page-check").start();
    }

    private String phoneUrl(int port) {
        String token = LocalEngine.readGuiToken(this);
        String url = "http://127.0.0.1:" + port + "/m/index.html?app=1"
            + (token.isEmpty() ? "" : "&token=" + Uri.encode(token));
        if (pendingPhoneConvId != null && !pendingPhoneConvId.isEmpty()) {
            url += "#c=" + Uri.encode(pendingPhoneConvId);
        }
        return url;
    }

    private void showPhoneConfigDialog(boolean thenInstall) {
        showPhoneConfigDialog(thenInstall, false);
    }

    /** 手机本机页的「填写」按钮：在 App 内打开原生手机端配置窗口 */
    void openPhoneConfigFromPage() {
        if (!"phone".equals(mode)) return;
        showPhoneConfigDialog(false, true);
    }

    /** 设置里的「API Key 与模型」：手机本机页运行中时打开与电脑端一致的网页弹窗，打不开再退回原生窗口 */
    private void openPhoneApiKeySettings() {
        if ("phone".equals(mode) && phonePort > 0 && webView != null && webView.getUrl() != null) {
            dismissSettingsDialog();
            webView.evaluateJavascript(
                "(window.__wbOpenApiKeySheetFromNative&&window.__wbOpenApiKeySheetFromNative())===true",
                value -> {
                    if (!"true".equals(value) && !isFinishing() && !isDestroyed() && "phone".equals(mode)) {
                        showPhoneConfigDialog(false);
                    }
                });
            return;
        }
        showPhoneConfigDialog(false);
    }

    /** 手机本机页余额弹窗切换菜单：列出本机保存的 Key（只返回尾号、类型和标识） */
    String listPhoneApiKeys() {
        if (!"phone".equals(mode)) return null;
        return LocalConfig.apiKeysJson(this);
    }

    /** 手机本机页当前 Key 的脱敏信息（类型、尾号、非官方地址/模型） */
    String phoneApiKeyInfo() {
        if (!"phone".equals(mode)) return null;
        return LocalConfig.apiKeyInfoJson(this);
    }

    /** 手机本机页余额弹窗切换菜单：删除本机已保存的非当前 Key */
    String deletePhoneApiKey(String id) {
        if (!"phone".equals(mode)) return null;
        String result = LocalConfig.deleteApiKey(this, id);
        runOnUiThread(this::refreshHomeStatus);
        return result;
    }

    /** 手机本机页余额弹窗切换菜单：切换当前 Key 并立即同步到正在运行的本机服务 */
    boolean switchPhoneApiKey(String id) {
        if (!"phone".equals(mode) || id == null || id.isEmpty()) return false;
        String previous = LocalConfig.activeKeyId(this);
        String previousBase = LocalConfig.baseUrl(this);
        String previousModel = LocalConfig.model(this);
        if (!LocalConfig.switchApiKey(this, id)) return false;
        if (id.equals(previous)) return true;
        try {
            if (phonePort > 0) LocalEngine.refreshPhoneSettings(this, phonePort);
        } catch (Exception e) {
            LocalEngine.log(this, "切换 API Key 同步失败：" + e.getClass().getSimpleName());
            if (!previous.isEmpty()) {
                LocalConfig.restoreActive(this, previous, previousBase, previousModel);
                try {
                    if (phonePort > 0) LocalEngine.refreshPhoneSettings(this, phonePort);
                } catch (Exception ignored) { /* 下次启动服务时会按配置重写 */ }
            }
            return false;
        }
        runOnUiThread(this::refreshHomeStatus);
        return true;
    }

    private static boolean validBridgeCallback(String id) {
        return id != null && id.matches("[A-Za-z0-9_-]{1,64}");
    }

    private void postPhoneBridgeResult(final String callbackId, final String json) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed() || webView == null || !"phone".equals(mode)) return;
            String js = "window.__wbPhoneBridgeResult&&window.__wbPhoneBridgeResult("
                + JSONObject.quote(callbackId) + "," + JSONObject.quote(json) + ");";
            webView.evaluateJavascript(js, null);
        });
    }

    /** 手机本机页的网页添加弹窗：异步验证并保存官方/非官方 Key（含已勾选模型与计费设置），结果回传页面 */
    boolean savePhoneApiKeyAsync(final String cbId, final String key, final String provider,
                                 final String baseUrl, final String model,
                                 final String modelsJson, final String billingJson) {
        if (!"phone".equals(mode) || !validBridgeCallback(cbId)) return false;
        final int port = phonePort;
        new Thread(() -> {
            JSONObject result;
            try {
                boolean relay = "relay".equals(provider);
                String savedBase = "";
                String savedModel = "";
                JSONArray savedModels = null;
                JSONObject savedBilling = null;
                if (relay) {
                    String keyErr = PhoneKeyTools.relayKeyError(key);
                    PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(baseUrl);
                    PhoneKeyTools.TextCheck clean = PhoneKeyTools.cleanRelayModel(model);
                    JSONObject parsedModels = norm.error.isEmpty() && clean.error.isEmpty()
                        ? PhoneKeyTools.parseRelayModels(modelsJson, clean.value) : null;
                    JSONObject parsedBilling = PhoneKeyTools.parseRelayBilling(billingJson, false);
                    String err = !keyErr.isEmpty() ? keyErr : (!norm.error.isEmpty() ? norm.error : clean.error);
                    if (err.isEmpty() && parsedModels != null && parsedModels.has("error")) {
                        err = parsedModels.optString("error", "");
                    }
                    if (err.isEmpty() && parsedBilling.has("error")) {
                        err = parsedBilling.optString("error", "");
                    }
                    if (!err.isEmpty()) {
                        result = new JSONObject();
                        result.put("ok", false);
                        result.put("state", "Format");
                        result.put("message", err);
                    } else {
                        savedBase = norm.value;
                        savedModel = clean.value;
                        savedModels = parsedModels == null ? null : parsedModels.optJSONArray("models");
                        savedBilling = parsedBilling.optJSONObject("billing");
                        result = PhoneKeyTools.probeRelayKey(savedBase, key.trim(), savedModel);
                    }
                } else {
                    String keyErr = PhoneKeyTools.officialKeyError(key);
                    if (!keyErr.isEmpty()) {
                        result = new JSONObject();
                        result.put("ok", false);
                        result.put("state", "Format");
                        result.put("message", keyErr);
                    } else {
                        result = PhoneKeyTools.testOfficialKey(key.trim());
                    }
                }
                if (result.optBoolean("ok")) {
                    LocalConfig.saveKey(this, key, relay ? "relay" : "official", savedBase, savedModel,
                        relay ? savedModels : null, relay ? savedBilling : null);
                    if (port > 0) {
                        try {
                            LocalEngine.refreshPhoneSettings(this, port);
                        } catch (Exception e) {
                            LocalEngine.log(this, "手机端配置同步失败：" + e.getClass().getSimpleName());
                        }
                    }
                    JSONObject info = new JSONObject(LocalConfig.apiKeyInfoJson(this));
                    java.util.Iterator<String> names = info.keys();
                    while (names.hasNext()) {
                        String name = names.next();
                        if (!result.has(name)) result.put(name, info.opt(name));
                    }
                    runOnUiThread(this::refreshHomeStatus);
                }
            } catch (Exception e) {
                result = new JSONObject();
                try {
                    result.put("ok", false);
                    result.put("state", "Failed");
                    result.put("message", "保存 API Key 失败，请稍后重试。");
                } catch (Exception ignored) {
                }
            }
            postPhoneBridgeResult(cbId, result.toString());
        }, "phone-key-save").start();
        return true;
    }

    /** 手机本机页：只更新当前非官方 Key 的计费设置与已勾选模型，不重新验证或更换 Key */
    boolean updatePhoneRelayBillingAsync(final String cbId, final String modelsJson, final String billingJson) {
        if (!"phone".equals(mode) || !validBridgeCallback(cbId)) return false;
        new Thread(() -> {
            JSONObject result = new JSONObject();
            try {
                String key = LocalConfig.apiKey(this);
                String rawBase = LocalConfig.baseUrl(this);
                if (key.isEmpty() || LocalConfig.isOfficialBase(rawBase)) {
                    result.put("ok", false);
                    result.put("error", "当前没有使用非官方 Key。");
                } else {
                    String currentModel = LocalConfig.model(this);
                    PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(rawBase);
                    PhoneKeyTools.TextCheck clean = PhoneKeyTools.cleanRelayModel(currentModel);
                    String err = !norm.error.isEmpty() ? norm.error : clean.error;
                    JSONObject parsedModels = null;
                    if (err.isEmpty()) {
                        parsedModels = PhoneKeyTools.parseRelayModels(modelsJson, clean.value);
                        if (parsedModels.has("error")) err = parsedModels.optString("error", "");
                    }
                    JSONObject parsedBilling = PhoneKeyTools.parseRelayBilling(billingJson, true);
                    if (err.isEmpty() && parsedBilling.has("error")) err = parsedBilling.optString("error", "");
                    if (!err.isEmpty()) {
                        result.put("ok", false);
                        result.put("error", err);
                    } else if (LocalConfig.updateRelayBilling(this,
                        parsedModels.optJSONArray("models"), parsedBilling.optJSONObject("billing"))) {
                        result.put("ok", true);
                        JSONObject info = new JSONObject(LocalConfig.apiKeyInfoJson(this));
                        java.util.Iterator<String> names = info.keys();
                        while (names.hasNext()) {
                            String name = names.next();
                            if (!result.has(name)) result.put(name, info.opt(name));
                        }
                        runOnUiThread(this::refreshHomeStatus);
                    } else {
                        result.put("ok", false);
                        result.put("error", "找不到当前非官方 Key，请重新保存。");
                    }
                }
            } catch (Exception e) {
                try {
                    result.put("ok", false);
                    result.put("error", "保存计费设置失败，请稍后重试。");
                } catch (Exception ignored) {
                }
            }
            postPhoneBridgeResult(cbId, result.toString());
        }, "phone-relay-billing").start();
        return true;
    }

    /** 手机本机页的「获取模型」：异步读取非官方接口 /v1/models */
    boolean fetchPhoneRelayModelsAsync(final String cbId, final String baseUrl, final String key) {
        if (!"phone".equals(mode) || !validBridgeCallback(cbId)) return false;
        new Thread(() -> {
            JSONObject result;
            try {
                String keyErr = PhoneKeyTools.relayKeyError(key);
                PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(baseUrl);
                if (!keyErr.isEmpty() || !norm.error.isEmpty()) {
                    result = new JSONObject();
                    result.put("ok", false);
                    result.put("error", !keyErr.isEmpty() ? keyErr : norm.error);
                } else {
                    result = PhoneKeyTools.modelCatalog(norm.value, key.trim());
                }
            } catch (Exception e) {
                result = new JSONObject();
                try {
                    result.put("ok", false);
                    result.put("error", "获取模型列表失败，请手动填写模型 ID。");
                } catch (Exception ignored) {
                }
            }
            postPhoneBridgeResult(cbId, result.toString());
        }, "phone-relay-models").start();
        return true;
    }

    /** 手机本机页的非官方余额：异步读取当前非官方 Key 对应的中转站余额 */
    boolean phoneRelayBalanceAsync(final String cbId) {
        if (!"phone".equals(mode) || !validBridgeCallback(cbId)) return false;
        final String base = LocalConfig.baseUrl(this);
        final String key = LocalConfig.apiKey(this);
        new Thread(() -> {
            JSONObject result;
            try {
                if (key.isEmpty() || LocalConfig.isOfficialBase(base)) {
                    result = new JSONObject();
                    result.put("ok", false);
                    result.put("error", "当前没有使用非官方 Key。");
                } else {
                    result = PhoneKeyTools.relayBalance(base, key);
                }
            } catch (Exception e) {
                result = new JSONObject();
                try {
                    result.put("ok", false);
                    result.put("error", "中转站余额查询失败，请稍后重试。");
                } catch (Exception ignored) {
                }
            }
            postPhoneBridgeResult(cbId, result.toString());
        }, "phone-relay-balance").start();
        return true;
    }

    private void setPhoneDialogStatus(TextView status, String message, int color) {
        status.setTextColor(color);
        status.setText(message == null ? "" : message);
    }

    private void showPhoneConfigDialog(boolean thenInstall, boolean fromPage) {
        final String currentKey = LocalConfig.apiKey(this);
        final String currentBase = LocalConfig.baseUrl(this);
        final String currentModel = LocalConfig.model(this);
        final boolean startRelay = !LocalConfig.isOfficialBase(currentBase);

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(2), 0, dp(2), 0);

        // 官方 Key / 非官方 Key 切换：与手机页（连接电脑端）保持一致
        final boolean[] relayKind = { startRelay };
        final boolean[] saving = { false };
        final boolean[] fetching = { false };
        LinearLayout tabRow = new LinearLayout(this);
        tabRow.setOrientation(LinearLayout.HORIZONTAL);
        final TextView[] tabs = new TextView[2];
        for (int i = 0; i < 2; i++) {
            TextView tab = text(i == 0 ? "官方 Key" : "非官方 Key", 12, MUTED);
            tab.setTypeface(Typeface.DEFAULT_BOLD);
            tab.setGravity(Gravity.CENTER);
            tab.setPadding(0, dp(8), 0, dp(8));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1);
            if (i > 0) lp.leftMargin = dp(6);
            tabRow.addView(tab, lp);
            tabs[i] = tab;
        }
        box.addView(tabRow);

        LinearLayout officialBlock = new LinearLayout(this);
        officialBlock.setOrientation(LinearLayout.VERTICAL);
        TextView officialNote = text("在 DeepSeek 开放平台创建 API Key：登录后点左侧「API keys」→「创建 API key」，复制以 sk- 开头的一整串字符，粘贴到下面。", 11, MUTED);
        officialNote.setLineSpacing(dp(2), 1f);
        officialBlock.addView(officialNote);
        officialBlock.addView(linkLine("还没有 API Key？点此获取：", "https://platform.deepseek.com/api_keys", 6));
        box.addView(officialBlock, marginTop(dp(8)));

        TextView relayNote = text("填写中转站等非官方接口的 API Key。接口需兼容 Anthropic Messages（Claude Code）协议；保存后会验证并切换当前用户的 Claude Code 到该接口。", 11, MUTED);
        relayNote.setLineSpacing(dp(2), 1f);
        box.addView(relayNote, marginTop(dp(8)));

        box.addView(label("API Key"), marginTop(dp(10)));
        final EditText key = edit("sk-...", currentKey, true);
        box.addView(key, marginTop(dp(5)));
        String currentHint = currentKey.length() >= 8 ? "尾号 " + currentKey.substring(currentKey.length() - 4) : "";
        TextView keyHint = text(currentHint.isEmpty()
                ? "密钥只保存在本机。"
                : "当前已保存 Key（" + currentHint + "）；粘贴新 Key 会添加并切换为当前使用，旧 Key 可在余额弹窗的切换按钮里切回。",
            11, MUTED);
        box.addView(keyHint, marginTop(dp(4)));

        LinearLayout relayFields = new LinearLayout(this);
        relayFields.setOrientation(LinearLayout.VERTICAL);
        relayFields.addView(label("接口地址（Base URL）"), marginTop(dp(8)));
        final EditText base = edit("https://example.com", startRelay ? currentBase : "", false);
        relayFields.addView(base, marginTop(dp(5)));
        relayFields.addView(text("填到域名或路径前缀即可，不要带 /v1；实际请求「地址 + /v1/messages」。", 11, FAINT), marginTop(dp(4)));
        relayFields.addView(label("模型 ID"), marginTop(dp(10)));
        LinearLayout modelRow = new LinearLayout(this);
        modelRow.setOrientation(LinearLayout.HORIZONTAL);
        final EditText model = edit("例如 deepseek-flash", startRelay ? currentModel : "", false);
        modelRow.addView(model, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        final TextView fetchBtn = text("获取模型", 12, ORANGE);
        fetchBtn.setTypeface(Typeface.DEFAULT_BOLD);
        fetchBtn.setGravity(Gravity.CENTER);
        fetchBtn.setPadding(dp(10), dp(8), dp(10), dp(8));
        fetchBtn.setBackground(rounded(SUBTLE_BG, STROKE, 8));
        LinearLayout.LayoutParams fetchLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        fetchLp.leftMargin = dp(6);
        modelRow.addView(fetchBtn, fetchLp);
        relayFields.addView(modelRow, marginTop(dp(5)));
        box.addView(relayFields, marginTop(dp(2)));

        final TextView status = text("", 11, MUTED);
        status.setLineSpacing(dp(2), 1f);
        box.addView(status, marginTop(dp(8)));

        final Runnable renderKind = () -> {
            boolean relay = relayKind[0];
            tabs[0].setTextColor(relay ? MUTED : ORANGE);
            tabs[0].setBackground(rounded(relay ? CARD : SUBTLE_BG, relay ? STROKE : ORANGE, 9));
            tabs[1].setTextColor(relay ? ORANGE : MUTED);
            tabs[1].setBackground(rounded(relay ? SUBTLE_BG : CARD, relay ? ORANGE : STROKE, 9));
            officialBlock.setVisibility(relay ? View.GONE : View.VISIBLE);
            relayNote.setVisibility(relay ? View.VISIBLE : View.GONE);
            relayFields.setVisibility(relay ? View.VISIBLE : View.GONE);
        };
        tabs[0].setOnClickListener(v -> {
            if (saving[0] || fetching[0]) return;
            relayKind[0] = false;
            renderKind.run();
            setPhoneDialogStatus(status, "", MUTED);
        });
        tabs[1].setOnClickListener(v -> {
            if (saving[0] || fetching[0]) return;
            relayKind[0] = true;
            renderKind.run();
            setPhoneDialogStatus(status, "", MUTED);
        });
        renderKind.run();

        fetchBtn.setOnClickListener(v -> {
            if (saving[0] || fetching[0]) return;
            final String k = key.getText().toString().trim();
            final String b = base.getText().toString().trim();
            if (b.isEmpty()) {
                setPhoneDialogStatus(status, "请先填写接口地址（Base URL）。", RED);
                base.requestFocus();
                return;
            }
            if (k.isEmpty()) {
                setPhoneDialogStatus(status, "请先填写 API Key，再获取模型。", RED);
                key.requestFocus();
                return;
            }
            String keyErr = PhoneKeyTools.relayKeyError(k);
            if (!keyErr.isEmpty()) {
                setPhoneDialogStatus(status, keyErr, RED);
                key.requestFocus();
                return;
            }
            PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(b);
            if (!norm.error.isEmpty()) {
                setPhoneDialogStatus(status, norm.error, RED);
                base.requestFocus();
                return;
            }
            fetching[0] = true;
            fetchBtn.setEnabled(false);
            fetchBtn.setAlpha(0.55f);
            setPhoneDialogStatus(status, "正在获取模型列表…", MUTED);
            final String baseUrl = norm.value;
            new Thread(() -> {
                final JSONObject result = PhoneKeyTools.modelCatalog(baseUrl, k);
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    fetching[0] = false;
                    fetchBtn.setEnabled(true);
                    fetchBtn.setAlpha(1f);
                    if (!result.optBoolean("ok")) {
                        setPhoneDialogStatus(status, result.optString("error", "获取模型列表失败，请手动填写模型 ID。"), RED);
                        return;
                    }
                    JSONArray models = result.optJSONArray("models");
                    int count = models == null ? 0 : models.length();
                    if (count == 0) {
                        setPhoneDialogStatus(status, "接口没有返回可用模型，请手动填写模型 ID。", RED);
                        return;
                    }
                    String picked = "";
                    if (model.getText().toString().trim().isEmpty()) {
                        for (int i = 0; i < count; i++) {
                            String id = models.optString(i, "");
                            if ("deepseek-flash".equalsIgnoreCase(id)) {
                                picked = id;
                                break;
                            }
                        }
                        if (picked.isEmpty() && count == 1) picked = models.optString(0, "");
                        if (!picked.isEmpty()) model.setText(picked);
                    }
                    if (!picked.isEmpty()) {
                        setPhoneDialogStatus(status, "已获取 " + count + " 个模型，已默认选用 " + picked + "。", GREEN);
                    } else {
                        StringBuilder names = new StringBuilder();
                        for (int i = 0; i < count && i < 6; i++) {
                            if (i > 0) names.append('、');
                            names.append(models.optString(i, ""));
                        }
                        if (count > 6) names.append(" 等");
                        setPhoneDialogStatus(status, "已获取 " + count + " 个模型：" + names + "，请填写模型 ID。", GREEN);
                    }
                });
            }, "phone-relay-models").start();
        });

        showDarkDialog("手机端配置", "官方 Key / 非官方 Key（与手机页一致）", box,
            "保存", d -> {
                if (saving[0]) return false;
                final String k = key.getText().toString().trim();
                if (k.isEmpty()) {
                    setPhoneDialogStatus(status, "请先粘贴 API Key。", RED);
                    key.requestFocus();
                    return false;
                }
                final boolean relay = relayKind[0];
                final String sendBase;
                final String sendModel;
                if (relay) {
                    String keyErr = PhoneKeyTools.relayKeyError(k);
                    if (!keyErr.isEmpty()) {
                        setPhoneDialogStatus(status, keyErr, RED);
                        key.requestFocus();
                        return false;
                    }
                    PhoneKeyTools.TextCheck norm = PhoneKeyTools.normalizeRelayBaseUrl(base.getText().toString());
                    if (!norm.error.isEmpty()) {
                        setPhoneDialogStatus(status, norm.error, RED);
                        base.requestFocus();
                        return false;
                    }
                    PhoneKeyTools.TextCheck clean = PhoneKeyTools.cleanRelayModel(model.getText().toString());
                    if (!clean.error.isEmpty()) {
                        setPhoneDialogStatus(status, clean.error, RED);
                        model.requestFocus();
                        return false;
                    }
                    sendBase = norm.value;
                    sendModel = clean.value;
                } else {
                    String keyErr = PhoneKeyTools.officialKeyError(k);
                    if (!keyErr.isEmpty()) {
                        setPhoneDialogStatus(status, keyErr, RED);
                        key.requestFocus();
                        return false;
                    }
                    sendBase = "";
                    sendModel = "";
                }
                saving[0] = true;
                setPhoneDialogStatus(status, "正在验证并保存…", MUTED);
                new Thread(() -> {
                    JSONObject result;
                    try {
                        result = relay ? PhoneKeyTools.probeRelayKey(sendBase, k, sendModel) : PhoneKeyTools.testOfficialKey(k);
                    } catch (Exception e) {
                        result = new JSONObject();
                        try {
                            result.put("ok", false);
                            result.put("message", "保存 API Key 失败，请稍后重试。");
                        } catch (Exception ignored) {
                        }
                    }
                    final boolean ok = result.optBoolean("ok");
                    if (ok) {
                        LocalConfig.saveKey(MainActivity.this, k, relay ? "relay" : "official", sendBase, sendModel);
                    }
                    final String message = result.optString("message",
                        result.optString("error", "保存 API Key 失败，请稍后重试。"));
                    final String resultState = result.optString("state", "");
                    final String resultBalance = result.optString("balance", "");
                    runOnUiThread(() -> {
                        if (isFinishing() || isDestroyed()) return;
                        saving[0] = false;
                        if (!ok) {
                            setPhoneDialogStatus(status, message, RED);
                            return;
                        }
                        d.dismiss();
                        refreshHomeStatus();
                        if (thenInstall) {
                            handler.post(MainActivity.this::showInstallDialog);
                        } else if (fromPage) {
                            applyPhoneConfigFromPage();
                        } else {
                            int port = phonePort;
                            if (port > 0) {
                                new Thread(() -> {
                                    try {
                                        LocalEngine.refreshPhoneSettings(MainActivity.this, port);
                                    } catch (Exception e) {
                                        LocalEngine.log(MainActivity.this, "手机端配置同步失败：" + e.getClass().getSimpleName());
                                    }
                                }, "phone-config-apply").start();
                            }
                            boolean noBalance = !relay && "NoBalance".equals(resultState);
                            String done;
                            if (relay) done = "非官方 API Key 已保存，可以开始使用了";
                            else if (noBalance) done = "API Key 已保存，但账户余额不足，请先充值"
                                + (resultBalance.isEmpty() ? "" : "（当前余额：" + resultBalance + "）");
                            else done = "API Key 已保存，可以开始使用了";
                            Toast.makeText(MainActivity.this, done,
                                noBalance ? Toast.LENGTH_LONG : Toast.LENGTH_SHORT).show();
                        }
                    });
                }, "phone-key-save-dialog").start();
                return false;
            },
            "取消", d -> true,
            null, null, MUTED, false, 0);
    }

    /** 把页面里刚才保存的配置同步到已运行的本机服务，并让手机页刷新状态 */
    private void applyPhoneConfigFromPage() {
        if (phonePort <= 0 || webView == null || !"phone".equals(mode)) {
            Toast.makeText(this, "已保存，重新进入手机端后生效", Toast.LENGTH_LONG).show();
            return;
        }
        final int port = phonePort;
        new Thread(() -> {
            boolean synced = true;
            try {
                LocalEngine.refreshPhoneSettings(this, port);
            } catch (Exception e) {
                synced = false;
                LocalEngine.log(this, "手机端配置同步失败：" + e.getClass().getSimpleName());
            }
            final boolean ok = synced;
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                if (ok) {
                    String done = LocalConfig.isOfficialBase(LocalConfig.baseUrl(this))
                        ? "API Key 已保存，可以开始使用了" : "非官方 API Key 已保存，可以开始使用了";
                    Toast.makeText(this, done, Toast.LENGTH_SHORT).show();
                    if (webView != null && "phone".equals(mode)) {
                        webView.evaluateJavascript("window.__wbApiKeySaved&&window.__wbApiKeySaved()", null);
                    }
                } else {
                    Toast.makeText(this, "已保存，重新进入手机端后生效", Toast.LENGTH_LONG).show();
                }
            });
        }, "phone-config-apply").start();
    }

    private void showInstallDialog() {
        if (LocalEngine.isInstalling()) {
            showLogDialog();
            return;
        }
        ensureNotificationPermission();
        LocalEngine.log(this, "===== 开始安装手机端 =====");

        TextView logView = text("", 10, LOG_TEXT);
        logView.setTypeface(Typeface.MONOSPACE);
        logView.setTextIsSelectable(true);
        ScrollView scroll = new ScrollView(this);
        scroll.setPadding(dp(10), dp(6), dp(10), dp(6));
        scroll.setBackground(rounded(LOG_BG, STROKE, 10));
        scroll.addView(logView);
        int h = dp(220);
        scroll.setLayoutParams(new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, h));

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        String source = bundledEnvironment
            ? "优先使用内置的 Alpine、Node 和 Claude Code，离线安装失败时会尝试联网下载。"
            : "精简包需联网下载 Alpine、Node 和 Claude Code，安装期间请保持网络连接。";
        TextView intro = text(source + "关闭窗口后仍会在后台安装。", 11.5f, MUTED);
        intro.setLineSpacing(dp(3), 1f);
        box.addView(intro);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, h);
        slp.topMargin = dp(10);
        box.addView(scroll, slp);

        installDialog = showDarkDialog("安装手机端环境", "请预留 1.8 GB 可用空间", box,
            "后台安装", d -> true,
            "关闭", d -> true,
            null, null, MUTED, false, 0);
        try {
            EngineService.install(this);
        } catch (Exception e) {
            LocalEngine.log(this, "启动安装服务失败：" + e);
            if (installDialog != null && installDialog.isShowing()) installDialog.dismiss();
            installDialog = null;
            Toast.makeText(this, "无法启动安装服务：" + e.getMessage(), Toast.LENGTH_LONG).show();
            return;
        }

        final String[] installShown = {""};
        installPoll = new Runnable() {
            @Override
            public void run() {
                // 用户关掉弹窗后不再读日志、也不再更新已 detach 的视图；只保留完成检测，
                // 这样安装完成后仍会自动进入手机端。
                boolean dialogOpen = installDialog != null && installDialog.isShowing();
                if (!dialogOpen) {
                    boolean finished = LocalEngine.isInstalled(MainActivity.this)
                        && !LocalEngine.isInstalling();
                    if (finished) {
                        installDialog = null;
                        Toast.makeText(MainActivity.this, "手机端环境已安装", Toast.LENGTH_SHORT).show();
                        refreshHomeStatus();
                        if (!"pc".equals(mode)) startPhoneMode();
                        return;
                    }
                    if (!LocalEngine.isInstalling() && LocalEngine.lastError() != null
                        && !LocalEngine.lastError().isEmpty()) return;
                    handler.postDelayed(this, 2000);
                    return;
                }
                String log = LocalEngine.readLogTail(MainActivity.this, 6000);
                if (!log.equals(installShown[0])) {
                    View child = scroll.getChildAt(0);
                    boolean follow = child == null || child.getHeight() == 0
                        || child.getBottom() - (scroll.getHeight() + scroll.getScrollY()) < dp(24);
                    int keepY = scroll.getScrollY();
                    installShown[0] = log;
                    logView.setText(log);
                    scroll.post(() -> {
                        if (follow) scroll.fullScroll(View.FOCUS_DOWN);
                        else scroll.scrollTo(0, keepY);
                    });
                }
                boolean done = LocalEngine.isInstalled(MainActivity.this) && !LocalEngine.isInstalling();
                if (done) {
                    if (installDialog != null && installDialog.isShowing()) installDialog.dismiss();
                    installDialog = null;
                    Toast.makeText(MainActivity.this, "手机端环境已安装", Toast.LENGTH_SHORT).show();
                    refreshHomeStatus();
                    if (!"pc".equals(mode)) startPhoneMode();
                    return;
                }
                if (!LocalEngine.isInstalling() && LocalEngine.lastError() != null
                    && !LocalEngine.lastError().isEmpty()) {
                    logView.append("\n\n安装失败：" + LocalEngine.lastError());
                    return;
                }
                handler.postDelayed(this, 800);
            }
        };
        handler.postDelayed(installPoll, 800);
    }

    private void ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33
            && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFY);
        }
    }

    private LinearLayout settingsGroup() {
        LinearLayout g = new LinearLayout(this);
        g.setOrientation(LinearLayout.VERTICAL);
        g.setBackground(rounded(CARD, STROKE, 16));
        return g;
    }

    private TextView settingsGroupLabel(String s) {
        TextView t = text(s, 11, FAINT);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setPadding(dp(6), dp(16), 0, dp(6));
        return t;
    }

    private View settingsDivider() {
        View v = new View(this);
        v.setBackgroundColor(STROKE);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(1));
        lp.leftMargin = dp(14);
        v.setLayoutParams(lp);
        return v;
    }

    private StateListDrawable rowPressBg() {
        StateListDrawable d = new StateListDrawable();
        d.addState(new int[]{android.R.attr.state_pressed}, rounded(CHIP_BG, Color.TRANSPARENT, 12));
        d.addState(new int[]{}, rounded(Color.TRANSPARENT, Color.TRANSPARENT, 12));
        return d;
    }

    private class SettingsRow extends LinearLayout {
        TextView titleView;
        TextView subtitleView;
        TextView chip;

        SettingsRow() {
            super(MainActivity.this);
        }

        void setTitle(String s) {
            if (titleView != null) titleView.setText(s);
        }

        void setSubtitle(String s) {
            if (subtitleView != null) subtitleView.setText(s);
        }

        void setStatus(String s, int color) {
            if (chip == null) return;
            chip.setText(s);
            chip.setTextColor(color);
            chip.setBackground(rounded(Color.TRANSPARENT,
                Color.argb(90, Color.red(color), Color.green(color), Color.blue(color)), 999));
        }
    }

    private SettingsRow settingsRow(String title, String subtitle, String status,
                                    int statusColor, boolean danger, Runnable action) {
        SettingsRow row = new SettingsRow();
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(14), dp(12), dp(12), dp(12));
        row.setBackground(rowPressBg());
        row.setClickable(true);
        row.setFocusable(true);

        LinearLayout main = new LinearLayout(this);
        main.setOrientation(LinearLayout.VERTICAL);
        TextView t = text(title, 14, danger ? RED : FG);
        row.titleView = t;
        main.addView(t);
        if (subtitle != null && !subtitle.isEmpty()) {
            TextView sub = text(subtitle, 11, MUTED);
            sub.setPadding(0, dp(2), 0, 0);
            row.subtitleView = sub;
            main.addView(sub);
        }
        row.addView(main, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

        if (status != null && !status.isEmpty()) {
            TextView chip = text(status, 11, statusColor);
            chip.setPadding(dp(8), dp(3), dp(8), dp(3));
            chip.setBackground(rounded(Color.TRANSPARENT,
                Color.argb(90, Color.red(statusColor), Color.green(statusColor), Color.blue(statusColor)),
                999));
            row.chip = chip;
            row.addView(chip);
        }
        TextView chev = text("›", 18, FAINT);
        chev.setPadding(dp(8), 0, 0, 0);
        row.addView(chev);
        if (action != null) row.setOnClickListener(v -> action.run());
        return row;
    }

    private SettingsRow settingsRow(String title, String subtitle, String status,
                                    int statusColor, Runnable action) {
        return settingsRow(title, subtitle, status, statusColor, false, action);
    }

    private int dialogWidth(float ratio, int maxDp) {
        int width = (int) (getResources().getDisplayMetrics().widthPixels * ratio);
        return Math.min(width, dp(maxDp));
    }

    /** 在 show() 之前固定窗口尺寸/位置/动画，避免弹出后再改布局造成闪动。 */
    private void configureDialogWindow(Dialog dialog, int width, int height) {
        Window w = dialog.getWindow();
        if (w == null) return;
        w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        w.setGravity(Gravity.CENTER);
        w.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        w.setDimAmount(isLightTheme(this) ? 0.35f : 0.62f);
        w.setWindowAnimations(R.style.WorkbenchDialogAnimation);
        w.setLayout(width, height);
    }

    private void dismissSettingsDialog() {
        Dialog d = settingsDialog;
        settingsDialog = null;
        settingsRefresh = null;
        if (d != null && d.isShowing()) d.dismiss();
    }

    private void refreshSettingsDialogStatus() {
        if (settingsDialog != null && settingsDialog.isShowing() && settingsRefresh != null) {
            settingsRefresh.run();
        }
    }

    private void toggleTheme() {
        boolean light = isLightTheme(this);
        getSharedPreferences(PREFS, MODE_PRIVATE).edit()
            .putString(PREF_THEME, light ? "dark" : "light").apply();
        dismissSettingsDialog();
        recreate();
    }

    private void showPhoneSettings() {
        dismissSettingsDialog();
        final boolean controlOn = PhoneControlServer.isRunning();
        final boolean controlWaiting = !controlOn && PhoneControlServer.isEnabled(this);
        final String controlStatus = controlOn ? "已开启" : controlWaiting ? "等待授权" : "未开启";
        final int controlColor = controlOn ? GREEN : ORANGE;
        final boolean tsOn = LocalEngine.isTailscaleProxyRunning();
        final boolean tsConfigured = LocalConfig.tsEnabled(this);
        final String tsStatus = tsOn ? "运行中" : tsConfigured ? "已配置" : "未配置";
        final int tsColor = (tsOn || tsConfigured) ? GREEN : ORANGE;
        final boolean storageOk = LocalConfig.hasAllFilesAccess(this);
        final boolean overlayOk = Settings.canDrawOverlays(this);
        String version = "";
        try {
            version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception ignored) { /* ignore */ }
        final String versionText = version == null ? "" : version;
        final String versionSub = versionText.isEmpty() ? "Claude 工作台 · 手机端"
            : "Claude 工作台 · v" + versionText;

        final Dialog dialog = new Dialog(this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(14), dp(16), dp(14));
        root.setBackground(rounded(CARD, STROKE, 20));

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout titles = new LinearLayout(this);
        titles.setOrientation(LinearLayout.VERTICAL);
        TextView title = text("设置与日志", 18, FG);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        titles.addView(title);
        TextView subtitle = text(versionSub, 11, MUTED);
        subtitle.setPadding(0, dp(2), 0, 0);
        titles.addView(subtitle);
        head.addView(titles, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        TextView closeX = text("×", 22, MUTED);
        closeX.setGravity(Gravity.CENTER);
        closeX.setOnClickListener(v -> dialog.dismiss());
        head.addView(closeX, new LinearLayout.LayoutParams(dp(36), dp(36)));
        root.addView(head);

        ScrollView scroll = new ScrollView(this);
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(0, dp(4), 0, dp(2));
        scroll.addView(content);
        root.addView(scroll, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));

        content.addView(settingsGroupLabel("外观"));
        LinearLayout g0 = settingsGroup();
        boolean lightTheme = isLightTheme(this);
        g0.addView(settingsRow("主题", "深色 / 浅色切换", lightTheme ? "浅色" : "深色",
            lightTheme ? ORANGE : MUTED, this::toggleTheme));
        content.addView(g0);

        content.addView(settingsGroupLabel("连接与模型"));
        LinearLayout g1 = settingsGroup();
        final SettingsRow pcAddrRow = settingsRow("电脑连接地址",
            pcAddressSummary(), pcUrls.isEmpty() ? "未配置" : "已配置",
            pcUrls.isEmpty() ? ORANGE : GREEN, () -> showSetupDialog(true));
        g1.addView(pcAddrRow);
        g1.addView(settingsDivider());
        g1.addView(settingsRow("API Key 与模型", "DeepSeek 地址、Key、计费与模型", null, 0,
            this::openPhoneApiKeySettings));
        g1.addView(settingsDivider());
        SettingsRow controlRow = settingsRow("手机控制", "无障碍点按与读屏", controlStatus, controlColor,
            this::showPhoneControlDialog);
        g1.addView(controlRow);
        g1.addView(settingsDivider());
        SettingsRow tsRow = settingsRow("内置 Tailscale", "免装 Tailscale App", tsStatus, tsColor,
            this::showTailscaleDialog);
        g1.addView(tsRow);
        content.addView(g1);

        content.addView(settingsGroupLabel("设备权限"));
        LinearLayout g2 = settingsGroup();
        SettingsRow storageRow = settingsRow("手机存储", "读取和保存手机文件",
            storageOk ? "全盘" : "未授权", storageOk ? GREEN : ORANGE,
            this::openStorageSettings);
        g2.addView(storageRow);
        g2.addView(settingsDivider());
        SettingsRow overlayRow = settingsRow("悬浮窗权限", "插话与完成提示",
            overlayOk ? "已授权" : "未授权", overlayOk ? GREEN : ORANGE,
            this::openOverlaySettings);
        g2.addView(overlayRow);
        g2.addView(settingsDivider());
        boolean edgeOn = FloatingControl.isEdgeEnabled(this);
        SettingsRow floatingEdgeRow = settingsRow("插话与停止悬浮窗",
            "操作手机时在屏幕边缘显示", edgeOn ? "已开启" : "已关闭",
            edgeOn ? GREEN : FAINT, null);
        floatingEdgeRow.setOnClickListener(v -> {
            FloatingControl.setEdgeEnabled(this, !FloatingControl.isEdgeEnabled(this));
            refreshSettingsDialogStatus();
        });
        g2.addView(floatingEdgeRow);
        content.addView(g2);

        content.addView(settingsGroupLabel("运行与维护"));
        LinearLayout g3 = settingsGroup();
        String cachedCli = LocalEngine.cachedClaudeVersion(this);
        boolean cliInstalled = LocalEngine.isInstalled(this);
        SettingsRow cliRow = settingsRow("Claude Code CLI", "手机本机命令行版本",
            !cachedCli.isEmpty() ? cachedCli : (cliInstalled ? "已安装" : "未安装"),
            !cachedCli.isEmpty() ? GREEN : (cliInstalled ? ORANGE : FAINT),
            this::showCliVersionDialog);
        g3.addView(cliRow);
        g3.addView(settingsDivider());
        g3.addView(settingsRow("查看运行日志", "手机端引擎实时输出", null, 0,
            this::showLogDialog));
        g3.addView(settingsDivider());
        SettingsRow engineRow = settingsRow(
            LocalEngine.isRunning() ? "停止手机端" : "启动手机端",
            LocalEngine.isRunning() ? "正在运行" : "127.0.0.1 本机服务",
            LocalEngine.isRunning() ? "运行中" : "已停止",
            LocalEngine.isRunning() ? GREEN : FAINT, () -> {
                dialog.dismiss();
                if (LocalEngine.isRunning()) {
                    EngineService.stop(this);
                    Toast.makeText(this, "已停止手机端", Toast.LENGTH_SHORT).show();
                    refreshHomeStatus();
                    refreshHomeStatusSoon();
                } else {
                    openPhoneMode();
                }
            });
        g3.addView(engineRow);
        g3.addView(settingsDivider());
        g3.addView(settingsRow("检查APP更新", versionText.isEmpty() ? "" : "当前 APP 版本 " + versionText, null, 0,
            this::checkForUpdates));
        g3.addView(settingsDivider());
        g3.addView(settingsRow("重新安装手机端环境", "重装 Node / Claude Code，保留对话", null, 0, () ->
            showDarkMessage("重新安装？", "保留对话记录",
                (bundledEnvironment ? "将优先使用内置资源重装手机端环境。" : "将联网下载并重装手机端环境。")
                    + "对话记录会先备份，重装后自动恢复。",
                "重新安装", d -> {
                    dialog.dismiss();
                    Toast.makeText(this, "正在重置环境…", Toast.LENGTH_SHORT).show();
                    new Thread(() -> {
                        try {
                            LocalEngine.resetForReinstall(MainActivity.this);
                            runOnUiThread(() -> showInstallDialog());
                        } catch (Exception e) {
                            runOnUiThread(() -> Toast.makeText(MainActivity.this,
                                "重置失败：" + e.getMessage(), Toast.LENGTH_LONG).show());
                        }
                    }, "phone-reset").start();
                    return true;
                },
                "取消", d -> true,
                null, null, MUTED, false)));
        g3.addView(settingsDivider());
        g3.addView(settingsRow("清空所有手机端数据与环境", "对话、配置、运行环境都会删除", null, 0, true,
            this::confirmClearAllData));
        g3.addView(settingsDivider());
        g3.addView(settingsRow("卸载 App", "保留还是删除手机端数据？", null, 0, true,
            this::confirmUninstall));
        content.addView(g3);

        TextView close = text("关闭", 14, FG);
        close.setGravity(Gravity.CENTER);
        close.setPadding(0, dp(12), 0, dp(12));
        close.setBackground(rounded(SUBTLE_BG, STROKE, 12));
        LinearLayout.LayoutParams closeLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        closeLp.topMargin = dp(14);
        close.setLayoutParams(closeLp);
        close.setOnClickListener(v -> dialog.dismiss());
        root.addView(close);

        settingsRefresh = () -> {
            boolean cOn = PhoneControlServer.isRunning();
            boolean cWaiting = !cOn && PhoneControlServer.isEnabled(this);
            controlRow.setStatus(cOn ? "已开启" : cWaiting ? "等待授权" : "未开启",
                cOn ? GREEN : ORANGE);
            boolean tOn = LocalEngine.isTailscaleProxyRunning();
            boolean tCfg = LocalConfig.tsEnabled(this);
            tsRow.setStatus(tOn ? "运行中" : tCfg ? "已配置" : "未配置",
                (tOn || tCfg) ? GREEN : ORANGE);
            pcAddrRow.setSubtitle(pcAddressSummary());
            pcAddrRow.setStatus(pcUrls.isEmpty() ? "未配置" : "已配置",
                pcUrls.isEmpty() ? ORANGE : GREEN);
            boolean sOk = LocalConfig.hasAllFilesAccess(this);
            storageRow.setStatus(sOk ? "全盘" : "未授权", sOk ? GREEN : ORANGE);
            boolean oOk = Settings.canDrawOverlays(this);
            overlayRow.setStatus(oOk ? "已授权" : "未授权", oOk ? GREEN : ORANGE);
            boolean fOn = FloatingControl.isEdgeEnabled(this);
            floatingEdgeRow.setStatus(fOn ? "已开启" : "已关闭", fOn ? GREEN : FAINT);
            String cv = LocalEngine.cachedClaudeVersion(this);
            boolean ci = LocalEngine.isInstalled(this);
            cliRow.setStatus(!cv.isEmpty() ? cv : (ci ? "已安装" : "未安装"),
                !cv.isEmpty() ? GREEN : (ci ? ORANGE : FAINT));
            boolean running = LocalEngine.isRunning();
            engineRow.setTitle(running ? "停止手机端" : "启动手机端");
            engineRow.setSubtitle(running ? "正在运行" : "127.0.0.1 本机服务");
            engineRow.setStatus(running ? "运行中" : "已停止", running ? GREEN : FAINT);
        };

        dialog.setContentView(root, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        configureDialogWindow(dialog, dialogWidth(0.92f, 480),
            (int) (getResources().getDisplayMetrics().heightPixels * 0.86f));
        settingsDialog = dialog;
        dialog.setOnDismissListener(d -> {
            if (settingsDialog == dialog) {
                settingsDialog = null;
                settingsRefresh = null;
            }
        });
        dialog.show();
    }

    // ---------------------------------------------------------------- CLI 版本

    private void showCliVersionDialog() {
        if (LocalEngine.isUpdatingCli() || cliVersionChecking) {
            Toast.makeText(this, LocalEngine.isUpdatingCli() ? "CLI 正在后台更新…" : "正在检查 CLI 版本…",
                Toast.LENGTH_SHORT).show();
            return;
        }
        if (!LocalEngine.isInstalled(this)) {
            showDarkMessage("Claude Code CLI", "手机端环境未安装",
                bundledEnvironment ? "请先安装手机端环境，安装时会优先使用内置的 Claude Code。"
                                   : "请先安装手机端环境，安装时会联网下载 Claude Code。",
                "安装环境", d -> {
                    dismissSettingsDialog();
                    showInstallDialog();
                    return true;
                },
                "关闭", d -> true, null, null, MUTED, false);
            return;
        }
        cliVersionChecking = true;
        Toast.makeText(this, "正在检查 CLI 版本…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            String current = LocalEngine.installedClaudeVersion(this);
            String latest = null;
            String error = null;
            try {
                latest = LocalEngine.latestClaudeVersion();
            } catch (Exception e) {
                error = e.getMessage();
            }
            final String cur = current;
            final String lat = latest;
            final String err = error;
            runOnUiThread(() -> {
                cliVersionChecking = false;
                if (!isFinishing() && !isDestroyed() && !LocalEngine.isUpdatingCli())
                    showCliVersionResult(cur, lat, err);
            });
        }, "cli-version-check").start();
    }

    private void showCliVersionResult(String current, String latest, String error) {
        String cur = current == null ? "" : current;
        if (latest == null) {
            String msg = (cur.isEmpty() ? "暂时读不到已安装版本。" : "当前版本：" + cur + "。")
                + "\n读取官方最新版本失败：" + (error == null || error.isEmpty() ? "网络错误" : error);
            showDarkMessage("Claude Code CLI", "检查失败", msg,
                "重试", d -> {
                    showCliVersionDialog();
                    return true;
                },
                "关闭", d -> true, null, null, MUTED, false);
            return;
        }
        if (!LocalEngine.isNewerVersion(latest, cur)) {
            showDarkMessage("Claude Code CLI", "当前 " + (cur.isEmpty() ? latest : cur),
                "已经是最新版本（官方最新 " + latest + "）。",
                "关闭", d -> true, null, null, null, null, MUTED, false);
            return;
        }

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.addView(updateInfoRow("当前版本", cur.isEmpty() ? "未安装" : cur, MUTED));
        box.addView(updateInfoRow("最新版本", latest, ORANGE));
        TextView note = text("下载后新会话生效；正在运行的任务不受影响。", 11, FAINT);
        note.setPadding(dp(14), dp(8), dp(14), 0);
        box.addView(note);
        showDarkDialog("更新 Claude Code CLI", "可从 " + (cur.isEmpty() ? "未安装" : cur) + " 更新到 " + latest,
            box, "更新到 " + latest, d -> {
                startCliUpdate(latest);
                return true;
            },
            "取消", d -> true, null, null, MUTED, false, 0);
    }

    private void startCliUpdate(String targetVersion) {
        final Dialog pd = new Dialog(this);
        pd.requestWindowFeature(Window.FEATURE_NO_TITLE);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(18), dp(16), dp(18), dp(16));
        root.setBackground(rounded(CARD, STROKE, 18));
        TextView title = text("更新 Claude Code CLI", 16, FG);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(title);
        TextView msg = text("准备下载 " + targetVersion + "…", 12, MUTED);
        msg.setPadding(0, dp(4), 0, dp(12));
        root.addView(msg);
        ProgressBar bar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        bar.setIndeterminate(true);
        bar.setProgressTintList(ColorStateList.valueOf(ORANGE));
        root.addView(bar, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(6)));
        TextView hide = text("隐藏进度", 13, FG);
        hide.setGravity(Gravity.CENTER);
        hide.setPadding(0, dp(10), 0, dp(10));
        hide.setBackground(rounded(SUBTLE_BG, STROKE, 10));
        LinearLayout.LayoutParams hlp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hlp.topMargin = dp(14);
        root.addView(hide, hlp);
        pd.setContentView(root);
        configureDialogWindow(pd, dialogWidth(0.86f, 460),
            ViewGroup.LayoutParams.WRAP_CONTENT);
        pd.setCancelable(false);
        pd.setCanceledOnTouchOutside(false);
        hide.setOnClickListener(v -> pd.dismiss());
        pd.show();

        new Thread(() -> {
            try {
                String installed = LocalEngine.updateClaude(this, line -> runOnUiThread(() -> {
                    if (!pd.isShowing()) return;
                    msg.setText(line);
                    int pct = percentOf(line);
                    if (pct >= 0) {
                        bar.setIndeterminate(false);
                        bar.setProgress(pct);
                    }
                }));
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    if (pd.isShowing()) pd.dismiss();
                    refreshSettingsDialogStatus();
                    refreshHomeStatus();
                    Toast.makeText(this, "Claude Code CLI 已更新到 " + installed + "，新会话生效",
                        Toast.LENGTH_LONG).show();
                });
            } catch (Exception e) {
                final String message = e.getMessage() == null || e.getMessage().isEmpty()
                    ? e.toString() : e.getMessage();
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    if (pd.isShowing()) pd.dismiss();
                    showDarkMessage("更新 Claude Code CLI", "更新失败", message,
                        "关闭", d -> true, null, null, null, null, MUTED, false);
                });
            }
        }, "cli-update").start();
    }

    private int percentOf(String line) {
        if (line == null) return -1;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(\\d+)%").matcher(line);
        return m.find() ? Integer.parseInt(m.group(1)) : -1;
    }

    // ---------------------------------------------------------------- 检查更新

    private LinearLayout updateInfoRow(String label, String value, int valueColor) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(14), dp(11), dp(14), dp(11));
        TextView l = text(label, 12, MUTED);
        row.addView(l, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        TextView v = text(value, 12, valueColor);
        v.setGravity(Gravity.RIGHT);
        row.addView(v);
        return row;
    }

    interface DarkAction {
        boolean run(Dialog dialog);
    }

    /** 内容少时自适应高度，内容多时限制最大高度并在内部滚动，避免按钮被挤出屏幕。 */
    private static class MaxHeightScrollView extends ScrollView {
        private int maxHeight;

        MaxHeightScrollView(Context context) {
            super(context);
        }

        void setMaxHeight(int height) {
            maxHeight = height;
        }

        @Override
        protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
            if (maxHeight > 0) {
                heightMeasureSpec = View.MeasureSpec.makeMeasureSpec(
                    maxHeight, View.MeasureSpec.AT_MOST);
            }
            super.onMeasure(widthMeasureSpec, heightMeasureSpec);
        }
    }

    Dialog showDarkDialog(String title, String subtitle, View content,
                                  String primaryLabel, DarkAction primary,
                                  String secondaryLabel, DarkAction secondary,
                                  String tertiaryLabel, DarkAction tertiary, int tertiaryColor,
                                  boolean dangerPrimary, int contentHeightDp) {
        final Dialog dialog = new Dialog(this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(18), dp(16), dp(18), dp(16));
        root.setBackground(rounded(CARD, STROKE, 20));

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout titles = new LinearLayout(this);
        titles.setOrientation(LinearLayout.VERTICAL);
        TextView titleView = text(title, 18, FG);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titles.addView(titleView);
        if (subtitle != null && !subtitle.isEmpty()) {
            TextView sub = text(subtitle, 11, MUTED);
            sub.setPadding(0, dp(2), 0, 0);
            titles.addView(sub);
        }
        head.addView(titles, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        TextView closeX = text("×", 22, MUTED);
        closeX.setGravity(Gravity.CENTER);
        closeX.setOnClickListener(v -> dialog.dismiss());
        head.addView(closeX, new LinearLayout.LayoutParams(dp(36), dp(36)));
        root.addView(head);

        if (content != null) {
            MaxHeightScrollView scroll = new MaxHeightScrollView(this);
            scroll.setMaxHeight((int) (getResources().getDisplayMetrics().heightPixels * 0.55f));
            scroll.addView(content);
            int h = contentHeightDp > 0 ? dp(contentHeightDp) : ViewGroup.LayoutParams.WRAP_CONTENT;
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, h);
            lp.topMargin = dp(12);
            root.addView(scroll, lp);
        }

        if (tertiaryLabel != null && tertiary != null) {
            TextView link = text(tertiaryLabel, 12, tertiaryColor);
            link.setPadding(dp(4), dp(10), dp(4), 0);
            link.setOnClickListener(v -> {
                if (tertiary.run(dialog)) dialog.dismiss();
            });
            root.addView(link);
        }

        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        alp.topMargin = dp(14);

        if (primaryLabel != null && primary != null) {
            TextView primaryBtn = text(primaryLabel, 14, PRIMARY_INK);
            primaryBtn.setTypeface(Typeface.DEFAULT_BOLD);
            primaryBtn.setGravity(Gravity.CENTER);
            primaryBtn.setPadding(0, dp(12), 0, dp(12));
            primaryBtn.setBackground(rounded(dangerPrimary ? RED : ORANGE,
                dangerPrimary ? RED : ORANGE, 12));
            primaryBtn.setOnClickListener(v -> {
                if (primary.run(dialog)) dialog.dismiss();
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1);
            actions.addView(primaryBtn, lp);
        }
        if (secondaryLabel != null && secondary != null) {
            TextView secondaryBtn = text(secondaryLabel, 14, FG);
            secondaryBtn.setGravity(Gravity.CENTER);
            secondaryBtn.setPadding(0, dp(12), 0, dp(12));
            secondaryBtn.setBackground(rounded(SUBTLE_BG, STROKE, 12));
            secondaryBtn.setOnClickListener(v -> {
                if (secondary.run(dialog)) dialog.dismiss();
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1);
            if (primaryLabel != null) lp.leftMargin = dp(10);
            actions.addView(secondaryBtn, lp);
        }
        if (actions.getChildCount() > 0) root.addView(actions, alp);

        dialog.setContentView(root);
        configureDialogWindow(dialog, dialogWidth(0.92f, 520),
            ViewGroup.LayoutParams.WRAP_CONTENT);
        dialog.setOnDismissListener(d -> refreshSettingsDialogStatus());
        dialog.show();
        return dialog;
    }

    private Dialog showDarkMessage(String title, String subtitle, String message,
                                   String primaryLabel, DarkAction primary,
                                   String secondaryLabel, DarkAction secondary,
                                   String tertiaryLabel, DarkAction tertiary, int tertiaryColor,
                                   boolean dangerPrimary) {
        TextView body = text(message, 13f, BODY_TEXT);
        body.setLineSpacing(dp(4), 1f);
        body.setPadding(dp(2), 0, dp(2), 0);
        return showDarkDialog(title, subtitle, body, primaryLabel, primary,
            secondaryLabel, secondary, tertiaryLabel, tertiary, tertiaryColor, dangerPrimary, 0);
    }

    private void showInfoDialog(String title, String message, String buttonLabel) {
        final Dialog dialog = new Dialog(this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(18), dp(16), dp(18), dp(16));
        root.setBackground(rounded(CARD, STROKE, 20));

        TextView t = text(title, 18, FG);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(t);
        TextView m = text(message, 13, MUTED);
        m.setLineSpacing(dp(3), 1f);
        m.setPadding(0, dp(10), 0, 0);
        root.addView(m);

        TextView close = text(buttonLabel, 14, FG);
        close.setGravity(Gravity.CENTER);
        close.setPadding(0, dp(12), 0, dp(12));
        close.setBackground(rounded(SUBTLE_BG, STROKE, 12));
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        clp.topMargin = dp(16);
        close.setLayoutParams(clp);
        close.setOnClickListener(v -> dialog.dismiss());
        root.addView(close);

        dialog.setContentView(root);
        configureDialogWindow(dialog, dialogWidth(0.9f, 480),
            ViewGroup.LayoutParams.WRAP_CONTENT);
        dialog.setOnDismissListener(d -> refreshSettingsDialogStatus());
        dialog.show();
    }

    private void showUpdateDialog(String oldName, int oldCode, String newName, int newCode,
                                  String channel, String notes, boolean slim, boolean important,
                                  Runnable onDownload) {
        final Dialog dialog = new Dialog(this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(18), dp(16), dp(18), dp(16));
        root.setBackground(rounded(CARD, STROKE, 20));

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout titles = new LinearLayout(this);
        titles.setOrientation(LinearLayout.VERTICAL);
        TextView title = text(newCode == oldCode ? "同版本完整包" : "发现新版本", 18, FG);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        titles.addView(title);
        TextView sub = text("Claude 工作台 · 手机端", 11, MUTED);
        sub.setPadding(0, dp(2), 0, 0);
        titles.addView(sub);
        head.addView(titles, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        if (important) {
            TextView imp = text("重要", 10, ORANGE);
            imp.setPadding(dp(8), dp(3), dp(8), dp(3));
            imp.setBackground(rounded(
                Color.argb(20, Color.red(ORANGE), Color.green(ORANGE), Color.blue(ORANGE)),
                Color.argb(100, Color.red(ORANGE), Color.green(ORANGE), Color.blue(ORANGE)), 999));
            head.addView(imp);
        }
        TextView closeX = text("×", 22, MUTED);
        closeX.setGravity(Gravity.CENTER);
        closeX.setOnClickListener(v -> dialog.dismiss());
        head.addView(closeX, new LinearLayout.LayoutParams(dp(36), dp(36)));
        root.addView(head);

        LinearLayout info = settingsGroup();
        info.addView(updateInfoRow("当前版本", oldName + "（" + oldCode + "）", MUTED));
        info.addView(settingsDivider());
        info.addView(updateInfoRow(newCode == oldCode ? "安装包版本" : "新版本",
                newName + "（" + newCode + "）", ORANGE));
        info.addView(settingsDivider());
        info.addView(updateInfoRow("更新方式", channel, slim ? GREEN : ORANGE));
        LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ilp.topMargin = dp(14);
        root.addView(info, ilp);

        root.addView(settingsGroupLabel("更新内容"));
        ScrollView notesScroll = new ScrollView(this);
        TextView notesView = text(notes.isEmpty() ? "建议更新到最新版本。" : notes, 12.5f, MUTED);
        notesView.setLineSpacing(dp(3), 1f);
        notesView.setPadding(dp(14), dp(12), dp(14), dp(12));
        notesScroll.addView(notesView);
        notesScroll.setBackground(rounded(CARD, STROKE, 16));
        root.addView(notesScroll, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(190)));

        if (slim) {
            TextView tip = text("本机环境已安装，更新后会保留现有 CLI 和对话。", 11, GREEN);
            tip.setPadding(dp(4), dp(8), dp(4), 0);
            root.addView(tip);
        }

        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        alp.topMargin = dp(14);
        TextView later = text("稍后", 14, MUTED);
        later.setGravity(Gravity.CENTER);
        later.setPadding(0, dp(12), 0, dp(12));
        later.setBackground(rounded(SUBTLE_BG, STROKE, 12));
        later.setOnClickListener(v -> dialog.dismiss());
        TextView download = text("下载并安装", 14, PRIMARY_INK);
        download.setTypeface(Typeface.DEFAULT_BOLD);
        download.setGravity(Gravity.CENTER);
        download.setPadding(0, dp(12), 0, dp(12));
        download.setBackground(rounded(ORANGE, ORANGE, 12));
        download.setOnClickListener(v -> {
            dialog.dismiss();
            onDownload.run();
        });
        LinearLayout.LayoutParams lp1 = new LinearLayout.LayoutParams(0,
            ViewGroup.LayoutParams.WRAP_CONTENT, 1);
        LinearLayout.LayoutParams lp2 = new LinearLayout.LayoutParams(0,
            ViewGroup.LayoutParams.WRAP_CONTENT, 1);
        lp2.leftMargin = dp(10);
        actions.addView(later, lp1);
        actions.addView(download, lp2);
        root.addView(actions, alp);

        dialog.setContentView(root);
        configureDialogWindow(dialog, dialogWidth(0.92f, 520),
            ViewGroup.LayoutParams.WRAP_CONTENT);
        dialog.setOnDismissListener(d -> refreshSettingsDialogStatus());
        dialog.show();
    }

    private void checkForUpdates() {
        checkForUpdates(true);
    }

    // 主页静默检查和手动检查共享一次请求。状态只在主线程读写，手动点按可接管在途结果。
    private void checkForUpdates(boolean manual) {
        if (isFinishing() || isDestroyed()) return;
        long now = System.currentTimeMillis();
        if (!manual && now - appUpdateCheckAt < 60 * 1000L) return;
        if (manual && !showUpdateResult) {
            showUpdateResult = true;
            Toast.makeText(this, "正在检查 APP 更新…", Toast.LENGTH_SHORT).show();
        }
        if (checkingAppUpdate) return;
        checkingAppUpdate = true;
        appUpdateCheckAt = now;
        new Thread(() -> {
            try {
                String json = fetchUpdateText(UPDATE_MANIFEST_URL);
                JSONObject o = new JSONObject(json);
                if (!o.has("versionCode") || o.optInt("versionCode", 0) <= 0) {
                    throw new java.io.IOException("更新清单无效（可能还没发布）");
                }
                PackageInfo current = getPackageManager().getPackageInfo(getPackageName(), 0);
                boolean important = o.optBoolean("important", false) || o.optBoolean("importantUpdate", false);
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    importantUpdateInfo = important && o.optInt("versionCode") > current.versionCode ? o : null;
                    updateImportantBadge();
                    if (showUpdateResult) chooseUpdatePackage(o, current, important);
                    else checkingAppUpdate = false;
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    checkingAppUpdate = false;
                    appUpdateCheckAt = 0;
                    if (isFinishing() || isDestroyed() || !showUpdateResult) return;
                    showUpdateResult = false;
                    showInfoDialog("检查 APP 更新失败", "无法读取更新清单：\n" + e.getMessage()
                        + "\n\n已尝试多个更新线路，请检查网络连接，或稍后再试。", "知道了");
                });
            }
        }, "check-update").start();
    }

    // 只有手动查看结果时才读取手机环境和安装包资源；失败时保留已确认的重要更新标记。
    private void chooseUpdatePackage(JSONObject o, PackageInfo current, boolean important) {
        new Thread(() -> {
            try {
                final int newCode = o.optInt("versionCode", 0);
                final String newName = o.optString("versionName", "");
                final String apkUrl = o.optString("apk", "");
                final String sha = o.optString("sha256", "");
                final String slimUrl = o.optString("slimApk", "");
                final String slimSha = o.optString("slimSha256", "");
                final int declaredFullCode = o.optInt("fullVersionCode", 0);
                final int fullCode = declaredFullCode > 0 ? declaredFullCode : newCode;
                final String declaredFullName = o.optString("fullVersionName", "");
                final String fullName = !declaredFullName.isEmpty() ? declaredFullName
                        : fullCode == newCode ? newName : String.valueOf(fullCode);
                final String notes = o.optString("notes", "");
                final int oldCode = current.versionCode;
                final String oldName = current.versionName;
                final boolean installed = LocalEngine.isInstalled(MainActivity.this);
                final boolean bundled = !installed && LocalEngine.hasBundledEnvironment(this);
                final ApkUpdateChoice choice = ApkUpdateChoice.choose(oldCode, newCode, fullCode,
                        installed, bundled, !slimUrl.isEmpty() && !slimSha.isEmpty());
                final boolean useSlim = choice == ApkUpdateChoice.SLIM;
                final String chosenUrl = useSlim ? slimUrl : apkUrl;
                final String chosenSha = useSlim ? slimSha : sha;
                final int chosenCode = useSlim ? newCode : fullCode;
                final String chosenName = useSlim ? newName : fullName;
                final String channel = useSlim
                    ? "精简更新（仅更新 App）"
                    : "完整包（含手机端离线环境）";
                runOnUiThread(() -> {
                    checkingAppUpdate = false;
                    showUpdateResult = false;
                    if (isFinishing() || isDestroyed()) return;
                    if (choice == ApkUpdateChoice.CURRENT) {
                        String message = "当前版本：" + oldName + "（" + oldCode + "）";
                        if (!installed) {
                            message += bundled
                                    ? "\n\n如需手机本机模式，可从主页「手机端」初始化内置环境。"
                                    : "\n\n只连接电脑无需安装手机环境。如需手机本机模式，可从主页「手机端」按提示联网准备环境。";
                        }
                        showInfoDialog("已是最新版本", message, "知道了");
                        return;
                    }
                    if (choice == ApkUpdateChoice.USE_BUNDLED_ENVIRONMENT) {
                        showInfoDialog("已安装完整包",
                            "当前完整包已内置手机环境。如需在手机本机运行，请从主页进入「手机端」完成初始化，"
                                + "再检查精简更新。只使用「电脑端」可继续照常连接。",
                            "知道了");
                        return;
                    }
                    if (choice == ApkUpdateChoice.WAIT_FOR_FULL) {
                        showInfoDialog("当前没有可升级的完整包",
                            "最新完整包为 " + fullName + "（" + fullCode + "），当前版本为 "
                                + oldName + "（" + oldCode + "）。可继续使用当前版本，等待新版完整包。",
                            "知道了");
                        return;
                    }
                    if (chosenUrl.isEmpty()) {
                        Toast.makeText(MainActivity.this,
                            "更新清单里没有安装包地址", Toast.LENGTH_LONG).show();
                        return;
                    }
                    String assetNotes = notes;
                    if (!useSlim && (chosenCode != newCode || chosenCode == oldCode)) {
                        assetNotes = "完整包 " + chosenName + " 内置手机运行环境。仅遥控电脑可继续使用当前 App。"
                                + (chosenCode < newCode ? "如需手机本机模式，可在初始化后再更新到 " + newName + "。" : "");
                    }
                    showUpdateDialog(oldName, oldCode, chosenName, chosenCode, channel, assetNotes,
                        useSlim, important && chosenCode == newCode && chosenCode > oldCode,
                        () -> downloadUpdate(chosenUrl, chosenName, chosenSha));
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    checkingAppUpdate = false;
                    showUpdateResult = false;
                    if (isFinishing() || isDestroyed()) return;
                    showInfoDialog("检查 APP 更新失败", "无法确定适用的安装包：\n" + e.getMessage(), "知道了");
                });
            }
        }, "choose-update-package").start();
    }

    private String fetchUpdateText(String url) throws Exception {
        Exception last = null;
        for (String u : UpdateMirrors.forManifest(url, UPDATE_MANIFEST_API)) {
            HttpURLConnection con = null;
            try {
                con = (HttpURLConnection) new URL(u).openConnection();
                con.setConnectTimeout(8000);
                con.setReadTimeout(15000);
                con.setInstanceFollowRedirects(true);
                con.setRequestProperty("User-Agent", "ClaudeWorkbench/2.4 (Android)");
                con.setRequestProperty("Cache-Control", "no-cache");
                int code = con.getResponseCode();
                if (code != 200) throw new java.io.IOException("HTTP " + code);
                try (InputStream in = con.getInputStream()) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buf = new byte[4096];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    String text = out.toString("UTF-8");
                    if (u.startsWith("https://api.github.com/")) {
                        JSONObject envelope = new JSONObject(text);
                        String content = envelope.optString("content", "");
                        if (content.isEmpty() || !"base64".equalsIgnoreCase(envelope.optString("encoding", ""))) {
                            throw new java.io.IOException("更新清单接口返回异常");
                        }
                        text = new String(Base64.decode(content, Base64.DEFAULT), StandardCharsets.UTF_8);
                    }
                    if (!text.trim().startsWith("{")) {
                        throw new java.io.IOException("更新清单格式错误");
                    }
                    return text;
                }
            } catch (Exception e) {
                last = e;
            } finally {
                if (con != null) con.disconnect();
            }
        }
        if (last instanceof java.net.SocketTimeoutException) {
            throw new java.io.IOException("连接超时，请检查网络后重试");
        }
        if (last instanceof java.net.UnknownHostException) {
            throw new java.io.IOException("无法解析更新服务器地址，请检查网络后重试");
        }
        throw last == null ? new java.io.IOException("网络不可用") : last;
    }

    private void downloadUpdate(String url, String versionName, String sha) {
        File dir = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "shared");
        if (!dir.exists() && !dir.mkdirs()) {
            Toast.makeText(this, "无法创建下载目录", Toast.LENGTH_LONG).show();
            return;
        }
        String safe = versionName == null ? "new"
            : versionName.replaceAll("[^0-9A-Za-z._-]", "_");
        final File target = new File(dir, "ClaudeWorkbench-" + safe + ".apk");
        if (activeApkDownload != null) activeApkDownload.cancel();
        final ApkUpdateDownload task = new ApkUpdateDownload();
        activeApkDownload = task;
        final Dialog pd = new Dialog(this) {
            @Override public void cancel() {
                task.cancel();
                super.cancel();
            }
        };
        pd.requestWindowFeature(Window.FEATURE_NO_TITLE);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(18), dp(16), dp(18), dp(16));
        root.setBackground(rounded(CARD, STROKE, 18));
        TextView title = text("下载更新 " + versionName, 16, FG);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(title);
        TextView msg = text("准备下载…", 12, MUTED);
        msg.setPadding(0, dp(4), 0, dp(12));
        root.addView(msg);
        ProgressBar bar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        bar.setMax(100);
        bar.setProgress(0);
        bar.setProgressTintList(ColorStateList.valueOf(ORANGE));
        root.addView(bar, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(6)));
        TextView cancel = text("取消下载", 13, FG);
        cancel.setGravity(Gravity.CENTER);
        cancel.setPadding(0, dp(10), 0, dp(10));
        cancel.setBackground(rounded(SUBTLE_BG, STROKE, 10));
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        clp.topMargin = dp(14);
        root.addView(cancel, clp);
        pd.setContentView(root);
        configureDialogWindow(pd, dialogWidth(0.86f, 460),
            ViewGroup.LayoutParams.WRAP_CONTENT);
        pd.setCancelable(true);
        cancel.setOnClickListener(v -> pd.cancel());
        pd.show();
        new Thread(() -> {
            Exception last = null;
            File ready = null;
            for (String u : UpdateMirrors.forDownload(url)) {
                if (task.isCanceled()) break;
                try {
                    ready = task.fetch(u, dir, sha, pct -> runOnUiThread(() -> {
                        if (!pd.isShowing() || task.isCanceled()) return;
                        bar.setProgress(pct);
                        msg.setText("已下载 " + pct + "%");
                    }));
                    last = null;
                    break;
                } catch (Exception e) {
                    last = e;
                }
            }
            final Exception err = last;
            final File completed = ready;
            runOnUiThread(() -> {
                if (activeApkDownload == task) activeApkDownload = null;
                try {
                    if (!isDestroyed() && pd.isShowing()) pd.dismiss();
                    if (task.isCanceled() || isFinishing() || isDestroyed()) return;
                    if (err != null) throw err;
                    task.publish(completed, target);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this,
                        "下载失败：" + e.getMessage(), Toast.LENGTH_LONG).show();
                    return;
                } finally {
                    if (completed != null) completed.delete();
                }
                Toast.makeText(MainActivity.this, "下载完成，正在打开安装器…",
                    Toast.LENGTH_SHORT).show();
                DownloadsBridge bridge = new DownloadsBridge(MainActivity.this);
                if (!bridge.open(target.getAbsolutePath())) {
                    Toast.makeText(MainActivity.this,
                        "下载完成，但无法打开安装器", Toast.LENGTH_LONG).show();
                }
            });
        }, "download-update").start();
    }

    private void confirmClearAllData() {
        showDarkMessage("清空所有手机端数据？", "此操作不可恢复",
            "会停止手机端并删除：Alpine / Node / Claude 运行环境、/workspace、"
                + "手机端对话记录、API Key、Tailscale 配置、日志和手机控制配置。\n\n"
                + "不会删除 /sdcard 里的照片、下载等用户文件；电脑端的数据也不受影响。",
            "清空", d -> {
                dismissSettingsDialog();
                doClearAllData(false);
                return true;
            },
            "取消", d -> true,
            null, null, MUTED, true);
    }

    private void confirmUninstall() {
        showDarkMessage("卸载 App", "Android 卸载会自动删除 App 内部数据",
            "选择「清空并卸载」会先停掉手机端，再删除 Alpine / Node / Claude、"
                + "/workspace、手机端对话和配置；不会删除 /sdcard 里的用户文件。\n\n"
                + "选择「直接卸载」则交给系统卸载器处理。",
            "清空并卸载", d -> {
                dismissSettingsDialog();
                doClearAllData(true);
                return true;
            },
            "直接卸载", d -> {
                dismissSettingsDialog();
                launchUninstall();
                return true;
            },
            "取消", d -> true, MUTED, true);
    }

    private void doClearAllData(boolean thenUninstall) {
        Toast.makeText(this, thenUninstall ? "正在清空并准备卸载…" : "正在清空手机端数据…",
            Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            try {
                LocalEngine.clearAllData(MainActivity.this);
                runOnUiThread(() -> {
                    pcUrls.clear();
                    try {
                        android.webkit.CookieManager.getInstance().removeAllCookies(null);
                        android.webkit.WebStorage.getInstance().deleteAllData();
                        if (webView != null) {
                            webView.clearCache(true);
                            webView.clearHistory();
                            webView.loadUrl("about:blank");
                        }
                    } catch (Exception ignored) {
                    }
                    showHome();
                    refreshHomeStatus();
                    Toast.makeText(MainActivity.this, "手机端数据已清空", Toast.LENGTH_LONG).show();
                    if (thenUninstall) launchUninstall();
                });
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this,
                    "清空失败：" + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        }, "phone-clear").start();
    }

    private void openOverlaySettings() {
        try {
            if (Build.VERSION.SDK_INT >= 23) {
                Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName()));
                startActivity(i);
            }
        } catch (Exception e) {
            Toast.makeText(this, "无法打开悬浮窗权限设置：" + e.getMessage(),
                Toast.LENGTH_LONG).show();
        }
        handler.postDelayed(this::refreshHomeStatus, 1200);
    }

    private void launchUninstall() {
        try {
            startActivity(new Intent(Intent.ACTION_DELETE,
                Uri.parse("package:" + getPackageName())));
        } catch (Exception e) {
            Toast.makeText(this, "无法打开系统卸载器：" + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private void showTailscaleDialog() {
        String pc = LocalConfig.tsPcUrl(this);
        if (pc.isEmpty()) {
            for (String u : pcUrls) {
                try {
                    String h = Uri.parse(u).getHost();
                    if (h != null && (h.startsWith("100.") || h.endsWith(".ts.net"))) {
                        pc = u;
                        break;
                    }
                } catch (Exception ignored) {
                }
            }
        }
        boolean running = LocalEngine.isTailscaleProxyRunning();
        String state = running ? "运行中"
            : LocalConfig.tsEnabled(this) ? "已配置，未启动"
            : "未配置";

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(2), 0, dp(2), 0);

        EditText key = edit("Tailscale auth key", LocalConfig.tsAuthKey(this), true);
        box.addView(label("Auth key"));
        box.addView(key, marginTop(dp(5)));

        EditText pcInput = edit("电脑 Tailscale 地址（含 token）", pc, false);
        pcInput.setSingleLine(false);
        pcInput.setMinLines(2);
        box.addView(label("电脑地址"));
        box.addView(pcInput, marginTop(dp(5)));

        EditText derp = edit("DERP 区域 ID，留空智能", LocalConfig.tsDerp(this), false);
        box.addView(label("DERP 区域（可选）"));
        box.addView(derp, marginTop(dp(5)));

        TextView note = text(
            "在 Tailscale 后台 → Settings → Keys → Generate auth key，生成 reusable key 粘贴到上面。\n"
            + "它会以 claude-phone 设备加入你的 tailnet，在 App 内跑用户态代理，不占用 Android VPN，"
            + "不需要安装 Tailscale App。\n"
            + "首次必须填 auth key；连接成功后设备状态保存在手机，之后可以留空。\n"
            + "电脑地址填电脑的 Tailscale 地址（通常 100.x 或 *.ts.net，带 token）。\n"
            + "DERP 留空 = 智能：有全局 IPv6 用自动，IPv4-only 用旧金山；2 = 始终强制旧金山；"
            + "其他数字 = 强制该区域。改动后保存并启动会重启内置代理，连接日志里能看到实际中继区域。\n"
            + "auth key 只保存在手机本地，不要发给别人。",
            11, MUTED);
        note.setLineSpacing(dp(3), 1f);
        box.addView(note, marginTop(dp(10)));

        showDarkDialog("内置 Tailscale", "状态：" + state, box,
            "保存并启动", d -> {
                List<String> urls = extractPcUrls(pcInput.getText().toString());
                if (urls.isEmpty()) {
                    pcInput.setError("请填写电脑的 Tailscale 地址");
                    return false;
                }
                String k = key.getText().toString().trim();
                if (k.isEmpty() && !LocalEngine.hasTsState(this)) {
                    key.setError("首次使用需要 Tailscale auth key");
                    return false;
                }
                String newDerp = derp.getText().toString().trim();
                if (!newDerp.isEmpty() && !newDerp.matches("\\d+")) {
                    derp.setError("DERP 区域是数字，例如 2；留空表示智能策略");
                    return false;
                }
                boolean derpChanged = !newDerp.equals(LocalConfig.tsDerp(this));
                LocalConfig.saveTs(this, k, urls.get(0));
                LocalConfig.setTsDerp(this, newDerp);
                LocalConfig.setTsEnabled(this, true);
                Toast.makeText(this, "正在启动内置 Tailscale…", Toast.LENGTH_SHORT).show();
                LocalEngine.tsSettings.submit(true, () -> {
                    if (derpChanged && LocalEngine.isTailscaleProxyRunning()) {
                        LocalEngine.stopTailscaleProxy(this);
                    }
                    LocalEngine.startTailscaleProxy(this, line -> LocalEngine.log(this, line));
                }, this::runOnUiThread, failure -> {
                    if (failure != null) LocalConfig.setTsEnabled(this, false);
                    if (isFinishing() || isDestroyed()) return;
                    if (failure == null) {
                        Toast.makeText(this, "内置 Tailscale 已连接", Toast.LENGTH_SHORT).show();
                        refreshHomeStatus();
                        refreshSettingsDialogStatus();
                    } else {
                        Toast.makeText(this, "内置 Tailscale 启动失败：" + failure.getMessage(),
                            Toast.LENGTH_LONG).show();
                        refreshSettingsDialogStatus();
                        showLogDialog();
                    }
                });
                return true;
            },
            "停止", d -> {
                LocalConfig.setTsEnabled(this, false);
                LocalEngine.tsSettings.submit(false, () -> LocalEngine.stopTailscaleProxy(this),
                    this::runOnUiThread, failure -> {
                        if (isFinishing() || isDestroyed()) return;
                        if (failure == null) {
                            Toast.makeText(this, "内置 Tailscale 已停止", Toast.LENGTH_SHORT).show();
                        } else {
                            Toast.makeText(this, "内置 Tailscale 停止失败：" + failure.getMessage(),
                                Toast.LENGTH_LONG).show();
                        }
                        refreshHomeStatus();
                        refreshSettingsDialogStatus();
                    });
                return true;
            },
            "取消", d -> true, MUTED, false, 0);
    }

    private void showPhoneControlDialog() {
        boolean running = PhoneControlServer.isRunning();
        boolean connected = PhoneControlServer.isAccessibilityConnected();
        boolean enabled = PhoneControlServer.isEnabled(this);
        boolean auto = PhoneControlServer.canAutoEnableAccessibility(this);
        String state = running ? "已开启"
            : enabled ? (connected ? "已授权，服务未启动" : "等待系统无障碍授权")
            : "未开启";
        String msg = "开启后，手机端 Claude 可以读取当前屏幕、点按、输入和打开 App。\n"
            + "密码框、支付、转账、验证码会被拒绝并交还给你；不用时可在同一菜单关闭。\n"
            + "操作时顶部会显示当前状态，屏幕边缘会显示插话/停止小窗（可在设置里关闭）。"
            + "小窗内输入需要系统「显示在其他应用上层」"
            + "权限；没授权时会提示先开启该权限，而不是切走当前页面。\n\n"
            + (auto
                ? "已授予自动保持权限：系统关闭无障碍后，打开 App 会自动重新开启。\n\n"
                : "想让无障碍一直保持：电脑连手机后运行一次 pc\\授权无障碍自动保持.cmd"
                    + "（需开启 USB 调试），之后 App 会自动恢复。\n\n")
            + "Android 13+ 侧载应用如果无障碍开关是灰的：\n"
            + "系统设置 → 应用 → Claude 工作台 → 右上角 ⋮ → 允许受限设置，再回来开启。";
        showDarkMessage("手机控制（无障碍点按）", "状态：" + state, msg,
            "开启", d -> {
                PhoneControlServer.setEnabled(this, true);
                if (PhoneControlServer.isAccessibilityConnected()) {
                    Toast.makeText(this, "手机控制已开启", Toast.LENGTH_SHORT).show();
                    refreshHomeStatus();
                } else if (PhoneControlServer.ensureAccessibilityEnabled(this)) {
                    Toast.makeText(this, "已自动开启无障碍，正在连接…", Toast.LENGTH_SHORT).show();
                    handler.postDelayed(() -> {
                        refreshHomeStatus();
                        refreshSettingsDialogStatus();
                    }, 1800);
                } else {
                    openAccessibilitySettings();
                }
                return true;
            },
            "关闭", d -> {
                PhoneControlServer.setEnabled(this, false);
                Toast.makeText(this, "手机控制已关闭", Toast.LENGTH_SHORT).show();
                refreshHomeStatus();
                return true;
            },
            "系统无障碍设置", d -> {
                openAccessibilitySettings();
                return true;
            }, ORANGE, false);
    }

    private void openAccessibilitySettings() {
        try {
            startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            Toast.makeText(this, "请在列表里打开「Claude 工作台」", Toast.LENGTH_LONG).show();
            handler.postDelayed(this::refreshHomeStatus, 1500);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开无障碍设置", Toast.LENGTH_SHORT).show();
        }
    }

    private void openStorageSettings() {
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                Intent i = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.parse("package:" + getPackageName()));
                startActivityForResult(i, REQ_STORAGE);
            } else {
                requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_STORAGE);
            }
        } catch (Exception e) {
            Toast.makeText(this, "无法打开存储权限设置", Toast.LENGTH_SHORT).show();
        }
    }

    private void showLogDialog() {
        final CheckBox onlyErrors = new CheckBox(this);
        onlyErrors.setText("只看报错");
        onlyErrors.setTextColor(FG);
        onlyErrors.setButtonTintList(ColorStateList.valueOf(ORANGE));
        onlyErrors.setChecked(true);

        TextView hint = text("默认只显示报错，复制时也只复制这些；取消勾选可查看全部日志。", 11, MUTED);
        hint.setPadding(dp(4), 0, dp(4), dp(6));

        TextView tv = text("", 10, FG);
        tv.setTypeface(Typeface.MONOSPACE);
        tv.setTextIsSelectable(true);
        ScrollView scroll = new ScrollView(this);
        scroll.setPadding(dp(16), dp(8), dp(16), dp(8));
        scroll.addView(tv);
        scroll.setLayoutParams(new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dp(250)));

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.addView(onlyErrors);
        box.addView(hint);
        box.addView(scroll);

        final String[] shown = {""};
        final Dialog[] dlgRef = {null};
        final java.util.concurrent.atomic.AtomicInteger readSeq =
            new java.util.concurrent.atomic.AtomicInteger();
        final boolean[] reading = {false};
        final boolean[] pendingRead = {false};
        final Runnable[] update = new Runnable[1];
        update[0] = () -> {
            if (reading[0]) {
                pendingRead[0] = true;
                return;
            }
            reading[0] = true;
            final int seq = readSeq.incrementAndGet();
            final boolean errorsOnly = onlyErrors.isChecked();
            new Thread(() -> {
                String next;
                try {
                    String full = errorsOnly
                        ? LocalEngine.readLogTail(this, 300000)
                        : LocalEngine.readLog(this);
                    next = errorsOnly ? filterErrorLog(full) : full;
                } catch (Exception e) {
                    next = null;
                }
                final String result = next;
                handler.post(() -> {
                    reading[0] = false;
                    boolean again = pendingRead[0];
                    pendingRead[0] = false;
                    if (result != null && seq == readSeq.get() && dlgRef[0] != null
                            && dlgRef[0].isShowing() && !result.equals(shown[0])) {
                        View child = scroll.getChildAt(0);
                        boolean atBottom = child == null || child.getHeight() == 0
                            || child.getBottom() - (scroll.getHeight() + scroll.getScrollY()) < dp(32);
                        int keepY = scroll.getScrollY();
                        shown[0] = result;
                        tv.setText(result);
                        scroll.post(() -> {
                            if (atBottom) scroll.fullScroll(View.FOCUS_DOWN);
                            else scroll.scrollTo(0, keepY);
                        });
                    }
                    if (again && dlgRef[0] != null && dlgRef[0].isShowing()) update[0].run();
                });
            }, "phone-log-read").start();
        };

        final Dialog dlg = showDarkDialog("手机端运行日志", "自动刷新", box,
            "复制", d -> {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("phone.log", tv.getText()));
                Toast.makeText(this, "已复制", Toast.LENGTH_SHORT).show();
                return false;
            },
            "关闭", d -> true,
            "清空", d -> {
                LocalEngine.logFile(this).delete();
                shown[0] = "";
                Toast.makeText(this, "已清空", Toast.LENGTH_SHORT).show();
                return false;
            }, MUTED, false, 0);
        dlgRef[0] = dlg;
        onlyErrors.setOnCheckedChangeListener((b, checked) -> {
            shown[0] = "";
            readSeq.incrementAndGet();
            update[0].run();
        });
        final Runnable[] refresh = new Runnable[1];
        refresh[0] = () -> {
            if (!dlg.isShowing()) return;
            update[0].run();
            handler.postDelayed(refresh[0], 1000);
        };
        dlg.setOnDismissListener(d -> {
            readSeq.incrementAndGet();
            handler.removeCallbacks(refresh[0]);
            refreshSettingsDialogStatus();
        });
        update[0].run();
        tv.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
        handler.postDelayed(refresh[0], 800);
    }

    /** 日志页默认只显示报错；保留 Java 堆栈、失败/超时/异常等关键行。 */
    private static String filterErrorLog(String text) {
        if (text == null || text.isEmpty()) return "暂无日志。\n";
        if (text.length() > 300000) text = text.substring(text.length() - 300000);
        StringBuilder out = new StringBuilder();
        int shown = 0;
        for (String line : text.split("\n", -1)) {
            String l = line.toLowerCase(Locale.ROOT);
            String t = line.trim();
            boolean head = l.contains("error") || l.contains("fail") || l.contains("fatal")
                || l.contains("panic") || l.contains("exception") || l.contains("timeout")
                || l.contains("refused") || l.contains("denied") || l.contains("unreachable")
                || l.contains("unexpected") || l.contains("crash") || l.contains("stack trace")
                || l.contains("失败") || l.contains("错误") || l.contains("异常")
                || l.contains("超时") || l.contains("崩溃") || l.contains("未连接")
                || l.contains("连接失败") || l.contains("无法") || l.contains("断开")
                || l.contains("拒绝");
            boolean stack = t.contains("	at ") || t.contains("Caused by:")
                || t.contains("Suppressed:") || t.startsWith("... ")
                || (t.contains(".java:") && t.contains("("));
            if (!head && !stack) continue;
            out.append(line).append('\n');
            if (++shown >= 2000) {
                out.append("…（报错较多，只显示最近 2000 行）\n");
                break;
            }
        }
        if (shown == 0) return "暂无报错记录。取消勾选「只看报错」可查看全部日志。\n";
        return out.toString();
    }

    // ---------------------------------------------------------------- WebView

    // 方向只由表格预览临时接管；WebView 的顶层页面负责维护预览内容和滚动位置。
    private static final String TABLE_OPEN_JS =
        "document.documentElement.classList.contains('wb-table-fullscreen')";
    private static final String CLOSE_TABLE_JS = "window.dispatchEvent(new Event('wb-close-table'));";
    private boolean tableFullscreen;
    private int tableRequest;
    private int originalOrientation;
    private int originalUiFlags;
    private int originalBarBehavior;
    private int visibleBars;

    void bindWorkbenchPage() {
        if (isWorkbenchPage()) webView.evaluateJavascript(pageBridge.install(webView.getUrl()), null);
    }

    private boolean isWorkbenchPage() {
        if (webView == null || !webView.isShown() || isFinishing() || isDestroyed()
                || !("phone".equals(mode) || "pc".equals(mode))) return false;
        URL expected = downloadOrigin;
        if (expected == null) return false;
        try {
            URL current = new URL(webView.getUrl());
            String path = current.getPath();
            return current.getUserInfo() == null && expected.getProtocol().equalsIgnoreCase(current.getProtocol())
                && expected.getHost().equalsIgnoreCase(current.getHost())
                && (expected.getPort() < 0 ? expected.getDefaultPort() : expected.getPort())
                    == (current.getPort() < 0 ? current.getDefaultPort() : current.getPort())
                && (path.endsWith("/m/index.html") || path.endsWith("/m") || path.endsWith("/m/") || path.endsWith("/m.html"));
        } catch (java.net.MalformedURLException e) { return false; }
    }

    void setTableFullscreen(boolean open) {
        if (!isWorkbenchPage()) return;
        final int request = ++tableRequest;
        // JS 接口也能被子框架看到。仅响应顶层工作台自己已打开/关闭的预览。
        webView.evaluateJavascript(TABLE_OPEN_JS, value -> {
            if (request != tableRequest || !isWorkbenchPage() || !Boolean.toString(open).equals(value)
                    || tableFullscreen == open) return;
            if (!open) {
                restoreTableWindow();
                return;
            }
            View decor = getWindow().getDecorView();
            originalOrientation = getRequestedOrientation();
            originalUiFlags = decor.getSystemUiVisibility();
            if (Build.VERSION.SDK_INT >= 30 && decor.getWindowInsetsController() != null) {
                originalBarBehavior = decor.getWindowInsetsController().getSystemBarsBehavior();
                WindowInsets insets = decor.getRootWindowInsets();
                visibleBars = 0;
                if (insets == null || insets.isVisible(WindowInsets.Type.statusBars())) visibleBars |= WindowInsets.Type.statusBars();
                if (insets == null || insets.isVisible(WindowInsets.Type.navigationBars())) visibleBars |= WindowInsets.Type.navigationBars();
            }
            tableFullscreen = true;
            hideTableBars();
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        });
    }

    private void hideTableBars() {
        View decor = getWindow().getDecorView();
        if (Build.VERSION.SDK_INT >= 30 && decor.getWindowInsetsController() != null) {
            WindowInsetsController controller = decor.getWindowInsetsController();
            controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(WindowInsets.Type.systemBars());
        } else {
            decor.setSystemUiVisibility(originalUiFlags | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION);
        }
    }

    private void restoreTableWindow() {
        tableRequest++;
        if (!tableFullscreen) return;
        tableFullscreen = false;
        View decor = getWindow().getDecorView();
        if (Build.VERSION.SDK_INT >= 30 && decor.getWindowInsetsController() != null) {
            WindowInsetsController controller = decor.getWindowInsetsController();
            controller.setSystemBarsBehavior(originalBarBehavior);
            controller.show(visibleBars);
        } else {
            decor.setSystemUiVisibility(originalUiFlags);
        }
        setRequestedOrientation(originalOrientation);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && tableFullscreen) hideTableBars();
    }

    private void showWebView(String url, String newMode) {
        restoreTableWindow();
        pageBridge.reset();
        mode = newMode;
        if ("pc".equals(newMode)) {
            pcNetworkKey = currentNetworkKey();
            pcNetworkDirty = false;
        }
        PhoneControlServer.setPhoneModeVisible("phone".equals(newMode));
        currentBaseHost = "";
        downloadOrigin = null;
        try {
            currentBaseHost = Uri.parse(url).getHost();
            downloadOrigin = WorkbenchDownloadConnection.origin(url);
        } catch (Exception ignored) {
        }
        homeView.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        errorView.setVisibility(View.GONE);
        progress.setVisibility(View.VISIBLE);
        if (loadingText != null) loadingText.setVisibility(View.GONE);
        updateImportantBadge();
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(PREF_LAST_MODE, mode).apply();
        // 切回手机端时先清掉 WebView 里残留的电脑端页面；
        // 万一手机端页面加载失败，也不会继续显示上一次电脑端的内容。
        if ("phone".equals(newMode)) {
            pendingPhoneConvId = "";
            try {
                webView.stopLoading();
                webView.loadUrl("about:blank");
            } catch (Exception ignored) {
            }
        }
        applyPageThemeCookie(url);
        startPageLoad();
        webView.loadUrl(url);
    }

    private void showLoading(String text) {
        restoreTableWindow();
        cancelLoadTimeout();
        homeView.setVisibility(View.GONE);
        webView.setVisibility(View.GONE);
        errorView.setVisibility(View.GONE);
        progress.setVisibility(View.VISIBLE);
        if (loadingText != null) {
            loadingText.setText(text == null ? "" : text);
            loadingText.setVisibility(View.VISIBLE);
        }
        updateImportantBadge();
    }

    private boolean handleUrl(Uri uri) {
        String host = uri.getHost();
        if (host == null) return false;
        if (currentBaseHost != null && currentBaseHost.equalsIgnoreCase(host)) return false;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception ignored) {
        }
        return true;
    }

    private void startPageLoad() {
        cancelLoadTimeout();
        pageLoad = new WebPageLoad("pc".equals(mode));
        handler.postDelayed(loadTimeout, WebPageLoad.TIMEOUT_MS);
    }

    private void failUnlessLoadingScript(String reason) {
        if (pageLoad == null) return;
        if (pageLoad.allowScriptGrace()) {
            handler.postDelayed(loadTimeout, WebPageLoad.GRACE_MS);
            return;
        }
        if (pageLoad.pc) LocalEngine.log(this, reason);
        showLoadError();
    }

    private void checkPageLoad(boolean atDeadline) {
        WebPageLoad load = pageLoad;
        if (load == null) return;
        if (atDeadline) {
            // 尚未提交新文档时，WebView 可能仍显示上一次的内容，不能据此判定已连接。
            if (!load.pc || !load.committed) {
                failUnlessLoadingScript("电脑端主页面加载超时，尚未收到页面");
                return;
            }
            // 网页线程卡住时，evaluateJavascript 本身也可能不回调。
            handler.postDelayed(checkTimeout, WebPageLoad.CHECK_MS);
        }
        webView.evaluateJavascript(WebPageLoad.STATE_JS, state -> {
            if (pageLoad != load) return;
            WebPageLoad.Action action = load.check(state, atDeadline);
            if (action == WebPageLoad.Action.READY) {
                cancelLoadTimeout();
                progress.setVisibility(View.GONE);
            } else if (action == WebPageLoad.Action.EXTEND) {
                handler.removeCallbacks(checkTimeout);
                LocalEngine.log(this, "电脑端页面已到达，继续等待首屏脚本");
                handler.postDelayed(loadTimeout, WebPageLoad.GRACE_MS);
            } else if (action == WebPageLoad.Action.FAIL) {
                LocalEngine.log(this, "1".equals(state) ? "电脑端首屏脚本加载超时" : "电脑端主页面加载超时");
                showLoadError();
            } else if ("1".equals(state)) {
                // onPageFinished 可能早于动态模块执行。照常收起加载圈，保留超时检查。
                progress.setVisibility(View.GONE);
            }
        });
    }

    private void cancelLoadTimeout() {
        handler.removeCallbacks(loadTimeout);
        handler.removeCallbacks(checkTimeout);
        pageLoad = null;
    }

    private void showLoadError() {
        restoreTableWindow();
        cancelLoadTimeout();
        progress.setVisibility(View.GONE);
        if (loadingText != null) loadingText.setVisibility(View.GONE);
        if (mode == null || "home".equals(mode)) return;
        if ("phone".equals(mode)) {
            errorTitle.setText("手机端启动失败");
            errorNote.setText("请查看「设置与日志」里的手机端运行日志。\n"
                + "常见原因：首次安装未完成、网络无法访问 claude.ai、手机系统杀掉了后台进程。");
        } else {
            errorTitle.setText("连接不上电脑端");
            String tried = pcUrls.isEmpty() ? "" : "已尝试 " + pcUrls.size() + " 个配置地址。\n";
            boolean builtin = LocalConfig.tsEnabled(this);
            errorNote.setText(tried + "请确认：\n"
                + (builtin
                    ? "1. 电脑和手机都已联网，电脑端工作台正在运行，并且已开启远程访问\n"
                      + "2. 设置与日志 → 内置 Tailscale 状态正常（不是「未配置」）\n"
                    : "1. 手机 Tailscale 已开启并登录\n"
                      + "2. 如果开了其它 VPN/加速器，Tailscale 无法同时连接，先关掉它\n")
                + "3. 电脑保持开机联网\n"
                + "4. 或者手机连回家里的 Wi-Fi\n"
                + "5. 如果电脑端重装过或令牌变了，重新粘贴「远程访问」窗口的完整地址"
                + (currentNetworkKey().startsWith("wifi") && !isNetworkValidated()
                    ? "\n6. 当前 Wi-Fi 可能需要在浏览器里完成认证；认证后会自动重试"
                    : ""));
        }
        if (errorTailscaleBtn != null) {
            // 内置 tsproxy 不需要官方 Tailscale App；手机端模式也不显示这个按钮。
            errorTailscaleBtn.setVisibility(
                "pc".equals(mode) && !LocalConfig.tsEnabled(this) ? View.VISIBLE : View.GONE);
        }
        errorView.setVisibility(View.VISIBLE);
        webView.setVisibility(View.GONE);
        updateImportantBadge();
        refreshHomeStatus();
    }

    private LinearLayout buildErrorView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(BG);
        box.setPadding(dp(40), dp(40), dp(40), dp(40));

        errorTitle = text("连接不上工作台", 20, FG);
        errorTitle.setGravity(Gravity.CENTER);
        box.addView(errorTitle);

        errorNote = text("", 14, MUTED);
        errorNote.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams np = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        np.topMargin = dp(16);
        box.addView(errorNote, np);

        Button retry = new Button(this);
        retry.setText("重试");
        stylePlainButton(retry);
        retry.setOnClickListener(v -> {
            if ("phone".equals(mode)) startPhoneMode();
            else openPcMode();
        });
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        bp.topMargin = dp(24);
        box.addView(retry, bp);

        Button setup = new Button(this);
        setup.setText("配置");
        stylePlainButton(setup);
        setup.setOnClickListener(v -> {
            if ("phone".equals(mode)) openPhoneApiKeySettings();
            else showSetupDialog();
        });
        box.addView(setup, bp);

        Button tailscale = new Button(this);
        errorTailscaleBtn = tailscale;
        tailscale.setText("打开 Tailscale");
        stylePlainButton(tailscale);
        tailscale.setOnClickListener(v -> {
            try {
                Intent i = getPackageManager().getLaunchIntentForPackage("com.tailscale.ipn");
                if (i == null) {
                    Toast.makeText(this, "没有找到 Tailscale；可先设成系统「始终开启 VPN」", Toast.LENGTH_LONG).show();
                    return;
                }
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
            } catch (Exception e) {
                Toast.makeText(this, "无法打开 Tailscale", Toast.LENGTH_SHORT).show();
            }
        });
        box.addView(tailscale, bp);

        Button home = new Button(this);
        home.setText("返回主页");
        stylePlainButton(home);
        home.setOnClickListener(v -> showHome());
        box.addView(home, bp);

        return box;
    }

    // ---------------------------------------------------------------- 生命周期/返回

    @Override
    public void onBackPressed() {
        if (tableFullscreen) {
            restoreTableWindow();
            if (webView != null) webView.evaluateJavascript(CLOSE_TABLE_JS, null);
            return;
        }
        if (mode == null || "home".equals(mode) || webView == null) {
            super.onBackPressed();
            return;
        }
        if (errorView.getVisibility() == View.VISIBLE || pcProbing) {
            showHome();
            return;
        }
        webView.evaluateJavascript(
            "(function(){" +
            // 全屏请求可能还在排队。先在页面消费返回，避免同时退出底下的对话。
            "if(" + TABLE_OPEN_JS + "){" + CLOSE_TABLE_JS + "return 'handled';}" +
            // 手机文件夹选择器不是页面里的 .sheet，先单独处理，避免返回键先关掉底下的新建对话面板。
            "var nf=document.getElementById('phoneFolderNewSheet');" +
            "if(nf&&nf.parentNode){nf.parentNode.removeChild(nf);return 'handled';}" +
            "try{if(window.__phoneFolderBack&&window.__phoneFolderBack())return 'handled';}catch(e){}" +
            "var pf=document.getElementById('phoneFolderPicker');" +
            "if(pf&&!pf.hidden){pf.hidden=true;pf.style.display='none';" +
            "var pt=document.getElementById('phoneFolderToast');if(pt)pt.hidden=true;return 'handled';}" +
            "try{if(window.__workbenchBack){var r=window.__workbenchBack();if(r)return r;}}catch(e){}" +
            "var ids=['imgViewer','confirmStop','confirmDelete','attachSheet','refSheet','chatSettings','sheet','downloadsSheet','pcFileSheet','optionSheet','quoteTargetSheet','diffSheet'];" +
            "for(var i=0;i<ids.length;i++){var e=document.getElementById(ids[i]);if(e&&!e.hidden){e.hidden=true;" +
            "if(ids[i]==='imgViewer'){var im=document.getElementById('imgViewerImg');if(im)im.src='';}" +
            "return 'handled';}}" +
            "var c=document.getElementById('chatScreen');var b=document.getElementById('backBtn');" +
            "if(c&&!c.hidden&&b){b.click();return 'handled';}" +
            "return '';})()",
            value -> {
                if (value != null && !value.equals("null") && !value.equals("\"\"")) return;
                // 不再沿 WebView 历史回退到上一个模式（电脑端/手机端会互相串）。
                // 页面内的弹窗/对话返回已由上面的 JS 处理；这里统一回主页。
                showHome();
            });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (tableFullscreen) {
            restoreTableWindow();
            if (webView != null) webView.evaluateJavascript(CLOSE_TABLE_JS, null);
        }
        if (intent != null && intent.getBooleanExtra(EXTRA_SHOW_LOG, false)) {
            showLogDialog();
            return;
        }
        if (intent != null) {
            String conv = intent.getStringExtra(EXTRA_CONV_ID);
            if (conv != null && !conv.isEmpty()) {
                if ("phone".equals(mode) && webView != null && webView.getVisibility() == View.VISIBLE) {
                    webView.evaluateJavascript(
                        "location.hash='#c=" + Uri.encode(conv) + "';", null);
                } else {
                    pendingPhoneConvId = conv;
                    openPhoneMode();
                }
                return;
            }
        }
        if (intent != null && intent.getBooleanExtra(EXTRA_INTERJECT, false)) {
            if ("phone".equals(mode) && webView != null && webView.getVisibility() == View.VISIBLE) {
                webView.evaluateJavascript(
                    "(function(){var i=document.getElementById('input');if(i){i.focus();}})()", null);
            } else {
                openPhoneMode();
            }
            return;
        }
        // 从桌面图标再次进入时回到主页；从普通通知进入则保留当前页面
        if (intent != null && Intent.ACTION_MAIN.equals(intent.getAction())) showHome();
    }

    @Override
    protected void onStart() {
        super.onStart();
        PhoneControlServer.setAppForeground(true);
    }

    @Override
    protected void onStop() {
        PhoneControlServer.setAppForeground(false);
        super.onStop();
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        if ("pc".equals(mode) && pcNetworkDirty && !pcReconnecting) {
            // 先复用健康的 tsproxy；openPcMode 探活失败会重启，不牺牲稳定性。
            recreateForPcReconnect(false);
            return;
        }
        // 从公共 Wi-Fi 认证页回到 App：网络已认证但上次连接失败，自动重试一次。
        if ("pc".equals(mode) && !pcProbing && !pcReconnecting
                && errorView != null && errorView.getVisibility() == View.VISIBLE
                && isNetworkValidated()) {
            LocalEngine.log(this, "网络已认证，自动重试电脑端");
            openPcMode();
        }
        EngineService.notifyTaskStatusChanged(this);
        maybeAutoEnableAccessibility();
        refreshHomeStatus();
        if ("home".equals(mode)) {
            handler.removeCallbacks(homeStatusPoll);
            handler.postDelayed(homeStatusPoll, 3000);
        }
        refreshSettingsDialogStatus();
        checkForUpdates(false);
    }

    @Override
    protected void onPause() {
        resumed = false;
        // 回后台后主页状态轮询没有必要继续跑；onResume 会重新排。
        handler.removeCallbacks(homeStatusPoll);
        super.onPause();
    }

    /**
     * 已经用 ADB 授权 WRITE_SECURE_SETTINGS 时，系统把无障碍关掉后，
     * 每次回到 App 自动重新打开，不用再去系统设置点一遍。
     */
    private void maybeAutoEnableAccessibility() {
        if (!PhoneControlServer.isEnabled(this)
                || PhoneControlServer.isAccessibilityConnected()
                || !PhoneControlServer.canAutoEnableAccessibility(this)) {
            return;
        }
        if (PhoneControlServer.ensureAccessibilityEnabled(this)) {
            handler.postDelayed(() -> {
                refreshHomeStatus();
                if (PhoneControlServer.isRunning()) {
                    Toast.makeText(this, "已自动恢复无障碍授权", Toast.LENGTH_SHORT).show();
                }
            }, 1800);
        }
    }

    private void cleanupCapture() {
        if (captureFile != null) {
            try { captureFile.delete(); } catch (Exception ignored) { /* ignore */ }
        }
        captureUri = null;
        captureFile = null;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_CAPTURE) {
            Uri shot = null;
            if (resultCode == RESULT_OK && captureUri != null
                    && captureFile != null && captureFile.length() > 0) {
                shot = captureUri;
                captureUri = null;
                captureFile = null;
            } else {
                cleanupCapture();
            }
            if (fileCallback != null) {
                fileCallback.onReceiveValue(shot == null ? null : new Uri[]{shot});
                fileCallback = null;
            }
            return;
        }
        if (requestCode == REQ_FILE) {
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) {
                        results[i] = data.getClipData().getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            if (fileCallback != null) {
                fileCallback.onReceiveValue(results);
                fileCallback = null;
            }
            return;
        }
        if (requestCode == REQ_STORAGE) {
            refreshHomeStatus();
            Toast.makeText(this, "存储权限修改后，重新进入手机端生效", Toast.LENGTH_LONG).show();
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIFY) {
            // 通知权限被拒不影响前台服务，只是看不到常驻通知
        }
    }

    @Override
    protected void onDestroy() {
        restoreTableWindow();
        downloadOrigin = null;
        if (pageBridge != null) pageBridge.reset();
        if (activeApkDownload != null) activeApkDownload.cancel();
        cancelLoadTimeout();
        pcProbeGeneration++;
        pcProbing = false;
        resumed = false;
        if (networkCallback != null) {
            try {
                ConnectivityManager cm =
                    (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
                if (cm != null) cm.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
            networkCallback = null;
        }
        handler.removeCallbacksAndMessages(null);
        if (installDialog != null && installDialog.isShowing()) installDialog.dismiss();
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    // ---------------------------------------------------------------- 工具

    private TextView text(String s, float size, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(size);
        t.setTextColor(color);
        return t;
    }

    private TextView label(String s) {
        TextView t = text(s, 12, MUTED);
        t.setPadding(0, dp(10), 0, 0);
        return t;
    }

    /** 可点击的链接行：前缀用次要色，网址用蓝色下划线，点击交给系统浏览器。 */
    private TextView linkLine(String prefix, String url, int topDp) {
        SpannableString s = new SpannableString(prefix + url);
        s.setSpan(new ForegroundColorSpan(BLUE), prefix.length(), s.length(),
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        s.setSpan(new UnderlineSpan(), prefix.length(), s.length(),
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        TextView t = text("", 11, MUTED);
        t.setText(s);
        t.setPadding(0, dp(topDp), 0, 0);
        t.setOnClickListener(v -> {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
            } catch (Exception ignored) {
            }
        });
        return t;
    }

    private void stylePlainButton(Button b) {
        b.setTextColor(FG);
        b.setBackgroundTintList(ColorStateList.valueOf(SUBTLE_BG));
    }

    private EditText edit(String hint, String value, boolean password) {
        EditText e = new EditText(this);
        e.setHint(hint);
        e.setTextColor(FG);
        e.setHintTextColor(FAINT);
        e.setSingleLine(true);
        e.setText(value == null ? "" : value);
        e.setInputType(InputType.TYPE_CLASS_TEXT
            | (password ? InputType.TYPE_TEXT_VARIATION_PASSWORD : 0));
        return e;
    }

    private LinearLayout.LayoutParams marginTop(int px) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        p.topMargin = px;
        return p;
    }

    private GradientDrawable rounded(int fill, int stroke, float radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(dp((int) radiusDp));
        d.setStroke(dp(1), stroke);
        return d;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private void installCrashHandler() {
        final Thread.UncaughtExceptionHandler def = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, ex) -> {
            saveCrash(ex);
            if (def != null) def.uncaughtException(thread, ex);
        });
    }

    private void saveCrash(Throwable t) {
        try {
            StringWriter sw = new StringWriter();
            t.printStackTrace(new PrintWriter(sw));
            Log.e("ClaudeWorkbench", sw.toString());
            File dir = getExternalFilesDir(null);
            if (dir != null) {
                dir.mkdirs();
                FileWriter w = new FileWriter(new File(dir, "crash.txt"), false);
                w.write(sw.toString());
                w.close();
            }
        } catch (Throwable ignored) {
        }
    }

    private void showCrash(Throwable t) {
        saveCrash(t);
        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));

        ScrollView sc = new ScrollView(this);
        sc.setBackgroundColor(BG);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(40), dp(70), dp(40), dp(70));

        TextView title = text("Claude 工作台启动失败", 20, RED);
        box.addView(title);

        TextView tv = text(sw.toString(), 11, FG);
        tv.setTypeface(Typeface.MONOSPACE);
        tv.setTextIsSelectable(true);
        LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tp.topMargin = dp(20);
        box.addView(tv, tp);

        Button close = new Button(this);
        close.setText("关闭");
        stylePlainButton(close);
        close.setOnClickListener(v -> finish());
        box.addView(close, marginTop(dp(24)));

        sc.addView(box);
        setContentView(sc);
    }
}
