package com.missyao.claudeworkbench;

enum ApkUpdateChoice {
    CURRENT, SLIM, FULL, USE_BUNDLED_ENVIRONMENT, WAIT_FOR_FULL;

    static ApkUpdateChoice choose(int current, int latest, int full, boolean installed,
                                  boolean bundled, boolean slimAvailable) {
        if (installed && slimAvailable) return latest > current ? SLIM : CURRENT;
        // 相同的包名/版本可以用完整包覆盖精简包；保留已安装的用户数据。
        if (!installed && !bundled && current == full && current <= latest) return FULL;
        if (latest <= current) return CURRENT;
        if (full > current) return FULL;
        if (!installed && bundled) return USE_BUNDLED_ENVIRONMENT;
        return WAIT_FOR_FULL;
    }
}
