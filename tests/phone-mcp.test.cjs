'use strict';

// Real stdio bridge against a disposable loopback fixture. No device or model.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

async function bridge(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-bridge-'));
  const config = path.join(dir, 'fixture.json');
  const calls = [];
  let reply;
  const srv = http.createServer(async (req, res) => {
    let data = '';
    req.setEncoding('utf8');
    for await (const chunk of req) data += chunk;
    calls.push({ path: req.url, body: JSON.parse(data) });
    res.end(JSON.stringify(reply));
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  fs.writeFileSync(config, JSON.stringify({ enabled: true, port: srv.address().port, token: 'fixture' }));
  const root = process.env.WORKBENCH_PHONE_ASSETS || path.join(__dirname, '../phone');
  const child = spawn(process.execPath, [path.join(root, 'phone-mcp.js'), 'conv'], {
    env: { ...process.env, PHONE_CONTROL_CONFIG: config }, windowsHide: true
  });
  const lines = readline.createInterface({ input: child.stdout });
  t.after(() => {
    lines.close();
    child.kill();
    srv.close();
    fs.unlinkSync(config);
    fs.rmdirSync(dir);
  });
  let id = 0;
  async function call(name, args, response) {
    reply = response;
    const next = once(lines, 'line', { signal: AbortSignal.timeout(5000) });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call',
      params: { name, arguments: args } }) + '\n');
    const msg = JSON.parse((await next)[0]);
    assert.equal(msg.id, id);
    return msg.result;
  }
  return { call, calls };
}

test('compact UI restores all flags, duplicate labels and bounds, full preserves raw fields', async t => {
  const { call, calls } = await bridge(t);
  const flags = ['clickable', 'enabled', 'editable', 'scrollable', 'checkable', 'checked', 'focused', 'selected', 'password'];
  const defaults = { text: '', id: '', ...Object.fromEntries(flags.map(k => [k, false])) };
  for (const text of ['', '同名']) for (const id of ['', 'app:id/title']) {
    const nodes = Array.from({ length: 512 }, (_, mask) => ({
      text, id, bounds: '0,0,120,60', cx: 60, cy: 30, cls: 'TextView', extra: false,
      ...Object.fromEntries(flags.map((k, i) => [k, !!(mask & (1 << i))]))
    }));
    const source = { ok: true, package: 'settings', count: nodes.length, truncated: true, nodes };
    const result = await call('phone_ui', { max_nodes: 512 }, source);
    const data = JSON.parse(result.content[0].text);
    assert.ok(data.defaults);
    assert.ok(data.truncated);
    for (const n of data.nodes) {
      assert.equal(typeof n.clickable, 'boolean');
      assert.equal(typeof n.enabled, 'boolean');
      if (n.checkable) assert.equal(typeof n.checked, 'boolean');
    }
    assert.deepEqual(data.nodes.map(n => ({ ...defaults, ...n })), nodes);
    assert.deepEqual(calls.at(-1).body, { max_nodes: 512, conversationId: 'conv' });
    const full = await call('phone_ui', { full: true, wait_for: ' 设置 ' }, source);
    assert.deepEqual(JSON.parse(full.content[0].text), source);
    assert.deepEqual(calls.at(-1).body, { max_nodes: 180, wait_for: '设置', conversationId: 'conv' });
  }
  const legacy = { ok: true, nodes: [{ text: '旧版', unknown: false }] };
  assert.deepEqual(JSON.parse((await call('phone_ui', {}, legacy)).content[0].text), legacy);
});

test('one request per action, no replay, preserve handoff, errors and screenshot', async t => {
  const { call, calls } = await bridge(t);
  const open = { ok: true, package: 'example', foreground: false };
  assert.deepEqual(JSON.parse((await call('phone_open_app', { name: '设置', wait_foreground: true }, open)).content[0].text), open);
  assert.deepEqual(calls[0], { path: '/open_app', body: { name: '设置', wait_foreground: true, conversationId: 'conv' } });
  for (const detail of [{ needsUser: true }, { code: 'ambiguous' }, { code: 'unknown_result' }, { code: 'no_window' }]) {
    const error = { ok: false, error: '请核实', ...detail };
    const r = await call('phone_tap_text', { text: '保存' }, { ...error, png: 'must not leak' });
    assert.equal(r.isError, true);
    assert.deepEqual(JSON.parse(r.content[0].text), error);
  }
  assert.equal((await call('phone_ui', {}, { ok: true, nodes: [], error: 'no window' })).isError, true);
  const image = await call('phone_screenshot', {}, { ok: true, png: 'cG5n' });
  assert.deepEqual(image.content[0], { type: 'image', mimeType: 'image/png', data: 'cG5n' });
  assert.equal((await call('constructor', {})).isError, true);
  assert.equal(calls.length, 7);
});
