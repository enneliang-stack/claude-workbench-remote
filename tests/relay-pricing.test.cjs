'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRelayPricing } = require('../server/relay-pricing.js');

function fixture(fetchImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-relay-pricing-'));
  const settingsFile = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: 'https://relay.example.com',
    ANTHROPIC_AUTH_TOKEN: 'sk-relay-key-0123456789',
    ANTHROPIC_MODEL: 'deepseek-v4.1-flash'
  } }));
  const readClaudeSettings = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  const rp = createRelayPricing({
    dataDir: dir,
    readClaudeSettings,
    isDeepSeekBase: value => /(?:^|\.)deepseek\.com$/i.test(new URL(value).hostname),
    fetchImpl
  });
  return { dir, rp, settingsFile, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('非官方 Key 计费设置与模型列表的规范化、校验与同步', () => {
  const { rp, cleanup } = fixture();
  try {
    const cur = rp.currentApiKeyState();
    assert.equal(cur.provider, 'relay');
    const { keys } = rp.deepseekKeyStore();
    const entry = keys.find(e => e.id === cur.id);
    assert.ok(entry, '当前 Key 应自动进入本机 Key 记录');
    assert.deepEqual(entry.models, ['deepseek-v4.1-flash']);
    assert.deepEqual(entry.billing, { mode: 'auto' });

    assert.deepEqual(rp.parseRelayBilling({ mode: 'manual', currency: 'USD', rates: { input: 1, cacheRead: 0.5, cacheWrite: 1, output: 2 } }, true),
      { billing: { mode: 'manual', currency: 'USD', rates: { input: 1, cacheRead: 0.5, cacheWrite: 1, output: 2 } } });
    assert.deepEqual(rp.parseRelayBilling({ mode: 'official_multiplier', multiplier: 0.5 }, true),
      { billing: { mode: 'official_multiplier', multiplier: 0.5 } });
    assert.deepEqual(rp.parseRelayBilling({ mode: 'auto', group: ' cheap\u0001 ' }, true),
      { billing: { mode: 'auto', group: 'cheap' } });
    assert.equal(rp.parseRelayBilling({ mode: 'manual', rates: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } }, true).error,
      '手动单价不能全部为 0。');
    assert.equal(rp.parseRelayBilling({ mode: 'manual', rates: { input: 1, cacheRead: 1, cacheWrite: 1 } }, true).error,
      '手动单价需要填写有效的非负数字（每百万 token）。');
    assert.equal(rp.parseRelayBilling({ mode: 'bogus' }, true).error, '计费方式无效。');
    assert.equal(rp.parseRelayBilling(null, true).error, '缺少计费设置。');
    assert.equal(rp.parseRelayBilling({ mode: 'auto', group: 1 }, true).error, '站点分组格式不正确。');

    assert.deepEqual(rp.parseRelayModels(['deepseek-v4.1-flash', 'deepseek-flash', 'deepseek-flash'], 'deepseek-v4.1-flash'),
      { models: ['deepseek-v4.1-flash', 'deepseek-flash'] });
    assert.deepEqual(rp.parseRelayModels(undefined, 'deepseek-v4.1-flash'), { models: ['deepseek-v4.1-flash'] });
    assert.equal(rp.parseRelayModels([], 'deepseek-v4.1-flash').error, '请至少勾选一个模型。');
    assert.equal(rp.parseRelayModels(['bad model'], 'deepseek-v4.1-flash').error, '模型 ID 格式不正确，不能包含空格或换行。');
    assert.equal(rp.parseRelayModels({ a: 1 }, 'deepseek-v4.1-flash').error, '模型列表格式不正确。');
  } finally { cleanup(); }
});

test('站点价自动识别支持分组倍率与线性 tiered_expr 表达式', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/api/pricing')) {
      return {
        ok: true, status: 200,
        arrayBuffer: async () => Buffer.from(JSON.stringify({
          data: [
            { model_name: 'deepseek-v4.1-flash', quota_type: 0, model_ratio: 0.5, completion_ratio: 1, cache_ratio: 0.1, enable_groups: ['cheap', 'default'] },
            { model_name: 'expr-model', quota_type: 0, billing_mode: 'tiered_expr', billing_expr: 'tier("标准", p * 2 + c * 8 + cr * 0.2)', enable_groups: ['default'] }
          ],
          group_ratio: { cheap: 0.6, default: 1 },
          usable_group: { cheap: { desc: '福利组｜仅 Flash' }, default: { desc: '标准组｜全系' } }
        })), headers: { get: () => null }
      };
    }
    if (String(url).endsWith('/api/status')) {
      return {
        ok: true, status: 200,
        arrayBuffer: async () => Buffer.from(JSON.stringify({ data: { quota_per_unit: 500000, quota_display_type: 'CNY', usd_exchange_rate: 7 } })),
        headers: { get: () => null }
      };
    }
    return { ok: false, status: 404, headers: { get: () => null } };
  };
  const { rp, cleanup } = fixture(fetchImpl);
  try {
    const detected = await rp.probeRelayPricing('https://relay.example.com', 'sk-relay-key-0123456789', 'deepseek-v4.1-flash', 'cheap');
    assert.equal(detected.ok, true);
    assert.equal(detected.detected, true);
    assert.deepEqual(detected.groups.map(g => g.id), ['cheap', 'default']);
    assert.equal(detected.pricing.group, 'cheap');
    assert.equal(detected.pricing.currency, 'CNY');
    assert.deepEqual(detected.pricing.rates, { input: 4.2, cacheRead: 0.42, cacheWrite: 4.2, output: 4.2 });

    const expr = await rp.probeRelayPricing('https://relay.example.com', 'sk-relay-key-0123456789', 'expr-model', 'default');
    assert.equal(expr.ok, true);
    assert.deepEqual(expr.pricing.rates, { input: 14, cacheRead: 1.4, cacheWrite: 14, output: 56 });

    // 写入手动单价后解析结果与电脑端一致，并带出已勾选模型的 byModel
    const { keys } = rp.deepseekKeyStore();
    const entry = keys.find(e => e.id === rp.currentApiKeyState().id);
    entry.billing = { mode: 'manual', currency: 'USD', rates: { input: 1, cacheRead: 0.5, cacheWrite: 1, output: 2 } };
    entry.models = ['deepseek-v4.1-flash', 'deepseek-flash'];
    rp.writeDeepSeekKeyStore(keys);
    const manual = await rp.resolveRelayPricing(entry);
    assert.equal(manual.mode, 'manual');
    assert.deepEqual(manual.rates, { input: 1, cacheRead: 0.5, cacheWrite: 1, output: 2 });
    const turn = rp.currentTurnBilling('deepseek-v4.1-flash');
    assert.equal(turn.mode, 'manual');
    assert.equal(turn.currency, 'USD');
    assert.ok(calls.some(u => u.endsWith('/api/pricing')));
  } finally { cleanup(); }
});
