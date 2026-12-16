'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const assets = process.env.WORKBENCH_PHONE_ASSETS || path.join(__dirname, '../android/app/assets/phone');
const source = fs.readFileSync(path.join(assets, 'server.js'), 'utf8');
const { cliSettingsRevision } = require(path.join(assets, 'deepseek-gateway.js'));

function section(start, end) {
  const i = source.indexOf(start), j = source.indexOf(end, i);
  assert.ok(i >= 0 && j > i, start);
  return source.slice(i, j);
}

// Exercise the generated phone runner up to spawn without starting a model or touching a user profile.
const launch = new vm.Script(
  section('function writeLaunchSettings(', 'function loadOrCreateToken(') +
  section('const gatewayBase = deepseekGatewayBase();', 'this.child = child;')
);

test('phone sessions skip WebFetch preflight with or without a document gateway', () => {
  const profile = Object.freeze({ skipWebFetchPreflight: false });
  assert.equal(cliSettingsRevision(profile), cliSettingsRevision({}));
  for (const base of ['', 'http://127.0.0.1:4713/anthropic']) {
    for (const file of [false, true]) {
      const child = new EventEmitter(), files = new Map(), args = [];
      launch.runInNewContext({
        args, file, conv: {}, uiMode: 'manual', id: 'test', DATA_DIR: 'data',
        crypto: require('node:crypto'), path, process: { pid: 1 }, launchSettingsFiles: new Set(),
        fs: {
          mkdirSync() {},
          writeFileSync: (name, data) => files.set(name, JSON.parse(data)),
          unlinkSync: name => files.delete(name)
        },
        deepseekGatewayBase: () => base, deepseekGatewayConfig: () => null,
        cliSettingsRevision, readClaudeSettings: () => profile, spawnClaude: () => child
      });
      assert.ok(args.includes(file ? '--resume' : '--session-id'));
      assert.equal(args.filter(a => a === '--settings').length, 1);
      const settings = files.get(args[args.indexOf('--settings') + 1]);
      const expected = { skipWebFetchPreflight: true };
      if (base) expected.env = { ANTHROPIC_BASE_URL: base, WORKBENCH_DOCUMENT_CONSENT: 'required' };
      assert.deepEqual(settings, expected);
      child.emit('close');
      assert.equal(files.size, 0);
    }
  }
});
