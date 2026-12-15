---
name: deepseek-tools
description: DeepSeek OCR 文档识别。说明如何从扫描件、PDF、Office 文档和图片中提取文字。工作台内由用户勾选云解析并确认，独立 OCR 脚本仅供用户在终端手动运行。
---

# DeepSeek OCR 文档识别

## 在工作台里使用

- 本地文件按需提取必要的文字。提供给模型的文字会随对话发送。
- 需要云解析时，请用户勾选附件的「云解析」并确认。已有解析结果时直接使用。
- 工作台会话不得自行运行脚本上传原件、截图、分片或编码内容。电子表格请使用云解析附件或本地表格工具。

## 在独立终端手动运行

手动执行会将完整文件上传到 DeepSeek。请先确认有权上传。脚本沿用 Claude 配置的 DeepSeek 接口和密钥，单个文件最大 100 MiB。

默认按页提取文字。

```bash
node "$HOME/.claude/skills/deepseek-tools/scripts/ds-ocr.js" /path/to/scan.pdf
```

需要保留布局时加上 `--layout`，需要原始 JSON 时加上 `--json`。

```bash
node "$HOME/.claude/skills/deepseek-tools/scripts/ds-ocr.js" /path/to/slides.pptx --layout --json
```
