'use strict';

/** DeepSeek Fetch API：POST /v1/tools/fetch
 *  用法：node ds-fetch.js <url> [--max-chars 30000] [--json] */
const { parseArgs, fail, requestTool } = require('./ds-common.js');

(async () => {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || !positional.length) {
    console.error('用法：node ds-fetch.js <url> [--max-chars 30000（0 表示不截断）] [--json]');
    process.exit(flags.help ? 0 : 1);
  }
  const url = String(positional[0]);
  if (!/^https?:\/\//i.test(url)) fail('url 必须是 http/https 链接');
  let maxChars = 30000;
  if (flags['max-chars'] !== undefined) {
    const n = Number(flags['max-chars']);
    if (!Number.isFinite(n) || n < 0) fail('--max-chars 需要非负整数');
    maxChars = Math.floor(n);
  }

  const j = await requestTool('fetch', { url });
  if (flags.json) { console.log(JSON.stringify(j, null, 2)); return; }
  const title = j.title || '';
  const content = String(j.content || '');
  console.log((title ? '# ' + title + '\n\n' : '') + (maxChars > 0 && content.length > maxChars
    ? content.slice(0, maxChars) + `\n\n…（已截断，原文共 ${content.length} 字符；需要全文用 --max-chars 0）`
    : content));
})().catch(e => fail(e.message));
