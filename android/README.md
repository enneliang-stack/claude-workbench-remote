# Android 双模式 APK 源码

App 启动后先到主页，可以选两种模式：

- **电脑端**：原来的 WebView 远程模式，加载电脑上「远程访问.cmd」打印的地址；
  手机页面由电脑实时提供，这部分行为不变。
- **手机端**：在手机本地用 proot + Alpine 跑 Node 和 Claude Code，
  WebView 打开 `127.0.0.1` 上的同一套手机页。完整包优先使用内置环境，
  精简包首次安装环境时需联网。请预留 1.8 GB 可用空间。

手机端 2.4.253 精简版（重要更新）修复手机页在长对话任务刚结束时上滑查看结论会跳到前几条旧消息的问题：任务结束刷新历史补入更早消息时保持当前结论阅读位置不动。手机连接电脑和手机本机模式均已同步。覆盖安装后，本机资源更新至 264。远程模式配套电脑工作台 1.2.200。

手机端 2.4.252 精简版（重要更新）调整手机本机模式的压缩续跑进度提示。开始多步任务或切换阶段前简述下一步目标，减少连续操作时的逐项播报。保留 2.4.251 的压缩分隔条修复。覆盖安装后，本机资源更新至 263。远程模式配套电脑工作台 1.2.197。

手机端 2.4.251 精简版（重要更新）修复运行中途自动压缩上下文后「上下文对话已压缩」分隔条沉在消息末尾的问题，分隔条固定在压缩发生时的位置，与电脑端 1.2.196 一致；包含 2.4.250 的压缩后进度提醒、读屏精简与控件核验等改动。本机资源版本 262，配套电脑工作台 1.2.196。

手机端 2.4.249（本机资源 260）为重要更新，同步手机本机模式的 Flash / Pro 压缩窗口配置：settings.json 的 modelSettings.deepseek-flash 和 modelSettings.deepseek-v4-pro 都写入 545,000，与电脑客户端和手机环境变量保持一致。覆盖安装后会刷新已部署的本机服务端。
手机连接电脑时，远程模式配套电脑工作台 1.2.189。
手机端 2.4.248（本机资源 259）为重要更新，修复手机本机模式下上下文自动压缩后阶段性说明消失的问题：压缩摘要续跑时追加固定的阶段进度提醒，并明确优先于“不要铺垫”的续跑措辞；系统提示同步注明压缩或自动续跑后同样适用。覆盖安装后会刷新已部署的本机服务端。
手机连接电脑时，远程模式配套电脑工作台 1.2.188。
手机端 2.4.247（本机资源 258）为重要更新，上下文自动压缩点下调到约 51.2 万 token（1M 的 49%），手机本机模式同步 545,000 压缩窗口；覆盖安装后会刷新已部署的本机服务端。
手机连接电脑时，远程模式配套电脑工作台 1.2.183。
手机端 2.4.246（本机资源 257）图片查看器新增长按「保存图片」：长按查看中的图片弹出保存菜单，由原生保存到手机相册 Pictures/Claude工作台，支持 data URL、同源接口图片和外链图片；旧版 APP 打开新页面时提示更新。保存菜单适配深色与浅色主题。
手机连接电脑时，远程模式配套电脑工作台 1.2.181。
手机端 2.4.245（本机资源 256）优化连接、草稿与长对话阅读，预览网页仅运行自己的脚本。工作台通过主文档绑定使用原生接口。
手机端 2.4.244（本机资源 255）同步电脑端 Markdown 渲染修复：折叠块闭合标签同行尾文不再丢失，支持常见 HTML 实体解码、注释隐藏、反斜杠转义与 Windows 路径保护，收紧单个 * / _ 强调判定；引用块支持块级内容，***/___/- - - 分隔线正常，带参数本地图片路径可正常加载。
手机端 2.4.243（本机资源 254）优化局域网连接并记住电脑局域网地址，减少启动内置 Tailscale 的等待；手机页同步 Markdown 增强（Mermaid、代码高亮、SVG/BMP 本地图片、折叠块、任务列表、锚点、内联 HTML 与网页预览），修复回合结束后阶段总结不收进「过程」栏的问题。手机本机服务端同步支持 SVG/BMP 本地图与网页预览接口。
手机端 2.4.242（本机资源 253）为重要更新，优化检查 APP 更新和下载安装包的备用线路：移除失效的 ghfast.top，清单不再使用会缓存旧数据的 CDN，改用实测可用的 GitHub 代理、官方接口和直连；连接失败自动切换，下载后仍校验 SHA-256。匹配逻辑在 `UpdateMirrors.java`。
手机端 2.4.241（本机资源 253）为重要更新，检查 APP 更新和下载安装包改为多条备用线路（gh-proxy 代理、GitHub Contents API、jsDelivr CDN、直连兜底），修复部分网络下读取更新清单超时；匹配逻辑在 `UpdateMirrors.java`，下载后仍校验 SHA-256。
手机端 2.4.240（本机资源 253）为重要更新，修复上传中移除附件、切换会话后重复上传及云解析失败后的空闲进程回收。
手机连接电脑时，远程模式配套电脑工作台 1.2.180。

