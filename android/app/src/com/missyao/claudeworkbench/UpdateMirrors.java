package com.missyao.claudeworkbench;

import java.util.ArrayList;
import java.util.List;

/** App 更新清单和安装包的备用下载线路，按优先级排列。 */
final class UpdateMirrors {
    private static final String RAW_PREFIX = "https://raw.githubusercontent.com/";
    private static final String[] PROXIES = {
        "https://gh-proxy.com/",
        "https://gh-proxy.org/",
        "https://ghfast.top/"
    };
    private static final String[] CDNS = {
        "https://cdn.jsdelivr.net/gh/",
        "https://gcore.jsdelivr.net/gh/"
    };

    private UpdateMirrors() {}

    static boolean isGitHub(String url) {
        return url.startsWith("https://github.com/")
            || url.startsWith(RAW_PREFIX)
            || url.startsWith("https://objects.githubusercontent.com/");
    }

    /** 清单优先走代理和实时接口，CDN 作后排，直连放最后。 */
    static String[] forManifest(String url, String apiUrl) {
        if (!isGitHub(url)) return new String[]{url};
        List<String> urls = new ArrayList<>();
        addProxies(urls, url);
        add(urls, apiUrl);
        addCdns(urls, url);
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

    private static void addCdns(List<String> urls, String url) {
        if (!url.startsWith(RAW_PREFIX)) return;
        String[] parts = url.substring(RAW_PREFIX.length()).split("/", 4);
        if (parts.length != 4 || parts[0].isEmpty() || parts[1].isEmpty()
                || parts[2].isEmpty() || parts[3].isEmpty()) {
            return;
        }
        for (String base : CDNS) {
            add(urls, base + parts[0] + "/" + parts[1] + "@" + parts[2] + "/" + parts[3]);
        }
    }

    private static void add(List<String> urls, String url) {
        if (url != null && !url.isEmpty() && !urls.contains(url)) urls.add(url);
    }
}
