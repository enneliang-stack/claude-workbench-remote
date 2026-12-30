'use strict';

/**
 * 手机本机服务端：非官方 API Key 的本地记录、非官方计费标准与站点价（new-api / one-api）。
 * 逻辑与电脑端 server.js 保持一致；手机端多 Key 元数据由 App 原生侧管理，通过
 * POST /api/deepseek-key/billing 同步到本模块维护的 data/deepseek-keys.json。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

function createRelayPricing({ dataDir, readClaudeSettings, isDeepSeekBase, fetchImpl } = {}) {
  const fetch = (...args) => (fetchImpl || globalThis.fetch)(...args);

const DEEPSEEK_KEYS_FILE = path.join(dataDir, 'deepseek-keys.json');
const DEEPSEEK_KEYS_MAX = 20;

function deepseekKeyHint(key) {
  const token = String(key || '').trim();
  return token.length >= 8 ? '尾号 ' + token.slice(-4) : '';
}

/** 按给定 settings 的环境变量找到当前使用的非官方 Key 记录（用于列出它勾选的模型）。 */
function relayKeyEntryForSettings(settings) {
  const s = settings || readClaudeSettings();
  const env = s.env || {};
  const rawBase = String(env.ANTHROPIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
  if (!rawBase || !key || isDeepSeekBase(rawBase)) return null;
  const base = normalizeRelayBaseUrl(rawBase);
  if (base.error) return null;
  const id = deepseekKeyId(key, base.baseUrl);
  return readDeepSeekKeyStore().find(e => e.id === id) || null;
}

/** 官方 Key 用 Key 本身算 id；非官方 Key 把接口地址也算进去，同一把 Key 配不同中转站互不覆盖。 */
function deepseekKeyId(key, baseUrl = '') {
  const material = baseUrl ? String(baseUrl) + '\0' + String(key) : String(key);
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 12);
}

/** 规范化非官方接口地址：http(s) 必填，去掉末尾斜杠以及误填的 /v1 或 /v1/messages（CLI 会自己拼 /v1/messages）。 */
function normalizeRelayBaseUrl(value) {
  const text = String(value || '').trim();
  if (!text) return { error: '请填写接口地址（Base URL）。' };
  if (!/^https?:\/\//i.test(text)) return { error: '接口地址需要以 http:// 或 https:// 开头。' };
  let url;
  try { url = new URL(text); } catch { return { error: '接口地址格式不正确。' }; }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) return { error: '接口地址格式不正确。' };
  if (url.username || url.password) return { error: '接口地址里不要包含用户名或密码。' };
  if (isDeepSeekBase(url.origin)) return { error: '这是 DeepSeek 官方地址，请切换到「官方 Key」并只填 Key。' };
  let pathname = url.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/v1\/messages$/i, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
  const baseUrl = url.origin + pathname;
  if (baseUrl.length > 300) return { error: '接口地址太长。' };
  return { baseUrl };
}

function cleanRelayModel(value) {
  const model = String(value || '').trim();
  if (!model) return { error: '请填写模型 ID。' };
  if (model.length > 200 || /[\s\u0000-\u001f\u007f]/.test(model)) return { error: '模型 ID 格式不正确，不能包含空格或换行。' };
  return { model };
}

const RELAY_MODELS_MAX = 100;

/** 规范化非官方 Key 保存的模型列表：去掉重复项，并确保默认模型在列表里。 */
function normalizeRelayModels(value, primary = '') {
  const out = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const clean = cleanRelayModel(item);
      if (clean.error || out.includes(clean.model)) continue;
      out.push(clean.model);
      if (out.length >= RELAY_MODELS_MAX) break;
    }
  }
  const p = cleanRelayModel(primary);
  if (!p.error && !out.includes(p.model)) {
    if (out.length >= RELAY_MODELS_MAX) out.length = RELAY_MODELS_MAX - 1;
    out.unshift(p.model);
  }
  return out;
}

function parseRelayModels(value, primary) {
  if (value == null) return { models: [primary] };
  if (!Array.isArray(value)) return { error: '模型列表格式不正确。' };
  const models = [];
  for (const item of value) {
    if (typeof item !== 'string') return { error: '模型列表格式不正确。' };
    const clean = cleanRelayModel(item);
    if (clean.error) return { error: clean.error };
    if (!models.includes(clean.model)) models.push(clean.model);
    if (models.length > RELAY_MODELS_MAX) return { error: '模型数量过多，最多保存 ' + RELAY_MODELS_MAX + ' 个。' };
  }
  if (!models.length) return { error: '请至少勾选一个模型。' };
  const cleanPrimary = cleanRelayModel(primary);
  if (!cleanPrimary.error && !models.includes(cleanPrimary.model)) {
    if (models.length >= RELAY_MODELS_MAX) return { error: '模型数量过多，最多保存 ' + RELAY_MODELS_MAX + ' 个。' };
    models.unshift(cleanPrimary.model);
  }
  return { models };
}

function relayKeyFormatError(key) {
  if (!key) return '请先粘贴 API Key。';
  if (key.length > 512 || /[\s\u0000-\u001f\u007f]/.test(key)) return 'Key 格式看起来不对：不能包含空格或换行。';
  return '';
}