手机端 2.4.239（本机资源 252）启动新对话或恢复对话时，通过临时设置让
WebFetch 跳过 Anthropic 的域名安全预检。该设置不会写入个人配置。
手机连接电脑时，网页由电脑端读取，配套工作台版本为 1.2.166。

手机端相关代码：

- `src/.../MainActivity.java`：主页、模式切换、WebView、安装/配置/日志界面。
- `src/.../LocalEngine.java`：Alpine 下载解压、proot 启动、Node/Claude Code 安装。
- `src/.../EngineService.java`：前台服务与提醒，防止手机端被系统杀掉。
- `src/.../LocalConfig.java`：DeepSeek 地址/Key/模型、存储权限、Claude 配置写入。
- `src/.../PhoneAccessibilityService.java`：无障碍服务入口。
- `src/.../PhoneControlServer.java`：本机 127.0.0.1 控制接口（读屏/点按/输入/打开 App）。
- `res/xml/accessibility_service_config.xml`：无障碍能力声明。
- `assets/phone/`：由 `phone/build-phone-assets.py` 从 PC 版生成的手机端服务端、
  `phone-mcp.js`、MCP 配置、手机文件夹选择器，以及内置 Tailscale 的 `tsproxy` 二进制。
- `libs/arm64-v8a/`：proot 运行库（来源与许可见 `assets/licenses/NOTICE.md`）。
- `assets/licenses/`：第三方许可证。

通用版不内置任何人的地址/token，首次打开让用户粘贴自己的连接地址。

## 构建

需要：

- JDK 17
- Android SDK：platform 34、build-tools 34.0.0
- Python 3

```bash
cd android/app
ANDROID_SDK=/path/to/android-sdk \
JAVA_HOME=/path/to/jdk-17 \
bash build.sh
```

产物：`android/app/ClaudeWorkbench.apk`。

如果要用已有签名覆盖安装旧版：

```bash
KS_FILE=/path/to/keystore.jks KS_PASS=****** bash build.sh
```

不提供 `KS_FILE` 时会在 `android/app/keystore.jks` 生成一个新 keystore；
用新签名装到已有旧版的手机上需要先卸载旧版。

## 目录

- `app/src/.../MainActivity.java`：WebView 壳、首次配置地址、文件选择、返回键处理。
- `app/src/.../DownloadsBridge.java`：App 私有下载目录、打开/删除。
- `app/src/.../DownloadProvider.java`：把 App 内文件以 content:// 交给查看器。
- `app/res/`：图标、主题、字符串。
- `app/AndroidManifest.xml`：包名、权限、版本号。

## 注意

- 不要把个人 Tailscale 主机名、局域网 IP、`gui-token.json` 写进源码。
- 仓库不再放预编译通用 APK；请使用 GitHub Releases 的精简包或完整包。
  重新构建时如果生成新 keystore，签名会不同，需要先卸载旧 App。
- `apk/` 里不包含 Tailscale 安装包（105 MB），请从官网下载。
