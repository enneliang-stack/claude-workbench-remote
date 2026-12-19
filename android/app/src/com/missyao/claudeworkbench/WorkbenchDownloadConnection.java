package com.missyao.claudeworkbench;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;

final class WorkbenchDownloadConnection {
    private WorkbenchDownloadConnection() {}

    static URL origin(String page) throws IOException {
        URL url = new URL(page);
        if (!("http".equalsIgnoreCase(url.getProtocol()) || "https".equalsIgnoreCase(url.getProtocol()))
                || url.getHost().isEmpty() || url.getUserInfo() != null) {
            throw new IOException("工作台地址无效");
        }
        // 仅保留当前页面的来源，不保存页面路径或令牌。
        return new URL(url.getProtocol(), url.getHost(), url.getPort(), "");
    }

    /** 地址是否与页面来源同源（不含用户信息）。 */
    static boolean sameOrigin(URL origin, URL next) {
        return origin != null && next != null && next.getUserInfo() == null
            && origin.getProtocol().equalsIgnoreCase(next.getProtocol())
            && origin.getHost().equalsIgnoreCase(next.getHost())
            && effectivePort(origin) == effectivePort(next);
    }

    static HttpURLConnection open(URL origin, String address) throws IOException {
        URL next = new URL(address);
        for (int hops = 0; hops <= 5; hops++) {
            if (!sameOrigin(origin, next)) throw new IOException("不允许的下载地址");
            HttpURLConnection conn = (HttpURLConnection) next.openConnection();
            try {
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                conn.setInstanceFollowRedirects(false);
                int code = conn.getResponseCode();
                if (code != 301 && code != 302 && code != 303 && code != 307 && code != 308) return conn;
                String location = conn.getHeaderField("Location");
                if (location == null || location.isEmpty()) throw new IOException("下载重定向缺少地址");
                next = new URL(next, location);
            } catch (IOException | RuntimeException e) {
                conn.disconnect();
                throw e;
            }
            conn.disconnect();
        }
        throw new IOException("下载重定向次数过多");
    }

    private static int effectivePort(URL url) {
        return url.getPort() < 0 ? url.getDefaultPort() : url.getPort();
    }
}
