package com.missyao.claudeworkbench;

import java.util.ArrayList;
import java.util.List;

/** App 更新清单和安装包的备用下载线路，按优先级排列。 */
final class UpdateMirrors {
    private static final String RAW_PREFIX = "https://raw.githubusercontent.com/";
    // 只保留实测可用的代理线路；失效的 ghfast.top 已移除，避免不可达时白等连接超时。
    // 清单不使用 jsDelivr 等 @main CDN：CDN 会缓存旧清单，把有新版本误判成已是最新。
    private static final String[] PROXIES = {
        "https://gh-proxy.com/",
        "https://gh-proxy.org/",
        "https://ghproxy.monkeyray.net/",
        "https://gh-proxy.cc/"
    };

    private UpdateMirrors() {}

    static boolean isGitHub(String url) {
        return url.startsWith("https://github.com/")
            || url.startsWith(RAW_PREFIX)
            || url.startsWith("https://objects.githubusercontent.com/");
    }

    /** 清单优先走代理和实时接口，直连放最后。 */
    static String[] forManifest(String url, String apiUrl) {
        if (!isGitHub(url)) return new String[]{url};
        List<String> urls = new ArrayList<>();
        addProxies(urls, url);
        add(urls, apiUrl);
        add(urls, url);
        return urls.toArray(new String[0]);
    }

    /** 安装包通常来自 GitHub Release：代理优先，直连放最后。 */
    static String[] forDownload(String url) {
        if (!isGitHub(url)) return new String[]{url};
        List<String> urls = new ArrayList<>();
        addProxies(urls, url);
        add(urls, url);
        return urls.toArray(new String[0]);
    }

    private static void addProxies(List<String> urls, String url) {
        for (String prefix : PROXIES) add(urls, prefix + url);
    }

    private static void add(List<String> urls, String url) {
        if (url != null && !url.isEmpty() && !urls.contains(url)) urls.add(url);
    }
}