/** 当前 settings.json 里正在使用的 API Key（官方或非官方）；未配置或地址无效时返回 null。 */
function currentApiKeyState() {
  const env = readClaudeSettings()?.env || {};
  const base = String(env.ANTHROPIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const token = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
  if (!token || !base) return null;
  if (isDeepSeekBase(base)) return { key: token, provider: 'official', id: deepseekKeyId(token) };
  const normalized = normalizeRelayBaseUrl(base);
  if (normalized.error) return null;
  const model = String(
    env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_SONNET_MODEL || env.ANTHROPIC_DEFAULT_HAIKU_MODEL ||
    env.ANTHROPIC_DEFAULT_OPUS_MODEL || ''
  ).trim();
  return {
    key: token, provider: 'relay', baseUrl: normalized.baseUrl, model,
    id: deepseekKeyId(token, normalized.baseUrl)
  };
}

/** 当前 Key 的脱敏信息；不把密钥发回页面。 */
function deepseekKeyInfo() {
  const cur = currentApiKeyState();
  if (!cur) return { configured: false, hint: '', provider: '' };
  const info = { configured: true, hint: deepseekKeyHint(cur.key), provider: cur.provider };
  if (cur.provider === 'relay') {
    info.baseUrl = cur.baseUrl;
    info.model = cur.model;
    const entry = readDeepSeekKeyStore().find(e => e.id === cur.id);
    info.models = normalizeRelayModels(entry?.models, cur.model);
    info.billing = normalizeRelayBilling(entry?.billing);
  }
  return info;
}

function readDeepSeekKeyStore() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(DEEPSEEK_KEYS_FILE, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }
  const out = [];
  for (const item of Array.isArray(raw?.keys) ? raw.keys : []) {
    const key = typeof item?.key === 'string' ? item.key.trim() : '';
    if (!key) continue;
    const addedAt = Number.isFinite(item.addedAt) ? item.addedAt : 0;
    if (item?.provider === 'relay') {
      const base = normalizeRelayBaseUrl(item.baseUrl);
      const model = typeof item.model === 'string' ? item.model.trim() : '';
      if (base.error || !model) continue;
      const id = deepseekKeyId(key, base.baseUrl);
      if (out.some(e => e.id === id)) continue;
      out.push({
        id, key, addedAt, provider: 'relay', baseUrl: base.baseUrl, model,
        models: normalizeRelayModels(item.models, model),
        billing: normalizeRelayBilling(item.billing)
      });
    } else {
      const id = deepseekKeyId(key);
      if (out.some(e => e.id === id)) continue;
      out.push({ id, key, addedAt });
    }
  }
  return out;
}

function writeDeepSeekKeyStore(keys) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = DEEPSEEK_KEYS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, keys }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, DEEPSEEK_KEYS_FILE);
  } catch (e) {
    console.warn('[api-key] 保存 Key 列表失败：' + e.message);
  }
}

function prependDeepSeekKey(keys, key, relay = null) {
  const entry = relay
    ? { id: deepseekKeyId(key, relay.baseUrl), key, addedAt: Date.now(), provider: 'relay', baseUrl: relay.baseUrl, model: relay.model,
        models: normalizeRelayModels(relay.models, relay.model),
        billing: normalizeRelayBilling(relay.billing) }
    : { id: deepseekKeyId(key), key, addedAt: Date.now() };
  keys.unshift(entry);
  if (keys.length > DEEPSEEK_KEYS_MAX) keys.length = DEEPSEEK_KEYS_MAX;
}

function rememberDeepSeekKey(key, relay = null) {
  const clean = String(key || '').trim();
  if (!clean) return;
  const id = relay ? deepseekKeyId(clean, relay.baseUrl) : deepseekKeyId(clean);
  const keys = readDeepSeekKeyStore();
  const existing = keys.find(e => e.id === id);
  if (existing) {
    // 同一把非官方 Key 改了模型或计费设置：更新记录即可
    const billing = relay ? normalizeRelayBilling(relay.billing) : null;
    const models = relay ? normalizeRelayModels(relay.models, relay.model) : null;
    if (relay && (existing.baseUrl !== relay.baseUrl || existing.model !== relay.model ||
        JSON.stringify(existing.models || []) !== JSON.stringify(models) ||
        JSON.stringify(existing.billing || { mode: 'auto' }) !== JSON.stringify(billing))) {
      existing.baseUrl = relay.baseUrl;
      existing.model = relay.model;
      existing.models = models;
      existing.billing = billing;
      writeDeepSeekKeyStore(keys);
    }
    return;
  }
  prependDeepSeekKey(keys, clean, relay);
  writeDeepSeekKeyStore(keys);
}

/** 读取 Key 列表，并把 settings.json 里正在用的 Key 补进列表（升级前保存或手动切换过的）。 */
function deepseekKeyStore() {
  const keys = readDeepSeekKeyStore();
  const cur = currentApiKeyState();
  const activeId = cur ? cur.id : '';
  // 非官方记录必须有模型才能保存和切回；手动配置缺模型时先不自动补进列表
  const migratable = cur && (cur.provider === 'official' || !!cur.model);
  if (migratable && !keys.some(e => e.id === activeId)) {
    prependDeepSeekKey(keys, cur.key, cur.provider === 'relay'
      ? { baseUrl: cur.baseUrl, model: cur.model, models: [cur.model], billing: { mode: 'auto' } } : null);
    writeDeepSeekKeyStore(keys);
  }
  return { keys, activeId };
}

