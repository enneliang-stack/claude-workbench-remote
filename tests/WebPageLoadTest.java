package com.missyao.claudeworkbench;

import static com.missyao.claudeworkbench.WebPageLoad.Action.*;

public final class WebPageLoadTest {
    private static void check(boolean result, String scenario) {
        if (!result) throw new AssertionError(scenario);
    }

    public static void main(String[] args) {
        WebPageLoad initial = new WebPageLoad(true);
        check(initial.check("2", false) == READY, "normal load");
        check(initial.check("2", true) == READY, "usable while load event still pending");
        check(initial.check("0", false) == WAIT, "unrecognized document");
        check(initial.check("0", true) == FAIL, "blank page must not extend");
        check(initial.check(null, true) == FAIL, "unavailable renderer");
        check(initial.check("1", false) == WAIT, "dynamic import pending after onPageFinished");
        check(initial.check("1", true) == EXTEND, "slow script gets one grace period");
        check(initial.check("1", false) == WAIT, "duplicate finish cannot grant more time");
        check(initial.check("1", true) == FAIL, "persistent shell must end with a retry");

        WebPageLoad slow = new WebPageLoad(true);
        check(!slow.allowScriptGrace(), "no extension before receiving workbench resources");
        slow.scriptRequested = true;
        check(slow.allowScriptGrace(), "committing slow script");
        check(!slow.allowScriptGrace() && slow.check("1", true) == FAIL, "must share a single grace period");
        check(slow.check("2", true) == READY, "page ready during grace");
        WebPageLoad retry = new WebPageLoad(true);
        check(retry.check("1", true) == EXTEND, "a retry starts with a new deadline");
        check(retry.check("2", false) == READY, "a page can finish during grace");
        check(new WebPageLoad(false).check("1", false) == READY, "local phone accepts its original DOM");

        String url = "http://127.0.0.1:4720/m/index.html?app=1";
        check(WebPageLoad.samePage(url, url + "#c=next"), "chat fragment");
        check(!WebPageLoad.samePage(url, url.replace("4720", "4712")), "switch to local phone");
        check(!WebPageLoad.samePage(url, url + "&other=1"), "different navigation");
        check(!WebPageLoad.samePage("about:blank", "about:blank"), "intermediate blank page");
        check(!WebPageLoad.samePage(url, null), "before navigation");
        System.out.println("Passed initial page, slow scripts, retry, navigation and phone-mode checks.");
    }
}
