package com.missyao.claudeworkbench;

import android.webkit.JavascriptInterface;
import java.lang.reflect.Method;
import java.util.HashSet;
import java.util.Set;

/** The delegate stays private. Each public bridge action must default to a no-op without main-page authorization. */
public final class PageBridgeTest {
    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    public static void main(String[] args) throws Exception {
        for (Method method : DownloadsBridge.class.getDeclaredMethods())
            check(!method.isAnnotationPresent(JavascriptInterface.class), method.getName());
        PageBridge bridge = new PageBridge(null);
        String first = bridge.install("http://localhost:4711/m/index.html");
        check(first.equals(bridge.install("http://localhost:4711/m/index.html")), "identity changed within a page");
        bridge.reset();
        check(!first.equals(bridge.install("http://localhost:4711/m/index.html")), "new page reused identity");
        Set<String> names = new HashSet<>();
        for (Method method : PageBridge.class.getDeclaredMethods()) {
            if (!method.isAnnotationPresent(JavascriptInterface.class) || method.getName().equals("attach")) continue;
            names.add(method.getName());
            Class<?>[] types = method.getParameterTypes();
            check(types.length > 0 && types[0] == String.class, "missing page key");
            Object[] values = new Object[types.length];
            for (int i = 0; i < types.length; i++) values[i] = types[i] == boolean.class ? Boolean.FALSE : "";
            Object value = method.invoke(bridge, values);
            check(value == null || Boolean.FALSE.equals(value), method.getName());
        }
        check(names.contains("loadDraft") && names.contains("download") && names.contains("rememberPcUrls"), "missing methods");
        System.out.println("PASS page identity rotation and " + names.size() + " guarded actions");
    }
}