function relayFetchError(e) {
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return { state: 'Timeout', message: '验证超时，接口响应太慢，请稍后重试。' };
  }
  return { state: 'Network', message: '无法连接接口地址，请检查地址和网络后重试。' };
}

// 工作台内置的 fetch（tools/net.js）不会自动解压响应；中转站可能强制返回 gzip，这里按 Content-Encoding 解压。
async function readRelayText(res) {
  let buf;
  if (typeof res.arrayBuffer === 'function') buf = Buffer.from(await res.arrayBuffer());
  else buf = Buffer.from(await res.text(), 'utf8');
  const encoding = String(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-encoding') : '')
    .trim().toLowerCase();
  if (encoding === 'gzip' || encoding === 'x-gzip') buf = zlib.gunzipSync(buf);
  else if (encoding === 'deflate') {
    try { buf = zlib.inflateSync(buf); } catch { buf = zlib.inflateRawSync(buf); }
  } else if (encoding === 'br') buf = zlib.brotliDecompressSync(buf);
  return buf.toString('utf8');
}

async function readRelayJson(res) {
  return JSON.parse(await readRelayText(res));
}

// ---------------------------------------------------------------- 非官方 Key 计费标准

// 站点计价按 origin 缓存：new-api / one-api 系的 /api/pricing + /api/status 是通用公开接口；
// 没有该接口或模型不在价目表里的站点由界面改用手动单价 / 官方价折扣，不套用官方价。
const RELAY_PRICING_TTL = 10 * 60 * 1000;
const RELAY_PRICING_MAX_ORIGINS = 20;
const relayPricingCache = new Map();
const relayPricingInflight = new Map();

function relayPricingNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeRelayBilling(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { mode: 'auto' };
  if (value.mode === 'manual') {
    const src = value.rates && typeof value.rates === 'object' ? value.rates : {};
    const input = relayPricingNumber(src.input);
    const cacheRead = relayPricingNumber(src.cacheRead);
    const cacheWrite = relayPricingNumber(src.cacheWrite);
    const output = relayPricingNumber(src.output);
    if ([input, cacheRead, cacheWrite, output].some(v => v == null)) return { mode: 'auto' };
    if (![input, cacheRead, cacheWrite, output].some(v => v > 0)) return { mode: 'auto' };
    if (Math.max(input, cacheRead, cacheWrite, output) > 1e9) return { mode: 'auto' };
    return {
      mode: 'manual', currency: value.currency === 'USD' ? 'USD' : 'CNY',
      rates: { input, cacheRead, cacheWrite, output }
    };
  }
  if (value.mode === 'official_multiplier') {
    const m = Number(value.multiplier);
    if (!Number.isFinite(m) || m <= 0 || m > 1000) return { mode: 'auto' };
    return { mode: 'official_multiplier', multiplier: Math.round(m * 1e6) / 1e6 };
  }
  const group = typeof value.group === 'string'
    ? value.group.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : '';
  return group ? { mode: 'auto', group } : { mode: 'auto' };
}

function parseRelayBilling(value, required = false) {
  if (value == null) return required ? { error: '缺少计费设置。' } : { billing: { mode: 'auto' } };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: '计费设置格式不正确。' };
  if (value.mode === 'manual') {
    const src = value.rates && typeof value.rates === 'object' ? value.rates : {};
    const rates = {};
    for (const key of ['input', 'cacheRead', 'cacheWrite', 'output']) {
      const n = Number(src[key]);
      if (!Number.isFinite(n) || n < 0 || n > 1e9) return { error: '手动单价需要填写有效的非负数字（每百万 token）。' };
      rates[key] = n;
    }
    if (!Object.values(rates).some(n => n > 0)) return { error: '手动单价不能全部为 0。' };
    return { billing: { mode: 'manual', currency: value.currency === 'USD' ? 'USD' : 'CNY', rates } };
  }
  if (value.mode === 'official_multiplier') {
    const m = Number(value.multiplier);
    if (!Number.isFinite(m) || m <= 0 || m > 1000) return { error: '官方价倍率需要是大于 0 且不超过 1000 的数字。' };
    return { billing: { mode: 'official_multiplier', multiplier: Math.round(m * 1e6) / 1e6 } };
  }
  if (value.mode !== 'auto') return { error: '计费方式无效。' };
  if (value.group != null && typeof value.group !== 'string') return { error: '站点分组格式不正确。' };
  const group = typeof value.group === 'string'
    ? value.group.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : '';
  return { billing: group ? { mode: 'auto', group } : { mode: 'auto' } };
}

