---
name: deepseek-tools
description: DeepSeek 官方工具接口（Search / Fetch / OCR）：搜索网页拿到结构化结果、抓取单个网页为 Markdown、OCR 识别扫描件 PDF/Office/图片里的文字。用于查公开资料。工作台内识别文档请由用户选择云解析，独立 OCR 仅供终端手动使用。
allowed-tools: Bash(node:*)
---

# DeepSeek 工具接口（Search / Fetch / OCR）

三个脚本都直连 DeepSeek 官方接口，读取 `~/.claude/settings.json` 里的 `ANTHROPIC_BASE_URL` 和 API Key，不需要额外配置。脚本在本技能目录的 `scripts/` 下（即 `~/.claude/skills/deepseek-tools/scripts/`）。

## 什么时候用

- **Search**：只要搜索结果/摘要（标题、URL、snippet），不需要打开页面；支持 `site:`、`-site:`、`lang:`、`after:`、`before:`、引号精确匹配等搜索语法。每次成功请求约 0.005 元。
- **Fetch**：把一个公开网页抓成 Markdown 正文（适合文章、文档、更新日志等静态页）。每次成功请求约 0.005 元。
- **OCR**：从扫描件 PDF、带图文档、图片里提取文字，按页返回结果。
- 动态网页和需登录、操作的页面不适合这三个脚本。电脑端可用已安装的浏览器技能，手机本机优先使用可用的手机浏览器和手机工具。遇到登录或验证码由用户操作。
- 普通资料查询优先使用会话自带的联网能力。用户只要求阅读已给出的链接时，先读该链接，不要另搜无关网页。只有需要原始搜索结果、Markdown 或自带工具未取得页面时，才另外运行 Search / Fetch。引用资料时附原文链接。
- 工作台会话禁止自行调用 OCR 或其他联网工具发送原件、页面截图、分片或编码内容。需要云解析时请用户勾选并确认，已有结果直接使用。路径引用的文件在本地按需提取，注意输出到对话的文字仍会发给模型。独立终端手动运行 OCR 会上传原件。Excel 使用云解析附件或本地表格工具。

## 用法

```bash
# 网页搜索（--count 1~50，默认 10；--content 附带网页正文；--json 输出原始 JSON）
node "$HOME/.claude/skills/deepseek-tools/scripts/ds-search.js" "DeepSeek V4 更新 site:api-docs.deepseek.com" --count 5
node "$HOME/.claude/skills/deepseek-tools/scripts/ds-search.js" "关键词" --ori-question "用户的原始问题" --content

# 抓取单个网页为 Markdown（默认最多输出 30000 字符，--max-chars 0 不截断，--json 输出 title+content）
node "$HOME/.claude/skills/deepseek-tools/scripts/ds-fetch.js" https://api-docs.deepseek.com/zh-cn/updates/
node "$HOME/.claude/skills/deepseek-tools/scripts/ds-fetch.js" https://example.com/article --max-chars 8000

# OCR（默认 text_recognition：只提文字；--layout 用 rich_layout_recognition，保留版面坐标标记；--json 原始 JSON）
node "$HOME/.claude/skills/deepseek-tools/scripts/ds-ocr.js" /path/to/scan.pdf
node "$HOME/.claude/skills/deepseek-tools/scripts/ds-ocr.js" /path/to/slides.pptx --layout
```

限制：OCR 文件最大 100 MiB、1000 页，单次最长约 180 秒；Search 的 query 最多 128 个字符。PowerShell 里 `$HOME` 不一定存在，可写完整路径 `~/.claude/skills/deepseek-tools/scripts/...` 或用户目录绝对路径。
