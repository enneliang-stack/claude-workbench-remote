package com.missyao.claudeworkbench;

import java.util.Arrays;

public final class UpdateMirrorsTest {
    private static void check(boolean ok) { if (!ok) throw new AssertionError(); }

    public static void main(String[] args) {
        String raw = "https://raw.githubusercontent.com/enneliang-stack/claude-workbench-remote/main/apk/update.json";
        String api = "https://api.github.com/repos/enneliang-stack/claude-workbench-remote/contents/apk/update.json?ref=main";
        String[] manifest = UpdateMirrors.forManifest(raw, api);
        check(manifest.length == 6);
        check(manifest[0].equals("https://gh-proxy.com/" + raw));
        check(manifest[1].equals("https://gh-proxy.org/" + raw));
        check(manifest[2].equals("https://ghproxy.monkeyray.net/" + raw));
        check(manifest[3].equals("https://gh-proxy.cc/" + raw));
        check(manifest[4].equals(api));
        check(manifest[5].equals(raw));
        for (String url : manifest) {
            check(!url.contains("ghfast.top"));
            check(!url.contains("jsdelivr.net"));
        }

        String release = "https://github.com/enneliang-stack/claude-workbench-remote/releases/download/v2.4.242/ClaudeWorkbench-slim.apk";
        String[] download = UpdateMirrors.forDownload(release);
        check(download.length == 5);
        check(download[0].equals("https://gh-proxy.com/" + release));
        check(download[1].equals("https://gh-proxy.org/" + release));
        check(download[2].equals("https://ghproxy.monkeyray.net/" + release));
        check(download[3].equals("https://gh-proxy.cc/" + release));
        check(download[4].equals(release));

        String objects = "https://objects.githubusercontent.com/github-production-release-asset-2e65be/1/2?X-Amz-Signature=test";
        String[] signed = UpdateMirrors.forDownload(objects);
        check(signed.length == 5);
        check(signed[signed.length - 1].equals(objects));

        String custom = "https://example.com/update.json";
        check(Arrays.equals(UpdateMirrors.forManifest(custom, api), new String[]{custom}));
        check(Arrays.equals(UpdateMirrors.forDownload(custom), new String[]{custom}));
        System.out.println("UpdateMirrorsTest ok");
    }
}