function relayCurrencyFromStatus(status) {
  const perUnit = Number(status?.quota_per_unit) > 0 ? Number(status.quota_per_unit) : 500000;
  const type = String(status?.quota_display_type || 'USD').trim().toUpperCase();
  if (type === 'CNY') {
    const r = Number(status?.usd_exchange_rate);
    return { currency: 'CNY', symbol: '¥', rate: Number.isFinite(r) && r > 0 ? r : 1, quotaPerUnit: perUnit };
  }
  if (type === 'CUSTOM') {
    const r = Number(status?.custom_currency_exchange_rate);
    return {
      currency: 'CUSTOM', symbol: String(status?.custom_currency_symbol || '').trim() || '¤',
      rate: Number.isFinite(r) && r > 0 ? r : 1, quotaPerUnit: perUnit
    };
  }
  return { currency: 'USD', symbol: '$', rate: 1, quotaPerUnit: perUnit };
}

function relayGroupLabel(id, desc) {
  const text = typeof desc === 'string' ? desc.trim()
    : (desc && typeof desc === 'object' && typeof desc.desc === 'string' ? desc.desc.trim() : '');
  if (!text) return String(id);
  const head = text.split(/[｜|:：]/)[0].trim();
  return head && head.length <= 24 ? head : String(id);
}

const RELAY_BILLING_EXPR_VARS = new Set(['p', 'c', 'cr', 'cc', 'cc1h', 'cc12h']);
const RELAY_BILLING_EXPR_MEDIA_VARS = new Set(['img', 'img_cr', 'img_o', 'ai', 'ao']);

function relayBillingExprMessage(kind) {
  if (kind === 'fixed') return '该模型按次计费，暂不支持用 token 估算，可改用手动单价。';
  if (kind === 'conditional') return '该模型按上下文长度或请求条件分档计费，暂不支持自动估算，可改用手动单价。';
  if (kind === 'media') return '该模型按图片/音频等用量计费，暂不支持用 token 估算，可改用手动单价。';
  return '该模型使用复杂计费表达式，暂不支持自动估算，可改用手动单价。';
}

/**
 * 解析 new-api 的 tiered_expr 线性计费表达式（系数为美元/百万 token）。
 * 支持 tier("名称", p * 价格 + c * 价格 + cr * ... + cc * ... + cc1h * ... + cc12h * ...)
 * 以及加减、乘除常数和括号；分档条件、按次 fixed、图片/音频变量留给手动计价。
 */
function parseRelayLinearBillingExpr(expr) {
  const src = String(expr || '').trim();
  if (!src) return { ok: false, kind: 'complex' };
  let pos = 0;
  const vars = new Set();
  const fail = kind => { throw { __relayBillingExpr: kind }; };
  const blank = () => ({ k: 0, v: {}, hasSymbol: false });
  const constant = n => ({ k: n, v: {}, hasSymbol: false });
  const add = (a, b) => {
    const out = { k: a.k + b.k, v: { ...a.v }, hasSymbol: a.hasSymbol || b.hasSymbol };
    for (const [name, n] of Object.entries(b.v)) out.v[name] = (out.v[name] || 0) + n;
    return out;
  };
  const sub = (a, b) => {
    const out = { k: a.k - b.k, v: { ...a.v }, hasSymbol: a.hasSymbol || b.hasSymbol };
    for (const [name, n] of Object.entries(b.v)) out.v[name] = (out.v[name] || 0) - n;
    return out;
  };
  const scale = (a, n) => {
    const out = { k: a.k * n, v: {}, hasSymbol: a.hasSymbol };
    for (const [name, c] of Object.entries(a.v)) out.v[name] = c * n;
    return out;
  };
  const multiply = (a, b) => {
    if (a.hasSymbol && b.hasSymbol) fail('complex');
    if (a.hasSymbol) return scale(a, b.k);
    if (b.hasSymbol) return scale(b, a.k);
    return constant(a.k * b.k);
  };
  const divide = (a, b) => {
    if (b.hasSymbol || b.k === 0) fail('complex');
    return scale(a, 1 / b.k);
  };
  const skip = () => { while (pos < src.length && /\s/.test(src[pos])) pos++; };
  const parseNumber = () => {
    skip();
    const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(pos));
    if (!m) return null;
    pos += m[0].length;
    const n = Number(m[0]);
    if (!Number.isFinite(n)) fail('complex');
    return n;
  };
  let parseSum;
  const parsePrimary = () => {
    skip();
    const ch = src[pos];
    if (!ch) fail('complex');
    if (ch === '(') {
      pos++;
      const inner = parseSum();
      skip();
      if (src[pos] !== ')') fail('complex');
      pos++;
      return inner;
    }
    if (/[0-9.]/.test(ch)) {
      const n = parseNumber();
      if (n == null) fail('complex');
      return constant(n);
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(pos));
      pos += m[0].length;
      const name = m[0];
      if (name === 'tier') {
        skip();
        if (src[pos] !== '(') fail('complex');
        pos++;
        skip();
        const quote = src[pos];
        if (quote !== '"' && quote !== "'") fail('complex');
        pos++;
        while (pos < src.length && src[pos] !== quote) {
          if (src[pos] === '\\' && pos + 1 < src.length) pos += 2;
          else pos++;
        }
        if (src[pos] !== quote) fail('complex');
        pos++;
        skip();
        if (src[pos] !== ',') fail('complex');
        pos++;
        const inner = parseSum();
        skip();
        if (src[pos] !== ')') fail('complex');
        pos++;
        return inner;
      }
      if (name === 'fixed') fail('fixed');
      if (name === 'len') fail('conditional');
      if (RELAY_BILLING_EXPR_VARS.has(name)) {
        vars.add(name);
        const lin = blank();
        lin.v[name] = 1;
        lin.hasSymbol = true;
        return lin;
      }
      if (RELAY_BILLING_EXPR_MEDIA_VARS.has(name)) fail('media');
      if (['param', 'header', 'has', 'hour', 'minute', 'weekday', 'month', 'day', 'u'].includes(name)) fail('conditional');
      fail('complex');
    }
    if (ch === '?' || ch === '<' || ch === '>' || ch === '=' || ch === '!' || ch === '&' || ch === '|') fail('conditional');
    fail('complex');
  };
  const parseUnary = () => {
    skip();
    if (src[pos] === '+') { pos++; return parseUnary(); }
    if (src[pos] === '-') { pos++; return scale(parseUnary(), -1); }
    return parsePrimary();
  };
  const parseProduct = () => {
    let left = parseUnary();
    for (;;) {
      skip();
      const op = src[pos];
      if (op !== '*' && op !== '/') break;
      pos++;
      const right = parseUnary();
      left = op === '*' ? multiply(left, right) : divide(left, right);
    }
    return left;
  };
  parseSum = () => {
    let left = parseProduct();
    for (;;) {
      skip();
      const op = src[pos];
      if (op !== '+' && op !== '-') break;
      pos++;
      const right = parseProduct();
      left = op === '+' ? add(left, right) : sub(left, right);
    }
    return left;
  };
  try {
    const lin = parseSum();
    skip();
    if (pos < src.length) {
      const rest = src[pos];
      fail((rest === '?' || rest === '<' || rest === '>' || rest === '=' || rest === '!' || rest === '&' || rest === '|') ? 'conditional' : 'complex');
    }
    if (!vars.size || Math.abs(lin.k) > 1e-9) fail('complex');
    for (const n of Object.values(lin.v)) if (!Number.isFinite(n) || n < -1e-9) fail('complex');
    const coef = name => Math.max(0, lin.v[name] || 0);
    const input = coef('p');
    const cacheRead = vars.has('cr') ? coef('cr') : input;
    let cacheWrite;
    if (vars.has('cc')) cacheWrite = coef('cc');
    else if (vars.has('cc1h')) cacheWrite = coef('cc1h');
    else if (vars.has('cc12h')) cacheWrite = coef('cc12h');
    else cacheWrite = input;
    return {
      ok: true,
      usdRates: { input, cacheRead, cacheWrite, output: coef('c') }
    };
  } catch (e) {
    return { ok: false, kind: e && e.__relayBillingExpr ? e.__relayBillingExpr : 'complex' };
  }
}

