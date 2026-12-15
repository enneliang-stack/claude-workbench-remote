'use strict';

/**
 * DeepSeek 网关（本地反向代理）
 *
 * Claude Code 只会声明 Anthropic 自己的服务端工具（web_search_20250305 等），
 * 也不支持在 Messages 请求里内联 PDF/Office 文档。这个网关夹在 Claude Code 与
 * DeepSeek 的 Anthropic 兼容端点之间：
 *
 *   1. 给「带客户端工具」的主请求追加 DeepSeek 私有服务端工具
 *      deepseek_web_search（思考模式下为深度思考搜索）与 deepseek_read_url（阅读链接）。
 *      思考关闭时 DeepSeek 不允许 deepseek_web_search 和客户端工具同用，只追加 read_url。
 *   2. 把内联 base64 的 document 块（Claude Code 的 Read 读 PDF 时发出的）上传到
 *      DeepSeek Files API，改写成 file_id 引用，并补上 anthropic-beta 头；相同内容
 *      由账户、类型、解析模式和内容哈希缓存 file_id。新上传的文件默认 24 小时过期，
 *      WORKBENCH_DS_FILES_TTL_SECONDS 允许设为 3600 到 2592000 秒。
 *      “【只读链接】https://…” 或 WORKBENCH_DS_WEB_MODE=read_url 只声明阅读链接工具。
 *   3. 声明了 DeepSeek 服务端工具的请求里，tool_result 只允许 text/image。此时把
 *      tool_result 里的 document 块挪到紧随其后的合成 user 消息（实测 DeepSeek 接受）。
 *
 * 只在上游是 DeepSeek 时改写；其它接口、非 /v1/messages 请求一律原样透传。
 * 不依赖任何 npm 包。
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { once } = require('node:events');
const { pipeline } = require('node:stream/promises');

const MAX_BODY_BYTES = 200 * 1024 * 1024;
const FILES_BETA = 'files-api-2025-04-14';
const DS_TOOLS = [
  { type: 'deepseek_web_search', name: 'deepseek_web_search' },
  { type: 'deepseek_read_url', name: 'deepseek_read_url' }
];
const EXT_BY_MIME = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel': 'xls',
  'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/bmp': 'bmp', 'image/tiff': 'tiff'
};
const USER_DATA_EXT = new Set(['xls', 'xlsx', 'txt', 'md', 'csv', 'json']);
const MAX_DOCUMENTS = 20;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function accountFor(cfg) {
  if (!cfg?.token || !isDeepSeekBase(cfg.baseUrl)) return '';
  return sha256(new URL(cfg.baseUrl).origin + '\0' + cfg.token);
}

// 比较 CLI 启动时的服务商配置，只在内存保留摘要。无关的界面设置不使进程失效。
function cliSettingsRevision(settings) {
  const env = settings?.env || {};
  return sha256(JSON.stringify([
    env.ANTHROPIC_BASE_URL, env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY,
    env.ANTHROPIC_MODEL, settings?.model, env.ANTHROPIC_DEFAULT_OPUS_MODEL,
    env.ANTHROPIC_DEFAULT_SONNET_MODEL, env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    env.CLAUDE_CODE_SUBAGENT_MODEL, env.CLAUDE_CODE_EFFORT_LEVEL, settings?.skipWebFetchPreflight
  ]));
}

function isFlash(model) {
  return /^deepseek-(?:v4-)?flash(?:-vision-exp)?(?:\[1m\])?$/i.test(String(model || ''));
}

// 单独粘贴的网址直接优先阅读。带问题的链接仍允许深搜，明确前缀可以指定阅读方式。
function asksReadOnly(messages) {
  if (!Array.isArray(messages)) return false;
  // Claude Code 首轮会在用户消息后追加一条 Environment 系统消息。
  const last = messages.findLast(m => m?.role !== 'system');
  if (last?.role !== 'user') return false;
  const blocks = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
  if (!Array.isArray(blocks) || blocks.some(b => b?.type === 'tool_result')) return false;
  const text = blocks.filter(b => b?.type === 'text').map(b => String(b.text || '').trim())
    .filter(s => s && !/^<system-reminder>[\s\S]*<\/system-reminder>$/.test(s));
  if (text.length !== 1) return false;
  const value = text[0];
  if (/^(?:【只读链接】|\[只读链接\]|只读链接[：:])/.test(value) && /https?:\/\//i.test(value)) return true;
  if (blocks.some(b => b?.type !== 'text') || !/^https?:\/\/[^\s<>"']+$/i.test(value) ||
      /https?:\/\//i.test(value.slice(8))) return false;
  try { return !!new URL(value).hostname; } catch { return false; }
}

// /files 只接受 1 小时至 30 天。无效配置回到 24 小时，永不无期限上传。
function fileLifetime(value) {
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 3600 && seconds <= 2592000 ? seconds : 86400;
}

function fileSpec(base64, mediaType) {
  mediaType = String(mediaType || '').split(';')[0].trim().toLowerCase();
  const ext = Object.hasOwn(EXT_BY_MIME, mediaType) && EXT_BY_MIME[mediaType];
  if (!ext) throw new Error('暂不支持该文件类型，请转为 PDF 或纯文本。');
  const purpose = USER_DATA_EXT.has(ext) ? 'user_data'
    : process.env.WORKBENCH_DS_FILES_PURPOSE === 'text_recognition' ? 'text_recognition' : 'rich_layout_recognition';
  const limit = purpose === 'user_data' ? 32 : 100;
  if (typeof base64 !== 'string' || !base64.length) throw new Error('文件内容为空。');
  const pad = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  if ((pad ? base64.length % 4 !== 0 : base64.length % 4 === 1) ||
      /[^A-Za-z0-9+/]/.test(base64.slice(0, base64.length - pad))) throw new Error('文件编码不正确。');
  const size = Math.floor(base64.length * 3 / 4) - pad;
  if (size < 1 || size > limit * 1024 * 1024) throw new Error('文件为空或超过 ' + limit + ' MiB 上限。');
  return { mediaType, ext, purpose, base64 };
}

// 仅在明确的文件失效错误中重新上传。通用 400、上下文超限、网络错误不能触发二次计费。
function staleFileIds(errorBytes, ids) {
  let err;
  try { err = JSON.parse(errorBytes.toString('utf8')).error; } catch { return []; }
  const msg = [err?.code, err?.type, err?.message].filter(Boolean).join(' ');
  if (!/(?:\bfile\b|file[_-](?:id|api|not|expired|deleted)|文件)/i.test(msg) ||
      !/(?:not[ _-]found|(?:does(?:n['’]t| not)|no longer) exist|expired|deleted|invalid[ _-]file[ _-]id|已过期|不存在|已删除)/i.test(msg)) return [];
  const mentions = msg.match(/file-api-[a-zA-Z0-9_-]+/g);
  if (mentions) return [...ids].filter(id => mentions.includes(id));
  const matched = [...ids].filter(id => msg.includes(id));
  if (matched.length) return matched;
  return ids.size === 1 ? [...ids] : [];
}

function isDeepSeekBase(base) {
  try {
    const u = new URL(base);
    return /(^|\.)deepseek\.com$/i.test(u.hostname);
  } catch { return false; }
}

/** 把网关收到的请求路径拼回上游地址（如 /anthropic/v1/messages → https://api.deepseek.com/anthropic/v1/messages）。 */
function buildUpstreamUrl(base, incomingUrl) {
  const up = new URL(base);
  const inc = new URL(incomingUrl, 'http://127.0.0.1');
  const basePath = up.pathname.replace(/\/+$/, ''); // 例如 /anthropic
  let rest = inc.pathname;
  if (basePath && (rest === basePath || rest.startsWith(basePath + '/'))) {
    rest = rest.slice(basePath.length) || '/';
  }
  return {
    origin: up.origin,
    hostname: up.hostname,
    port: up.port || (up.protocol === 'https:' ? 443 : 80),
    protocol: up.protocol,
    path: (basePath + rest) + inc.search
  };
}

