package com.missyao.claudeworkbench;

/** 每次 loadUrl 单独创建，异步检查结果只对发起它的那次导航有效。 */
final class WebPageLoad {
    static final int TIMEOUT_MS = 22000;
    static final int GRACE_MS = 18000;
    static final int CHECK_MS = 1500;

    // 0 无工作台，1 只有 HTML，2 脚本已启动、可操作的登录/重试页或已渲染的旧版页面。
    // 首次列表请求由网页自行处理。不要等待它返回，空账号也能正常进入。
    static final String STATE_JS =
        "(function(){var d=document;"
        + "if(d.querySelector('input[name=token],#pageLoadError:not([hidden])'))return 2;"
        + "if(!d.querySelector('#listScreen,#chatScreen,#app'))return 0;"
        + "if(window.__m||d.querySelector('#pcModeBadge,#convList > :not([hidden])'))return 2;"
        + "return !d.getElementById('convList')&&d.readyState!=='loading'?2:1;})()";

    enum Action { WAIT, READY, EXTEND, FAIL }

    final boolean pc;
    boolean committed;
    boolean scriptRequested;
    private boolean extended;

    WebPageLoad(boolean pc) {
        this.pc = pc;
    }

    // 慢机可能先开始读取工作台脚本，首帧提交回调才到。共用原有的一次宽限，不延长空白连接。
    boolean allowScriptGrace() {
        if (!pc || extended || !scriptRequested) return false;
        extended = true;
        return true;
    }

    Action check(String state, boolean atDeadline) {
        if ("2".equals(state) || (!pc && "1".equals(state))) return Action.READY;
        if (!atDeadline) return Action.WAIT;
        if (pc && !extended && "1".equals(state)) {
            extended = true;
            return Action.EXTEND;
        }
        return Action.FAIL;
    }

    // 切换对话只会改变 fragment，不算重新导航。
    static boolean samePage(String callback, String current) {
        if (callback == null || current == null || callback.equals("about:blank")) return false;
        int a = callback.indexOf('#'), b = current.indexOf('#');
        int len = a < 0 ? callback.length() : a;
        return len == (b < 0 ? current.length() : b) && callback.regionMatches(0, current, 0, len);
    }
}
