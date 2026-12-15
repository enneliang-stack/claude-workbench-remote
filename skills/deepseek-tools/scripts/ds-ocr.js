'use strict';

/** DeepSeek OCR API：POST /v1/tools/ocr
 *  用法：node ds-ocr.js <file> [--layout] [--json] */
const fs = require('fs');
const path = require('path');
const { parseArgs, fail, requestTool } = require('./ds-common.js');

(async () => {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || !positional.length) {
    console.error('用法：node ds-ocr.js <文件路径> [--layout] [--json]');
    process.exit(flags.help ? 0 : 1);
  }
  if (process.env.WORKBENCH_DOCUMENT_CONSENT === 'required') {
    fail('工作台不允许脚本直接上传原件。请在本地提取必要文字，或请用户勾选附件的「云解析」并确认。');
  }
  const file = path.resolve(String(positional[0]));
  const stat = fs.statSync(file);
  if (!stat.isFile() || !stat.size) fail('请选择非空的普通文件。');
  if (stat.size > 100 * 1024 * 1024) fail('文件超过 100 MiB 上限');
  const purpose = flags.layout ? 'rich_layout_recognition' : 'text_recognition';
  const form = new FormData();
  form.append('purpose', purpose);
  form.append('file', await fs.openAsBlob(file), path.basename(file));
  const j = await requestTool('ocr', form);
  if (flags.json) { console.log(JSON.stringify(j, null, 2)); return; }
  const pages = Array.isArray(j.pages) ? j.pages : [];
  console.log(`共 ${j.page_count ?? pages.length} 页（${j.purpose || purpose}）：`);
  for (const p of pages) {
    console.log(`\n===== 第 ${(p.index ?? 0) + 1} 页${p.finish_reason === 'length' ? '（输出达到上限，文本不完整）' : ''} =====`);
    console.log(p.text || '');
  }
})().catch(e => fail(e.message));
