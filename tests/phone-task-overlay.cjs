'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const readline = require('node:readline');
const { once } = require('node:events');
const { fork, spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

test('two local runners retain their own task status and MCP conversation IDs', { timeout: 15000 }, async t => {
  const assets = process.env.WORKBENCH_PHONE_ASSETS || path.join(__dirname, '../android/app/assets/phone');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-phone-task-overlay-'));
  const workspace = path.join(root, 'workspace');
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && !child.signalCode) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  await fs.mkdir(workspace);
  await fs.mkdir(path.join(root, 'public'));
  for (const file of ['edit-preview.js', 'conversation-move.js', 'pinned-history.js', 'quote-positions.js', 'turn-meta.js', 'transcript-cache.js',
    'deepseek-gateway.js', 'deepseek-attachments.js', 'bundled-skills.js', 'relay-pricing.js', 'phone-mcp.js', 'phone-mcp.json', 'public/ref-digest.js']) {
    await fs.copyFile(path.join(assets, file), path.join(root, file));
  }
  const packaged = await fs.readFile(path.join(assets, 'server.js'), 'utf8');
  const serverFile = path.join(root, 'server.js');
  // Keep the routes, Runner, CLI arguments and stream-json parsing from the package.
  // The fixture only replaces the model subprocess and redirects Android mount points.
  await fs.writeFile(serverFile, packaged.replaceAll("'/workspace'", JSON.stringify(workspace))
    .replaceAll("'/sdcard'", JSON.stringify(path.join(root, 'sdcard'))) + `
    resolveClaude = scheduleAutoTitle = async () => {};
    const fixtureModels = new Map();
    spawnClaude = (args, cwd) => {
      const id = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
      const { PassThrough } = require('node:stream');
      const model = new (require('node:events').EventEmitter)();
      model.stdin = new PassThrough();
      model.stdout = new PassThrough();
      model.stderr = new PassThrough();
      const dir = projectDirFor(cwd);
      fs.mkdirSync(dir, { recursive: true });
      model.log = frame => fs.appendFileSync(path.join(dir, id + '.jsonl'), JSON.stringify(frame) + '\\n');
      model.stdin.on('data', bytes => {
        const frame = JSON.parse(bytes);
        if (frame.type === 'user') model.log({ ...frame, timestamp: new Date().toISOString(), cwd });
      });
      model.kill = () => { model.killed = true; model.emit('exit', 0); };
      fs.writeFileSync(path.join(ROOT, id + '.launch.json'), JSON.stringify(args));
      fixtureModels.set(id, model);
      process.nextTick(() => model.emit('spawn'));
      return model;
    };
    process.on('message', ({ finish, failure, partial, tool, toolDone }) => {
      const model = fixtureModels.get(finish);
      if (tool) {
        const frame = { type: 'assistant', message: { id: 'tool-msg-' + tool.id, content: [{ type: 'tool_use', id: tool.id, name: tool.name, input: tool.input || {} }] } };
        model.log(frame);
        model.stdout.write(JSON.stringify(frame) + '\\n');
        return;
      }
      if (toolDone) {
        const frame = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolDone, content: 'done' }] } };
        model.log({ ...frame, timestamp: new Date().toISOString(), cwd: ROOT });
        model.stdout.write(JSON.stringify(frame) + '\\n');
        return;
      }
      if (partial) {
        const frame = { type: 'assistant', message: { id: 'partial-output', content: [{ type: 'text', text: '已有内容' }] } };
        model.log(frame);
        model.stdout.write(JSON.stringify(frame) + '\\n');
      }
      model.stdout.write(JSON.stringify(failure ? { type: 'result', subtype: 'error_during_execution', is_error: true, result: failure }
        : { type: 'result', subtype: 'success' }) + '\\n');
    });
    server.once('listening', () => process.send(server.address().port));
  `);
  child = fork(serverFile, { cwd: root, silent: true, env: {
    ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: path.join(root, '.claude'),
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', WORKBENCH_PHONE: '1', PORT: '0', NO_OPEN: '1'
  } });
  const port = await Promise.race([once(child, 'message').then(([value]) => value),
    once(child, 'exit').then(([code]) => { throw new Error('isolated server exited: ' + code); })]);
  const { token } = JSON.parse(await fs.readFile(path.join(root, 'data/gui-token.json'), 'utf8'));
  const headers = { 'x-gui-token': token, 'content-type': 'application/json' };
  async function api(route, body) {
    const response = await fetch('http://127.0.0.1:' + port + '/api/' + route,
      body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  async function snapshot(ids, afterRevision) {
    let state = await api('phone/current');
    for (let i = 0; afterRevision !== undefined && state.revision <= afterRevision && i < 100; i++) {
      await delay(20);
      state = await api('phone/current');
    }
    if (afterRevision !== undefined) assert.ok(state.revision > afterRevision);
    assert.deepEqual([...state.runningIds].sort(), [...ids].sort());
    assert.equal(state.count, ids.length);
    assert.equal(state.running, !!ids.length);
    assert.equal(ids.length ? ids.includes(state.id) : state.id === '', true);
    return state;
  }

  const { id: a } = await api('conversation', { cwd: workspace });
  const { id: b } = await api('conversation', { cwd: workspace });
  assert.notEqual(a, b);
  const idle = await snapshot([]);
  await api('chat', { id: a, text: 'A' });
  const onlyA = await snapshot([a], idle.revision);
  await api('chat', { id: b, text: 'B' });
  const both = await snapshot([a, b], onlyA.revision);

  // Run the packaged bridge with the exact argv selected by each real Runner.
  // Only phone_status is accepted by this isolated metadata receiver.
  const received = [];
  const receiver = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/status' || req.headers.authorization !== 'Bearer fixture') {
      res.writeHead(403).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { conversationId } = JSON.parse(Buffer.concat(chunks));
    received.push(conversationId);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, conversationId }));
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  try {
    const control = path.join(root, 'mock-control.json');
    await fs.writeFile(control, JSON.stringify({ enabled: true, port: receiver.address().port, token: 'fixture' }));
    const baseConfig = JSON.parse(await fs.readFile(path.join(root, 'phone-mcp.json'), 'utf8')).mcpServers.phone;
    await Promise.all([a, b].map(async id => {
      const args = JSON.parse(await fs.readFile(path.join(root, id + '.launch.json'), 'utf8'));
      assert.ok(args.includes('--mcp-config'));
      const phone = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.phone;
      assert.deepEqual(phone, { ...baseConfig, args: [...baseConfig.args, id] });
      const [script, ...bridgeArgs] = phone.args;
      const proc = spawn(process.execPath, [path.join(root, path.posix.basename(script)), ...bridgeArgs], {
        env: { ...process.env, PHONE_CONTROL_CONFIG: control }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
      });
      const lineReader = readline.createInterface({ input: proc.stdout });
      const exited = once(proc, 'exit');
      try {
        const reply = once(lineReader, 'line');
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'phone_status', arguments: {} } }) + '\n');
        const [line] = await Promise.race([reply, exited.then(() => { throw new Error('MCP exited before reply'); })]);
        const result = JSON.parse(line).result;
        assert.equal(result.isError, false);
        assert.equal(JSON.parse(result.content[0].text).conversationId, id);
      } finally {
        proc.stdin.end();
        await exited;
        lineReader.close();
      }
    }));
    assert.deepEqual(received.sort(), [a, b].sort());
  } finally {
    await new Promise(resolve => receiver.close(resolve));
  }

  // A settings change while both tasks are running must not interrupt either process.
  const settings = path.join(root, '.claude/settings.json');
  await fs.writeFile(settings, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'fake-changed' } }));
  await snapshot([a, b]);
  child.send({ finish: a });
  const onlyB = await snapshot([b], both.revision);
  assert.deepEqual(onlyB.ends.map(event => [event.id, event.outcome]), [[a, 'completed']]);
  const entries = (await api('bootstrap')).folders.flatMap(f => f.conversations);
  assert.equal(entries.find(c => c.id === a).lastRunOutcome, 'completed');
  assert.equal(entries.find(c => c.id === b).running, true);
  assert.equal(entries.find(c => c.id === b).lastRunOutcome, undefined);
  child.send({ finish: b });
  const done = await snapshot([], onlyB.revision);
  assert.deepEqual(done.ends.map(event => [event.id, event.outcome]), [[a, 'completed'], [b, 'completed']]);
  assert.equal(done.epoch, idle.epoch);
  const launch = path.join(root, a + '.launch.json');
  await api('chat', { id: a, text: 'use changed settings' });
  const refreshed = JSON.parse(await fs.readFile(launch, 'utf8'));
  assert.equal(refreshed[refreshed.indexOf('--resume') + 1], a);
  const again = await snapshot([a]);
  child.send({ finish: a });
  await snapshot([], again.revision);
  await fs.unlink(launch);
  await api('chat', { id: a, text: 'reuse unchanged settings' });
  await assert.rejects(fs.stat(launch), { code: 'ENOENT' });
  const unchanged = await snapshot([a]);
  child.send({ finish: a });
  await snapshot([], unchanged.revision);
  const stats = await api('workbench-status?conv=' + a + '&timingOnly=1');
  assert.equal(stats.recent.at(-1).reused, true);
  assert.equal(stats.recent.at(-1).outcome, 'completed');
  assert.equal(stats.recent.at(-1).clientPrepMs, null);
  assert.ok(stats.recent.at(-1).totalMs >= 0);
  assert.doesNotMatch(JSON.stringify(stats), /unchanged settings|fake-changed/);
  for (const partial of [false, true]) {
    const { id } = await api('conversation', { cwd: workspace });
    await api('chat', { id, text: '测试失败历史' });
    const active = await snapshot([id]);
    child.send({ finish: id, failure: '测试失败原因', partial });
    await snapshot([], active.revision);
    const history = await api('conversation?id=' + id + '&limit=30&light=1');
    assert.equal(history.messages.length, partial ? 2 : 1);
    assert.match(history.messages[0].meta.error, /测试失败原因/);
    assert.ok(history.messages[0].id);
    if (partial) assert.equal(history.messages[1].blocks[0].text, '已有内容');
  }

  // The App status pill reads the current action from the snapshot, and the edge
  // interject/stop window must stay for the rest of a turn that has used phone tools.
  async function waitSnapshot(check, label) {
    let state = await api('phone/current');
    for (let i = 0; !check(state) && i < 100; i++) {
      await delay(20);
      state = await api('phone/current');
    }
    assert.ok(check(state), label + ': ' + JSON.stringify(state));
    return state;
  }
  const { id: c } = await api('conversation', { cwd: workspace });
  await api('chat', { id: c, text: '操作手机' });
  const thinking = await waitSnapshot(s => s.count === 1 && s.id === c && s.status === '正在思考'
    && Array.isArray(s.phoneUsedIds) && s.phoneUsedIds.length === 0, 'initial thinking status');
  assert.ok(thinking.statusTurn);
  child.send({ finish: c, tool: { id: 'tu-phone', name: 'mcp__phone__phone_ui', input: {} } });
  const acting = await waitSnapshot(s => s.status === '操作手机中' && s.phoneUsedIds.includes(c), 'phone tool status');
  assert.ok(acting.statusSeq >= thinking.statusSeq);
  child.send({ finish: c, toolDone: 'tu-phone' });
  await waitSnapshot(s => s.status === '正在思考' && s.phoneUsedIds.includes(c), 'phone tool finished but turn continues');
  child.send({ finish: c, tool: { id: 'tu-bash', name: 'Bash', input: { command: 'ls' } } });
  const running = await waitSnapshot(s => s.status === '运行命令' && s.phoneUsedIds.includes(c), 'bash status keeps phone-used flag');
  assert.ok(running.statusSeq > acting.statusSeq);
  child.send({ finish: c, toolDone: 'tu-bash' });
  await waitSnapshot(s => s.status === '正在思考' && s.phoneUsedIds.includes(c), 'thinking again keeps phone-used flag');
  child.send({ finish: c });
  const doneC = await snapshot([]);
  assert.equal(doneC.status, '');
  assert.deepEqual(doneC.phoneUsedIds, []);
});