function createDeepSeekGateway({
  getConfig, cacheFile, resolveAttachments, log = (...a) => console.log('[gateway]', ...a), debug = false,
  webMode = process.env.WORKBENCH_DS_WEB_MODE, ttlSeconds = process.env.WORKBENCH_DS_FILES_TTL_SECONDS,
  // 测试可替换两个网络出口，无需连接任何外部服务。
  filesFetch = globalThis.fetch, requestUpstream
}) {
  const ttl = fileLifetime(ttlSeconds);
  const inflight = new Map();
  const shutdown = new AbortController();
  let fileCache;
  const snapshot = () => ({ ...getConfig() });

  function loadCache() {
    if (fileCache) return fileCache;
    try { fileCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { fileCache = {}; }
    if (!fileCache || typeof fileCache !== 'object' || Array.isArray(fileCache)) fileCache = {};
    return fileCache;
  }

  function usable(entry) {
    return entry && typeof entry.id === 'string' && entry.id &&
      /^[a-f0-9]{32}$/.test(entry.reference) && Number.isFinite(entry.expiresAt) &&
      entry.expiresAt > Date.now() + 30000;
  }

  function lookupReference(reference, account) {
    if (!account || !/^[a-f0-9]{32}$/.test(reference)) return '';
    for (const [key, entry] of Object.entries(loadCache())) {
      if (key.startsWith('v2:' + account + ':') && entry?.reference === reference && usable(entry)) return entry.id;
    }
    return '';
  }

  function saveCache() {
    if (!fileCache) return;
    const tmp = cacheFile && cacheFile + '.' + process.pid + '.tmp';
    try {
      for (const key of Object.keys(fileCache)) {
        if (key.startsWith('v2:') && !usable(fileCache[key])) delete fileCache[key];
      }
      // 旧缓存无过期时间且账号摘要短，不再复用。只管理本地索引，不删除历史云端文件。
      const keys = Object.keys(fileCache);
      if (keys.length > 300) {
        keys.sort((a, b) => (fileCache[a]?.ts || 0) - (fileCache[b]?.ts || 0));
        for (const k of keys.slice(0, keys.length - 300)) delete fileCache[k];
      }
      if (!cacheFile) return;
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(fileCache, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, cacheFile);
    } catch (e) {
      if (tmp) try { fs.unlinkSync(tmp); } catch { /* 未生成临时文件 */ }
      log('保存文件缓存失败：' + e.message);
    }
  }

  function invalidate(account, ids) {
    const cache = loadCache();
    let changed = false;
    for (const [key, entry] of Object.entries(cache)) {
      if (key.startsWith('v2:' + account + ':') && ids.includes(entry?.id)) {
        delete cache[key];
        changed = true;
      }
    }
    if (changed) saveCache();
  }

  async function postFile(cfg, spec, key, hash, signal) {
    const { base64, mediaType, ext, purpose } = spec;
    const form = new FormData();
    form.append('purpose', purpose);
    form.append('expires_after[anchor]', 'created_at');
    form.append('expires_after[seconds]', String(ttl));
    // 解析字段必须全部早于 file。文件名不用用户的本地路径。
    form.append('file', new Blob([Buffer.from(base64, 'base64')], { type: mediaType }), 'document-' + hash.slice(0, 8) + '.' + ext);
    const t0 = Date.now();
    const r = await filesFetch(new URL(cfg.baseUrl).origin + '/files', {
      method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + cfg.token }, body: form,
      signal: AbortSignal.any([signal, AbortSignal.timeout(300000)])
    });
    const txt = await r.text();
    if (!r.ok) {
      let detail = '';
      try { detail = String(JSON.parse(txt).error?.message || '').replace(/\s+/g, ' ').slice(0, 200); } catch { /* 非 JSON */ }
      throw new Error('Files API HTTP ' + r.status + (detail ? ' ' + detail : ''));
    }
    let j;
    try { j = JSON.parse(txt); } catch { throw new Error('Files API 返回了无法解析的内容'); }
    if (typeof j?.id !== 'string' || !j.id.trim()) throw new Error('Files API 未返回 file_id');
    const expiresAt = Math.min(t0 + ttl * 1000, Number(j.expires_at) > 0 ? j.expires_at * 1000 : Infinity);
    const entry = { id: j.id, purpose, ts: t0, expiresAt, reference: crypto.randomBytes(16).toString('hex') };
    if (!usable(entry)) throw new Error('文件引用已过期，请重新选择。');
    loadCache()[key] = entry;
    saveCache();
    if (debug) log('文档已上传，' + purpose + '，耗时 ' + (Date.now() - t0) + 'ms');
    return entry;
  }

  // 相同文档并发只上传一次。单个会话取消不影响其他等待者，全取消时停止上游通信。
  async function getFile(cfg, spec, signal, cacheOnly = false) {
    const account = accountFor(cfg);
    if (!account) throw new Error('未找到当前 DeepSeek 账号，请检查模型设置。');
    signal.throwIfAborted();
    const hash = sha256(spec.base64);
    const key = ['v2', account, spec.purpose, spec.ext, ttl, hash].join(':');
    const cache = loadCache();
    if (usable(cache[key])) return { ...cache[key], account, cached: true };
    if (cacheOnly) return null;
    let job = inflight.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, users: 0, done: false };
      job.promise = postFile(cfg, spec, key, hash, controller.signal).finally(() => {
        job.done = true;
        if (inflight.get(key) === job) inflight.delete(key);
      });
      inflight.set(key, job);
    }
    job.users++;
    let abort;
    const stopped = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const data = await Promise.race([job.promise, stopped]);
      return { ...data, account, cached: false };
    } finally {
      signal.removeEventListener('abort', abort);
      if (--job.users === 0 && !job.done) {
        if (inflight.get(key) === job) inflight.delete(key);
        job.controller.abort();
      }
    }
  }

  async function uploadFileInfo(base64, mediaType, { signal, account } = {}) {
    const cfg = snapshot();
    if (account && account !== accountFor(cfg)) throw new Error('DeepSeek 账号已切换，请重新选择文件。');
    const combined = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
    const data = await getFile(cfg, fileSpec(base64, mediaType), combined);
    return { id: data.id, account: data.account, expiresAt: data.expiresAt, reference: data.reference };
  }

  function omitPastDocument(block) {
    // 原文仍在本地 CLI 转录中。过期、切换账号或切换模型都不能触发历史正文重新上传。
    delete block.source;
    delete block.title;
    delete block.context;
    delete block.citations;
    block.type = 'text';
    block.text = '[此前读取的文档已失效或当前模型不可用。需要原文时，请用户重新选择或明确要求重读。]';
  }

  function collectDocuments(body, supported) {
    const docs = [];
    // 一次调用可能返回多个并行工具结果。只允许尾部新输入或连续新工具结果首次上传。
    const messages = body.messages;
    const toolResult = m => m?.role === 'user' && Array.isArray(m.content) &&
      m.content.some(b => b?.type === 'tool_result');
    let start = messages.findLastIndex(m => m?.role !== 'system');
    if (toolResult(messages[start])) {
      for (let i = start - 1; i >= 0; --i) {
        if (messages[i]?.role === 'system') continue;
        if (!toolResult(messages[i])) break;
        start = i;
      }
    }
    function walk(blocks, historical) {
      if (!Array.isArray(blocks)) return;
      for (const b of blocks) {
        if (b?.type === 'tool_result') walk(b.content, historical);
        if (b?.type !== 'document' || !['base64', 'file'].includes(b.source?.type)) continue;
        if (!supported) {
          if (historical) { omitPastDocument(b); continue; }
          throw new Error('当前模型不支持 DeepSeek 文件输入，请切换至 Flash。');
        }
        let spec = null;
        if (b.source.type === 'base64') {
          try { spec = fileSpec(b.source.data, b.source.media_type); }
          catch (e) {
            if (!historical) throw e;
            omitPastDocument(b);
            continue;
          }
        }
        docs.push({ block: b, spec, historical });
      }
    }
    messages.forEach((m, i) => { if (m?.role === 'user') walk(m.content, i < start); });
    return docs;
  }

  async function rewriteDocuments(cfg, docs, signal) {
    // 按历史顺序先查旧文档，再在产生任何新费用之前核对本轮的数量限制。
    let count = 0;
    for (const d of docs) {
      if (d.spec && d.historical) {
        const file = await getFile(cfg, d.spec, signal, true);
        if (!file) { omitPastDocument(d.block); continue; }
        d.block.source = { type: 'file', file_id: file.id };
      }
      if (++count > MAX_DOCUMENTS) throw new Error('每个请求（含历史记录）最多可引用 20 个文件。');
    }
    for (const d of docs) {
      if (d.historical || !d.spec) continue;
      const file = await getFile(cfg, d.spec, signal);
      d.cached = file.cached;
      d.block.source = { type: 'file', file_id: file.id };
    }
    return count;
  }

  /**
   * 声明了 DeepSeek 服务端工具时，tool_result 里只允许 text/image 内容。
   * 把 tool_result 里的 document 块挪到紧随其后的合成 user 消息里（已实测 DeepSeek 接受）。
   */
  function hoistDocumentsFromToolResults(body) {
    if (!Array.isArray(body.messages)) return false;
    let moved = false;
    for (let i = 0; i < body.messages.length; i++) {
      const msg = body.messages[i];
      if (!msg || msg.role !== 'user' || !Array.isArray(msg.content)) continue;
      const docs = [];
      for (const b of msg.content) {
        if (!b || b.type !== 'tool_result' || !Array.isArray(b.content)) continue;
        const keep = [];
        for (const inner of b.content) {
          if (inner && inner.type === 'document') docs.push(inner);
          else keep.push(inner);
        }
        if (keep.length !== b.content.length) b.content = keep.length ? keep : [{ type: 'text', text: '文档见后续消息。' }];
      }
      if (docs.length) {
        body.messages.splice(i + 1, 0, {
          role: 'user',
          content: [...docs, { type: 'text', text: '（以上是工具读取的文档内容，请结合文档回答。）' }]
        });
        moved = true;
        i++;
      }
    }
    return moved;
  }

  function isThinkingEnabled(body) {
    const t = body.thinking;
    if (!t) return true; // DeepSeek 思考模式默认打开
    if (typeof t === 'string') return t !== 'disabled';
    return t.type !== 'disabled';
  }

  /** 返回要注入的模式：'both'（思考开启）、'read_url'（思考关闭）或 null（不注入）。 */
  function injectMode(body) {
    if (!Array.isArray(body.tools) || body.tools.length === 0) return null;
    const tools = body.tools.filter(t => t && typeof t === 'object');
    if (tools.length !== body.tools.length) return null;
    const hasClientTool = tools.some(t => !t.type);
    const hasServerTool = tools.some(t => !!t.type);
    if (!hasClientTool || hasServerTool) return null; // 不碰 Claude Code 自己的服务端工具子请求
    const model = String(body.model || '');
    if (!isFlash(model) || webMode === 'off') return null; // 目前只有 flash 支持这套对话工具
    const tc = body.tool_choice;
    if (tc != null) {
      if (tc === 'none') return null;
      if (tc !== 'auto' && !(typeof tc === 'object' && tc.type === 'auto')) return null;
    }
    if (webMode === 'read_url' || asksReadOnly(body.messages)) return 'read_url';
    return isThinkingEnabled(body) ? 'both' : 'read_url';
  }

  function injectTools(body, mode) {
    const names = new Set(body.tools.map(t => t && t.name));
    for (const tool of DS_TOOLS) {
      if (mode === 'read_url' && tool.type !== 'deepseek_read_url') continue;
      if (!names.has(tool.name)) body.tools.push({ ...tool });
    }
  }

  function mergeBeta(headerValue) {
    const parts = String(headerValue || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!parts.includes(FILES_BETA)) parts.push(FILES_BETA);
    return parts.join(',');
  }

  // 可重试的文件错误只读一小段 JSON，其余响应（包括 SSE）全程原样流转。
  async function forward(req, res, cfg, raw, extra, signal, recover) {
    if (!cfg.baseUrl) throw new Error('没有配置接口地址');
    signal.throwIfAborted();
    const target = buildUpstreamUrl(cfg.baseUrl, req.url);
    const send = requestUpstream || (target.protocol === 'http:' ? http : https).request;
    const headers = { ...req.headers, ...extra };
    for (const h of ['host', 'content-length', 'connection', 'transfer-encoding']) delete headers[h];
    if (raw) headers['content-length'] = String(raw.length);
    if (recover) headers['accept-encoding'] = 'identity';
    const ur = await new Promise((resolve, reject) => {
      const up = send({
        hostname: target.hostname, port: target.port, path: target.path, method: req.method, headers, signal
      }, resolve);
      up.on('error', reject);
      up.end(raw || undefined);
    });
    const out = { ...ur.headers };
    delete out['transfer-encoding'];
    delete out['connection'];
    const status = ur.statusCode || 502;
    const limit = 65536;
    if (!recover || ![400, 404, 410, 422].includes(status) ||
        (out['content-encoding'] && out['content-encoding'] !== 'identity') ||
        Number(out['content-length']) > limit) {
      res.writeHead(status, out);
      return pipeline(ur, res, { signal });
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of ur) {
      size += chunk.length;
      if (size > limit) {
        if (!res.headersSent) {
          res.writeHead(status, out);
          for (const first of chunks) res.write(first);
        }
        if (!res.write(chunk)) await once(res, 'drain', { signal });
      } else chunks.push(chunk);
    }
    if (res.headersSent) return res.end();
    const bytes = Buffer.concat(chunks);
    const updated = await recover(bytes);
    if (updated) return forward(req, res, cfg, updated, extra, signal, null);
    res.writeHead(status, out);
    res.end(bytes);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', c => {
        if (size > MAX_BODY_BYTES) return;
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          chunks.length = 0;
          reject(Object.assign(new Error('请求体过大'), { code: 'TOO_LARGE' }));
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function fail(res, status, message) {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: {
      type: status < 500 ? 'invalid_request_error' : 'api_error',
      message: '工作台 DeepSeek 网关：' + message
    } }));
  }

  async function handle(req, res) {
    const stopped = new AbortController();
    const signal = AbortSignal.any([stopped.signal, shutdown.signal]);
    res.once('close', () => { if (!res.writableFinished) stopped.abort(); });
    let raw;
    try { raw = await readBody(req); } catch (e) {
      if (e.code === 'TOO_LARGE') fail(res, 413, e.message);
      else fail(res, 400, '读取请求失败');
      return;
    }

    // 同一请求的文档上传、重试和转发共用同一个配置快照。
    const cfg = snapshot();
    const direct = () => forward(req, res, cfg, raw, {}, signal, null);
    const pathOnly = String(req.url || '').split('?')[0];
    const isMessages = req.method === 'POST' && /\/v1\/messages\/?$/.test(pathOnly);
    if (!isDeepSeekBase(cfg.baseUrl) || !isMessages || !raw.length) return direct();
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return direct(); }
    if (!body || !Array.isArray(body.messages)) return direct();
    raw = null;

    const extra = {};
    const account = accountFor(cfg);
    const supported = isFlash(body.model);
    let docs;
    try {
      const attached = resolveAttachments && await resolveAttachments(body, { signal, account, supported });
      docs = collectDocuments(body, supported);
      if (docs.length || attached) {
        // 只有当前 CLI 账号匹配，才可按缓存引用或代表本次请求上传文档。
        const auth = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.headers['x-api-key'];
        if (!account || auth !== cfg.token) throw new Error('文件所属账号与当前请求不一致，请重新开始会话。');
        const count = await rewriteDocuments(cfg, docs, signal);
        if (count) extra['anthropic-beta'] = mergeBeta(req.headers['anthropic-beta']);
      }
      const mode = injectMode(body);
      if (mode) injectTools(body, mode);
      if (mode || body.tools?.some?.(t => DS_TOOLS.some(d => d.type === t?.type))) {
        hoistDocumentsFromToolResults(body);
      }
      if (debug && mode) log('注入 DeepSeek 联网工具(' + mode + ')：' + body.messages.length + ' 条消息');
    } catch (e) {
      return fail(res, 400, e.message);
    }

    // 只重试有原文的缓存项。预上传附件不保存原文，失效后由用户重新选择。
    const recover = async bytes => {
      const ids = staleFileIds(bytes, new Set(docs.map(d => d.block.source?.file_id).filter(Boolean)));
      if (!ids.length) return null;
      const failed = docs.filter(d => ids.includes(d.block.source?.file_id));
      const current = failed.filter(d => !d.historical);
      invalidate(account, ids);
      if (current.some(d => !d.spec)) {
        throw Object.assign(new Error('云端附件已过期或已移除，请重新选择文件后发送。'), { status: 400 });
      }
      if (!current.every(d => d.cached)) return null;
      for (const d of failed) if (d.historical) omitPastDocument(d.block);
      if (current.length) await rewriteDocuments(cfg, current, signal);
      return Buffer.from(JSON.stringify(body), 'utf8');
    };

    return forward(req, res, cfg, Buffer.from(JSON.stringify(body), 'utf8'), extra, signal, docs.length ? recover : null);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      if (res.destroyed) return;
      fail(res, e.status === 400 ? 400 : 502, e.message);
    });
  });

  return {
    server, uploadFileInfo, lookupReference,
    account: () => accountFor(snapshot()),
    async uploadFile(base64, mediaType, options) {
      return (await uploadFileInfo(base64, mediaType, options)).id;
    },
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve({ port: server.address().port });
        });
      });
    },
    close() {
      shutdown.abort();
      try { server.close(); } catch { /* ignore */ }
    }
  };
}

module.exports = { createDeepSeekGateway, isDeepSeekBase, isFlash, cliSettingsRevision, buildUpstreamUrl };