function normalizeNewApiPricing(payload, statusPayload, origin) {
  const raw = payload && typeof payload === 'object' ? payload : null;
  let list = null;
  if (Array.isArray(raw?.data)) list = raw.data;
  else if (Array.isArray(raw?.models)) list = raw.models;
  else if (Array.isArray(raw)) list = raw;
  else if (raw?.data && typeof raw.data === 'object') {
    if (Array.isArray(raw.data.models)) list = raw.data.models;
    else {
      const entries = Object.entries(raw.data).filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v));
      if (entries.length) list = entries.map(([name, v]) => ({ model_name: v.model_name || name, ...v }));
    }
  }
  if (!list) return null;
  const groupRatio = raw.group_ratio && typeof raw.group_ratio === 'object' ? raw.group_ratio
    : raw.data?.group_ratio && typeof raw.data.group_ratio === 'object' ? raw.data.group_ratio : {};
  const usableGroup = raw.usable_group && typeof raw.usable_group === 'object' ? raw.usable_group
    : raw.data?.usable_group && typeof raw.data.usable_group === 'object' ? raw.data.usable_group : {};
  const groupIds = [];
  for (const g of Object.keys(groupRatio)) if (!groupIds.includes(g)) groupIds.push(g);
  for (const g of Object.keys(usableGroup)) if (!groupIds.includes(g)) groupIds.push(g);
  for (const item of list) {
    if (!Array.isArray(item?.enable_groups)) continue;
    for (const g of item.enable_groups) {
      if (typeof g === 'string' && g && !groupIds.includes(g)) groupIds.push(g);
    }
  }
  if (!groupIds.length) groupIds.push('default');
  const groups = {};
  for (const g of groupIds) {
    const ratio = relayPricingNumber(groupRatio[g]);
    const desc = typeof usableGroup[g] === 'string' ? usableGroup[g]
      : (usableGroup[g] && typeof usableGroup[g].desc === 'string' ? usableGroup[g].desc : '');
    groups[g] = {
      id: g, ratio: ratio == null ? 1 : ratio, desc,
      label: relayGroupLabel(g, usableGroup[g])
    };
  }
  const autoGroups = Array.isArray(raw.auto_groups)
    ? raw.auto_groups.filter(g => typeof g === 'string' && g) : [];
  const models = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.model_name === 'string' ? item.model_name.trim()
      : typeof item.name === 'string' ? item.name.trim()
        : typeof item.model === 'string' ? item.model.trim() : '';
    if (!name) continue;
    const enableGroups = Array.isArray(item.enable_groups) && item.enable_groups.length
      ? item.enable_groups.filter(g => typeof g === 'string' && g) : groupIds.slice();
    const quotaType = Number(item.quota_type);
    const modelPrice = relayPricingNumber(item.model_price);
    const billingMode = typeof item.billing_mode === 'string' ? item.billing_mode.trim().toLowerCase() : '';
    const billingExpr = typeof item.billing_expr === 'string' ? item.billing_expr.trim() : '';
    const ratio = relayPricingNumber(item.model_ratio);
    let unsupported = '';
    let exprRates = null;
    if (quotaType === 1 || (modelPrice != null && modelPrice > 0)) {
      unsupported = relayBillingExprMessage('fixed');
    } else if ((billingMode && !/^(ratio|default|standard)$/.test(billingMode)) || billingExpr) {
      const parsedExpr = parseRelayLinearBillingExpr(billingExpr);
      if (parsedExpr.ok) exprRates = parsedExpr.usdRates;
      else unsupported = relayBillingExprMessage(parsedExpr.kind);
    } else if (ratio == null) {
      unsupported = '站点没有提供该模型的输入倍率，可改用手动单价。';
    }
    if (unsupported) {
      models.push({ name, supported: false, unsupported, groups: enableGroups });
      continue;
    }
    const completion = relayPricingNumber(item.completion_ratio);
    const cache = relayPricingNumber(item.cache_ratio != null ? item.cache_ratio : item.cache_read_ratio);
    const createRaw = item.create_cache_ratio != null ? item.create_cache_ratio : item.cache_creation_ratio;
    const create = relayPricingNumber(createRaw != null ? createRaw : 1);
    models.push({
      name, supported: true, unsupported: '', groups: enableGroups,
      ratio,
      completionRatio: completion == null ? 1 : completion,
      cacheRatio: cache == null ? 1 : cache,
      createCacheRatio: create == null ? 1 : create,
      ...(exprRates ? { exprRates } : {})
    });
  }
  if (!models.length) return null;
  const cur = relayCurrencyFromStatus(statusPayload);
  return {
    source: 'new-api', origin, fetchedAt: Date.now(), ...cur,
    groups, groupOrder: groupIds, autoGroups, models
  };
}

