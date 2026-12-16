package com.missyao.claudeworkbench;

import java.util.Arrays;

public final class UpdateMirrorsTest {
    private static void check(boolean ok) { if (!ok) throw new AssertionError(); }

    public static void main(String[] args) {
        String raw = "https://raw.githubusercontent.com/enneliang-stack/claude-workbench-remote/main/apk/update.json";
        String api = "https://api.github.com/repos/enneliang-stack/claude-workbench-remote/contents/apk/update.json?ref=main";
        String cdn = "https://cdn.jsdelivr.net/gh/enneliang-stack/claude-workbench-remote@main/apk/update.json";
        String[] manifest = UpdateMirrors.forManifest(raw, api);
        check(manifest[0].equals("https://gh-proxy.com/" + raw));
        check(manifest[1].equals("https://gh-proxy.org/" + raw));
        check(Arrays.asList(manifest).contains(api));
        check(Arrays.asList(manifest).contains(cdn));
        check(manifest[manifest.length - 1].equals(raw));
        check(manifest.length == 7);

        String release = "https://github.com/enneliang-stack/claude-workbench-remote/releases/download/v2.4.240/ClaudeWorkbench-slim.apk";
        String[] download = UpdateMirrors.forDownload(release);
        check(download[0].equals("https://gh-proxy.com/" + release));
        check(download[1].equals("https://gh-proxy.org/" + release));
        check(download[download.length - 1].equals(release));
        check(download.length == 4);

        String custom = "https://example.com/update.json";
        check(Arrays.equals(UpdateMirrors.forManifest(custom, api), new String[]{custom}));
        check(Arrays.equals(UpdateMirrors.forDownload(custom), new String[]{custom}));
        System.out.println("UpdateMirrorsTest ok");
    }
}
