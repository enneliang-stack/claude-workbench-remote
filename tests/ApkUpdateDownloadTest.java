package com.missyao.claudeworkbench;

import com.sun.net.httpserver.HttpServer;
import java.io.File;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import static com.missyao.claudeworkbench.ApkUpdateChoice.*;

public final class ApkUpdateDownloadTest {
    private static void check(boolean ok) { if (!ok) throw new AssertionError(); }

    interface IoAction { void run() throws Exception; }
    private static void mustFail(IoAction action) throws Exception {
        try { action.run(); } catch (IOException expected) { return; }
        throw new AssertionError("expected a refused or interrupted operation");
    }

    public static void main(String[] args) throws Exception {
        check(choose(236, 244, 237, false, false, true) == FULL);
        check(choose(237, 244, 237, true, false, true) == SLIM);
        check(choose(237, 244, 237, false, false, true) == FULL);
        check(choose(237, 244, 237, false, true, true) == USE_BUNDLED_ENVIRONMENT);
        check(choose(240, 244, 237, false, false, true) == WAIT_FOR_FULL);
        check(choose(244, 244, 237, false, false, true) == CURRENT);
        check(choose(244, 244, 244, false, false, true) == FULL);
        check(choose(244, 244, 244, false, true, true) == CURRENT);
        check(choose(245, 244, 237, true, false, true) == CURRENT);

        Path temp = Files.createTempDirectory("workbench-apk-test");
        File target = temp.resolve("package.apk").toFile();
        byte[] previous = {7};
        byte[] content = {1, 2, 3};
        Files.write(target.toPath(), previous);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/bytes", ex -> {
            ex.sendResponseHeaders(200, content.length);
            ex.getResponseBody().write(content);
            ex.close();
        });
        server.createContext("/next", ex -> {
            ex.getResponseHeaders().set("Location", "/bytes");
            ex.sendResponseHeaders(302, -1);
            ex.close();
        });
        server.createContext("/other", ex -> {
            ex.getResponseHeaders().set("Location", "http://127.0.0.1:1/bytes");
            ex.sendResponseHeaders(302, -1);
            ex.close();
        });
        server.start();
        String base = "http://127.0.0.1:" + server.getAddress().getPort();
        try {
            URL origin = WorkbenchDownloadConnection.origin(base + "/m/index.html?token=test");
            check(origin.getQuery() == null);
            HttpURLConnection conn = WorkbenchDownloadConnection.open(origin, base + "/next");
            try { check(conn.getResponseCode() == 200); } finally { conn.disconnect(); }
            try {
                WorkbenchDownloadConnection.open(origin, base + "/other");
                throw new AssertionError("cross-origin redirect accepted");
            } catch (IOException expected) {
                check("不允许的下载地址".equals(expected.getMessage()));
            }
            mustFail(() -> WorkbenchDownloadConnection.open(null, base + "/bytes"));

            String url = base + "/bytes";
            String sha = "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81";
            ApkUpdateDownload first = new ApkUpdateDownload();
            mustFail(() -> first.fetch(url, temp.toFile(), "incorrect", pct -> {}));
            ApkUpdateDownload stopped = new ApkUpdateDownload();
            mustFail(() -> stopped.fetch(url, temp.toFile(), sha, pct -> stopped.cancel()));
            check(temp.toFile().list().length == 1);

            File ready = first.fetch(url, temp.toFile(), sha, pct -> {});
            ApkUpdateDownload retry = new ApkUpdateDownload();
            File next = retry.fetch(url, temp.toFile(), sha, pct -> {});
            check(!ready.equals(next));
            first.cancel();
            mustFail(() -> first.publish(ready, target));
            Files.delete(ready.toPath());
            check(Arrays.equals(Files.readAllBytes(target.toPath()), previous));
            retry.publish(next, target);
            check(Arrays.equals(Files.readAllBytes(target.toPath()), content));
            check(temp.toFile().list().length == 1);
        } finally {
            server.stop(0);
            File[] files = temp.toFile().listFiles();
            if (files != null) for (File f : files) Files.deleteIfExists(f.toPath());
            Files.delete(temp);
        }
    }
}