function matchRelayPricingModel(catalog, model) {
  const raw = String(model || '').trim();
  if (!raw) return null;
  const candidates = [];
  for (const v of [raw, raw.replace(/\[[^\]]*\]$/, '').trim()]) {
    if (v && !candidates.includes(v)) candidates.push(v);
  }
  const lower = candidates.map(v => v.toLowerCase());
  for (const m of catalog.models) {
    if (lower.includes(m.name.toLowerCase())) return m;
  }
  for (const m of catalog.models) {
    const base = m.name.toLowerCase().split('/').pop();
    if (lower.some(v => v.split('/').pop() === base)) return m;
  }
  return null;
}

function relayPricingGroups(catalog, entry) {
  return catalog.groupOrder.map(id => {
    const g = catalog.groups[id];
    return {
      id, label: g.label, desc: g.desc, ratio: g.ratio,
      supported: !entry || !entry.groups.length || entry.groups.includes(id)
    };
  });
}

function buildRelayPricingFromCatalog(catalog, model, group) {
  const entry = matchRelayPricingModel(catalog, model);
  if (!entry) return { ok: false, unsupported: true, error: '站点价目表里没有模型「' + model + '」，可以改用手动单价。' };
  if (!entry.supported) return { ok: false, unsupported: true, error: entry.unsupported };
  const groups = relayPricingGroups(catalog, entry).filter(g => g.supported);
  if (!groups.length) return { ok: false, unsupported: true, error: '站点价目表里没有可用分组，可以改用手动单价。' };
  if (group && !catalog.groups[group]) return { ok: false, unsupported: true, error: '站点没有分组「' + group + '」，可以改用手动单价。' };
  let pick = group;
  if (!pick) {
    pick = catalog.autoGroups.find(g => groups.some(x => x.id === g))
      || (groups.some(x => x.id === 'default') ? 'default' : groups[0].id);
  } else if (!groups.some(x => x.id === pick)) {
    return { ok: false, unsupported: true, error: '分组「' + pick + '」不能使用模型「' + entry.name + '」，请换一个分组或改用手动单价。' };
  }
  const g = catalog.groups[pick];
  const round = n => Math.round(n * 1e8) / 1e8;
  let rates;
  if (entry.exprRates) {
    const factor = g.ratio * catalog.rate;
    const u = entry.exprRates;
    rates = {
      input: round(u.input * factor),
      cacheRead: round(u.cacheRead * factor),
      cacheWrite: round(u.cacheWrite * factor),
      output: round(u.output * factor)
    };
  } else {
    const base = entry.ratio * 1e6 / catalog.quotaPerUnit * g.ratio * catalog.rate;
    rates = {
      input: round(base),
      cacheRead: round(base * entry.cacheRatio),
      cacheWrite: round(base * entry.createCacheRatio),
      output: round(base * entry.completionRatio)
    };
  }
  return {
    ok: true, provider: 'relay', mode: 'auto', source: 'new-api',
    baseUrl: catalog.origin, model: entry.name,
    group: pick, groupLabel: g.label, groupRatio: g.ratio,
    currency: catalog.currency, symbol: catalog.symbol,
    rates,
    label: '站点价'
  };
}

