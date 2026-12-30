'use strict';

// Run after building the phone assets. Only a disposable profile and a temporary server are used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');

const pc = process.env.WORKBENCH_PC_SOURCE;
test((pc ? 'PC' : 'packaged phone') + ' server sends only edit summaries until the requested tool IDs are opened', { timeout: 20000 }, async t => {
  const assets = pc || process.env.WORKBENCH_PHONE_ASSETS || path.join(__dirname, '../android/app/assets/phone');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-phone-diff-'));
  const id = 'd5128265-f1f3-4524-880c-028bc1a6a6f1';
  const cwd = path.join(root, 'workspace');
  const dir = path.join(root, '.claude/projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  await Promise.all([dir, cwd, path.join(root, 'public'), path.join(root, 'data')].map(p => fs.mkdir(p, { recursive: true })));
  const filename = path.join(root, 'outside', 'absent.js');
  const old = 'only after clicking '.repeat(500);
  const history = { type: 'tool_use', id: 'historical', name: 'Edit', input: { file_path: filename, old_string: old, new_string: 'new line' } };
  const live = { type: 'tool_use', id: 'in-progress', name: 'Write', input: { file_path: filename, content: 'live payload' } };
  await fs.writeFile(path.join(dir, id + '.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'message', content: [history] }
  }) + '\n');
  await fs.writeFile(path.join(root, 'data/state.json'), JSON.stringify({ conversations: { [id]: { cwd } } }));
  const headers = { 'x-gui-token': 'test-fixture-uses-only-disposable-data' };
  await fs.writeFile(path.join(root, 'data/gui-token.json'), JSON.stringify({ token: headers['x-gui-token'] }));
  await fs.copyFile(path.join(assets, 'public/ref-digest.js'), path.join(root, 'public/ref-digest.js'));
  if (pc) await fs.mkdir(path.join(root, 'tools'));
  const modules = pc ? ['tools/transcript-cache.js', 'tools/edit-preview.js', 'tools/chrome-path.js',
    'tools/subagent-transcripts.js', 'tools/desktop-history.js', 'tools/conversation-move.js', 'tools/pinned-history.js',
    'tools/quote-positions.js', 'tools/turn-meta.js', 'tools/conversation-effort.js', 'tools/delegation-compatibility.json',
    'tools/deepseek-gateway.js', 'tools/deepseek-attachments.js', 'tools/bundled-skills.js'] :
    ['edit-preview.js', 'conversation-move.js', 'pinned-history.js', 'quote-positions.js', 'turn-meta.js', 'transcript-cache.js', 'deepseek-gateway.js', 'deepseek-attachments.js', 'bundled-skills.js', 'relay-pricing.js'];
  for (const name of modules) {
    await fs.copyFile(path.join(assets, name), path.join(root, name));
  }
  const serverFile = path.join(root, 'server.js');
  const service = await fs.readFile(path.join(assets, 'server.js'), 'utf8');
  await fs.writeFile(serverFile, pc ? service : service.replaceAll("'/workspace'", JSON.stringify(cwd))
    .replaceAll("'/sdcard'", JSON.stringify(path.join(root, 'sdcard'))));
  if (!pc) await fs.appendFile(serverFile, '\n' + [
    'const hydratePage = withTurnMeta;',
    'withTurnMeta = (messages, id) => {',
    "  fs.writeFileSync(path.join(ROOT, 'page-count'), String(messages.length));",
    '  return hydratePage(messages, id);',
    '};'
  ].join('\n') + '\n');
  // Inject only CLI input into this temporary copy. Production HTTP, SSE and transcript parsing stay intact.
  await fs.appendFile(serverFile, '\n(' + (function fixtureBridge() {
    resolveClaude = async () => {};
    server.once('listening', () => process.send(server.address().port));
    process.on('message', ({ id, block }) => {
      const runner = new Runner(lookupConv(id));
      runner.busy = true;
      runner.live = { users: [], blocks: [block] };
      runners.set(id, runner);
      const key = 'tool:' + block.id;
      runner.emit({ t: 'block_start', key, block: { ...block, input: null } });
      runner.emit({ t: 'delta', key, kind: 'input_json', text: JSON.stringify(block.input) });
      runner.emit({ t: 'block_set', key, block });
      const think = { t: 'delta', key: 'same', kind: 'thinking', text: 'a'.repeat(80) };
      runner.emit(think);
      broadcast({ ...think, convId: 'B', text: 'b'.repeat(80) });
      broadcast({ t: 'run_end', convId: 'B' });
      runner.emit({ ...think, text: 'must remain suppressed' });
      runner.emit({ t: 'fixture_end' });
    });
  }).toString() + ')();\n');
  const child = fork(serverFile, { cwd: root, silent: true, env: {
    ...process.env, HOME: root, USERPROFILE: root, WORKBENCH_PHONE: pc ? '0' : '1', PORT: '0', NO_OPEN: '1'
  } });
  t.after(async () => {
    if (child.exitCode == null && !child.signalCode) {
      const stopped = once(child, 'exit');
      child.kill();
      await stopped;
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const [port] = await once(child, 'message');
  const origin = 'http://127.0.0.1:' + port;
  if (!pc) await t.test('phone entry, packaged assets and API use their own credentials', async () => {
    for (const name of ['m.html', 'm.js', 'manifest.webmanifest']) {
      await fs.copyFile(path.join(assets, 'public', name), path.join(root, 'public', name));
    }
    const { createHmac, randomUUID } = require('node:crypto');
    const challenge = randomUUID();
    const ping = await fetch(origin + '/api/ping?challenge=' + challenge).then(r => r.json());
    const proof = createHmac('sha256', headers['x-gui-token']).update('phone:' + port + ':' + challenge).digest('base64');
    assert.equal(ping.proof, proof);
    const page = await fetch(origin + '/m/index.html?app=1', { headers });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /workbench-phone/);
    const manifest = html.match(/rel="manifest" href="([^"]+)"/)[1];
    assert.equal((await fetch(origin + manifest)).status, 200);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    assert.ok(!cookie.includes(headers['x-gui-token']));
    assert.equal((await fetch(origin + '/m.js', { headers: { cookie } })).status, 200);
    for (const route of ['/m/index.html', '/manifest.webmanifest', '/api/bootstrap']) {
      assert.equal((await fetch(origin + route, { headers: { cookie } })).status, 401);
    }
    assert.equal((await fetch(origin + '/api/bootstrap', { headers }).then(r => r.json())).subagentDetails, false);
  });
  const historyUrl = origin + '/api/conversation?id=' + id + '&light=1&compact=1';
  const read = url => fetch(url, { headers }).then(r => { assert.equal(r.status, 200); return r.json(); });
  const getDiff = toolIds => fetch(origin + '/api/edit-diff', { method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, toolIds }) });
  const first = await read(historyUrl + '&lazyEdits=1&limit=30');
  const block = first.messages[0].blocks[0];
  assert.deepEqual(block.editSummary, { path: filename, added: 1, removed: 1, hasDetails: true });
  assert.deepEqual(block.input, { file_path: filename });
  assert.equal(block.id, history.id);
  assert.ok(!JSON.stringify(first).includes('only after clicking'));
  assert.match((await read(historyUrl)).messages[0].blocks[0].input.old_string, /only after clicking/);
  const controller = new AbortController();
  try {
    const stream = await fetch(origin + '/api/stream?compact=1&lazyEdits=1', { headers, signal: controller.signal });
    child.send({ id, block: live });
    let events = '';
    const reader = stream.body.getReader();
    while (!events.includes('fixture_end')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      events += Buffer.from(chunk.value).toString();
    }
    assert.match(events, /"editSummary"/);
    assert.ok(events.includes('a'.repeat(80)) && events.includes('b'.repeat(80)));
    assert.doesNotMatch(events, /input_json|live payload|must remain suppressed/);
  } finally { controller.abort(); }
  const poll = await read(historyUrl + '&lazyEdits=1&limit=1');
  assert.equal(poll.live.blocks[0].id, live.id);
  const brief = await read(historyUrl + '&lazyEdits=1&limit=1&liveOnly=1');
  assert.deepEqual(brief.live, poll.live);
  assert.equal(brief.streamSeq, poll.live.seq);
  assert.equal(poll.streamSeq, poll.live.seq);
  assert.equal(brief.total, poll.total);
  assert.equal(brief.contextTokens, poll.contextTokens);
  assert.equal(brief.messages, undefined);
  assert.equal(brief.subagents, undefined);
  assert.doesNotMatch(JSON.stringify(poll), /only after clicking|live payload/);
  assert.deepEqual(await (await getDiff([history.id, live.id])).json(), { changes: [
    { oldText: old, newText: 'new line' }, { oldText: '', newText: 'live payload' }
  ], truncated: false });
  assert.equal((await getDiff(['missing'])).status, 404);
  assert.equal((await getDiff([])).status, 400);
  if (!pc) {
    const records = Array.from({ length: 100 }, (_, i) => JSON.stringify({
      uuid: 'user-' + i, type: 'user', message: { role: 'user', content: '追加 ' + i }
    }));
    await fs.appendFile(path.join(dir, id + '.jsonl'), records.join('\n') + '\n');
    const page = await read(historyUrl + '&limit=3');
    assert.equal(page.total, 101);
    assert.equal(page.messages.length, 3);
    assert.equal(await fs.readFile(path.join(root, 'page-count'), 'utf8'), '3');
  }
});
