package com.missyao.claudeworkbench;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Base64;
import java.util.Date;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 保存图片查看器里的图片到手机相册（Pictures/Claude工作台）：
 * - data URL：解码 base64；
 * - 同源接口地址（/api/tool-image、/api/local-image 等）：沿用下载的同源校验；
 * - 外部 http(s) 图片（Markdown 外链）：只用于读取图片字节，限制重定向次数和大小，
 *   响应内容不会返回给页面。
 */
final class ImageSaver {
    static final int MAX_IMAGE_BYTES = 25 * 1024 * 1024;
    static final String ALBUM = "Claude工作台";
    private static final String PICTURES_RELATIVE = Environment.DIRECTORY_PICTURES + "/" + ALBUM;
    private static final Pattern SVG_LEADING = Pattern.compile(
        "^\\s*(?:<\\?[\\s\\S]*?\\?>|<!--[\\s\\S]*?-->|<!DOCTYPE[^>]*>)");
    private static final Pattern SVG_ROOT = Pattern.compile("^\\s*<svg[\\s>]", Pattern.CASE_INSENSITIVE);

    private ImageSaver() {
    }

    /** 读取图片字节：data URL、同源接口或外部 http(s) 图片。 */
    static byte[] load(URL pageOrigin, String source) throws IOException {
        if (source == null || source.isEmpty()) throw new IOException("图片地址无效");
        if (source.regionMatches(true, 0, "data:", 0, 5)) return decodeDataUrl(source);
        URL target;
        try {
            target = new URL(source);
        } catch (Exception e) {
            throw new IOException("图片地址无效");
        }
        if (!isHttp(target) || target.getUserInfo() != null) throw new IOException("不支持的图片地址");
        HttpURLConnection conn = WorkbenchDownloadConnection.sameOrigin(pageOrigin, target)
            ? WorkbenchDownloadConnection.open(pageOrigin, source)
            : openExternal(target);
        try {
            int code = conn.getResponseCode();
            if (code != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + code);
            return readLimited(conn);
        } finally {
            conn.disconnect();
        }
    }

    private static boolean isHttp(URL url) {
        String protocol = url.getProtocol();
        return "http".equalsIgnoreCase(protocol) || "https".equalsIgnoreCase(protocol);
    }