function fixedRelayPricing(billing) {
  if (billing.mode === 'manual') {
    return {
      ok: true, provider: 'relay', mode: 'manual', source: 'manual',
      currency: billing.currency, symbol: billing.currency === 'USD' ? '$' : '¥',
      rates: { ...billing.rates }, label: '手动单价'
    };
  }
  if (billing.mode === 'official_multiplier') {
    return {
      ok: true, provider: 'relay', mode: 'official_multiplier', source: 'official-multiplier',
      multiplier: billing.multiplier, currency: 'CNY', symbol: '¥', label: '官方价折扣'
    };
  }
  return null;
}

function relayPricingHeaders(auth, key) {
  const headers = { accept: 'application/json', 'accept-encoding': 'identity' };
  if (auth && key) headers.authorization = 'Bearer ' + key;
  return headers;
}

async function fetchNewApiPricing(origin, key, force = false) {
  const cached = relayPricingCache.get(origin);
  if (!force && cached && Date.now() - cached.at < RELAY_PRICING_TTL) {
    return { ok: true, catalog: cached.data };
  }
  if (relayPricingInflight.has(origin)) return relayPricingInflight.get(origin);
  const task = (async () => {
    const fetchJson = async (path, auth, timeout) => {
      const res = await fetch(origin + path, {
        method: 'GET', redirect: 'error',
        headers: relayPricingHeaders(auth, key),
        signal: AbortSignal.timeout(timeout)
      });
      if (!res.ok) return { ok: false, status: res.status };
      try { return { ok: true, status: res.status, payload: await readRelayJson(res) }; }
      catch { return { ok: false, status: res.status, bad: true }; }
    };
    let pricing;
    try {
      pricing = await fetchJson('/api/pricing', false, 10000);
      if (!pricing.ok && (pricing.status === 401 || pricing.status === 403) && key) {
        pricing = await fetchJson('/api/pricing', true, 10000);
      }
    } catch (e) {
      const mapped = relayFetchError(e);
      if (cached) return { ok: true, catalog: cached.data, stale: true };
      return { ok: false, error: mapped.state === 'Timeout'
        ? '获取站点计价超时，可以改用手动单价或稍后重试。'
        : '无法连接站点获取计价，可以改用手动单价。' };
    }
    let status = null;
    if (pricing.ok) {
      try { status = await fetchJson('/api/status', false, 8000); } catch { status = null; }
    }
    if (!pricing.ok) {
      if (cached) return { ok: true, catalog: cached.data, stale: true };
      if (pricing.status === 404 || pricing.status === 405 || pricing.status === 501 || pricing.bad) {
        return { ok: false, unsupported: true, error: '这个站点没有公开的计费接口，可以手动填写单价。' };
      }
      if (pricing.status === 401 || pricing.status === 403) {
        return { ok: false, error: '站点拒绝读取计费信息（HTTP ' + pricing.status + '），可以手动填写单价。' };
      }
      return { ok: false, error: '获取站点计价失败（HTTP ' + pricing.status + '），可以手动填写单价。' };
    }
    const statusData = status && status.ok ? (status.payload?.data ?? status.payload) : null;
    const catalog = normalizeNewApiPricing(pricing.payload, statusData, origin);
    if (!catalog) {
      if (cached) return { ok: true, catalog: cached.data, stale: true };
      return { ok: false, unsupported: true, error: '站点计价接口格式暂不支持，可以手动填写单价。' };
    }
    relayPricingCache.set(origin, { at: Date.now(), data: catalog });
    if (relayPricingCache.size > RELAY_PRICING_MAX_ORIGINS) {
      const oldest = [...relayPricingCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) relayPricingCache.delete(oldest[0]);
    }
    return { ok: true, catalog };
  })();
  relayPricingInflight.set(origin, task);
  try { return await task; } finally { relayPricingInflight.delete(origin); }
}

function relayOrigin(baseUrl) {
  try { return new URL(baseUrl).origin; } catch { return ''; }
}

function attachRelayPricingModels(pricing, catalog, entry, billing) {
  if (!pricing || !pricing.ok || pricing.mode !== 'auto') return pricing;
  const models = normalizeRelayModels(entry?.models, entry?.model);
  if (models.length <= 1) return pricing;
  const byModel = {};
  for (const model of models) {
    if (model === entry.model) byModel[model] = { ...pricing };
    else {
      const p = buildRelayPricingFromCatalog(catalog, model, billing.group);
      if (p.ok) byModel[model] = p;
    }
  }
  if (Object.keys(byModel).length) pricing.byModel = byModel;
  return pricing;
}

