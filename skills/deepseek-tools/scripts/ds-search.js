'use strict';

/** DeepSeek Search API：POST /v1/tools/search
 *  用法：node ds-search.js "<query>" [--count 10] [--content] [--ori-question "..."] [--json] */
const { parseArgs, fail, requestTool } = require('./ds-common.js');

(async () => {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || !positional.length) {
    console.error('用法：node ds-search.js "<query>" [--count 1-50] [--content] [--ori-question "..."] [--json]');
    process.exit(flags.help ? 0 : 1);
  }
  const query = String(positional[0]);
  if (query.length > 128) fail('query 最多 128 个字符');
  const body = { query };
  if (flags.count !== undefined) {
    const n = Number(flags.count);
    if (!Number.isInteger(n) || n < 1 || n > 50) fail('--count 需要 1~50 的整数');
    body.count = n;
  }
  if (flags.content) body.need_content = true;
  if (typeof flags['ori-question'] === 'string') body.ori_question = flags['ori-question'];

  const j = await requestTool('search', body);
  if (flags.json) { console.log(JSON.stringify(j, null, 2)); return; }
  const results = Array.isArray(j.results) ? j.results : [];
  if (!results.length) { console.log('没有找到结果。'); return; }
  console.log(`找到 ${results.length} 条结果：`);
  results.forEach((it, i) => {
    console.log(`\n${i + 1}. ${it.title || '(无标题)'}`);
    console.log('   ' + it.url);
    const meta = [it.site_name, it.date, it.authority !== undefined ? 'authority ' + it.authority : ''].filter(Boolean).join(' · ');
    if (meta) console.log('   ' + meta);
    if (it.summary) console.log('   摘要：' + it.summary);
    if (it.snippet) console.log('   片段：' + it.snippet);
    if (flags.content && it.content) console.log('   正文：' + it.content);
  });
})().catch(e => fail(e.message));
