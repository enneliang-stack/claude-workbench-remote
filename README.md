<p align="center"><img src="docs/icon.png" width="96" alt="Claude 工作台"></p>

# Claude 工作台 · 手机 App（Android）

Windows 客户端「Claude 工作台」的配套 Android App，一台手机两种用法：

- **电脑端（远程）**：手机加载电脑上工作台的手机页，共用电脑里的项目、对话和工具链。
- **手机端（本机）**：在手机本地运行 Claude Code（proot + Alpine），不依赖电脑。

## ⬇️ 下载（Android 8.0+，arm64）

| 安装包 | 适用场景 | 大小 |
| --- | --- | --- |
| **[ClaudeWorkbench-full.apk](https://github.com/enneliang-stack/claude-workbench-remote/releases/download/v2.4.263/ClaudeWorkbench-full.apk)**（完整包，新用户推荐） | 首次使用「手机端」：内置 Claude Code 2.1.358、Alpine 和 47 个离线依赖，无需联网准备环境 | 218,633,550 字节（约 208.5 MiB） |
| **[ClaudeWorkbench-slim.apk](https://github.com/enneliang-stack/claude-workbench-remote/releases/download/v2.4.264/ClaudeWorkbench-slim.apk)**（精简包） | 已装好手机端环境，或只用电脑远程：只更新 App | 10,474,728 字节 |

当前版本 **2.4.264**（versionCode 305），与旧版同一签名，可直接覆盖安装，电脑端地址和手机本地对话都会保留。

```text
18253d9ff2ef904e9257b68a31eca9c0acd1f1b1167fe39e36a846bf7440e049  ClaudeWorkbench-full.apk
6540fc7caf04782ea3ff0033fd742520d9a0715f941e9b3f9ce76670a55d4b9a  ClaudeWorkbench-slim.apk
```

## 能做什么

- **电脑端远程**：同一 Wi-Fi 直接连电脑；出门可走 App 内置 Tailscale 代理（不用装 Tailscale App、不占 VPN 通道）或「出门 5G 加速：IPv6 直连」；可保存多个电脑地址并自动探测。
- **手机端本机**：手机上离线装好 Alpine、Node 和 Claude Code，界面与电脑端同款手机页——流式输出、过程折叠、多对话、费用统计。
- **手机页同步电脑端功能**：余额查询、切换 API Key 与官方 / 非官方 Key 计费设置、图片多图与序号、长图按文件发送、Markdown / Mermaid / 代码高亮等。
- **手机控制（无障碍）**：手动开启并授权后，Claude 可通过 `phone_*` 工具读屏、点按、输入、滑动、打开 App；遇到密码、支付、验证码等界面会交还给你。
- **悬浮窗**：切出 App 时屏幕边缘保留插话 / 停止小窗，任务完成有提示，设置里可关闭。
- **检查更新**：多线路自动切换，下载后校验 SHA-256。

## 安装与使用

1. 电脑安装最新版 [Claude 工作台客户端](https://github.com/enneliang-stack/claude-workbench-update)（自带手机连接和 APK 下载入口）。
2. 手机安装上面的完整包（新用户）或精简包（已装过手机端环境）。
3. 首次打开 App：选「电脑端」粘贴电脑侧栏「手机连接」里的地址；或选「手机端」，按提示填写自己的 DeepSeek API Key（官方 / 非官方均可）。
4. 首次使用手机端请预留约 1.8 GB 空间。

详细说明（含 IPv6 直连、常见问题）见 [双模式APK-安装说明.txt](apk/双模式APK-安装说明.txt)，历史版本记录见该文件和各个 [Release](https://github.com/enneliang-stack/claude-workbench-remote/releases)。

## 本次更新（2.4.264，重要更新）

- 手机页同步电脑端 1.2.217：非官方 Key 余额升级为结构化展示——有总额的套餐 Key 自动显示剩余百分比，不限量 Key 显示「不限量」，带有效期的 Key 显示有效期，站点未配置币种时按原始点数显示；自动识别 new-api / one-api 系中转站以及 OpenRouter、Moonshot / Kimi 开放平台、硅基流动的官方余额接口；美元站点固定按 $ 展示，不换算。
- 手机本机模式的非官方余额查询同步以上识别与展示逻辑（App 原生桥接）；连接电脑端时随电脑工作台返回。
- 覆盖安装后本机资源更新至 275。远程模式配套电脑工作台 1.2.217，完整包仍为 2.4.263（内置 Claude Code 2.1.358）。

## 目录

```text
overlay/claude-gui/        手机页、图标（同步源，构建 APK 时复制）
server/                    手机本机页服务端基线（用于生成 APK 资源）
android/                   Android 双模式源码（电脑远程 + 手机本地）
phone/                     手机端资源生成脚本和设计说明（Alpine / proot / Node）
pc/                        PC 端 IPv6 直连、无障碍一次性授权脚本
apk/                       更新清单 update.json 和安装说明
```

- 手机页、远程接口、APK 下载入口已并入统一客户端（1.2.0+）；旧的 1.1.x 远程安装器已移除，不再使用。
- 构建：`SLIM=1 bash android/app/build.sh` 生成精简包，`SLIM=0` 生成完整包，详见 [android/README.md](android/README.md)。
