'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { fork } = require('node:child_process');

test('phone folder moves persist, merge concurrent requests and reach the compact stream', { timeout: 15000 }, async t => {
  const assets = process.env.WORKBENCH_PHONE_ASSETS || path.join(__dirname, '../android/app/assets/phone');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-phone-folders-'));
  let child, base;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  t.after(async () => {
    await stop();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const workspace = path.join(root, 'workspace'), sdcard = path.join(root, 'sdcard');
  const folders = ['A', 'B', 'C'].map(name => path.join(workspace, name));
  for (const dir of [...folders, sdcard, path.join(root, 'public')]) await fs.mkdir(dir, { recursive: true });
  for (const module of ['edit-preview.js', 'conversation-move.js', 'pinned-history.js', 'quote-positions.js', 'turn-meta.js', 'transcript-cache.js', 'deepseek-gateway.js', 'deepseek-attachments.js', 'bundled-skills.js', 'relay-pricing.js', 'public/ref-digest.js']) {
    await fs.copyFile(path.join(assets, module), path.join(root, module));
  }
  const serverFile = path.join(root, 'server.js');
  const packaged = await fs.readFile(path.join(assets, 'server.js'), 'utf8');
  // Redirect Android mount points into the disposable profile before running the packaged phone build on the host.
  await fs.writeFile(serverFile, packaged.replaceAll("'/workspace'", JSON.stringify(workspace))
    .replaceAll("'/sdcard'", JSON.stringify(sdcard)) + "\nserver.once('listening', () => process.send(server.address().port));");
  const headers = { 'content-type': 'application/json' };
  async function start() {
    child = fork(serverFile, { cwd: root, silent: true, env: {
      ...process.env, WORKBENCH_PHONE: '1', PORT: '0', NO_OPEN: '1', HOME: root, USERPROFILE: root,
      CLAUDE_CONFIG_DIR: path.join(root, '.claude')
    } });
    const port = await Promise.race([once(child, 'message').then(([p]) => p),
      once(child, 'exit').then(([code]) => { throw Error('temporary server exited: ' + code); })]);
    headers['x-gui-token'] = JSON.parse(await fs.readFile(path.join(root, 'data/gui-token.json'), 'utf8')).token;
    base = 'http://127.0.0.1:' + port + '/api/';
  }
  const getBoot = () => fetch(base + 'bootstrap', { headers }).then(res => res.json());
  const move = (from, target, after) => fetch(base + 'folder/order', {
    method: 'PATCH', headers, body: JSON.stringify({ from, target, after })
  });
  await start();
  assert.equal((await getBoot()).desktopFolderOrder, undefined);
  for (const dir of folders) {
    assert.equal((await fetch(base + 'folder', { method: 'POST', headers,
      body: JSON.stringify({ path: dir }) })).status, 200);
  }
  const controller = new AbortController();
  try {
    const stream = await fetch(base + 'stream?compact=1', { headers, signal: controller.signal });
    const replies = await Promise.all([move(folders[0], folders[1], false), move(sdcard, folders[2], true)]);
    assert.deepEqual(replies.map(r => r.status), [200, 200]);
    const orders = await Promise.all(replies.map(async r => (await r.json()).order));
    assert.deepEqual(orders.map(o => o.revision).sort(), [1, 2]);
    const last = orders.find(o => o.revision === 2);
    assert.deepEqual(new Set(last.paths), new Set([workspace, sdcard, ...folders]));
    assert.equal(last.paths.indexOf(folders[0]) + 1, last.paths.indexOf(folders[1]));
    assert.equal(last.paths.indexOf(folders[2]) + 1, last.paths.indexOf(sdcard));
    let events = '';
    const reader = stream.body.getReader();
    while (!events.includes('"revision":2')) events += Buffer.from((await reader.read()).value).toString();
    const received = events.split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6))).filter(ev => ev.t === 'folder_order');
    assert.deepEqual(received.map(ev => ev.order.revision), [1, 2]);
    assert.deepEqual(received[1].order, last);
    controller.abort();
    assert.equal((await move(path.join(root, 'not-added'), folders[0], true)).status, 409);
    await stop();
    await start();
    assert.deepEqual((await getBoot()).desktopFolderOrder, last);
  } finally { controller.abort(); }
});