    private static HttpURLConnection openExternal(URL start) throws IOException {
        URL next = start;
        for (int hops = 0; hops <= 5; hops++) {
            if (!isHttp(next) || next.getUserInfo() != null) throw new IOException("不支持的图片地址");
            HttpURLConnection conn = (HttpURLConnection) next.openConnection();
            try {
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(20000);
                conn.setInstanceFollowRedirects(false);
                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String location = conn.getHeaderField("Location");
                    if (location == null || location.isEmpty()) throw new IOException("图片重定向缺少地址");
                    next = new URL(next, location);
                } else if (code == HttpURLConnection.HTTP_OK) {
                    return conn;
                } else {
                    throw new IOException("HTTP " + code);
                }
            } catch (IOException | RuntimeException e) {
                conn.disconnect();
                throw e;
            }
            conn.disconnect();
        }
        throw new IOException("图片重定向次数过多");
    }

    private static byte[] readLimited(HttpURLConnection conn) throws IOException {
        long expected = conn.getContentLengthLong();
        if (expected > MAX_IMAGE_BYTES) throw new IOException("图片超过 25MB");
        ByteArrayOutputStream out = new ByteArrayOutputStream(expected > 0 ? (int) expected : 65536);
        try (InputStream in = conn.getInputStream()) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) {
                if (out.size() + n > MAX_IMAGE_BYTES) throw new IOException("图片超过 25MB");
                out.write(buf, 0, n);
            }
        }
        return out.toByteArray();
    }

    static byte[] decodeDataUrl(String source) throws IOException {
        int comma = source.indexOf(',');
        if (comma < 0) throw new IOException("图片数据无效");
        String header = source.substring(0, comma).toLowerCase(Locale.ROOT);
        if (!header.startsWith("data:image/") || !header.contains(";base64")) {
            throw new IOException("不支持的图片数据");
        }
        String payload = source.substring(comma + 1);
        if (payload.length() > (long) MAX_IMAGE_BYTES * 4 / 3 + 64) throw new IOException("图片超过 25MB");
        byte[] data;
        try {
            // 标准 base64；只有带换行的历史数据才去掉换行，避免额外复制大字符串
            String clean = payload.indexOf('\n') < 0 && payload.indexOf('\r') < 0
                ? payload : payload.replace("\r", "").replace("\n", "");
            data = Base64.getDecoder().decode(clean);
        } catch (IllegalArgumentException e) {
            throw new IOException("图片数据无效");
        }
        if (data.length > MAX_IMAGE_BYTES) throw new IOException("图片超过 25MB");
        return data;
    }

    /** 按文件头识别图片格式，不信任扩展名或响应类型。 */
    static String sniffImageType(byte[] b) {
        if (b == null || b.length < 2) return null;
        if (b.length >= 8 && (b[0] & 0xFF) == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47) {
            return "image/png";
        }
        if (b.length >= 3 && (b[0] & 0xFF) == 0xFF && (b[1] & 0xFF) == 0xD8 && (b[2] & 0xFF) == 0xFF) {
            return "image/jpeg";
        }
        if (b.length >= 6 && b[0] == 'G' && b[1] == 'I' && b[2] == 'F') return "image/gif";
        if (b.length >= 12 && b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F'
            && b[8] == 'W' && b[9] == 'E' && b[10] == 'B' && b[11] == 'P') return "image/webp";
        if (b[0] == 'B' && b[1] == 'M') return "image/bmp";
        if (isSvg(b)) return "image/svg+xml";
        return null;
    }

    private static boolean isSvg(byte[] b) {
        int len = Math.min(b.length, 65536);
        String text = new String(b, 0, len, StandardCharsets.UTF_8);
        if (text.startsWith("\uFEFF")) text = text.substring(1);
        String rest = text;
        for (;;) {
            Matcher m = SVG_LEADING.matcher(rest);
            if (!m.find()) break;
            rest = rest.substring(m.end());
        }
        return SVG_ROOT.matcher(rest).find();
    }

    static String extensionFor(String mime) {
        if ("image/png".equals(mime)) return "png";
        if ("image/jpeg".equals(mime)) return "jpg";
        if ("image/gif".equals(mime)) return "gif";
        if ("image/webp".equals(mime)) return "webp";
        if ("image/bmp".equals(mime)) return "bmp";
        if ("image/svg+xml".equals(mime)) return "svg";
        return null;
    }

    static String fileName(String mime, Date when) {
        String ext = extensionFor(mime);
        if (ext == null) return null;
        return "图片_" + new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(when) + "." + ext;
    }

    /** 写入手机相册：Android 10+ 走 MediaStore，不需要存储权限。返回是否写入了相册。 */
    static boolean save(Context context, byte[] data, String mime, Date when) throws IOException {
        String name = fileName(mime, when);
        if (name == null) throw new IOException("不支持的图片格式");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            saveToMediaStore(context, data, mime, name);
            return true;
        }
        if (LocalConfig.hasAllFilesAccess(context)) {
            File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES), ALBUM);
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("无法创建相册目录");
            File file = uniqueFile(dir, name);
            writeFile(file, data);
            MediaScannerConnection.scanFile(context, new String[]{file.getAbsolutePath()},
                new String[]{mime}, null);
            return true;
        }
        File base = context.getExternalFilesDir(Environment.DIRECTORY_PICTURES);
        if (base == null) base = new File(context.getFilesDir(), "pictures");
        File dir = new File(base, ALBUM);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("无法创建图片目录");
        writeFile(uniqueFile(dir, name), data);
        return false;
    }

    private static void saveToMediaStore(Context context, byte[] data, String mime, String name) throws IOException {
        ContentResolver resolver = context.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, PICTURES_RELATIVE);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri uri = null;
        try {
            uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IOException("无法写入相册");
            try (OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IOException("无法写入相册");
                out.write(data);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
        } catch (IOException e) {
            deleteQuietly(resolver, uri);
            throw e;
        } catch (Exception e) {
            deleteQuietly(resolver, uri);
            throw new IOException("无法写入相册：" + (e.getMessage() == null ? "未知错误" : e.getMessage()));
        }
    }

    private static void deleteQuietly(ContentResolver resolver, Uri uri) {
        if (uri == null) return;
        try {
            resolver.delete(uri, null, null);
        } catch (Exception ignored) {
            // 清理半成品失败不影响错误提示
        }
    }

    private static void writeFile(File file, byte[] data) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(data);
        }
    }

    private static File uniqueFile(File dir, String name) {
        File f = new File(dir, name);
        if (!f.exists()) return f;
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int i = 2; ; i++) {
            File next = new File(dir, base + " (" + i + ")" + ext);
            if (!next.exists()) return next;
        }
    }
}
