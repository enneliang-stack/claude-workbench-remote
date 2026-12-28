'use strict';

/**
 * DeepSeek 网关（本地反向代理）
 *
 * 只处理工作台已确认的文档、文档隐私保护及旧会话兼容。
 * 搜索、读取网页和多轮工具调用完全由 Claude Code 负责。
 * 新上传文件默认 24 小时过期，WORKBENCH_DS_FILES_TTL_SECONDS 可调整有效期。
 *
 * 不依赖任何 npm 包。
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { once } = require('node:events');
const { StringDecoder } = require('node:string_decoder');
const { pipeline } = require('node:stream/promises');

const MAX_BODY_BYTES = 200 * 1024 * 1024;
const FILES_BETA = 'files-api-2025-04-14';
const DOCUMENTS = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel': 'xls'
};
const attachmentTypes = new Map(Object.entries(DOCUMENTS).map(([type, ext]) => ['.' + ext, type]));
const EXT_BY_MIME = {
  ...DOCUMENTS,
  'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/bmp': 'bmp', 'image/tiff': 'tiff'
};
const USER_DATA_EXT = new Set(['xls', 'xlsx', 'txt', 'md', 'csv', 'json']);
const MAX_DOCUMENTS = 20;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

// 1.2.158 的阶段进度提示。启动新会话和恢复旧系统提示时使用同一份原文。
const PROGRESS_RULE = '就在第一次调用工具前用正文（用户可见）写一句不超过 20 字的中文说明要做什么；' +
  '之后每完成一个关键阶段或准备收尾时再说一句，不要每个工具调用都说，也不要把进度只写进思考；' +
  '不需要工具的纯问答不用写。';
const LEGACY_PROGRESS_DETAIL = PROGRESS_RULE + '子代理直接返回结果，不用写这类短话。';
const PROGRESS_DETAIL = '上下文压缩或自动续跑后同样适用：' + LEGACY_PROGRESS_DETAIL;
const TOOL_PROGRESS_GUIDE = '只要本轮需要调用工具，' + PROGRESS_DETAIL;

const WEB_FIRST = '联网搜索和阅读网页时，直接调用工具，不要在调用前输出正文。';
const LEGACY_OTHER_PROGRESS = '其他任务需要调用工具时，' + LEGACY_PROGRESS_DETAIL;
const LEGACY_PATCH = WEB_FIRST + '网页打不开时优先用已有资料，必要时换一个来源，勿反复重试。仅有摘要须说明未读原文。' + LEGACY_OTHER_PROGRESS;

const COMPACT_SUMMARY_PREFIX = 'This session is being continued from a previous conversation that ran out of context.';
const COMPACT_REQUEST = 'Your task is to create a detailed summary of the conversation so far';
const CLI_RESUME = 'Continue the conversation from where it left off without asking the user any further questions. ' +
  'Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with "I\'ll continue" or similar. ' +
  'Pick up the last task as if the break never happened.';
const CONTINUE_TASK = '从上次进度继续，不复述摘要。当前阶段内直接调用工具，转入下个阶段前要先向用户简短说明新目标。';
const STAGE_GUIDE = '开始多步任务时，先用一句中文说打算做什么。换阶段时也要先说一句，如“已定位原因，接下来修复并验证”。' +
  '一个阶段只说一次，连续查阅或处理多个文件属于同一阶段。纯问答和子代理无需说明。';

// --resume 会沿用旧系统提示快照。仅匹配工作台的完整旧段落，不改历史消息和自定义提示。
const OLD_ANCHOR = '【次要】（小问题，用户未及时回答就按第一个选项继续）。';
const PREVIOUS_ANCHOR = '推荐项放首位，40 秒未答可自动采用。自动选择不代表授权。';
const SINGLE_ASK_ANCHOR = '单选推荐项放首位。40 秒未答时，单选采用首项，多选自行判断。跳过时自行判断继续。跳过或自动选择均不代表授权。';
const GUIDE_ANCHOR = '单选推荐项放首位。全组均标【次要】且 40 秒未答时，全为单选则各取首项，含多选则整组自行判断。' +
  '含重要或未分级问题时，30 分钟未答停止本轮。跳过时自行判断继续。跳过或自动选择均不代表授权。';
const OLD_ASK = '除非会明显影响最终结果、涉及不可逆操作或存在方向性分歧，否则不要向用户提问，自行选择合理默认值并在结果里说明。' +
  '必须使用 AskUserQuestion 时：把推荐选项放在第一个；在 header 开头标注【重要】（方向性/不可逆决策，必须等用户回答）或' + OLD_ANCHOR;
const ASK_PREFIX = '仅在需要用户授权或用户的决定会明显影响结果时提问。使用 AskUserQuestion 时，header 以【重要】或【次要】开头。' +
  '方向、授权或高风险事项标【重要】，未获明确答复不得执行相关操作。仅低风险且可安全默认的问题标【次要】，';
const ASK_USER_GUIDE = ASK_PREFIX + GUIDE_ANCHOR;
const LEGACY_ASKS = [OLD_ASK, ASK_PREFIX + PREVIOUS_ANCHOR, ASK_PREFIX + SINGLE_ASK_ANCHOR];
const LEGACY_GUIDES = [
  // 1.2.158 至本次修改前的阶段提示，补上“压缩后续跑同样适用”。
  ['只要本轮需要调用工具，' + LEGACY_PROGRESS_DETAIL, ''],
  [WEB_FIRST + LEGACY_OTHER_PROGRESS, ''],
  [LEGACY_PATCH, ''],
  // 1.2.162–163 没有阶段提示，需同时匹配电脑端或手机端紧随其后的规则。
  ...[
    '工具选择：优先用现有能力，不要为一次性任务临时安装工具链。',
    '审查代码或排查故障时，确认问题须指出触发条件和对应证据；'
  ].map(next => [next, next])
];

function restoreProgressText(text, getGuide) {
  for (const old of LEGACY_ASKS) {
    if (!text.includes(old)) continue;
    for (const device of ['本客户端由用户在桌面上操作。', '本客户端由用户在手机上操作。']) {
      text = text.replace(device + old, device + ASK_USER_GUIDE);
    }
  }
  // 旧版自定义系统提示可能只保留了旧锚点，仍按原逻辑适配进度。
  for (const anchor of [GUIDE_ANCHOR, SINGLE_ASK_ANCHOR, PREVIOUS_ANCHOR, OLD_ANCHOR]) {
    if (!text.includes(anchor)) continue;
    if (text.includes(anchor + TOOL_PROGRESS_GUIDE)) {
      return text.replace(anchor + TOOL_PROGRESS_GUIDE, anchor + getGuide());
    }
    for (const [before, suffix] of LEGACY_GUIDES) {
      if (text.includes(anchor + before)) return text.replace(anchor + before, anchor + getGuide() + suffix);
    }
  }
  return text;
}

function hasUserText(message, matches) {
  if (message?.role !== 'user') return false;
  const { content } = message;
  if (typeof content === 'string') return matches(content);
  return Array.isArray(content) && content.some(b =>
    b?.type === 'text' && typeof b.text === 'string' && matches(b.text));
}

function isSummaryRequest(text) {
  const t = text.trimStart();
  return t.startsWith(COMPACT_REQUEST) ||
    (t.startsWith('CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.') && t.includes(COMPACT_REQUEST));
}

// 只改 CLI 摘要转录路径后的固定续跑段落，模板不匹配就原样转发。
function resumeText(text) {
  if (!text.trimStart().startsWith(COMPACT_SUMMARY_PREFIX)) return text;
  const pos = text.lastIndexOf(CLI_RESUME);
  if (pos < 0 || !/read the full transcript at: [^\r\n]+\.jsonl\r?\n$/.test(text.slice(0, pos))) return text;
  const tail = text.slice(pos + CLI_RESUME.length);
  if (tail.trim() && !/^\r?\n\r?\nThe messages after this summary are the most recent messages from before compaction, kept verbatim\./.test(tail)) return text;
  return text.slice(0, pos) + CONTINUE_TASK + tail;
}

function progressGuideFor(messages) {
  const last = messages.findLast(m => m?.role === 'user');
  if (hasUserText(last, isSummaryRequest)) return '';

  // 工具结果同样是 user 消息，续跑摘要只在首条 user 的顶层文本里识别。
  const first = messages.find(m => m?.role === 'user');
  if (!first) return TOOL_PROGRESS_GUIDE;
  const block = typeof first.content === 'string' ? first :
    Array.isArray(first.content) && first.content.find(b =>
      b?.type === 'text' && typeof b.text === 'string' && b.text.trimStart().startsWith(COMPACT_SUMMARY_PREFIX));
  if (!block) return TOOL_PROGRESS_GUIDE;
  const key = block === first ? 'content' : 'text';
  const next = resumeText(block[key]);
  if (next === block[key]) return TOOL_PROGRESS_GUIDE;
  block[key] = next;
  // 上一步有正文且本次仅回传工具结果时，避免把同一阶段继续拆成逐步播报。
  if (Array.isArray(last.content) && last.content.length && last.content.every(b => b?.type === 'tool_result')) {
    const previous = messages.findLast(m => m?.role === 'assistant')?.content;
    if (Array.isArray(previous) && previous.some(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) &&
        previous.some(b => b?.type === 'tool_use' && b.id && b.id === last.content[0].tool_use_id)) {
      last.content.push({ type: 'text', text: '<system-reminder>刚刚已说明进度。同一阶段内直接调用工具，转入新阶段前再简短说明。</system-reminder>' });
    }
  }
  return STAGE_GUIDE;
}

function restoreProgressGuide(body) {
  // 识别到工作台的进度段后才改写续跑消息。同一请求只处理一次，摘要任务可返回空串。
  let guide;
  const getGuide = () => (guide ??= progressGuideFor(body.messages));
  const adapt = text => restoreProgressText(text, getGuide);
  if (typeof body.system === 'string') body.system = adapt(body.system);
  else if (Array.isArray(body.system)) {
    for (const b of body.system) {
      if (b?.type === 'text' && typeof b.text === 'string') b.text = adapt(b.text);
    }
  }
}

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
    env.CLAUDE_CODE_SUBAGENT_MODEL, env.CLAUDE_CODE_EFFORT_LEVEL
  ]));
}

function isFlash(model) {
  return /^deepseek-(?:v4-)?flash(?:-vision-exp)?(?:\[1m\])?$/i.test(String(model || ''));
}

// /files 只接受 1 小时至 30 天。无效配置回到 24 小时，永不无期限上传。
function fileLifetime(value) {
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 3600 && seconds <= 2592000 ? seconds : 86400;
}

function fileSpec(bytes, mediaType) {
  mediaType = String(mediaType || '').split(';')[0].trim().toLowerCase();
  const ext = Object.hasOwn(EXT_BY_MIME, mediaType) && EXT_BY_MIME[mediaType];
  if (!ext) throw new Error('暂不支持该文件类型，请转为 PDF 或纯文本。');
  const purpose = USER_DATA_EXT.has(ext) ? 'user_data'
    : process.env.WORKBENCH_DS_FILES_PURPOSE === 'text_recognition' ? 'text_recognition' : 'rich_layout_recognition';
  const limit = purpose === 'user_data' ? 32 : 100;
  if (!Buffer.isBuffer(bytes)) throw new Error('请提供已确认的文件原始字节，不接受编码文本。');
  if (!bytes.length || bytes.length > limit * 1024 * 1024) throw new Error('文件为空或超过 ' + limit + ' MiB 上限。');
  return { mediaType, ext, purpose, bytes };
}

// 沿用 1.2.159 的缓存键。分块边界取 3 的倍数，避免在内存中保存整份 Base64 副本。
function fileDigest(bytes) {
  const hash = crypto.createHash('sha256');
  const chunk = 192 * 1024;
  for (let i = 0; i < bytes.length; i += chunk) {
    hash.update(bytes.toString('base64', i, Math.min(i + chunk, bytes.length)), 'ascii');
  }
  return hash.digest('hex');
}

// 仅在明确的文件失效错误中清除本地引用。任何错误都不触发原文件再次上传。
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
  ttlSeconds = process.env.WORKBENCH_DS_FILES_TTL_SECONDS,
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
    const { bytes, mediaType, ext, purpose } = spec;
    const form = new FormData();
    form.append('purpose', purpose);
    form.append('expires_after[anchor]', 'created_at');
    form.append('expires_after[seconds]', String(ttl));
    // 解析字段必须全部早于 file。文件名不用用户的本地路径。
    form.append('file', new Blob([bytes], { type: mediaType }), 'document-' + hash.slice(0, 8) + '.' + ext);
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
  async function getFile(cfg, spec, signal) {
    const account = accountFor(cfg);
    if (!account) throw new Error('未找到当前 DeepSeek 账号，请检查模型设置。');
    signal.throwIfAborted();
    const hash = fileDigest(spec.bytes);
    const key = ['v2', account, spec.purpose, spec.ext, ttl, hash].join(':');
    const cache = loadCache();
    if (usable(cache[key])) return { ...cache[key], account };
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
      return { ...data, account };
    } finally {
      signal.removeEventListener('abort', abort);
      if (--job.users === 0 && !job.done) {
        if (inflight.get(key) === job) inflight.delete(key);
        job.controller.abort();
      }
    }
  }

  async function uploadFileInfo(bytes, mediaType, { signal, account } = {}) {
    const cfg = snapshot();
    if (account && account !== accountFor(cfg)) throw new Error('DeepSeek 账号已切换，请重新选择文件。');
    const combined = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
    const data = await getFile(cfg, fileSpec(bytes, mediaType), combined);
    return { id: data.id, account: data.account, expiresAt: data.expiresAt, reference: data.reference };
  }

  // 在恢复已确认的附件前清除 CLI 请求中自带的二进制文档和未经确认的文件引用。
  // 后续只允许 resolveAttachments 从本地随机标记恢复 file_id。保留普通图片、
  // 文本提取结果和带签名网页中的 text document，避免影响正常对话。
  function blockedDocument() {
    return { type: 'text', text: '[工作台已阻止发送文档原件。请在本地提取必要文字，不要上传原件、页面图片或编码内容。如需云解析，请让用户勾选附件并确认。]' };
  }

  function filterDocuments(block, toolData = false) {
    if (!block || typeof block !== 'object') return block;
    if (block.type === 'document' && block.source?.type !== 'text') {
      // 工具参数和 schema 示例也可能用 type: 'document' 描述业务对象。
      // 仅在这些位置放行普通数据，嵌入的原件和文件引用仍须拦截。
      const src = block.source;
      if (!toolData || ['base64', 'file', 'url', 'content'].includes(src?.type) ||
          src?.data != null || src?.file_id != null || src?.url != null || src?.content != null) {
        return blockedDocument();
      }
    }
    // JSON.parse 产出的数组只有连续下标，按位置检查，无需分配字符串键列表。
    // 所有子对象仍需检查，只有拦截时才改写所在的属性。
    if (Array.isArray(block)) {
      for (let i = 0; i < block.length; i++) {
        const child = block[i];
        if (!child || typeof child !== 'object') continue;
        const filtered = filterDocuments(child, toolData);
        if (filtered !== child) block[i] = filtered;
      }
      return block;
    }
    for (const key of Object.keys(block)) {
      const child = block[key];
      if (!child || typeof child !== 'object') continue;
      const data = toolData || key === 'input_schema' || key === 'input_examples' ||
        (key === 'schema' && block.type === 'json_schema') ||
        (key === 'input' && (block.type === 'tool_use' || block.type === 'server_tool_use'));
      const filtered = filterDocuments(child, data);
      if (filtered !== child) block[key] = filtered;
    }
    return block;
  }

  // 部分 CLI 会把 Read 指定页转成图片返回。只拦截与文档读取 ID 对应的图片。
  function filterDocumentPreviews(messages) {
    const ids = new Set();
    for (const message of messages) {
      if (!Array.isArray(message?.content)) continue;
      for (const item of message.content) {
        if (item?.type === 'tool_use' && item.name === 'Read' && item.id &&
            /\.(?:pdf|docx?|pptx?|xlsx?)$/i.test(item.input?.file_path || '')) ids.add(item.id);
        if (item?.type === 'tool_result' && ids.has(item.tool_use_id) && Array.isArray(item.content)) {
          item.content = item.content.map(b => b?.type === 'image' ? blockedDocument() : b);
        }
      }
    }
  }

  function collectAttachments(messages) {
    const docs = [];
    const latest = messages.findLastIndex(m => m?.role !== 'system');
    messages.forEach((m, i) => {
      if (m?.role !== 'user' || !Array.isArray(m.content)) return;
      for (const block of m.content) {
        if (block?.type === 'document' && block.source?.type === 'file') {
          docs.push({ block, historical: i < latest });
        }
      }
    });
    // 只调整本次请求。超出额度的最早历史附件在原位提示，不改转录或云端缓存。
    if (docs.length > MAX_DOCUMENTS) {
      const omitted = docs.splice(0, docs.length - MAX_DOCUMENTS);
      if (omitted.some(d => !d.historical)) throw new Error('本轮最多可引用 ' + MAX_DOCUMENTS + ' 个文件。');
      for (const { block } of omitted) {
        delete block.source;
        block.type = 'text';
        block.text = '[本次请求只保留最近 ' + MAX_DOCUMENTS + ' 份云解析文档，已略过此历史附件。如需原文，请让用户重新选择。]';
      }
    }
    return docs;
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
      // 按收到的字节数限制大小，跨块保留未完成的 UTF-8 字符，不再拼接一整份二进制副本。
      const decoder = new StringDecoder('utf8');
      let text = '';
      let size = 0;
      req.on('data', c => {
        if (size > MAX_BODY_BYTES) return;
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          text = '';
          reject(Object.assign(new Error('请求体过大'), { code: 'TOO_LARGE' }));
        } else text += decoder.write(c);
      });
      req.on('end', () => {
        if (size > MAX_BODY_BYTES) return;
        resolve(text + decoder.end());
        text = '';
      });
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
    // 不将来自升级前旧进程的本机钩子或密钥转发给上游。
    if (req.headers['x-workbench-web-stop'] !== undefined || req.url.startsWith('/_workbench/')) {
      req.resume();
      return res.writeHead(404).end();
    }
    const stopped = new AbortController();
    const signal = AbortSignal.any([stopped.signal, shutdown.signal]);
    res.once('close', () => { if (!res.writableFinished) stopped.abort(); });
    let raw;
    try { raw = await readBody(req); } catch (e) {
      if (e.code === 'TOO_LARGE') fail(res, 413, e.message);
      else fail(res, 400, '读取请求失败');
      return;
    }

    const cfg = snapshot();
    const pass = bytes => forward(req, res, cfg, bytes, {}, signal, null);
    if (!raw.length) return pass(Buffer.alloc(0));
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const messages = /\/v1\/messages\/?$/.test(pathname);
    const countTokens = /\/v1\/messages\/count_tokens\/?$/.test(pathname);
    // Files/OCR 只能由工作台已确认的独立入口提交，不能通过 CLI 透明转发。
    if (/\/(?:files|tools\/ocr)(?:\/|$)/i.test(pathname)) return fail(res, 400, '请勾选云解析附件并确认上传。');
    if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
      return fail(res, 400, '无法检查压缩请求中的文档，已停止转发。');
    }
    let body;
    try { body = filterDocuments(JSON.parse(raw)); }
    catch { return fail(res, 400, '无法检查请求中的文档，已停止转发。'); }
    raw = null;
    if (Array.isArray(body?.messages)) {
      filterDocumentPreviews(body.messages);
      restoreProgressGuide(body);
    }
    if (!isDeepSeekBase(cfg.baseUrl) || req.method !== 'POST' || !(messages || countTokens)) {
      return pass(Buffer.from(JSON.stringify(body), 'utf8'));
    }
    if (!Array.isArray(body?.messages)) return fail(res, 400, '缺少有效的消息列表。');

    const extra = {};
    const account = accountFor(cfg);
    const supported = isFlash(body.model);
    let docs;
    try {
      if (resolveAttachments) await resolveAttachments(body, { signal, account, supported });
      docs = collectAttachments(body.messages);
      if (docs.length) {
        const auth = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.headers['x-api-key'];
        if (!account || auth !== cfg.token) throw new Error('文件所属账号与当前请求不一致，请重新开始会话。');
        extra['anthropic-beta'] = mergeBeta(req.headers['anthropic-beta']);
      }
    } catch (e) {
      return fail(res, 400, e.message);
    }

    // 历史引用失效时，仅移除失效块并重试一次。当前附件失效则请用户重选。
    const recover = async bytes => {
      const ids = staleFileIds(bytes, new Set(docs.map(d => d.block.source.file_id)));
      if (!ids.length) return null;
      const failed = docs.filter(d => ids.includes(d.block.source.file_id));
      invalidate(account, ids);
      if (failed.some(d => !d.historical)) {
        throw Object.assign(new Error('云端附件已过期或已移除，请重新选择文件后发送。'), { status: 400 });
      }
      for (const { block } of failed) {
        delete block.source;
        block.type = 'text';
        block.text = '[此前的云解析文档已失效，需要原文时请让用户重新选择并确认。]';
      }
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

module.exports = { createDeepSeekGateway, isDeepSeekBase, isFlash, attachmentTypes, cliSettingsRevision, buildUpstreamUrl, ASK_USER_GUIDE, TOOL_PROGRESS_GUIDE };
