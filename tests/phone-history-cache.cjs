'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

test('packaged phone parser resumes appends and retains only page-level metadata work', async t => {
  const assets = process.env.WORKBENCH_PHONE_ASSETS || path.join(__dirname, '../android/app/assets/phone');
  const source = await fs.readFile(path.join(assets, 'server.js'), 'utf8');
  const parserCode = source.slice(source.indexOf('function createTranscriptParser()'), source.indexOf('function handoffMessages('));
  let lines = 0, lookups = 0;
  const records = new Proxy({}, { get() { lookups++; return { convId: 'test', error: 'fixture' }; } });
  const hydrate = vm.runInNewContext(source.slice(source.indexOf('function withTurnMeta('), source.indexOf('function trimText('))
    + '\nwithTurnMeta', { loadTurnMeta: () => records });
  const parser = vm.runInNewContext(parserCode + '\ncreateTranscriptParser');
  const { createTranscriptCache } = require(path.join(assets, 'transcript-cache.js'));
  const cache = createTranscriptCache(() => {
    const p = parser();
    return { snapshot: p.snapshot, line(raw) { if (raw) lines++; p.line(raw); } };
  });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-phone-history-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'conversation.jsonl');
  const record = i => JSON.stringify({ type: 'assistant', message: { id: String(i), content: [{ type: 'text', text: '消息' + i }] } });
  await fs.writeFile(file, Array.from({ length: 4000 }, (_, i) => record(i)).join('\n') + '\n');
  assert.equal((await cache.read(file)).messages.length, 4000);
  await fs.appendFile(file, record(4000) + '\n');
  const { messages } = await cache.read(file);
  assert.equal(lines, 4001);
  assert.equal(hydrate(messages.slice(-20), 'test').length, 20);
  assert.equal(lookups, 20);
  assert.equal(messages.at(-1).meta, undefined);
  await fs.writeFile(file, record(9).slice(0, -2));
  assert.equal((await cache.read(file)).messages.length, 0);
  await fs.appendFile(file, record(9).slice(-2) + '\n');
  assert.equal((await cache.read(file)).messages[0].id, '9');
});
