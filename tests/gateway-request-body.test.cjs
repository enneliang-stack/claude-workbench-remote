'use strict';

// 用分块输入直接喂给网关，替代两个网络出口，覆盖真实分包时不容易稳定重现的 UTF-8 边界。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { Readable, Writable } = require('node:stream');
const { createDeepSeekGateway } = require('../server/deepseek-gateway.js');

function fixture(t) {
  const sent = [];
  const gw = createDeepSeekGateway({
    getConfig: () => ({ baseUrl: 'https://api.deepseek.com/anthropic', token: 'fixture' }),
    filesFetch: () => assert.fail('不得上传文件'),
    requestUpstream(options, reply) {
      const request = new EventEmitter();
      request.end = data => {
        sent.push({ data, headers: options.headers });
        reply(Object.assign(Readable.from(['{}']), { statusCode: 200, headers: {} }));
      };
      return request;
    }
  });
  t.after(() => gw.close());
  async function post(chunks, url = '/anthropic/v1/messages') {
    const req = Object.assign(new EventEmitter(), { headers: {}, method: 'POST', url });
    const res = new Writable({ write(chunk, encoding, done) { done(); } });
    res.writeHead = status => { res.statusCode = status; return res; };
    const done = once(res, 'finish');
    gw.server.emit('request', req, res);
    for (const chunk of chunks) req.emit('data', chunk);
    req.emit('end');
    await done;
    return res.statusCode;
  }
  return { post, sent };
}

test('跨块中文、表情、图片和签名的上游 JSON 字节与缓存标记保持不变', async t => {
  const { post, sent } = fixture(t);
  const body = {
    model: 'deepseek-flash',
    system: '工具说明📱',
    messages: [
      { role: 'assistant', content: [{ type: 'thinking', thinking: '分析', signature: 'a+/=' }] },
      { role: 'user', content: [
        { type: 'text', text: '何时开始？🧩', cache_control: { type: 'ephemeral' } },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj'.repeat(262144) } }
      ] }
    ],
    tools: [{ name: 'List', input_schema: { type: 'object', examples: [[null, 1, false, '中文']] } }]
  };
  const bytes = Buffer.from(JSON.stringify(body));
  const chunks = [];
  for (let i = 0; i < bytes.length;) {
    const end = i < 512 || bytes.length - i < 512 ? i + 1 : i + 65531;
    chunks.push(bytes.subarray(i, end));
    i = end;
  }
  assert.equal(await post(chunks), 200);
  assert.equal(sent.length, 1);
  assert.ok(bytes.equals(sent[0].data));
  assert.equal(sent[0].headers['content-length'], String(bytes.length));
});

test('逐字节解码后仍过滤嵌套原件、文件引用及文档页图，并保留业务对象和普通图片', async t => {
  const { post, sent } = fixture(t);
  const business = { type: 'document', title: '目录' };
  const file = { type: 'document', source: { type: 'file', file_id: 'private-file' } };
  const binary = { type: 'document', source: { type: 'base64', data: 'private-bytes' } };
  const image = data => ({ type: 'image', source: { type: 'base64', data } });
  const body = {
    model: 'deepseek-flash',
    tools: [{ name: 'Catalog', input_examples: [[business, [file, null, binary]]] }],
    messages: [
      { role: 'assistant', content: [
        { type: 'tool_use', name: 'Read', id: 'read-1', input: { file_path: '材料.pdf' } },
        { type: 'tool_use', name: 'Catalog', id: 'tool-2', input: { data: [[business, [binary]]] } }
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'read-1', content: [image('private-preview')] },
        { type: 'tool_result', tool_use_id: 'tool-2', content: [image('ordinary-image')] },
        file
      ] }
    ]
  };
  const bytes = Buffer.from(JSON.stringify(body).replaceAll('"document"', '"docu\\u006dent"'));
  const chunks = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1));
  assert.equal(await post(chunks, '/anthropic/v1/messages/count_tokens'), 200);
  assert.equal(sent.length, 1);
  const raw = sent[0].data.toString();
  assert.doesNotMatch(raw, /private-/);
  const actual = JSON.parse(raw);
  assert.deepEqual(actual.tools[0].input_examples[0][0], business);
  assert.deepEqual(actual.messages[0].content[1].input.data[0][0], business);
  assert.deepEqual(actual.messages[1].content[1].content, [image('ordinary-image')]);
  assert.equal(actual.messages[1].content[2].type, 'text');
  assert.equal(await post(chunks.slice(0, -1)), 400);
  assert.equal(sent.length, 1);
});