async function resolveRelayPricing(entry, opts = {}) {
  const billing = normalizeRelayBilling(entry?.billing);
  const fixed = fixedRelayPricing(billing);
  if (fixed) return fixed;
  const origin = relayOrigin(entry?.baseUrl);
  if (!origin) return { ok: false, mode: 'auto', error: '接口地址无效。' };
  const res = await fetchNewApiPricing(origin, entry.key, opts.force === true);
  if (!res.ok) return { ok: false, mode: 'auto', unsupported: !!res.unsupported, error: res.error };
  const pricing = buildRelayPricingFromCatalog(res.catalog, entry.model, billing.group);
  return attachRelayPricingModels(pricing, res.catalog, entry, billing);
}

function warmRelayPricing(entry) {
  if (!entry || entry.provider !== 'relay') return;
  void resolveRelayPricing(entry).catch(() => {});
}

function resolveRelayPricingSync(entry) {
  const billing = normalizeRelayBilling(entry?.billing);
  const fixed = fixedRelayPricing(billing);
  if (fixed) return fixed;
  const origin = relayOrigin(entry?.baseUrl);
  const cached = origin && relayPricingCache.get(origin);
  if (!cached) {
    return { ok: false, provider: 'relay', mode: 'auto', baseUrl: entry?.baseUrl || '', model: entry?.model || '', error: '尚未获取站点计价' };
  }
  const res = buildRelayPricingFromCatalog(cached.data, entry.model, billing.group);
  if (!res.ok) {
    return {
      ok: false, provider: 'relay', mode: 'auto', baseUrl: entry.baseUrl, model: entry.model,
      unsupported: !!res.unsupported, error: res.error
    };
  }
  return attachRelayPricingModels(res, cached.data, entry, billing);
}

async function probeRelayPricing(baseUrl, key, model, group, billingInput) {
  const parsed = parseRelayBilling(billingInput);
  if (parsed.error) return { error: parsed.error };
  const fixed = fixedRelayPricing(parsed.billing);
  if (fixed) return { ok: true, detected: true, source: fixed.source, currency: fixed.currency, symbol: fixed.symbol, groups: [], modelFound: true, pricing: fixed };
  const origin = relayOrigin(baseUrl);
  if (!origin) return { error: '接口地址无效。' };
  const res = await fetchNewApiPricing(origin, key, false);
  if (!res.ok) return { ok: false, unsupported: !!res.unsupported, error: res.error };
  const catalog = res.catalog;
  const entry = model ? matchRelayPricingModel(catalog, model) : null;
  const groups = relayPricingGroups(catalog, entry);
  const pricing = model ? buildRelayPricingFromCatalog(catalog, model, group) : null;
  const out = {
    ok: true, detected: true, source: 'new-api',
    currency: catalog.currency, symbol: catalog.symbol,
    models: catalog.models.map(m => m.name),
    groups, modelFound: !!entry,
    pricing: pricing && pricing.ok ? pricing : null
  };
  if (model && !entry) out.error = '站点价目表里没有模型「' + model + '」，可以改用手动单价。';
  else if (pricing && !pricing.ok) out.error = pricing.error;
  return out;
}

function activeRelayPricingKey() {
  const cur = currentApiKeyState();
  if (!cur || cur.provider !== 'relay') return '';
  const entry = readDeepSeekKeyStore().find(e => e.id === cur.id);
  const billing = normalizeRelayBilling(entry?.billing);
  return cur.id + '|' + JSON.stringify([cur.baseUrl, cur.model, billing, normalizeRelayModels(entry?.models, cur.model)]);
}

function currentTurnBilling(model) {
  const cur = currentApiKeyState();
  if (!cur || cur.provider !== 'relay') return { provider: 'official' };
  const entry = readDeepSeekKeyStore().find(e => e.id === cur.id)
    || { id: cur.id, key: cur.key, provider: 'relay', baseUrl: cur.baseUrl, model: cur.model, models: [cur.model], billing: { mode: 'auto' } };
  let snapshot = resolveRelayPricingSync(entry);
  if (snapshot && snapshot.ok && snapshot.byModel) {
    const want = String(model || '').trim() || entry.model;
    snapshot = snapshot.byModel[want]
      || (want === entry.model ? snapshot : null)
      || { ok: false, provider: 'relay', mode: 'auto', error: '站点价目表里没有模型「' + want + '」' };
  }
  if (snapshot && typeof snapshot === 'object') {
    const { byModel: _byModel, ...compact } = snapshot;
    return compact;
  }
  return { provider: 'relay', ok: false, error: '尚未获取站点计价' };
}

  return {
    DEEPSEEK_KEYS_MAX,
    deepseekKeyHint, relayKeyEntryForSettings, deepseekKeyId,
    normalizeRelayBaseUrl, cleanRelayModel, normalizeRelayModels, parseRelayModels, relayKeyFormatError,
    currentApiKeyState, deepseekKeyInfo, readDeepSeekKeyStore, writeDeepSeekKeyStore,
    prependDeepSeekKey, rememberDeepSeekKey, deepseekKeyStore,
    normalizeRelayBilling, parseRelayBilling,
    resolveRelayPricing, warmRelayPricing, resolveRelayPricingSync, probeRelayPricing,
    activeRelayPricingKey, currentTurnBilling, fetchNewApiPricing
  };
}

module.exports = { createRelayPricing };
