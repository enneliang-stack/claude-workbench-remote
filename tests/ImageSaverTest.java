package com.missyao.claudeworkbench;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Base64;
import java.util.Date;
import java.util.concurrent.atomic.AtomicInteger;

/** 图片保存的纯逻辑：格式识别、data URL 解码、同源/外部地址读取。 */
public final class ImageSaverTest {
    private static final byte[] PNG = new byte[]{
        (byte) 0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0
    };

    private interface Action {
        void run() throws Exception;
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static void mustFail(Action action, String expected) {
        try {
            action.run();
        } catch (Exception e) {
            String msg = e.getMessage() == null ? "" : e.getMessage();
            check(msg.contains(expected), "expected '" + expected + "' but got '" + msg + "'");
            return;
        }
        throw new AssertionError("expected failure: " + expected);
    }

    public static void main(String[] args) throws Exception {
        // 文件头识别
        check("image/png".equals(ImageSaver.sniffImageType(PNG)), "png");
        check("image/jpeg".equals(ImageSaver.sniffImageType(new byte[]{(byte) 0xFF, (byte) 0xD8, (byte) 0xFF, 0})), "jpeg");
        check("image/gif".equals(ImageSaver.sniffImageType("GIF89a".getBytes(StandardCharsets.US_ASCII))), "gif");
        check("image/webp".equals(ImageSaver.sniffImageType("RIFF1234WEBP".getBytes(StandardCharsets.US_ASCII))), "webp");
        check("image/bmp".equals(ImageSaver.sniffImageType(new byte[]{'B', 'M', 0})), "bmp");
        check("image/svg+xml".equals(ImageSaver.sniffImageType(
            "\uFEFF<?xml version=\"1.0\"?><!-- x --><!DOCTYPE svg><svg xmlns=\"http://www.w3.org/2000/svg\"/>"
                .getBytes(StandardCharsets.UTF_8))), "svg");
        check(ImageSaver.sniffImageType("<html><body>404</body></html>".getBytes(StandardCharsets.UTF_8)) == null, "html");
        check(ImageSaver.sniffImageType(new byte[0]) == null, "empty");

        // data URL 解码与校验
        String dataUrl = "data:image/png;base64," + Base64.getEncoder().encodeToString(PNG);
        check(java.util.Arrays.equals(ImageSaver.decodeDataUrl(dataUrl), PNG), "decode png");
        mustFail(() -> ImageSaver.decodeDataUrl("data:text/html;base64,PGh0bWw+"), "不支持的图片数据");
        mustFail(() -> ImageSaver.decodeDataUrl("data:image/png,raw"), "不支持的图片数据");
        mustFail(() -> ImageSaver.decodeDataUrl("data:image/png;base64,***"), "图片数据无效");

        // 文件名与扩展名
        check("图片_20261219_153000.png".equals(
            ImageSaver.fileName("image/png", new SimpleDateFormat("yyyyMMdd_HHmmss").parse("20261219_153000"))), "name");
        check(ImageSaver.fileName("application/octet-stream", new Date()) == null, "unknown mime");
        mustFail(() -> ImageSaver.load(null, "file:///sdcard/a.png"), "不支持的图片地址");
        mustFail(() -> ImageSaver.load(null, "http://user:pass@example.com/a.png"), "不支持的图片地址");

        // 同源与外部图片读取
        AtomicInteger hits = new AtomicInteger();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/api/img", ex -> reply(ex, 200, PNG));
        server.createContext("/api/missing", ex -> reply(ex, 404, new byte[0]));
        server.createContext("/api/redirect", ex -> redirect(ex, "/api/img"));
        server.createContext("/api/escape", ex -> redirect(ex, "http://127.0.0.1:1/"));
        server.createContext("/ext/img", ex -> reply(ex, 200, PNG));
        server.createContext("/ext/redirect", ex -> redirect(ex, "/ext/img"));
        server.createContext("/ext/loop", ex -> {
            hits.incrementAndGet();
            redirect(ex, "/ext/loop");
        });
        server.start();
        try {
            int port = server.getAddress().getPort();
            String base = "http://127.0.0.1:" + port;
            URL origin = new URL(base + "/m/index.html");
            check(java.util.Arrays.equals(ImageSaver.load(origin, base + "/api/img"), PNG), "same-origin image");
            check(java.util.Arrays.equals(ImageSaver.load(origin, base + "/api/redirect"), PNG), "same-origin redirect");
            check(java.util.Arrays.equals(ImageSaver.load(null, base + "/ext/img"), PNG), "external image");
            check(java.util.Arrays.equals(ImageSaver.load(null, base + "/ext/redirect"), PNG), "external redirect");
            mustFail(() -> ImageSaver.load(origin, base + "/api/missing"), "HTTP 404");
            mustFail(() -> ImageSaver.load(origin, base + "/api/escape"), "不允许的下载地址");
            mustFail(() -> ImageSaver.load(null, base + "/ext/loop"), "重定向次数过多");
            check(hits.get() <= 6, "loop stopped");
        } finally {
            server.stop(0);
        }
        System.out.println("PASS image saver sniff/decode/origin");
    }

    private static void redirect(HttpExchange ex, String location) throws IOException {
        ex.getResponseHeaders().set("Location", location);
        ex.sendResponseHeaders(302, -1);
        ex.close();
    }

    private static void reply(HttpExchange ex, int code, byte[] body) throws IOException {
        ex.sendResponseHeaders(code, code == 200 ? body.length : -1);
        if (code == 200) {
            try (OutputStream out = ex.getResponseBody()) {
                out.write(body);
            }
        }
        ex.close();
    }
}
