'use strict';

/**
 * Claude Code 工作台 —— 本地服务
 *
 * 直接驱动已安装的 claude CLI（走 stream-json 协议），复用 ~/.claude 里的会话记录，
 * 所以界面里看到的对话和终端里的 `claude --resume` 是同一份数据。
 * 不依赖任何 npm 包。
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { once } = require('node:events');
const { fileURLToPath } = require('url');
const { spawn, execFile } = require('child_process');
const refDigest = require('./public/ref-digest.js');
const { compactEdit, validToolIds, readEditDiff } = require('./edit-preview.js');
const { planMove, applyMove, settleMove, conflict } = require('./conversation-move.js');
const { createPinnedHistory } = require('./pinned-history.js');
const { createTranscriptCache } = require('./transcript-cache.js');
const { createQuotePositions } = require('./quote-positions.js');
const { createTurnMeta, isPeakTime, createTurnTiming } = require('./turn-meta.js');
const { createDeepSeekGateway, isDeepSeekBase, cliSettingsRevision, ASK_USER_GUIDE, TOOL_PROGRESS_GUIDE } = require('./deepseek-gateway.js');
const { prepareCloudFiles, stripCloudMarker, resolveCloudFiles } = require('./deepseek-attachments.js');
const { createRelayPricing } = require('./relay-pricing.js');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const quotePositions = createQuotePositions(DATA_DIR, id => !deletingConversations.has(id) && !!lookupConv(id));
const TOOL_IMAGE_DIR = path.join(DATA_DIR, 'tool-images');
const TOOL_IMAGE_MAX_PER_RESULT = 4;
const TOOL_IMAGE_MERGE_GAP_MS = 60000;        // 连续读图间隔在此时间内视为同一批，追加到上一张卡
const TOOL_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const TOOL_IMAGE_MAX_FILES = 400;
const TOOL_IMAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const TURN_META_FILE = path.join(DATA_DIR, 'turn-meta.json');
const HOME = os.homedir();
const PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
const IS_WIN = process.platform === 'win32';
const IS_PHONE = process.env.WORKBENCH_PHONE === '1';
const CHROME_BROWSER_JS = path.join(ROOT, 'chrome-browser.js');
const CHROME_CONFIG = path.join(DATA_DIR, 'chrome-path.json');
const BUNDLED_CLI_DIR = path.join(ROOT, 'tools', 'playwright-cli');
// 非官方 Key 记录、计费标准与站点价（与电脑端逻辑一致）
const relayPricing = createRelayPricing({ dataDir: DATA_DIR, readClaudeSettings, isDeepSeekBase });

// 安装包自带的 Playwright CLI 优先于系统里其他版本；Claude 子进程会继承这个 PATH，
// 这样技能里的 playwright-cli 命令和顶栏浏览器按钮用的是同一套 CLI。
(function setupBundledCli() {
  if (!fs.existsSync(path.join(BUNDLED_CLI_DIR, 'playwright-cli.cmd'))) return;
  const current = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (current.some(p => p.toLowerCase() === BUNDLED_CLI_DIR.toLowerCase())) return;
  process.env.PATH = [BUNDLED_CLI_DIR, ...current].join(path.delimiter);
})();

// 逐文件同步内置技能，保留本地定制及额外文件。
const { syncBundledSkills } = require('./bundled-skills.js');
function ensureBundledSkills() {
  const { installed, preserved } = syncBundledSkills({
    source: path.join(ROOT, 'skills'),
    target: path.join(HOME, '.claude', 'skills'),
    dataDir: DATA_DIR,
    names: IS_PHONE ? ['deepseek-tools'] : ['playwright-cli', 'deepseek-tools']
  });
  if (installed.length) console.log('[skills] 更新了 ' + installed.length + ' 个内置技能文件');
  if (preserved.length) console.log('[skills] 保留了 ' + preserved.length + ' 项本地定制');
}

// ---------------------------------------------------------------- DeepSeek 文档网关
// 拦截未确认的文档原件，恢复已授权的云附件。Claude Code 的工具声明和调用照常透传。
let deepseekGateway = null;
let deepseekGatewayPort = 0;
const launchSettingsFiles = new Set();

function deepseekGatewayConfig() {
  const env = readClaudeSettings()?.env || {};
  const baseUrl = String(env.ANTHROPIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const token = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
  if (!baseUrl || !isDeepSeekBase(baseUrl)) return null;
  return { baseUrl, token };
}

async function startDeepSeekGateway() {
  if (deepseekGateway || typeof fetch !== 'function') return;
  try {
    const gw = createDeepSeekGateway({
      getConfig: deepseekGatewayConfig,
      resolveAttachments: (body, ctx) => resolveCloudFiles(body, ctx, gw),
      cacheFile: path.join(DATA_DIR, 'deepseek-files.json')
    });
    const { port } = await gw.listen(0, '127.0.0.1');
    deepseekGateway = gw;
    deepseekGatewayPort = port;
    console.log(`[gateway] DeepSeek 网关已启动 127.0.0.1:${port}`);
  } catch (e) {
    console.error('[gateway] 启动失败：' + e.message);
  }
}

/** 当前配置下 CLI 应使用的本地网关地址（保留上游 base 的路径前缀，如 /anthropic）；不适用时返回空串。 */
function deepseekGatewayBase() {
  const cfg = deepseekGatewayConfig();
  if (!deepseekGateway || !deepseekGatewayPort || !cfg) return '';
  let suffix = '';
  try { suffix = new URL(cfg.baseUrl).pathname.replace(/\/+$/, ''); } catch { return ''; }
  return 'http://127.0.0.1:' + deepseekGatewayPort + suffix;
}

/** 工作台会话跳过 WebFetch 域名预检，临时设置不写入个人配置。 */
function writeLaunchSettings(gatewayBase) {
  const dir = path.join(DATA_DIR, 'temp');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'launch-settings-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.json');
  const settings = { skipWebFetchPreflight: true };
  if (gatewayBase) {
    settings.env = { ANTHROPIC_BASE_URL: gatewayBase, WORKBENCH_DOCUMENT_CONSENT: 'required' };
  }
  fs.writeFileSync(file, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 });
  launchSettingsFiles.add(file);
  return file;
}

function removeLaunchSettings(file) {
  launchSettingsFiles.delete(file);
  try { fs.unlinkSync(file); } catch { /* ignore */ }
}

// 令牌持久化：远程页面/手机书签在客户端重启后仍然有效。
// 本地界面仍然通过 index.html 注入拿到它；非本机请求必须显式带令牌。
function loadOrCreateToken() {
  const file = path.join(DATA_DIR, 'gui-token.json');
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const token = typeof data.token === 'string' ? data.token.trim() : '';
    if (token.length >= 16) return token;
  } catch { /* 首次运行或文件损坏时重新生成 */ }
  const token = crypto.randomBytes(16).toString('hex');
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8'
    );
  } catch (e) { console.error('[token] 保存失败：' + e.message); }
  return token;
}

const TOKEN = loadOrCreateToken();
// 回环的不同端口共享 Cookie。资源 Cookie 仅用于 APK 自带的脚本、样式和图标。
const phoneAssetToken = IS_PHONE ? crypto.randomBytes(24).toString('hex') : '';

// 远程访问开关：默认关闭，只监听 127.0.0.1。
// 打开后监听 0.0.0.0，但非本机请求（静态文件也包含）一律要求令牌。
const REMOTE_FILE = path.join(DATA_DIR, 'remote.json');
const RUNTIME_FILE = path.join(DATA_DIR, 'runtime.json');

function readRemoteEnabled() {
  try {
    const data = JSON.parse(fs.readFileSync(REMOTE_FILE, 'utf8'));
    return data.enabled === true;
  } catch {
    return false;
  }
}

function writeRemoteEnabled(enabled) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(REMOTE_FILE, JSON.stringify({ enabled: !!enabled }, null, 2) + '\n', 'utf8');
  } catch (e) { console.error('[remote] 保存配置失败：' + e.message); }
}

let remoteEnabled = readRemoteEnabled();
const PERMISSION_MODES = ['bypassPermissions', 'auto', 'acceptEdits', 'plan'];
// Claude Code 的推理档位（--effort）。空字符串表示不传，跟随 settings.json 的 CLAUDE_CODE_EFFORT_LEVEL
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

// 提问工具：次要问题在没人回答时多久按推荐项继续；
// 重要问题等用户，但长时间无人应答会安全取消这一轮，避免进程一直挂着
const ASK_AUTO_MS = 40000;
const ASK_MAJOR_MS = 30 * 60 * 1000;
const ASK_GUIDE = [
  '工作台只允许已勾选并在发送前确认的附件通过云解析通道上传。其他文档只在本地处理，禁止调用外部服务或通过命令上传原件、分片、页面图片、OCR 或编码内容。仅提取任务必需的文字或统计结果。若用户要求不外发内容，不能把原文打印到对话或工具输出；如需云解析请用户自行勾选并确认。',
  '本客户端由用户在桌面上操作。',
  ASK_USER_GUIDE,
  TOOL_PROGRESS_GUIDE,
  '审查代码或排查故障时，确认问题须指出触发条件和对应证据；证据不足标为待验证，若影响修法再做最小核验。'
].join('');

// 聊天图片（粘贴的截图）限制。Claude API 的 5MB 限制算的是 base64 之后的大小。
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGES = 5;
const MAX_IMAGE_B64 = 5 * 1024 * 1024;
const MAX_TOTAL_IMAGE_B64 = 24 * 1024 * 1024;
const MAX_CHAT_BODY = 32 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

// ---------------------------------------------------------------- 状态

const DEFAULT_STATE = {
  folders: [],            // [{ path, addedAt }]
  conversations: {},      // id -> { cwd, title, createdAt, updatedAt, model, permissionMode }
  settings: { defaultPermissionMode: 'bypassPermissions', defaultModel: '', defaultEffort: '' },
  cwdCache: {},           // 项目目录名 -> 真实 cwd
  createdFolders: [],     // 通过手机页/APP 新建的文件夹，只有这些允许删除
  createdFoldersMigrated: false,
  lastConversation: null
};

let state = null;
let stateWritable = false;
let stateDirty = false;
let bootstrapRevision = 0;
let stateSaveStatus = { revision: Date.now(), message: '' };

function setStateSaveWarning(message) {
  if (stateSaveStatus.message === message) return;
  stateSaveStatus = { revision: Math.max(Date.now(), stateSaveStatus.revision + 1), message };
  broadcast({ t: 'state_save_status', status: stateSaveStatus });
}

async function loadState() {
  let lastError;
  let invalidBytes;
  let lastReadSucceeded = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 75));
    let bytes;
    try {
      bytes = await fsp.readFile(STATE_FILE);
      const raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
      const isRecord = v => v != null && typeof v === 'object' && !Array.isArray(v);
      if (!isRecord(raw) || (raw.folders != null && !Array.isArray(raw.folders)) ||
          ['settings', 'conversations', 'cwdCache'].some(k => raw[k] != null && !isRecord(raw[k]))) {
        throw new Error('state.json 的数据结构无效');
      }
      stateWritable = true;
      return {
        ...DEFAULT_STATE,
        ...raw,
        settings: { ...DEFAULT_STATE.settings, ...(raw.settings || {}) },
        conversations: raw.conversations || {},
        folders: raw.folders || [],
        desktopFolderOrder: Number.isSafeInteger(raw.desktopFolderOrder?.revision) &&
          Array.isArray(raw.desktopFolderOrder.paths) && raw.desktopFolderOrder.paths.every(p => typeof p === 'string' && p)
          ? raw.desktopFolderOrder : undefined,
        createdFolders: Array.isArray(raw.createdFolders) ? raw.createdFolders : [],
        cwdCache: raw.cwdCache || {}
      };
    } catch (e) {
      if (!attempt && e.code === 'ENOENT') {
        stateWritable = true;
        break;
      }
      lastError = e;
      lastReadSucceeded = bytes !== undefined;
      if (lastReadSucceeded) invalidBytes = bytes;
    }
  }
  if (lastError && invalidBytes) {
    const backup = STATE_FILE + '.corrupt-' + Date.now() + '-' + crypto.randomUUID();
    try {
      await fsp.writeFile(backup, invalidBytes, { flag: 'wx', flush: true });
      // 备份可能来自早一次读取；末次连文件都没能读到时，现有文件仍应受保护。
      stateWritable = lastReadSucceeded;
      console.error('[state] 已保留损坏的设置文件：', backup);
    } catch (e) { lastError = e; }
  }
  if (!stateWritable) {
    console.error('[state] 本次运行暂停写入 state.json：', lastError?.message);
    setStateSaveWarning('工作台设置已暂停保存。本次设置更改仅在当前运行期间生效，请检查设置文件后重启工作台。');
  }
  return structuredClone(DEFAULT_STATE);
}

// 每轮的耗时 / 用量 / 费用，按该轮最后一条 assistant 消息 id 记录，供历史回显
const turnMeta = createTurnMeta(TURN_META_FILE);
const { read: loadTurnMeta, record: recordTurnMeta, remove: dropTurnMeta } = turnMeta;

let saveTimer = null;
function writeDirtyState() {
  if (!stateWritable || !stateDirty) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
  stateDirty = false;
  setStateSaveWarning('');
}

function scheduleStateWrite(delay) {
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeDirtyState();
    } catch (e) {
      if (!stateSaveStatus.message) console.error('[state] 保存失败', e.message);
      setStateSaveWarning('工作台设置暂未保存，正在自动重试。请检查磁盘空间和设置文件的写入权限。');
      scheduleStateWrite(Math.min(30000, Math.max(1000, delay * 2)));
    }
  }, delay);
  saveTimer.unref?.();
}

function saveState(refreshSidebar = true) {
  if (refreshSidebar) bootstrapRevision++;
  if (!stateWritable) return;
  stateDirty = true;
  if (!saveTimer) scheduleStateWrite(250);
}

// ---------------------------------------------------------------- 小工具

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

// 手机下载生成文件时用的常见类型
const DOWNLOAD_MIME = {
  '.apk': 'application/vnd.android.package-archive',
  '.zip': 'application/zip',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav'
};

function json(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(body);
}

function readJson(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = false;
    const chunks = [];
    req.on('data', c => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;   // 丢弃已收内容，继续把请求读完以便正常返回错误
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (over) return reject(new Error('请求体过大'));
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('无效的 JSON'));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- 远程访问

function isLoopback(req) {
  const addr = (req.socket && req.socket.remoteAddress) || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function cookieValue(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
  }
  return '';
}

/** API / SSE / 静态资源共用的令牌来源：请求头、查询参数、登录后写入的 Cookie */
function requestToken(req, url) {
  return String(
    req.headers['x-gui-token'] ||
    (url && url.searchParams.get('token')) ||
    (!IS_PHONE && cookieValue(req, 'gui_token')) ||
    ''
  );
}

/** 本机所有可被手机访问的 IPv4 地址（Tailscale 的 100.x 单独标出来） */
function localAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      out.push({
        name,
        address: a.address,
        tailscale: a.address.startsWith('100.'),
        url: `http://${a.address}:${SERVER_PORT}/`
      });
    }
  }
  return out;
}

function remoteUrls() {
  if (!remoteEnabled) return [];
  const token = encodeURIComponent(TOKEN);
  return localAddresses().map(a => ({
    ...a,
    // /m/index.html 在新旧版本的服务器上都能直接打开手机版
    url: `${a.url}m/index.html?token=${token}`,
    desktopUrl: `${a.url}?token=${token}`,
    loginUrl: a.url
  }));
}

function serveRemoteLogin(res, pathname, badToken) {
  const action = pathname.startsWith('/m') ? pathname : pathname === '/remote' ? '/remote' : '/';
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>工作台 · 远程访问</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0c0e11;
         color:#e8e6e3; font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
  form { width:min(92vw,360px); background:#14171c; border:1px solid #262b33; border-radius:14px;
         padding:24px; box-shadow:0 18px 50px rgba(0,0,0,.45); }
  h1 { font-size:17px; margin:0 0 6px; }
  p { margin:0 0 16px; color:#9aa3ad; font-size:13px; }
  .err { color:#e0766b; margin:0 0 12px; font-size:13px; }
  input { width:100%; box-sizing:border-box; padding:11px 12px; border-radius:9px; border:1px solid #303743;
          background:#0c0e11; color:#e8e6e3; font:inherit; }
  button { width:100%; margin-top:12px; padding:11px 12px; border:0; border-radius:9px; cursor:pointer;
           background:#e08a5f; color:#1b120c; font:600 15px/1 inherit; }
  code { color:#c9d1d9; word-break:break-all; }
</style></head>
<body><form method="get" action="${action}">
  <h1>远程访问工作台</h1>
  <p>输入电脑上 <code>claude-gui\\data\\gui-token.json</code> 里的令牌。</p>
  ${badToken ? '<p class="err">令牌不正确，请重新输入。</p>' : ''}
  <input name="token" type="password" autocomplete="current-password" placeholder="访问令牌" autofocus>
  <button type="submit">进入</button>
</form></body></html>`;
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer'
  });
  res.end(html);
}

// 桌宠 sidecar 只监听 127.0.0.1，手机访问不到；由工作台服务代理余额查询
const PET_PORTS = Array.from({ length: 10 }, (_, i) => 4780 + i);

async function findPetSidecar() {
  for (const port of PET_PORTS) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(400)
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (data && data.app === 'dsh-pet-bridge') return `http://127.0.0.1:${port}`;
    } catch { /* 试下一个端口 */ }
  }
  return '';
}

async function readdirSafe(dir) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function normKey(p) {
  return IS_WIN ? path.resolve(p).toLowerCase() : path.resolve(p);
}

/**
 * 兼容旧版：2.4.108 之前没有 createdFolders，旧服务端新建的文件夹不会被记录。
 * 只认“文件夹创建时间、首次加入时间和其中对话创建时间几乎同时”的目录，
 * 避免把普通的已有文件夹误标成 APP 新建。
 */
function migrateLegacyCreatedFolders() {
  if (state.createdFoldersMigrated) return;
  if (!Array.isArray(state.createdFolders)) state.createdFolders = [];
  const seen = new Set(state.createdFolders.map(normKey));
  const convs = Object.values(state.conversations || {});
  const addedFolders = [];
  for (const f of state.folders || []) {
    if (!f || !f.path || seen.has(normKey(f.path))) continue;
    const added = Date.parse(f.addedAt || '');
    if (!added) continue;
    let born = 0;
    try { born = fs.statSync(f.path).birthtimeMs || 0; } catch { /* ignore */ }
    if (!born || Math.abs(added - born) > 15000) continue;
    const hit = convs.some(c => hasConversationCwd(c) && normKey(c.cwd) === normKey(f.path)
      && Math.abs(Date.parse(c.createdAt || '') - born) < 15000);
    if (!hit) continue;
    state.createdFolders.push(f.path);
    seen.add(normKey(f.path));
    addedFolders.push(f.path);
  }
  state.createdFoldersMigrated = true;
  saveState();
  if (addedFolders.length) console.log('[state] 已补记旧版 APP 新建文件夹：', addedFolders.join(', '));
}

/** Claude Code 的项目目录编码：所有非字母数字字符 → "-" */
function encodeProjectDir(cwd) {
  return path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
}

function projectDirFor(cwd) {
  return path.join(PROJECTS_DIR, encodeProjectDir(cwd));
}

/** 累加一轮里每次 API 调用的 usage */
function addUsage(acc, u) {
  if (!u) return acc;
  const out = acc || {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0
  };
  out.input_tokens += u.input_tokens || 0;
  out.output_tokens += u.output_tokens || 0;
  out.cache_creation_input_tokens += u.cache_creation_input_tokens || 0;
  out.cache_read_input_tokens += u.cache_read_input_tokens || 0;
  return out;
}

function truncate(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

/** 把 DeepSeek / Claude Code 常见的英文错误换成能看懂的中文。
 *  只覆盖当前实际使用的 DeepSeek 会返回的模型错误，以及网络、进程、工具历史这类通用错误。
 */
function friendlyApiError(message, status) {
  const text = String(message == null ? '' : message).trim();
  if (!text) return text;
  const code = Number(status) ||
    Number((text.match(/\bAPI\s*Error:\s*(\d{3})\b/i) || [])[1]) || 0;

  // DeepSeek 账户余额
  if (code === 402 || /insufficient[\s_-]*balance|余额不足/i.test(text)) {
    return 'DeepSeek 账户余额不足，请充值后重试。';
  }
  // 认证 / API Key
  if (code === 401 || /authentication[ _-]?(?:fails|failed|error)|invalid api key|please run \/login|unauthorized|no such user|invalid token/i.test(text)) {
    return 'DeepSeek API Key 无效或已失效，请到「设置 DeepSeek API」重新填写。';
  }
  // 限流
  if (code === 429 || /rate[ _-]?limit|too many requests|request rejected \(429\)/i.test(text)) {
    return 'DeepSeek 请求过于频繁（限流），请稍等片刻再重试。';
  }
  // 上下文过长
  if (/prompt is too long|context(?:[ _-]?length|[ _-]?window)|maximum context|context_length_exceeded|input (?:is )?too long|too many tokens|token limit|length exceeds|exceed(?:s|ed)? (?:the )?(?:maximum|model|token)/i.test(text)) {
    return '上下文过长，已超过 DeepSeek 模型上限，请压缩上下文或新建对话。';
  }
  // 模型不存在 / 不可用
  if (/model not exist|model not found|invalid model|model is not available|no such model|selected model|model.*(?:may not exist|not supported)|may not have access to it/i.test(text)) {
    return '模型不可用：DeepSeek 当前模型不存在或未开通，请检查模型设置。';
  }
  // CLI 版本过旧
  if (/claude code version is too old|version is too old|please update claude code/i.test(text)) {
    return 'Claude Code 版本过旧，请更新客户端后重试。';
  }
  // 服务繁忙 / 过载
  if (code === 503 || code === 529 || /server overloaded|overloaded|service unavailable|temporarily unavailable|route turned away/i.test(text)) {
    return 'DeepSeek 服务繁忙，请稍后重试。';
  }
  // 服务端错误
  if (code === 500 || code === 502 || code === 504 || /internal server error|server[ _-]?error|bad gateway|gateway timeout/i.test(text)) {
    return 'DeepSeek 服务暂时出错，请稍后重试。';
  }
  // 进程/文件系统错误：先于 API 权限判断，避免 EACCES 被误判成 DeepSeek 403
  if (/\bspawn\b/i.test(text)) {
    if (/enoent/i.test(text)) return '找不到 Claude Code 程序，请检查客户端安装是否完整。';
    if (/eacces|eperm/i.test(text)) return 'Claude Code 程序无法启动：权限不足或被安全软件拦截。';
    return 'Claude Code 进程启动失败，请重启客户端或检查安装。';
  }
  if (/enoent/i.test(text)) return '文件或程序不存在，请检查路径后重试。';
  if (/eacces|eperm/i.test(text)) return '权限不足：请检查文件或目录权限，或安全软件是否拦截。';
  // 权限
  if (code === 403 || /forbidden|permission[ _-]?(?:denied|error)|access denied|account suspended/i.test(text)) {
    return 'DeepSeek 拒绝访问：API Key 权限不足或账户受限，请检查账户状态。';
  }
  // 请求参数
  if (code === 422 || /invalid parameters?|invalid_request_error|invalid request|bad request/i.test(text)) {
    return '请求参数错误：请检查模型、推理档位或上下文后重试。';
  }
  // 请求体过大
  if (code === 413 || /request entity too large|payload too large/i.test(text)) {
    return '请求内容过大：请减少附件或缩短上下文后重试。';
  }
  // 网络 / 代理 / 证书
  if (/ssl|certificate|tls|cert_/i.test(text)) {
    return 'HTTPS 证书校验失败：请检查系统代理、VPN 或证书设置。';
  }
  if (/connection refused|firewall/i.test(text)) {
    return '连接被拒绝：可能是防火墙或代理拦截，请检查网络设置。';
  }
  if (code === 408 || /timed out|timeout|etimedout|und_err_connect_timeout/i.test(text)) {
    return '请求超时：请检查网络或代理后重试。';
  }
  if (/proxy|tunnel/i.test(text)) {
    return '代理连接失败：请检查系统代理或 VPN 后重试。';
  }
  if (/unable to connect to api|connection (?:error|lost|refused|closed)|connection closed before|no response from api|can't reach the api|no internet route|network|econnrefused|econnreset|enotfound|eai_again|epipe|fetch failed|socket hang up|other side closed|und_err_socket|stream ended|malformed_http_response/i.test(text)) {
    return '网络连接失败：请检查网络、代理或 VPN 后重试。';
  }
  // Claude Code 内部工具历史异常
  if (/tool use concurrency|orphaned tool_result|duplicate tool_use id|missing tool result block/i.test(text)) {
    return '对话工具记录异常，本轮已中止。请重试；如果反复出现，请新建对话。';
  }
  // 中断 / 钩子
  if (/request was aborted|request aborted/i.test(text)) {
    return '请求已中断（可能发送了新消息或手动停止）。';
  }
  if (/operation stopped by hook|hook stopped this request/i.test(text)) {
    return '本次操作被钩子停止。';
  }
  // CLI 自己的结果类型（没有更具体的报错文本时）
  if (/error_during_execution/i.test(text)) return '任务执行失败，请重试。';
  if (/error_max_turns/i.test(text)) return '本轮达到最大回合数，请回复「继续」或拆分任务。';
  if (/error_max_budget_usd/i.test(text)) return '本轮达到费用上限，已停止。';
  if (/error_max_structured_output_retries/i.test(text)) return '结构化输出多次重试失败，请重试。';
  // 其他 HTTP 错误：至少给出中文概括，不再整段英文
  if (code === 404) return 'DeepSeek 接口或模型不存在，请检查 API 地址和模型设置。';
  if (code === 400) return 'DeepSeek 请求被拒绝（HTTP 400），请检查模型、附件或上下文后重试。';
  if (/\bAPI\s*Error\b/i.test(text) || code >= 400) {
    return code >= 400
      ? `DeepSeek 接口请求失败（HTTP ${code}），请稍后重试。`
      : 'DeepSeek 接口请求失败，请稍后重试。';
  }
  // 其他英文 CLI/进程异常
  if (/^\s*(?:error|fatal|uncaught|typeerror|syntaxerror):/im.test(text) ||
      /unknown option|invalid argument|command not found|usage:/i.test(text)) {
    return 'Claude Code 启动失败：命令参数或程序异常，请重启客户端后重试。';
  }
  return text;
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') parts.push(b.text || '');
    else if (b.type === 'image') parts.push('[图片]');
  }
  return parts.join('\n');
}

/** 按文件头嗅探图片类型，防止声明的 media_type 与实际内容不符 */
function sniffImageType(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length >= 6 && buf.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4D) return 'image/bmp';
  if (sniffSvg(buf)) return 'image/svg+xml';
  return null;
}

/** SVG 是文本：跳过 BOM、XML 声明、注释和 DOCTYPE 后必须是 <svg> 根元素 */
function sniffSvg(buf) {
  if (!buf.length) return false;
  let text = buf.subarray(0, Math.min(buf.length, 65536)).toString('utf8').replace(/^\uFEFF/, '');
  for (;;) {
    const m = text.match(/^\s*(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)/i);
    if (!m) break;
    text = text.slice(m[0].length);
  }
  return /^<svg[\s>]/i.test(text);
}

const TOOL_IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const toolImageHistoryCache = new Map();

// 通用工作图特征：批量帧、缩略图、临时/缓存目录；不绑定具体业务或工具。
const IMAGE_WORK_PATH_RE = /(^|[/\\])(frames?|tiles?|sprites?|thumbs?|thumbnails?|contact[-_]?sheets?)([/\\]|$)|(?:^|[/\\])frame[-_]?\d+/i;
const IMAGE_TEMP_PATH_RE = /(^|[/\\])(temp|tmp|cache|\.cache|node_modules)([/\\]|$)/i;
const IMAGE_WORK_TOOL_RE = /(frame|video|extract|thumbnail|sprite|tile|contact[-_]?sheet)/i;
const IMAGE_RESULT_TOOL_RE = /(screenshot|capture|browser|playwright|preview|render|snapshot|screen)/i;

/** 从工具参数里找图片路径；不同 MCP 工具命名不统一，只取常见的路径字段。 */
function inputImagePaths(input) {
  const out = [];
  if (!input || typeof input !== 'object') return out;
  const one = v => {
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  };
  for (const k of [
    'file_path', 'path', 'filename', 'image_path', 'imagePath',
    'output_path', 'outputPath', 'save_path', 'savePath',
    'target_path', 'targetPath', 'screenshot_path', 'screenshotPath'
  ]) one(input[k]);
  for (const k of ['files', 'paths', 'images']) {
    const arr = input[k];
    if (!Array.isArray(arr)) continue;
    for (const v of arr) {
      if (typeof v === 'string') one(v);
      else if (v && typeof v === 'object') {
        one(v.path);
        one(v.file_path);
        one(v.filename);
      }
    }
  }
  return out;
}

function statImagePath(p, cwd) {
  try {
    if (typeof p !== 'string' || !p.trim()) return null;
    if (/^(\\\\|\/\/)/.test(p.trim())) return null;
    const full = path.isAbsolute(p.trim()) ? p.trim() : path.resolve(cwd || HOME, p.trim());
    const st = fs.statSync(full);
    return st.isFile() ? { mtimeMs: st.mtimeMs, path: full } : null;
  } catch {
    return null;
  }
}

/**
 * 判断一张工具结果图是“工作图”还是“结果/验收图”。
 * 只看已有元数据：工具名、参数里的路径、图片数量、本轮开始时间和文件修改时间，
 * 不调用模型；不确定时返回 unknown，界面默认保留。
 */
function classifyToolImage(block, images, turnStart, cwd) {
  const name = String((block && block.name) || '');
  const input = (block && block.input) || {};
  const paths = inputImagePaths(input);
  const stats = paths.map(p => statImagePath(p, cwd)).filter(Boolean);
  const newest = stats.length ? Math.max(...stats.map(s => s.mtimeMs)) : 0;
  const start = Number(turnStart) || 0;
  const isNew = !!(newest && start && newest >= start - 120000);
  const pathText = paths.join(' ') + ' ' + stats.map(s => s.path).join(' ');

  if (IMAGE_WORK_TOOL_RE.test(name) || IMAGE_WORK_PATH_RE.test(pathText)) return 'working';
  if (IMAGE_TEMP_PATH_RE.test(pathText) && (!isNew || images.length > 1)) return 'working';
  if (isNew) return 'result';
  if (IMAGE_RESULT_TOOL_RE.test(name)) return 'result';
  if (newest && start && newest < start - 120000) return 'working';
  return 'unknown';
}

function toolResultImages(content) {
  if (!Array.isArray(content)) return [];
  const picked = [];
  let count = 0;
  for (const b of content) {
    if (!b || b.type !== 'image') continue;
    const src = b.source && b.source.type === 'base64' ? b.source : null;
    const mediaType = (src && src.media_type) || b.mime_type || b.mimeType || '';
    const data = (src && src.data) || b.data || '';
    if (!TOOL_IMAGE_EXT[mediaType] || typeof data !== 'string' || !data) continue;
    count += 1;
    if (count > TOOL_IMAGE_MAX_PER_RESULT) return [];
    if (data.length * 3 / 4 > TOOL_IMAGE_MAX_BYTES) continue;
    picked.push({ media_type: mediaType, data });
  }
  return picked;
}

function saveToolImage(img) {
  try {
    const buf = Buffer.from(String(img.data || ''), 'base64');
    if (!buf.length) return null;
    const type = sniffImageType(buf);
    if (!type) return null;
    const ext = TOOL_IMAGE_EXT[type];
    if (!ext) return null;
    const name = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + '.' + ext;
    const file = path.join(TOOL_IMAGE_DIR, name);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(TOOL_IMAGE_DIR, { recursive: true });
      fs.writeFileSync(file, buf);
    }
    return { url: '/api/tool-image?name=' + name, media_type: type };
  } catch (e) {
    console.error('[image] 保存工具图片失败：' + e.message);
    return null;
  }
}

function pruneToolImages() {
  try {
    if (!fs.existsSync(TOOL_IMAGE_DIR)) return;
    const now = Date.now();
    const files = [];
    for (const name of fs.readdirSync(TOOL_IMAGE_DIR)) {
      if (!/^[a-f0-9]{20}\.(png|jpg|webp|gif)$/.test(name)) continue;
      const file = path.join(TOOL_IMAGE_DIR, name);
      try {
        const st = fs.statSync(file);
        files.push({ file, mtime: st.mtimeMs });
      } catch { /* ignore */ }
    }
    files.sort((a, b) => a.mtime - b.mtime);
    let keep = files.filter(f => now - f.mtime <= TOOL_IMAGE_MAX_AGE_MS);
    if (keep.length > TOOL_IMAGE_MAX_FILES) keep = keep.slice(keep.length - TOOL_IMAGE_MAX_FILES);
    const keepSet = new Set(keep.map(f => f.file));
    for (const f of files) {
      if (keepSet.has(f.file)) continue;
      try { fs.unlinkSync(f.file); } catch { /* ignore */ }
    }
  } catch (e) {
    console.error('[image] 清理工具图片失败：' + e.message);
  }
}

const LOCAL_IMAGE_TYPES = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.bmp']);
const MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024;
// SVG 直接在新标签打开时会变成同源顶层文档；sandbox + 禁止外部资源让脚本无法读取令牌或本地接口。
const SVG_IMAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox";

// ---------------------------------------------------------------- 本地 HTML 预览
const PREVIEW_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const PREVIEW_MAX_SESSIONS = 32;
const PREVIEW_MAX_HTML_BYTES = 20 * 1024 * 1024;
const PREVIEW_MAX_FILE_BYTES = 50 * 1024 * 1024;
const PREVIEW_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav'
};
const previewSessions = new Map();

function prunePreviewSessions() {
  const now = Date.now();
  for (const [sid, item] of previewSessions) {
    if (now - item.created > PREVIEW_SESSION_TTL_MS) previewSessions.delete(sid);
  }
  while (previewSessions.size >= PREVIEW_MAX_SESSIONS) {
    previewSessions.delete(previewSessions.keys().next().value);
  }
}

function previewInside(root, target) {
  const norm = p => {
    const s = path.resolve(p);
    return IS_WIN ? s.toLowerCase() : s;
  };
  const r = norm(root);
  const t = norm(target);
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/** 只允许预览当前会话目录内真实存在的 .html / .htm 文件 */
async function resolvePreviewHtml(conv, rawPath) {
  if (!conv || !conv.cwd) throw Object.assign(new Error('会话目录不存在'), { status: 400 });
  let raw = String(rawPath || '').trim();
  if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1).trim();
  if (!raw || raw.includes('\0')) throw Object.assign(new Error('网页路径无效'), { status: 400 });
  if (/^file:\/\//i.test(raw)) {
    try { raw = fileURLToPath(raw); } catch { throw Object.assign(new Error('网页路径无效'), { status: 400 }); }
  }
  if (process.platform === 'win32') {
    raw = raw.replace(/\//g, '\\');
    if (/^\\[a-zA-Z]:\\/.test(raw)) raw = raw.slice(1);
    if (/^\\\\/.test(raw)) throw Object.assign(new Error('网页路径无效'), { status: 400 });
  } else if (/^\/\//.test(raw)) {
    throw Object.assign(new Error('网页路径无效'), { status: 400 });
  }
  let cwdReal;
  try { cwdReal = await fsp.realpath(conv.cwd); }
  catch { throw Object.assign(new Error('对话文件夹不存在'), { status: 404 }); }
  const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(cwdReal, raw);
  let targetReal;
  try { targetReal = await fsp.realpath(target); }
  catch { throw Object.assign(new Error('网页文件不存在'), { status: 404 }); }
  if (!previewInside(cwdReal, targetReal)) {
    throw Object.assign(new Error('只能预览当前对话目录内的网页'), { status: 403 });
  }
  if (!/\.html?$/i.test(targetReal)) {
    throw Object.assign(new Error('只能预览 HTML 网页'), { status: 415 });
  }
  let stat;
  try { stat = await fsp.stat(targetReal); } catch { throw Object.assign(new Error('网页文件不存在'), { status: 404 }); }
  if (!stat.isFile()) throw Object.assign(new Error('不是文件'), { status: 400 });
  if (stat.size > PREVIEW_MAX_HTML_BYTES) throw Object.assign(new Error('网页文件超过 20MB'), { status: 413 });
  const rel = path.relative(cwdReal, targetReal);
  const relUrl = rel.split(path.sep).map(encodeURIComponent).join('/');
  return { cwdReal, targetReal, relUrl, name: path.basename(targetReal) };
}

function createPreviewSession(info) {
  prunePreviewSessions();
  const sid = crypto.randomBytes(16).toString('hex');
  previewSessions.set(sid, { root: info.cwdReal, created: Date.now() });
  const base = '/preview/' + sid + '/';
  return { ok: true, url: base + info.relUrl, base, name: info.name, path: info.targetReal };
}

/** 预览会话是短期能力 URL：沙箱只需要随机 sid，相对资源才能不带令牌加载 */
async function serveHtmlPreview(req, res, url) {
  const fail = (code, text) => {
    res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, '不支持的请求');
  const m = /^\/preview\/([a-f0-9]{32})(\/.*)?$/.exec(url.pathname);
  if (!m) return fail(404, '预览不存在或已过期');
  prunePreviewSessions();
  const session = previewSessions.get(m[1]);
  if (!session) return fail(404, '预览不存在或已过期');
  let rel;
  try { rel = decodeURIComponent(m[2] || '/'); } catch { return fail(400, '预览路径无效'); }
  rel = rel.replace(/^\/+/, '');
  if (rel.includes('\0') || rel.split(/[\\/]/).some(seg => seg === '..' || seg.startsWith('.'))) {
    return fail(403, '不能预览该路径');
  }
  let target = path.resolve(session.root, rel.split('/').join(path.sep));
  if (!previewInside(session.root, target)) return fail(403, '不能预览该路径');
  let stat;
  try { stat = await fsp.stat(target); } catch { return fail(404, '文件不存在'); }
  if (stat.isDirectory()) {
    target = path.join(target, 'index.html');
    try { stat = await fsp.stat(target); } catch { return fail(404, '文件不存在'); }
  }
  if (!stat.isFile()) return fail(404, '文件不存在');
  const ext = path.extname(target).toLowerCase();
  const type = PREVIEW_MIME[ext];
  if (!type) return fail(403, '不支持预览该文件类型');
  if (stat.size > PREVIEW_MAX_FILE_BYTES) return fail(413, '文件过大，无法预览');
  let real;
  try { real = await fsp.realpath(target); } catch { return fail(404, '文件不存在'); }
  if (!previewInside(session.root, real)) return fail(403, '不能预览该路径');
  const headers = {
    'content-type': type,
    'content-length': stat.size,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  };
  if (ext === '.html' || ext === '.htm') {
    headers['content-security-policy'] = 'sandbox allow-scripts allow-forms allow-modals';
  } else if (ext === '.svg') {
    headers['content-security-policy'] = SVG_IMAGE_CSP;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = fs.createReadStream(real);
  stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
  stream.pipe(res);
}

function resolveLocalImagePath(raw, conv) {
  let p = String(raw || '').trim();
  if (!p) return null;
  if (p.startsWith('<') && p.endsWith('>')) p = p.slice(1, -1).trim();
  if (p.includes('\0')) return null;
  if (/^file:\/\//i.test(p)) {
    try { p = fileURLToPath(p); } catch { return null; }
  }
  if (process.platform === 'win32') {
    p = p.replace(/\//g, '\\');
    if (/^\\[a-zA-Z]:\\/.test(p)) p = p.slice(1);
    // 拒绝 UNC / 设备路径，避免模型输出触发 SMB 或设备访问
    if (/^\\\\/.test(p)) return null;
  } else if (/^\/\//.test(p)) {
    return null;
  }
  if (!path.isAbsolute(p)) {
    if (!conv || !conv.cwd) return null;
    p = path.resolve(conv.cwd, p);
  }
  return path.normalize(p);
}

/** 校验并规范化前端传来的图片数组：[{ media_type, data(base64) }] */
function validateImages(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error('图片参数无效');
  if (raw.length > MAX_IMAGES) throw new Error(`最多 ${MAX_IMAGES} 张图片`);

  const out = [];
  const base64 = /^[A-Za-z0-9+/]+={0,2}$/;
  let total = 0;
  for (const img of raw) {
    const media_type = String((img && img.media_type) || '');
    if (!IMAGE_TYPES.has(media_type)) throw new Error('不支持的图片类型');

    let data = String((img && img.data) || '');
    if (/^data:/i.test(data)) {
      const m = data.match(/^data:([^;,]+);base64,([\s\S]*)$/);
      if (!m || m[1] !== media_type) throw new Error('图片 data URL 无效');
      data = m[2];
    }
    // 客户端通常发标准 Base64，只有校验未通过时才兼容带空白或换行的输入。
    if (data.length % 4 !== 0 || !base64.test(data)) {
      const clean = data.replace(/\s+/g, '');
      if (clean === data || clean.length % 4 !== 0 || !base64.test(clean)) throw new Error('图片数据无效');
      data = clean;
    }
    if (data.length > MAX_IMAGE_B64) throw new Error('单张图片超过 5MB');
    total += data.length;
    if (total > MAX_TOTAL_IMAGE_B64) throw new Error('图片总大小过大');

    // 完整校验过编码和大小后，识别四种格式只需前 12 字节（16 个 Base64 字符）。
    const header = Buffer.from(data.slice(0, 16), 'base64');
    if (sniffImageType(header) !== media_type) throw new Error('图片格式与声明不符');
    out.push({ media_type, data });
  }
  return out;
}

/** 组装发给 Claude 的 user 消息内容：图片在前，文字在后 */
function buildUserContent(text, images = []) {
  const content = [];
  for (const img of images) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: img.media_type, data: img.data }
    });
  }
  if (text) content.push({ type: 'text', text });
  return content;
}

// ---------------------------------------------------------------- Claude CLI

let CLAUDE_BIN = IS_WIN ? 'claude.exe' : 'claude';
let CLAUDE_VERSION = '';
const sessionFileCache = new Map();
const pollSessionSearches = new Map();
const POLL_SESSION_MISS_MS = 8000;
const POLL_SESSION_SEARCH_MAX = 128;

function resolveClaude() {
  return new Promise(resolve => {
    const finder = IS_WIN ? 'where' : 'which';
    execFile(finder, ['claude'], { windowsHide: true }, (err, stdout) => {
      if (!err && stdout.trim()) {
        const first = stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
        if (first) CLAUDE_BIN = first;
      }
      execFile(CLAUDE_BIN, ['--version'], { windowsHide: true, shell: IS_WIN && /\.(cmd|bat)$/i.test(CLAUDE_BIN) }, (e2, out2) => {
        if (!e2) CLAUDE_VERSION = String(out2).trim();
        resolve();
      });
    });
  });
}

function spawnClaude(args, cwd) {
  const needsShell = IS_WIN && /\.(cmd|bat)$/i.test(CLAUDE_BIN);
  return spawn(CLAUDE_BIN, args, {
    cwd,
    windowsHide: true,
    shell: needsShell,
    env: {
      ...process.env,
      // 技能里用这个变量定位安装目录下的 chrome-browser.js，避免写死盘符。
      WORKBENCH_DOCUMENT_CONSENT: 'required',
      WORKBENCH_CHROME_BROWSER: CHROME_BROWSER_JS,
      // 让 CLI 在约 51.2 万 token（1M 的 49%）做自动压缩（主要在轮次边界生效）：CLI 实际在
      // 窗口下方约 3.3 万（摘要与缓冲预留）触发，所以窗口设 545,000，兼顾长上下文质量、
      // 压缩损失和缓存花费。真正的轮内兜底在客户端：575,000 停止本轮并手动压缩。
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '545000'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

const pinnedHistory = createPinnedHistory({
  directory: path.join(path.dirname(PROJECTS_DIR), 'workbench-pinned-history'), projectsDir: PROJECTS_DIR
});
const pinJobs = new Map();
const pinSyncs = new Map();

function withPinLock(id, action) {
  const previous = pinJobs.get(id);
  const job = previous ? previous.catch(() => {}).then(action) : Promise.resolve().then(action);
  pinJobs.set(id, job);
  return job.finally(() => { if (pinJobs.get(id) === job) pinJobs.delete(id); });
}

function pinLocationBusy(id, record) {
  return movingConversations.has(id) || deletingConversations.has(id) || record?.pendingMove ||
    (hasConversationCwd(record) && folderBeingDeleted(record.cwd));
}

function pinnedProjectDir(record) {
  const previous = record.pinLocation;
  if (previous && previous.cwd === (record.cwd || '') && typeof previous.project === 'string' &&
      /^[^\\/:\x00]+$/.test(previous.project) && previous.project !== '.' && previous.project !== '..') {
    return path.join(PROJECTS_DIR, previous.project);
  }
  return hasConversationCwd(record) ? projectDirFor(record.cwd) : null;
}

// Called under the pin lock or while a move owns this conversation.
async function syncPinnedFiles(id, record) {
  const live = await findLiveSessionFile(id, record.cwd);
  const folder = live ? path.dirname(live) : pinnedProjectDir(record);
  if (!folder) return false;
  const hasTranscript = await pinnedHistory.sync(id, folder);
  if (hasTranscript) {
    sessionFileCache.set(id, path.join(folder, id + '.jsonl'));
    pollSessionSearches.delete(id);
    if (!record.hadTranscript || folder !== pinnedProjectDir(record)) {
      record.hadTranscript = true;
      if (folder !== pinnedProjectDir(record)) record.pinLocation = { cwd: record.cwd || '', project: path.basename(folder) };
      saveState(false);
    }
  }
  return hasTranscript;
}

function syncPinnedConversation(id) {
  if (pinSyncs.has(id)) return pinSyncs.get(id);
  const job = withPinLock(id, () => {
    const record = state.conversations[id];
    if (record?.pinned && !pinLocationBusy(id, record)) return syncPinnedFiles(id, record);
    return false;
  }).finally(() => { if (pinSyncs.get(id) === job) pinSyncs.delete(id); });
  pinSyncs.set(id, job);
  return job;
}

function logPinError(error) {
  console.error('[pin] 置顶会话记录保护暂未完成：', error.message);
}

async function refreshPinnedHistories(onlyMissing = false) {
  for (const [id, record] of Object.entries(state.conversations)) {
    if (pinLocationBusy(id, record)) continue;
    if (!record?.pinned) {
      if (!onlyMissing && record?.pinCleanupPending) {
        await withPinLock(id, () => clearReleasedPin(id, record)).catch(logPinError);
      }
      continue;
    }
    if (onlyMissing) {
      const dir = pinnedProjectDir(record);
      if (!dir || fs.existsSync(path.join(dir, id + '.jsonl')) === !!record.hadTranscript) continue;
    }
    await syncPinnedConversation(id).catch(logPinError);
  }
}

async function clearReleasedPin(id, record) {
  if (record.pinned || !record.pinCleanupPending) return;
  await pinnedHistory.remove(id);
  delete record.pinCleanupPending;
  delete record.pinLocation;
  saveState(false);
}

async function discardDeletedPin(id, file) {
  const record = state.conversations[id];
  if (!record?.pinned && !record?.pinCleanupPending) return;
  const dir = file ? path.dirname(file) : pinnedProjectDir(record);
  if (dir) await pinnedHistory.removeSideFiles(id, dir);
  await pinnedHistory.remove(id);
}

async function setConversationPin(id, record, pinned) {
  return withPinLock(id, async () => {
    if (state.conversations[id] !== record || pinLocationBusy(id, record)) throw conflict('会话正在变更，请稍后重试');
    if (!stateWritable) throw new Error('暂时无法保存置顶设置，请检查工作台设置文件');
    await clearReleasedPin(id, record);
    // Before removing the last protected link, put any automatically cleaned originals back.
    if (pinned || record.pinned) {
      if (!await syncPinnedFiles(id, record) && pinned && hadTranscript(id, record)) throw new Error(MISSING_HISTORY);
    }
    if (!!record.pinned === pinned) return;
    const before = { pinned: record.pinned, pinnedAt: record.pinnedAt };
    record.pinned = pinned;
    record.pinnedAt = pinned ? Date.now() : 0;
    if (!pinned) record.pinCleanupPending = true;
    try { persistConversationState(); }
    catch (e) {
      delete record.pinCleanupPending;
      Object.assign(record, before);
      if (pinned) await pinnedHistory.remove(id).catch(logPinError);
      throw e;
    }
    if (!pinned) await clearReleasedPin(id, record).catch(logPinError);
  });
}

async function findSessionFile(id, cwd, polling = false) {
  const record = state.conversations[id];
  if (record?.pinned && !pinLocationBusy(id, record)) {
    if (!polling || (record.hadTranscript && !await findLiveSessionFile(id, cwd, true))) {
      try { await syncPinnedConversation(id); }
      catch (e) {
        if (!await findLiveSessionFile(id, cwd, polling)) throw e;
        logPinError(e);
      }
    }
  }
  return findLiveSessionFile(id, cwd, polling);
}

async function findResumeTranscript(id, cwd) {
  const record = state.conversations[id];
  if (!record?.pinned) return findLiveSessionFile(id, cwd);
  // Only a real send renews a stale mtime. Viewing and pinning preserve the original order.
  // Retention has a minimum cutoff of one day. Retry if a sweep unlinked the live name.
  for (let attempt = 0; attempt < 2; attempt++) {
    await syncPinnedConversation(id);
    const file = await findLiveSessionFile(id, cwd);
    if (!file || !record.pinned || pinLocationBusy(id, record)) return file;
    try {
      const handle = await fsp.open(file, 'r+');
      try {
        const stat = await handle.stat();
        if (Date.now() - stat.mtimeMs >= 86400000) await handle.utimes(stat.atime, new Date());
      } finally { await handle.close(); }
      return file;
    } catch (e) { if (e.code !== 'ENOENT' || attempt) throw e; }
  }
}

async function findLiveSessionFile(id, cwd, polling = false) {
  const cached = sessionFileCache.get(id);
  if (cached && fs.existsSync(cached)) return cached;

  // 每次轮询都直接检查当前项目；第一条消息刚产生的转录能立即被发现。
  const current = cwd && path.join(projectDirFor(cwd), id + '.jsonl');
  if (current && current !== cached && fs.existsSync(current)) {
    sessionFileCache.set(id, current);
    return current;
  }

  if (!polling) return searchSessionProjects(id, cached, current);
  const previous = pollSessionSearches.get(id);
  if (previous && previous.expiresAt > Date.now()) return previous.search;
  pollSessionSearches.delete(id);
  const entry = { search: searchSessionProjects(id, cached, current), expiresAt: Infinity };
  pollSessionSearches.set(id, entry);
  if (pollSessionSearches.size > POLL_SESSION_SEARCH_MAX) {
    pollSessionSearches.delete(pollSessionSearches.keys().next().value);
  }
  try {
    const file = await entry.search;
    if (!file) entry.expiresAt = Date.now() + POLL_SESSION_MISS_MS;
    return file;
  } finally {
    if (entry.expiresAt === Infinity && pollSessionSearches.get(id) === entry) {
      pollSessionSearches.delete(id);
    }
  }
}

async function searchSessionProjects(id, cached, current) {
  // 只在本次同步查找中去重。等待目录列表期间可能落盘，后面的扫描仍逐一检查。
  const checked = new Set([cached, current]);
  for (const f of state.folders) {
    const p = path.join(projectDirFor(f.path), id + '.jsonl');
    if (checked.has(p)) continue;
    checked.add(p);
    if (fs.existsSync(p)) {
      sessionFileCache.set(id, p);
      return p;
    }
  }
  // 再全盘扫描项目目录
  for (const d of await readdirSafe(PROJECTS_DIR)) {
    if (!d.isDirectory()) continue;
    const p = path.join(PROJECTS_DIR, d.name, id + '.jsonl');
    if (fs.existsSync(p)) {
      sessionFileCache.set(id, p);
      return p;
    }
  }
  return null;
}

function waitChildExit(child, ms = 1500) {
  if (!child || child.exitCode !== null || child.signalCode != null) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      child.removeListener('exit', done);
      child.removeListener('close', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    child.once('exit', done);
    child.once('close', done);
  });
}

const movingConversations = new Map();
const deletingConversations = new Set();
const deletingFolders = new Set();

function folderBeingDeleted(cwd) {
  for (const folder of deletingFolders) {
    const rel = path.relative(folder, cwd);
    if (!rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) return true;
  }
  return false;
}

function persistConversationState() {
  if (!stateWritable) throw new Error('暂时无法保存会话设置，请检查设置文件后重试');
  stateDirty = true;
  writeDirtyState();
}

async function recoverMove(id, record) {
  const journal = record.pendingMove;
  if (!journal) return;
  await settleMove(PROJECTS_DIR, id, journal, !!journal.committed);
  delete record.pendingMove;
  try { persistConversationState(); }
  catch (e) { record.pendingMove = journal; throw e; }
}

async function recoverConversationMoves() {
  for (const [id, record] of Object.entries(state.conversations)) {
    if (!record?.pendingMove) continue;
    try { await recoverMove(id, record); }
    catch (e) { console.error('[move] 会话记录等待恢复：', e.message); }
  }
}

async function moveConversation(id, targetCwd) {
  const record = ensureConvState(id);
  if (!record) throw Object.assign(new Error('会话不存在'), { status: 404 });
  const target = path.resolve(targetCwd);
  if (movingConversations.has(id) || deletingConversations.has(id) ||
      folderBeingDeleted(record.cwd) || folderBeingDeleted(target)) throw conflict('会话或文件夹正在变更，请稍后重试');
  movingConversations.set(id, { source: record.cwd, target });
  try {
    await pinJobs.get(id)?.catch(() => {});
    await recoverMove(id, record);
    if (record.pinned) await syncPinnedFiles(id, record);
    const source = record.cwd;
    if (!path.relative(source, target)) {
      if (state.conversations[id] === record) broadcast({ t: 'conv_moved', id, cwd: target });
      return;
    }
    const stat = await fsp.stat(target).catch(() => null);
    if (!stat?.isDirectory()) throw Object.assign(new Error('目标文件夹不存在'), { status: 400 });
    const runner = runners.get(id);
    if (runner && (runner.busy || runner.starting || runner.launching)) {
      throw conflict('对话正在运行，等这一轮结束后再移动');
    }
    const hasScheduledWork = runner ? runner.hasPendingScheduledWork() :
      scheduledTasksIn(source).some(task => isActiveScheduledTask(task, id));
    if (hasScheduledWork) {
      throw conflict('对话仍有正在运行或等待执行的任务，请结束后再移动');
    }
    if (runner?.child) {
      const child = runner.child;
      runner.kill();
      await waitChildExit(child);
      if (child.exitCode === null && child.signalCode == null) throw conflict('正在关闭旧会话进程，请稍后重试');
    }
    const file = await findSessionFile(id, source);
    if (!file && hadTranscript(id, record)) throw conflict(MISSING_HISTORY);
    const destDir = projectDirFor(target);
    const journal = await planMove({ id, sourceDir: projectDirFor(source), targetDir: destDir,
      file, projectsDir: PROJECTS_DIR });
    const previousMoveLength = record.movedTranscriptSize;
    const movedSize = file ? (await fsp.stat(file)).size : null;
    record.pendingMove = journal;
    try { persistConversationState(); }
    catch (e) { delete record.pendingMove; throw e; }
    let added = false;
    try {
      if (journal.steps.length) await applyMove(PROJECTS_DIR, id, journal, persistConversationState);
      if (!state.folders.some(f => normKey(f.path) === normKey(target))) {
        state.folders.unshift({ path: target, addedAt: new Date().toISOString() });
        added = true;
      }
      record.cwd = target;
      if (movedSize != null) record.movedTranscriptSize = movedSize;
      journal.committed = true;
      persistConversationState();
    } catch (cause) {
      if (added) state.folders = state.folders.filter(f => f.path !== target);
      record.cwd = source;
      if (previousMoveLength == null) delete record.movedTranscriptSize;
      else record.movedTranscriptSize = previousMoveLength;
      delete journal.committed;
      try { await recoverMove(id, record); }
      catch (e) { throw new Error('会话移动未完成，重试将继续恢复原记录：' + e.message); }
      throw cause;
    }
    if (runner) runner.cwd = target;
    const cached = convIndex.get(id);
    if (cached) cached.cwd = target;
    if (file) {
      transcriptCache.delete(file);
      metaCache.delete(file);
      if (metaDisk) { delete metaDisk[file]; saveMetaDiskSoon(); }
      sessionFileCache.set(id, path.join(destDir, id + '.jsonl'));
    }
    pollSessionSearches.delete(id);
    workbenchStatusCache.delete(id);
    bootstrapRevision++;
    // The committed journal remains durable if cross-volume cleanup must be retried.
    await recoverMove(id, record);
    broadcast({ t: 'conv_moved', id, cwd: target });
  } finally {
    movingConversations.delete(id);
  }
}

/** 删除某个文件夹（含子文件夹）下的所有对话，返回删除数量。 */
async function deleteConversationsUnder(target) {
  const key = normKey(target);
  const prefix = key.endsWith(path.sep) ? key : key + path.sep;
  const ids = Object.keys(state.conversations || {}).filter(id => {
    const c = state.conversations[id];
    if (!hasConversationCwd(c)) return false;
    const ck = normKey(c.cwd);
    return ck === key || ck.startsWith(prefix);
  });
  for (const id of ids) {
    const r = runners.get(id);
    if (r) {
      try { r.kill({ removing: true }); } catch { /* ignore */ }
      runners.delete(id);
    }
    await pinJobs.get(id)?.catch(() => {});
    const file = await findSessionFile(id);
    if (file) {
      try { await fsp.unlink(file); } catch (e) { if (state.conversations[id]?.pinned) throw e; }
    }
    await discardDeletedPin(id, file);
    delete state.conversations[id];
    convIndex.delete(id);
    bootstrapRevision++;
    if (state.lastConversation === id) state.lastConversation = null;
    sessionFileCache.delete(id);
    pollSessionSearches.delete(id);
    quotePositions.remove(id);
    dropTurnMeta(id);
    titleAttempts.delete(id);
    titleSkipped.delete(id);
    broadcast({ t: 'conv_removed', id });
  }
  return ids.length;
}

async function cwdOfProjectDir(dirName) {
  if (state.cwdCache[dirName]) return state.cwdCache[dirName];
  const dir = path.join(PROJECTS_DIR, dirName);
  for (const d of await readdirSafe(dir)) {
    if (!d.isFile() || !d.name.endsWith('.jsonl')) continue;
    const file = path.join(dir, d.name);
    let fd;
    try {
      fd = await fsp.open(file, 'r');
      const buf = Buffer.alloc(256 * 1024);
      const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      for (const line of text.split('\n')) {
        if (!line.includes('"cwd"')) continue;
        try {
          const o = JSON.parse(line);
          if (o.cwd) {
            state.cwdCache[dirName] = o.cwd;
            saveState(false);
            return o.cwd;
          }
        } catch { /* 截断的行，跳过 */ }
      }
    } catch { /* ignore */ }
    finally { if (fd) await fd.close().catch(() => {}); }
  }
  return null;
}

// ---------------------------------------------------------------- 会话解析

const metaCache = new Map(); // file -> { stamp, size, offset, tail, state, meta, firstUser, hasAiTitle }
const metaJobs = new Map();  // file -> Promise（同一文件的增量解析串行化，避免重复应用追加内容）

// 会话元数据缓存持久化：启动时不用把几十 MB 的历史记录全部重读一遍。
// 文件只会在末尾追加，所以记录 offset/tail 后，后续只需要读新增的字节。
const META_CACHE_FILE = path.join(DATA_DIR, 'session-meta-cache.json');
// 解析规则变更时升版本，旧的磁盘缓存会自动失效并全量重扫
const META_CACHE_V = 2;
const META_TAIL_MAX = 64 * 1024;
let metaDisk = null;
let metaDiskTimer = null;

function loadMetaDisk() {
  if (metaDisk) return metaDisk;
  metaDisk = {};
  try {
    const raw = JSON.parse(fs.readFileSync(META_CACHE_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) metaDisk = raw;
  } catch { /* 首次运行或文件损坏，忽略 */ }
  return metaDisk;
}

// 从旧版索引恢复历史标记，使遗留标题与真正的新草稿可以区分。
function hadTranscript(id, record) {
  if (!hasConversationCwd(record)) return false;
  if (record.hadTranscript) return true;
  const file = path.join(projectDirFor(record.cwd), id + '.jsonl');
  return loadMetaDisk()[file]?.state?.userTurns > 0;
}

const MISSING_HISTORY = '对话历史文件不存在。恢复原记录后可重新打开。';

function saveMetaDiskSoon() {
  if (metaDiskTimer) return;
  metaDiskTimer = setTimeout(() => {
    metaDiskTimer = null;
    try {
      const entries = Object.entries(metaDisk || {});
      const kept = entries.length > 400
        ? entries.sort((a, b) => (b[1].savedAt || 0) - (a[1].savedAt || 0)).slice(0, 400)
        : entries;
      const tmp = META_CACHE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(kept)), 'utf8');
      fs.renameSync(tmp, META_CACHE_FILE);
    } catch { /* 缓存写失败不影响主流程 */ }
  }, 1200);
  metaDiskTimer.unref?.();
}

function metaState() {
  return { title: null, preview: null, firstUser: null, userTurns: 0, createdAt: null };
}

function applyMetaLine(state, o) {
  if (!o || typeof o !== 'object') return;
  if (o.type === 'ai-title' && o.aiTitle) {
    state.title = o.aiTitle;
    return;
  }
  if (o.type === 'last-prompt' && o.lastPrompt) {
    state.preview = o.lastPrompt;
    return;
  }
  // 助手正文优先于用户提问作为侧栏预览：任务跑完后显示最终结论
  if (o.type === 'assistant') {
    if (!o.isSidechain && !isSyntheticNoResponse(o.message)) {
      const c = o.message && o.message.content;
      if (Array.isArray(c)) {
        const t = c.filter(b => b && b.type === 'text').map(b => b.text || '')
          .join('').replace(/\s+/g, ' ').trim();
        if (t) state.preview = t;
      }
    }
    return;
  }
  if (o.timestamp && !state.createdAt) state.createdAt = o.timestamp;
  if (o.type !== 'user' || o.isSidechain || o.isMeta) return;

  const c = o.message && o.message.content;
  let t = '';
  let hasImage = false;
  if (typeof c === 'string') t = c;
  else if (Array.isArray(c)) {
    if (c.some(b => b && b.type === 'tool_result')) return;
    t = c.filter(b => b && b.type === 'text').map(b => b.text || '').join('');
    hasImage = c.some(b => b && b.type === 'image');
  }
  if (!t.trim() && !hasImage) return;
  state.userTurns++;
  if (!state.firstUser) state.firstUser = t.trim() || '[图片]';
}

function applyMetaText(state, text) {
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    applyMetaLine(state, o);
  }
}

/** 文件末尾可能没有换行；如果这半行本身已经是完整 JSON，就按旧逻辑解析掉 */
function consumeMetaTail(state, tail) {
  if (!tail) return { tail: '', bytes: 0 };
  try {
    applyMetaLine(state, JSON.parse(tail));
    return { tail: '', bytes: Buffer.byteLength(tail, 'utf8') };
  } catch {
    return { tail, bytes: 0 };
  }
}

function metaFromState(file, stat, state) {
  const firstUser = state.firstUser || '';
  return {
    meta: {
      id: path.basename(file, '.jsonl'),
      file,
      title: state.title || (firstUser ? truncate(firstUser, 40) : '新对话'),
      preview: truncate(state.preview || firstUser || '', 90),
      turns: state.userTurns,
      createdAt: state.createdAt || stat.birthtime.toISOString(),
      updatedAt: stat.mtime.toISOString(),
      size: stat.size
    },
    firstUser,
    hasAiTitle: !!state.title
  };
}

/** 只切出完整的行；末尾没写完的半行留给下一次追加时再拼 */
function splitCompleteLines(text) {
  const cut = text.lastIndexOf('\n');
  if (cut < 0) return { complete: '', tail: text };
  return { complete: text.slice(0, cut + 1), tail: text.slice(cut + 1) };
}

async function readRange(file, start, length) {
  if (length <= 0) return '';
  const fd = await fsp.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let off = 0;
    while (off < length) {
      const { bytesRead } = await fd.read(buf, off, length - off, start + off);
      if (!bytesRead) break;
      off += bytesRead;
    }
    return buf.subarray(0, off).toString('utf8');
  } finally {
    await fd.close().catch(() => {});
  }
}

function readSessionMeta(file, stat) {
  // 同一文件的读取串行化：增量解析依赖上一次的 offset，并发应用会重复计数
  const prev = metaJobs.get(file) || Promise.resolve();
  const job = prev.then(
    () => readSessionMetaNow(file, stat),
    () => readSessionMetaNow(file, stat)
  );
  metaJobs.set(file, job);
  return job.finally(() => {
    if (metaJobs.get(file) === job) metaJobs.delete(file);
  });
}

async function readSessionMetaNow(file, stat) {
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const cached = metaCache.get(file);
  if (cached && cached.stamp === stamp) return cached.meta;

  const disk = loadMetaDisk()[file];
  // 磁盘缓存带格式版本；以后解析规则变了直接升 v，旧缓存会自动失效
  const diskEntry = disk && disk.v === META_CACHE_V ? disk : null;
  let entry = cached || diskEntry;
  let state = null;
  let offset = 0;
  let tail = '';
  let append = false;

  if (entry && entry.state && typeof entry.offset === 'number' && typeof entry.size === 'number' &&
      (entry.tail || '').length <= META_TAIL_MAX) {
    if (entry.stamp === stamp) {
      const parsed = metaFromState(file, stat, entry.state);
      metaCache.set(file, {
        ...entry, meta: parsed.meta,
        firstUser: parsed.firstUser, hasAiTitle: parsed.hasAiTitle
      });
      return parsed.meta;
    }
    // 只处理“变长”的文件；同尺寸但 mtime 变化（被重写）时退回全量解析
    const tailBytes = Buffer.byteLength(entry.tail || '', 'utf8');
    if (stat.size > entry.size && entry.offset >= 0 && entry.offset + tailBytes <= stat.size) {
      state = entry.state;
      offset = entry.offset;
      tail = entry.tail || '';
      append = true;
    }
  }

  if (append) {
    // offset 指向 tail 的起点，tail 已经读过；只需要读 tail 之后新追加的字节
    const start = offset + Buffer.byteLength(tail, 'utf8');
    const delta = await readRange(file, start, stat.size - start);
    const split = splitCompleteLines(tail + delta);
    applyMetaText(state, split.complete);
    offset += Buffer.byteLength(split.complete, 'utf8');
    tail = split.tail;
  } else {
    const text = await fsp.readFile(file, 'utf8');
    const split = splitCompleteLines(text);
    state = metaState();
    applyMetaText(state, split.complete);
    offset = Buffer.byteLength(split.complete, 'utf8');
    tail = split.tail;
  }

  const consumed = consumeMetaTail(state, tail);
  tail = consumed.tail;
  offset += consumed.bytes;

  // 超长的半行（例如正在写入的大工具结果）不放进缓存；offset 置 -1，下次全量解析，
  // 避免把已经写完整的半行漏掉或重复计数。
  if (tail.length > META_TAIL_MAX) { tail = ''; offset = -1; }

  const parsed = metaFromState(file, stat, state);
  const rec = {
    stamp, size: stat.size, offset, tail, state,
    meta: parsed.meta, firstUser: parsed.firstUser, hasAiTitle: parsed.hasAiTitle,
    savedAt: Date.now()
  };
  metaCache.set(file, rec);
  loadMetaDisk()[file] = {
    v: META_CACHE_V, stamp, size: stat.size, offset, tail, state, savedAt: Date.now()
  };
  saveMetaDiskSoon();
  return parsed.meta;
}

/** 会话的第一条用户消息（用于生成标题），顺带判断 CLI 是否已经写过 ai-title */
async function sessionFirstPrompt(file) {
  try {
    const stat = await fsp.stat(file);
    await readSessionMeta(file, stat);
    const cached = metaCache.get(file) || {};
    return { firstUser: cached.firstUser || '', hasAiTitle: !!cached.hasAiTitle };
  } catch {
    return { firstUser: '', hasAiTitle: false };
  }
}

// ---------------------------------------------------------------- 自动标题
//
// GUI 走的是 `claude -p --input-format stream-json` 无头模式，这种模式下 Claude Code
// 不会生成终端里那种 ai-title（实测只会写 queue-operation）。这里用同一份模型配置
// 单独发一个很小的请求，把第一条用户消息概括成标题，存进 state 并广播给界面。

const titleJobs = new Map();      // convId -> Promise
const titleAttempts = new Map();  // convId -> 次数（失败/无内容时避免无限重试）
const titleSkipped = new Set();   // 已有 ai-title 的会话，本进程内不再检查
const TITLE_MAX_ATTEMPTS = 3;

/** 读取 ~/.claude/settings.json 里配置的模型 API，作为生成标题用的轻量请求通道 */
function titleApiConfig() {
  const s = readClaudeSettings();
  const env = { ...process.env, ...(s.env || {}) };
  const token = String(env.ANTHROPIC_AUTH_TOKEN || '').trim();
  const apiKey = String(env.ANTHROPIC_API_KEY || '').trim();
  const rawModel = String(
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL || env.ANTHROPIC_SMALL_FAST_MODEL ||
    env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_SONNET_MODEL || ''
  ).trim();
  if ((!token && !apiKey) || !rawModel || typeof fetch !== 'function') return null;

  // `deepseek-flash[1m]` 里的 [1m] 是 Claude Code 自己的上下文标记，真实模型名要剥掉
  const model = rawModel.replace(/\[[^\]]*\]\s*$/, '').trim();
  if (!model) return null;

  let base = String(env.ANTHROPIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base) base = 'https://api.anthropic.com';
  const url = /\/v1$/i.test(base) ? base + '/messages' : base + '/v1/messages';

  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01'
  };
  if (token) headers.authorization = 'Bearer ' + token;
  else headers['x-api-key'] = apiKey;

  return { url, model, headers };
}

function buildTitlePrompt(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
  return [
    '请根据下面这段对话的第一条用户消息，起一个简短、具体的中文标题。',
    '要求：不超过 20 个字；概括主要任务或主题；不要使用引号、书名号或标点；',
    '不要“标题：”之类的前缀；只输出标题本身。',
    '',
    '第一条消息：',
    clean
  ].join('\n');
}

function sanitizeTitle(raw) {
  let t = String(raw || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  t = t.replace(/^好的[，,。.！!\s]*/, '');
  t = t.replace(/^(标题|题目|title)\s*[:：]\s*/i, '');
  t = t.replace(/^(标题|题目|title)\s*(?:是|为)\s*[:：]?\s*/i, '');
  t = t.replace(/^\*\*(.*)\*\*$/, '$1');
  t = t.replace(/^[ \t"'“”‘’《「『]+/, '').replace(/[ \t"'“”‘’》」』]+$/, '');
  t = t.replace(/[。．.!！?？；;，,、\s]+$/, '');
  t = t.replace(/\s+/g, ' ').trim();
  const chars = Array.from(t);
  if (chars.length > 40) t = chars.slice(0, 40).join('').trim();
  return t;
}

async function requestConversationTitle(text) {
  const cfg = titleApiConfig();
  if (!cfg) return '';
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: cfg.headers,
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 512,
      temperature: 0.3,
      system: '你负责给对话起标题，只输出标题本身，不要解释。',
      messages: [{ role: 'user', content: buildTitlePrompt(text) }]
    }),
    signal: AbortSignal.timeout(30000)
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} ${detail.slice(0, 200)}`);
  }
  const data = await res.json();
  const out = Array.isArray(data.content)
    ? data.content.filter(b => b && b.type === 'text').map(b => b.text || '').join('')
    : '';
  return sanitizeTitle(out);
}

async function generateAutoTitle(convId, fallbackText) {
  let conv = state.conversations[convId];
  if (!hasConversationCwd(conv) || conv.title || titleSkipped.has(convId)) return null;
  if ((titleAttempts.get(convId) || 0) >= TITLE_MAX_ATTEMPTS) return null;

  let firstUser = String(fallbackText || '').trim();
  const file = await findSessionFile(convId);
  if (file) {
    const info = await sessionFirstPrompt(file);
    if (info.hasAiTitle) { titleSkipped.add(convId); return null; }
    if (info.firstUser.trim()) firstUser = info.firstUser.trim();
  }
  // 没有可概括的文字（纯图片 / 斜杠命令）时不浪费调用次数
  if (!firstUser || firstUser === '[图片]' || firstUser.startsWith('/')) return null;

  titleAttempts.set(convId, (titleAttempts.get(convId) || 0) + 1);
  const title = await requestConversationTitle(firstUser);
  if (!title) return null;

  conv = state.conversations[convId];
  if (!conv || conv.title) return null;  // 生成期间被重命名了
  conv.title = title;
  conv.titleGenerated = true;
  saveState();
  const idx = convIndex.get(convId);
  if (idx) idx.title = title;
  broadcast({
    t: 'conv_meta', id: convId, title, permissionMode: conv.permissionMode,
    model: conv.model, effort: conv.effort || ''
  });
  console.log('[title]', convId.slice(0, 8), '→', title);
  return title;
}

function scheduleAutoTitle(convId, fallbackText) {
  if (!convId || !state.conversations[convId]) return null;
  const running = titleJobs.get(convId);
  if (running) return running;
  const job = generateAutoTitle(convId, fallbackText)
    .catch(e => { console.error('[title] 生成失败：', e.message); return null; })
    .finally(() => titleJobs.delete(convId));
  titleJobs.set(convId, job);
  return job;
}

/** 启动后给已有的、还没有标题的会话补上标题（只补界面上可见的这些） */
async function backfillTitles() {
  const ids = Object.entries(state.conversations)
    .filter(([, c]) => hasConversationCwd(c) && !c.title)
    .map(([id]) => id)
    .slice(0, 20);
  for (const id of ids) {
    try { await scheduleAutoTitle(id, null); } catch { /* ignore */ }
    await new Promise(r => setTimeout(r, 400));
  }
}

/**
 * 真正的压缩摘要只在开头出现；引用其它对话的消息里可能夹带旧摘要，
 * 不能让整条用户消息被误判成摘要隐藏掉。
 */
function hasRefContextBlock(text) {
  // 只认完整、独立成行的引用块。压缩摘要正文里可能只是提到这个标签。
  return /(?:^|\n)<gui-reference-context>[ \t]*\r?\n[\s\S]*?\r?\n<\/gui-reference-context>[ \t]*(?=\r?\n|$)/i.test(String(text || ''));
}

function looksLikeCompactSummaryText(text) {
  const s = String(text || '');
  if (hasRefContextBlock(s)) return false;
  return /^\s*(?:This session is being continued|The summary below covers)/i.test(s);
}

/** CLI 在请求被中断/取消时写入的占位回复（不是模型输出）：界面显示成「已停止」提示而不是普通结论 */
function isSyntheticNoResponse(msg) {
  if (!msg || msg.model !== '<synthetic>') return false;
  const content = msg.content;
  return Array.isArray(content) && content.length === 1 &&
    !!content[0] && content[0].type === 'text' &&
    String(content[0].text || '').trim() === 'No response requested.';
}

/** 把一个会话文件解析成前端可直接渲染的消息数组 */
function createTranscriptParser() {
  const messages = [];
  let citedTail = null;
  const citedParts = new WeakMap();
  const assistantById = new Map();
  const toolBlocks = new Map();
  const steerSeen = new Set();
  let lastAssistant = null;
  let lastUserEntry = null;
  let lastCwd = null;
  let gitBranch = null;
  let cliVersion = null;
  let turnStartTs = null;
  // 后台任务通知不是用户消息。主轮已收尾时，把它触发的助手续跑标成新阶段，
  // 让 UI 保留主轮结论；任务中途的通知不切，避免误吞后续工作。
  let pendingTurnBreak = false;
  const hasPendingTool = (entry) => !!entry && Array.isArray(entry.blocks) &&
    entry.blocks.some(b => b && b.type === 'tool_use' && b.result == null);
  // 历史回放按与实时一致的规则合并连续读图
  let imageCardBlk = null;  // 当前卡片所属的工具块
  let imageLastTs = 0;      // 上一张已展示图片的结果时间
  let imageBreak = false;   // 模型正文/插话打断合并
  // 顺带统计当前上下文占用，避免为了这个数字再完整解析一遍 JSONL
  let ctxTokens = 0;
  let compacted = false;

  function line(raw) {
    if (!raw) return;
    let o;
    try { o = JSON.parse(raw); } catch { return; }
    if (typeof o.cwd === 'string' && o.cwd) lastCwd = o.cwd;
    if (typeof o.gitBranch === 'string' && o.gitBranch) gitBranch = o.gitBranch;
    if (typeof o.version === 'string' && o.version) cliVersion = o.version;

    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      const cm = o.compactMetadata || o.compact_metadata || {};
      ctxTokens = cm.postTokens || cm.post_tokens || 0;
      compacted = true;
    } else if (compacted && o.type === 'assistant' && o.message && o.message.usage) {
      const u = o.message.usage;
      const t = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      if (t) ctxTokens = t;
    }

    if (o.isSidechain) return;

    // 停止前没有助手输出时，turn-meta 挂在用户消息上；从本轮第一次 API 请求补模型/档位。
    if (o.type === 'api-request') {
      if (!o.agentId && lastUserEntry && !lastUserEntry.model) {
        const source = o.querySource;
        if (!source || source === 'sdk' || source === 'repl_main_thread' ||
            source.startsWith('repl_main_thread:')) {
          const params = o.params || {};
          const model = String(params.model || '').trim();
          const effort = params.output_config && params.output_config.effort;
          if (model) lastUserEntry.model = model;
          if (typeof effort === 'string' && effort) lastUserEntry.effort = effort;
        }
      }
      return;
    }

    // 运行中插话：Claude Code 会把它存成 queued_command 附件，而不是普通 user 消息
    if (o.type === 'attachment' && o.attachment && o.attachment.type === 'queued_command') {
      const a = o.attachment;
      // 后台任务完成通知是 CLI 注入的系统消息（[SYSTEM NOTIFICATION - NOT USER INPUT]），
      // 不是用户插话，界面上不要显示。
      if (a.commandMode === 'task-notification' ||
          (a.origin && a.origin.kind === 'task-notification') ||
          (typeof a.prompt === 'string' && /^\s*<task-notification\b/i.test(a.prompt))) {
        // 只有上一轮已经收尾（没有未完成的工具调用）才切出通知轮；
        // 任务执行中途来的通知不能误吞后续工作。
        if (!lastAssistant || !hasPendingTool(lastAssistant)) pendingTurnBreak = true;
        return;
      }
      // 普通插话是用户消息，不切通知轮。
      pendingTurnBreak = false;

      const key = a.delivery_id || o.uuid;
      if (key && steerSeen.has(key)) return;
      if (key) steerSeen.add(key);

      const prompt = a.prompt;
      let textPart = '';
      const images = [];
      if (typeof prompt === 'string') {
        textPart = prompt;
      } else if (Array.isArray(prompt)) {
        for (const b of prompt) {
          if (!b) continue;
          if (b.type === 'text') {
            textPart += b.text || '';
          } else if (b.type === 'image' && b.source && b.source.type === 'base64') {
            const mt = b.source.media_type;
            const data = b.source.data;
            if (IMAGE_TYPES.has(mt) && typeof data === 'string' && data.length <= MAX_IMAGE_B64) {
              images.push({ media_type: mt, data });
            }
          }
        }
      }

      textPart = stripCloudMarker(textPart);
      if (!textPart.trim() && !images.length) return;
      lastAssistant = null;
      imageCardBlk = null;
      imageLastTs = 0;
      imageBreak = false;
      messages.push({
        id: o.uuid || key,
        role: 'user',
        text: textPart,
        images: images.length ? images : undefined,
        steer: true,
        ts: o.timestamp || o.attachment.timestamp
      });
      return;
    }

    if (o.type === 'user' && !o.isMeta) {
      const c = o.message && o.message.content;
      let textPart = '';
      const images = [];

      if (typeof c === 'string') {
        textPart = c;
      } else if (Array.isArray(c)) {
        for (const b of c) {
          if (!b) continue;
          if (b.type === 'tool_result') {
            const call = toolBlocks.get(b.tool_use_id);
            if (call) {
              const { blk, entry } = call;
              if (blk.name === 'WebSearch' || blk.name === 'WebFetch') {
                recordWebActivity(entry, b, blk, nativeWebDetail(o, c));
              }
              blk.result = truncate(toolResultText(b.content), 20000);
              blk.isError = !!b.is_error;
              if (blk.name === 'AskUserQuestion' && !blk.isError) {
                const detail = nativeWebDetail(o, c);
                const result = answeredQuestions(blk.input.questions || detail?.questions,
                  detail?.answers || blk.input.answers);
                if (result) blk.askResult = result;
              }
              const ts = Date.parse(o.timestamp) || blk.ts || 0;
              const hasTs = ts > 0;
              const gapOk = !hasTs || !imageLastTs ||
                ts - imageLastTs <= TOOL_IMAGE_MERGE_GAP_MS;
              const canMerge = !!(imageCardBlk && !imageBreak && gapOk);
              const id = b.tool_use_id;
              let saved = toolImageHistoryCache.get(id) || null;
              if (saved && !saved.every(x => {
                const n = String(x.url || '').split('name=')[1] || '';
                return n && fs.existsSync(path.join(TOOL_IMAGE_DIR, n));
              })) {
                toolImageHistoryCache.delete(id);
                saved = null;
              }
              if (saved) {
                // 旧缓存也要重新判一次，避免升级后继续展示工作图
                if (classifyToolImage(blk, saved, blk.turnStart || ts, lastCwd) === 'working') saved = null;
              } else {
                const toolImgs = toolResultImages(b.content);
                if (toolImgs.length &&
                    classifyToolImage(blk, toolImgs, blk.turnStart || ts, lastCwd) !== 'working') {
                  const out = [];
                  const seen = new Set();
                  for (const img of toolImgs) {
                    const one = saveToolImage(img);
                    if (one && !seen.has(one.url)) { seen.add(one.url); out.push(one); }
                  }
                  if (out.length) {
                    saved = out;
                    toolImageHistoryCache.set(id, saved);
                    if (toolImageHistoryCache.size > 1000) {
                      const first = toolImageHistoryCache.keys().next().value;
                      if (first) toolImageHistoryCache.delete(first);
                    }
                  }
                }
              }
              if (saved && saved.length) {
                if (canMerge) {
                  const cardImgs = Array.isArray(imageCardBlk.images) ? imageCardBlk.images : [];
                  const seenUrls = new Set(cardImgs.map(x => x && x.url).filter(Boolean));
                  const add = saved.filter(x => x && x.url && !seenUrls.has(x.url));
                  if (add.length) {
                    // 同一批连续读图：追加到上一张卡
                    imageCardBlk.images = cardImgs.concat(add);
                    if (hasTs) imageLastTs = ts;
                    imageBreak = false;
                  }
                } else {
                  blk.images = saved;
                  imageCardBlk = blk;
                  if (hasTs) imageLastTs = ts;
                  imageBreak = false;
                }
              }
            }
          } else if (b.type === 'text') {
            textPart += b.text || '';
          } else if (b.type === 'image' && b.source && b.source.type === 'base64') {
            const mt = b.source.media_type;
            const data = b.source.data;
            if (IMAGE_TYPES.has(mt) && typeof data === 'string' && data.length <= MAX_IMAGE_B64) {
              images.push({ media_type: mt, data });
            }
          }
        }
      }

      textPart = stripCloudMarker(textPart);
      if (!textPart.trim() && !images.length) return;
      if (/^<(system-reminder|command-name|local-command)/.test(textPart.trim())) return;
      if (o.origin && o.origin.kind && o.origin.kind !== 'human') {
        if (!lastAssistant || !hasPendingTool(lastAssistant)) pendingTurnBreak = true;
        return;
      }

      lastAssistant = null;
      pendingTurnBreak = false;
      turnStartTs = Date.parse(o.timestamp) || turnStartTs;
      imageCardBlk = null;
      imageLastTs = 0;
      imageBreak = false;
      const compactSummary = !!o.isCompactSummary || looksLikeCompactSummaryText(textPart);
      messages.push({
        id: o.uuid, role: 'user', text: textPart,
        images: images.length ? images : undefined,
        ts: o.timestamp,
        compactSummary: compactSummary || undefined
      });
      lastUserEntry = messages[messages.length - 1];
      return;
    }

    if (o.type === 'assistant' && o.message) {
      const msg = o.message;
      const id = msg.id || o.uuid;
      let entry = assistantById.get(id);
      if (!entry) {
        entry = {
          id, role: 'assistant', blocks: [], ts: o.timestamp,
          breakBefore: pendingTurnBreak || undefined
        };
        pendingTurnBreak = false;
        assistantById.set(id, entry);
        messages.push(entry);
        lastAssistant = entry;
      }
      if (entry.blocks[0]?.placeholder) entry.blocks.pop();
      if (isSyntheticNoResponse(msg)) {
        // 中断请求的占位回复：不算模型正文和模型用量，保留标记块供客户端渲染成“已停止”提示
        if (!entry.blocks.some(b => b.syntheticStop)) {
          entry.blocks.push({ type: 'text', text: 'No response requested.', syntheticStop: true });
        }
        return;
      }
      if (msg.usage) entry.usage = msg.usage;
      if (msg.model) entry.model = msg.model;
      if (typeof o.effort === 'string' && o.effort) entry.effort = o.effort;
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const [offset, b] of content.entries()) {
        if (!b) continue;
        recordWebActivity(entry, b);
        if (b.type !== 'text') citedTail = null;
        if (b.type === 'text') {
          const join = citedTail && entry.blocks.at(-1) === citedTail;
          // 引用会把同一段正文拆成多个块。只按块标识去重，保留重复词和换段空白。
          let seen = citedParts.get(entry);
          if (seen || join || b.citations?.length) {
            const key = Number.isInteger(o.apiBlockIndex) ? o.apiBlockIndex + offset :
              o.uuid ? o.uuid + ':' + offset : null;
            if (key !== null) {
              if (seen?.has(key)) continue;
              if (!seen) citedParts.set(entry, seen = new Set());
              seen.add(key);
            }
          }
          if (typeof b.text !== 'string' || (!join && !b.text.trim())) continue;
          if (b.text.trim()) imageBreak = true;
          let textBlock;
          if (join) {
            textBlock = citedTail;
            textBlock.text += b.text;
          } else {
            if (!b.citations?.length && entry.blocks.some(x => x.type === 'text' && x.text === b.text)) continue;
            textBlock = { type: 'text', text: b.text };
            entry.blocks.push(textBlock);
          }
          citedTail = b.citations?.length ? textBlock : null;
        } else if (b.type === 'thinking') {
          if (!b.thinking) continue;
          if (entry.blocks.some(x => x.type === 'thinking' && x.thinking === b.thinking)) continue;
          entry.blocks.push({ type: 'thinking', thinking: b.thinking });
        } else if (b.type === 'tool_use') {
          if (entry.blocks.some(x => x.type === 'tool_use' && x.id === b.id)) continue;
          const blk = {
            type: 'tool_use', id: b.id, name: b.name, input: b.input || {},
            result: null, isError: false,
            ts: Date.parse(entry.ts) || null,
            turnStart: turnStartTs
          };
          entry.blocks.push(blk);
          toolBlocks.set(b.id, { blk, entry });
        }
      }
      if (!entry.blocks.length && !entry.webActivity) entry.blocks.push({ type: 'text', text: '（无内容）', placeholder: true });
    }
  }

  function snapshot() {
    return { messages, contextTokens: ctxTokens, compacted, lastCwd, gitBranch, version: cliVersion };
  }
  return { line, snapshot };
}

// 只保留实际回答的题目，按提问顺序显示，避免从 CLI 的说明文字猜测答案。
function answeredQuestions(questions, answers, auto) {
  if (!Array.isArray(questions) || !answers || typeof answers !== 'object') return null;
  const pairs = [];
  for (const q of questions) {
    const text = q?.question;
    if (typeof text !== 'string' || !text.trim() || !Object.hasOwn(answers, text)) continue;
    const answer = answers[text];
    if (typeof answer === 'string' && answer.trim()) pairs.push([text, answer]);
  }
  if (!pairs.length) return null;
  return { questions: pairs.map(([question]) => ({ question })), answers: Object.fromEntries(pairs),
    ...(auto != null && { auto }) };
}

// Web activity is presentation metadata, never an executable client tool. Collect only
// bounded, safe display fields. Raw results can contain full documents and signatures.
function webSource(source) {
  const raw = source?.url;
  if (typeof raw !== 'string' || raw.length > 2048 || !/^https?:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (!url.hostname || url.username || url.password || url.href.length > 2048) return null;
    for (const key of url.searchParams.keys()) {
      if (/^(?:token|access_token|api[_-]?key|auth|authorization|signature|sig|x-amz-signature)$/i.test(key)) return null;
    }
    const label = source.title || source.content?.title;
    const title = typeof label === 'string'
      ? label.slice(0, 240).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim() : '';
    return { url: url.href, title };
  } catch { return null; }
}

// 原生工具使用外层 tool_use_id 配对。只提取标题、链接和状态，保留 CLI 的原始工具记录。
function nativeWebDetail(frame, blocks) {
  // CLI 的结构化数据属于整帧。多条结果共用一帧时不能把它重复分配给每个调用。
  if (blocks.length > 1 && blocks.filter(b => b?.type === 'tool_result').length !== 1) return null;
  return frame.tool_use_result ?? frame.toolUseResult;
}

function nativeWebResult(tool, block, detail) {
  const search = tool.name === 'WebSearch';
  const step = { id: tool.id, native: true, action: search ? 'search' : 'read_link', done: true };
  if (block.is_error) return { ...step, failed: true };
  if (!search) {
    // 只有非空的 2xx 结果才算读过，重定向提示、空响应和旧版缺字段的结果不计页数。
    if (!Number.isInteger(detail?.code)) return { ...step, unverified: true };
    if (detail.code < 200 || detail.code >= 300 || detail.bytes === 0 ||
        typeof detail.result !== 'string' || !detail.result.trim()) return { ...step, failed: true };
    const page = webSource({ url: detail.url || tool.input?.url, title: detail.title });
    return page ? { ...step, page } : { ...step, unverified: true };
  }
  // 即使后端返回 web_search_tool_result_error，CLI 仍可能写 searchCount:1。
  // 只读结构化结果组，不从查询词、回答正文或工具摘要中猜测网页地址。
  if (!Array.isArray(detail?.results)) return step;
  let error = false, hasResults = false;
  const seen = new Set(), links = [];
  for (const group of detail.results) {
    if (typeof group === 'string') {
      if (/^Web search error:/i.test(group)) error = true;
      continue;
    }
    if (!Array.isArray(group?.content)) continue;
    hasResults = true;
    for (const item of group.content) {
      const source = webSource(item);
      if (!source) continue;
      const page = source.url.split('#')[0];
      if (seen.has(page)) continue;
      seen.add(page);
      if (links.length < 10) links.push(source);
    }
  }
  if (!seen.size && error) return { ...step, failed: true };
  if (hasResults) step.count = seen.size;
  if (links.length) step.links = links;
  return step;
}

// The CLI may send each block twice (stream, then assistant), with input omitted
// in the latter. Match results by ID, not by position. Keep snapshots immutable.
function recordWebActivity(owner, block, tool, detail) {
  const type = block?.type;
  const addSources = type === 'citations_delta' ? [block.citation] : type === 'text' ? block.citations : null;
  const clientTool = type === 'tool_use' ? block : type === 'tool_result' ? tool : null;
  const native = clientTool?.name === 'WebSearch' || clientTool?.name === 'WebFetch';
  const isCall = type === 'server_tool_use';
  const search = type === 'web_search_tool_result';
  if (!(native || isCall || search || type === 'web_fetch_tool_result' || Array.isArray(addSources))) return false;
  const prev = owner.webActivity || { steps: [], sources: [] };
  if (Array.isArray(addSources)) {
    const sources = prev.sources.slice();
    for (const item of addSources) {
      if (item?.type !== 'web_search_result_location') continue;
      const source = webSource(item);
      if (!source) continue;
      const index = sources.findIndex(s => s.url === source.url);
      if (index < 0 && sources.length < 48) sources.push(source);
      else if (index >= 0 && !sources[index].title && source.title) sources[index] = source;
    }
    if (prev.sources.length === sources.length && sources.every((s, i) => s === prev.sources[i])) return false;
    owner.webActivity = { ...prev, sources };
    return true;
  }
  if (isCall && !['deepseek_web_search', 'deepseek_read_url', 'web_search', 'web_fetch'].includes(block.name)) return false;
  const id = isCall || type === 'tool_use' ? block.id : block.tool_use_id;
  if (typeof id !== 'string' || !/^[a-z0-9_.:-]{1,160}$/i.test(id)) return false;
  const index = prev.steps.findIndex(s => s.id === id);
  if (index < 0 && prev.steps.length >= 80) return false;
  const old = prev.steps[index];
  const deep = block.kind === 'deep_search' || old?.deep === true;
  let step;
  if (native) {
    if (type === 'tool_use') {
      if (old) return false;
      step = { id, native: true, action: block.name === 'WebSearch' ? 'search' : 'read_link' };
    } else {
      if (tool.id !== id || old?.failed || old?.page || old?.count != null) return false;
      step = nativeWebResult(tool, block, detail);
    }
  } else if (isCall) {
    if (old?.done) return false;
    const name = block.input?.action;
    const action = ['search', 'open_page', 'read_link', 'find_in_page'].includes(name) ? name :
      old?.action || (block.name === 'deepseek_read_url' || block.name === 'web_fetch' ? 'read_link' :
      deep ? 'lookup' : 'search');
    step = { id, action, deep };
  } else {
    const items = Array.isArray(block.content) ? block.content : [block.content];
    const action = search ? 'search' : old?.action === 'find_in_page' ? 'find_in_page' :
      block.kind === 'read_link' || old?.action === 'read_link' ? 'read_link' : 'open_page';
    // 只统计可用的网页结果。单项失败不能抹掉同批的有效结果。
    step = { id, action, deep, done: true, failed: false };
    if (search) {
      // 仅留两个候选标题与链接供打开失败时查阅，不保存网页摘要或签名。
      const links = [];
      step.count = 0;
      for (const r of items) {
        if (r?.type !== 'web_search_result' || r.error_code) continue;
        const source = webSource(r);
        if (!source) continue;
        step.count++;
        if (links.length < 2 && !links.some(s => s.url === source.url)) links.push(source);
      }
      step.failed = items.length > 0 && !step.count;
      if (links.length) step.links = links;
    } else {
      const page = items.find(r => r?.type === 'web_fetch_result' && !r.error_code);
      if (page) step.page = webSource(page);
      step.failed = !step.page;
    }
  }
  if (old && JSON.stringify(old) === JSON.stringify(step)) return false;
  const steps = prev.steps.slice();
  steps[index < 0 ? steps.length : index] = step;
  // 以调用出现的顺序定位。并行结果和稍后补齐的引用不能把汇总移到结论后面。
  const activity = { ...prev, steps };
  if (!old) {
    activity.afterBlocks = owner.blocks.length + (type === 'tool_use' ? 1 : 0);
    // 桌面收尾会移除空思考和空正文。深搜没有工具行，用前一条可见块定位。
    if (!native && owner.blocks.at(-1)?.key) {
      activity.afterKey = owner.blocks.findLast(b => b.type === 'tool_use' || b.text?.trim())?.key || '';
    } else delete activity.afterKey;
  }
  owner.webActivity = activity;
  return true;
}

/**
 * “引用/交接”用的精简上下文：最近一次压缩摘要 + 最近几十条消息。
 * 只回传文本和工具标签，不带工具结果，避免把几十 MB 长转录整个发给浏览器。
 */
function handoffMessages(messages, maxMessages = 40, maxChars = 20000) {
  let summaryIndex = -1;
  let latestUser = -1;
  let latestReply = -1;
  const first = Math.max(0, messages.length - maxMessages);
  const owners = new Map();
  const awaitingOwner = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') {
      if (m.compactSummary || looksLikeCompactSummaryText(m.text)) {
        if (summaryIndex < 0) summaryIndex = i;
      } else if ((latestUser < 0 || awaitingOwner.length) && refDigest.userExcerpt(m)) {
        if (latestUser < 0) latestUser = i;
        for (const index of awaitingOwner) owners.set(index, i);
        awaitingOwner.length = 0;
      }
    } else if (m.role === 'assistant') {
      if (latestReply < 0 && m.blocks?.some(b => b.type === 'text' && !b.placeholder && !b.syntheticStop && b.text?.trim())) {
        latestReply = i;
      }
      if (i >= first || i === latestReply) awaitingOwner.push(i);
    }
    if (i <= first && summaryIndex >= 0 && latestUser >= 0 && latestReply >= 0 && !awaitingOwner.length) break;
  }
  const summary = messages[summaryIndex];
  const summaryText = summary
    ? refDigest.excerpt(refDigest.stripBlock(summary.text), Math.min(8000, Math.floor(maxChars / 2)))
    : '';
  let remaining = maxChars - summaryText.length;
  const tail = [];
  // 最后一个问题可能还未获答；优先保留它，以及最近文字回复和对应的原问题。
  const indexes = new Set([latestUser, owners.get(latestReply) ?? -1, latestReply]);
  for (let i = messages.length - 1; i >= first; i--) indexes.add(i);
  for (const i of indexes) {
    if (i < 0) continue;
    if (remaining <= 0 || tail.length >= maxMessages) break;
    const m = messages[i];
    if (m.role === 'user' && (m.compactSummary || looksLikeCompactSummaryText(m.text))) continue;
    if (m.role === 'user') {
      const text = refDigest.excerpt(refDigest.userExcerpt(m), Math.min(3000, remaining));
      if (!text) continue;
      tail.push({ index: i, message: { role: 'user', text, ts: m.ts, turnKey: i } });
      remaining -= text.length;
    } else if (m.role === 'assistant') {
      const blocks = [];
      let text = '';
      for (const b of m.blocks || []) {
        if (!b) continue;
        if (b.type === 'text' && !b.placeholder && !b.syntheticStop && b.text && b.text.trim()) {
          text += (text ? '\n' : '') + b.text.trim();
        } else if (b.type === 'tool_use' && b.name) {
          const inp = b.input || {};
          const pick = inp.file_path || inp.path || inp.notebook_path || inp.pattern ||
            inp.command || inp.url || inp.query || inp.description || '';
          const arg = typeof pick === 'string'
            ? pick.replace(/\s+/g, ' ').trim().slice(0, 120)
            : '';
          blocks.push({ type: 'tool_use', name: b.name, input: { description: arg || b.name } });
        }
      }
      const t = refDigest.excerpt(text, Math.min(3000, remaining));
      remaining -= t.length;
      let toolCount = 0;
      for (const b of blocks) {
        const size = b.name.length + b.input.description.length;
        if (size > remaining) break;
        remaining -= size;
        toolCount++;
      }
      blocks.length = toolCount;
      if (t) blocks.unshift({ type: 'text', text: t });
      if (!blocks.length) continue;
      tail.push({ index: i, message: { role: 'assistant', blocks, ts: m.ts, turnKey: owners.get(i) ?? -1 } });
    }
  }
  if (summaryText) tail.push({ index: summaryIndex, message: {
    role: 'user', text: summaryText, ts: summary.ts, compactSummary: true
  } });
  return tail.sort((a, b) => a.index - b.index).map(entry => entry.message);
}

const transcriptCache = createTranscriptCache(createTranscriptParser);

function withTurnMeta(messages, convId) {
  const all = loadTurnMeta();
  // CLI 已保存问答原文。轮次统计只补充是否自动选择，提问和最终结论可能属于不同消息。
  const askModes = new Map();
  const records = messages.map(m => {
    const rec = all[m.role === 'user' ? 'user:' + m.id : m.id];
    if (rec?.convId === convId && rec?.askModes) {
      for (const [id, auto] of Object.entries(rec.askModes)) askModes.set(id, auto);
    }
    return rec;
  });
  return messages.map((m, i) => {
    if (askModes.size && m.blocks?.some(b => b.askResult && askModes.has(b.id))) {
      m = { ...m, blocks: m.blocks.map(b => b.askResult && askModes.has(b.id)
        ? { ...b, askResult: { ...b.askResult, auto: askModes.get(b.id) } } : b) };
    }
    if (!m.id || (m.role !== 'assistant' && !(m.role === 'user' && !m.steer))) return m;
    const rec = records[i];
    if (!rec || (rec.convId && rec.convId !== convId)) return m;
    const { duration, costUsd, usage, ts } = rec;
    const meta = { duration, costUsd, usage, ts };
    // 旧记录没有按轮保存模型/档位时，用同一条助手消息从转录解析出的值补齐。
    if (rec.model || m.model) meta.model = rec.model || m.model;
    if (rec.effort || m.effort) meta.effort = rec.effort || m.effort;
    if (rec.usagePeak) meta.usagePeak = rec.usagePeak;
    if (rec.usageOffpeak) meta.usageOffpeak = rec.usageOffpeak;
    if (rec.billing && typeof rec.billing === 'object') meta.billing = rec.billing;
    if (rec.stopped === true) meta.stopped = true;
    if (rec.error) meta.error = rec.error;
    return { ...m, meta, ...(rec.webActivity && { webActivity:rec.webActivity }) };
  });
}

function trimText(v, n) {
  return typeof v === 'string' && v.length > n ? v.slice(0, n) + '\n…' : v;
}

function lightInput(input) {
  if (!input || typeof input !== 'object') return input;
  const out = { ...input };
  for (const k of ['content', 'new_string', 'old_string', 'prompt', 'task', 'text', 'description']) {
    if (typeof out[k] === 'string' && out[k].length > 2000) {
      out[k] = out[k].slice(0, 2000) + '\n…';
    }
  }
  if (Array.isArray(out.edits)) {
    out.edits = out.edits.map(e => e && typeof e === 'object'
      ? { ...e, old_string: trimText(e.old_string, 2000), new_string: trimText(e.new_string, 2000) }
      : e);
  }
  return out;
}

/** 手机端只需要看摘要：截断工具结果/思考/大段输入，减少长对话加载量 */
function lightenMessages(messages) {
  return messages.map(m => {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.blocks)) return m;
    return {
      ...m,
      blocks: m.blocks.map(b => {
        if (!b) return b;
        if (b.type === 'tool_use') {
          return { ...b, input: lightInput(b.input), result: trimText(b.result, 2000) };
        }
        if (b.type === 'thinking') {
          return { ...b, thinking: trimText(b.thinking, 4000), text: trimText(b.text, 4000) };
        }
        return b;
      })
    };
  });
}

// ---------------------------------------------------------------- 技能 / MCP 管理

const CLAUDE_DIR = path.join(HOME, '.claude');
const USER_SKILLS_DIR = path.join(CLAUDE_DIR, 'skills');
const SKILL_TRASH_DIR = path.join(CLAUDE_DIR, 'skills-trash');
const CLAUDE_JSON_FILE = path.join(HOME, '.claude.json');

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readVersion() {
  const v = readJsonFile(path.join(ROOT, 'version.json'));
  return v && typeof v.version === 'string' ? v.version : '';
}

// ---------------------------------------------------------------- 客户端内更新检查

// 客户端自己的 update-config.json 优先；老版本安装目录的 tools\update-config.json 兜底
const UPDATE_CONFIG_FILES = [
  path.join(ROOT, 'update-config.json'),
  path.join(ROOT, '..', 'tools', 'update-config.json')
];
let updateCheckCache = { at: 0, key: '', data: null };

function resolveUpdateManifest(raw, cfgPath) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^(https?|file):\/\//i.test(s)) return s;
  if (path.isAbsolute(s)) return s;
  return path.resolve(cfgPath ? path.dirname(cfgPath) : ROOT, s);
}

function findUpdateManifestConfig() {
  const envUrl = String(process.env.WORKBENCH_MANIFEST_URL || '').trim();
  if (envUrl) return { url: resolveUpdateManifest(envUrl, ''), configPath: '' };
  for (const p of UPDATE_CONFIG_FILES) {
    const cfg = readJsonFile(p);
    const raw = cfg && typeof cfg.manifestUrl === 'string' ? cfg.manifestUrl : '';
    if (String(raw).trim()) return { url: resolveUpdateManifest(raw, p), configPath: p };
  }
  return { url: '', configPath: '' };
}

function compareVersionStrings(a, b) {
  const pa = String(a || '').split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map(x => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

async function readUpdateManifest(src) {
  if (/^https?:\/\//i.test(src)) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    try {
      const res = await fetch(src, {
        signal: ac.signal,
        redirect: 'follow',
        headers: { 'cache-control': 'no-cache' }
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  }
  let p = src;
  if (/^file:\/\//i.test(p)) p = require('url').fileURLToPath(p);
  return await fsp.readFile(p, 'utf8');
}

function buildUpdateChanges(manifest, current, remote) {
  const out = [];
  const seen = new Set();
  const add = (version, notes, date) => {
    const v = String(version || '').trim();
    if (!v || seen.has(v)) return;
    if (compareVersionStrings(v, current) <= 0) return;
    if (compareVersionStrings(v, remote) > 0) return;
    seen.add(v);
    out.push({
      version: v,
      date: String(date || '').slice(0, 40),
      notes: String(notes || '').slice(0, 2000)
    });
  };

  add(remote, manifest.notes, manifest.publishedAt);
  if (Array.isArray(manifest.releases)) {
    for (const r of manifest.releases) {
      if (r && typeof r === 'object') add(r.version, r.notes, r.date || r.publishedAt);
    }
  }
  out.sort((a, b) => compareVersionStrings(b.version, a.version));
  return out.slice(0, 20);
}

async function getUpdateStatus(force = false) {
  const current = readVersion();
  const cfg = findUpdateManifestConfig();
  if (!cfg.url) return { configured: false, available: false, current: current };
  if (!force && updateCheckCache.data && updateCheckCache.key === cfg.url &&
      Date.now() - updateCheckCache.at < 60000) {
    return updateCheckCache.data;
  }

  const text = await readUpdateManifest(cfg.url);
  let manifest;
  try { manifest = JSON.parse(text); } catch {
    throw new Error('更新清单不是合法 JSON');
  }
  if (manifest.app && String(manifest.app) !== 'claude-workbench') {
    throw new Error('更新清单的 app 不匹配');
  }
  const remote = String(manifest.version || '').trim();
  if (!remote) throw new Error('更新清单缺少 version');

  const patch = manifest.patch && manifest.patch.url ? manifest.patch : null;
  const full = manifest.full && manifest.full.url ? manifest.full : null;
  const data = {
    configured: true,
    available: compareVersionStrings(current, remote) < 0 && !!(patch || full),
    current: current,
    version: remote,
    notes: String(manifest.notes || '').slice(0, 4000),
    changes: buildUpdateChanges(manifest, current, remote),
    manifestUrl: cfg.url,
    size: Number((patch && patch.size) || (full && full.size) || 0) || 0,
    kind: patch ? 'patch' : (full ? 'full' : '')
  };
  updateCheckCache = { at: Date.now(), key: cfg.url, data: data };
  return data;
}

function projectKeyFor(cfg, cwd) {
  if (!cfg || !cfg.projects || !cwd) return null;
  const want = normKey(cwd);
  for (const k of Object.keys(cfg.projects)) {
    if (normKey(k) === want) return k;
  }
  return null;
}

async function pathSize(p, budget = { n: 0 }) {
  if (budget.n > 4000) return 0;
  try {
    const st = await fsp.lstat(p);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) { budget.n++; return st.size; }
    if (!st.isDirectory()) return 0;
    let total = 0;
    for (const name of await fsp.readdir(p)) {
      budget.n++;
      total += await pathSize(path.join(p, name), budget);
      if (budget.n > 4000) break;
    }
    return total;
  } catch { return 0; }
}

function parseSkillFrontmatter(text) {
  const out = {};
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text || '');
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const mm = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!mm) continue;
    const key = mm[1];
    let val = mm[2].trim();
    if (/^[>|][+-]?$/.test(val)) {
      const parts = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        parts.push(lines[++i].trim());
      }
      val = parts.join(' ');
    }
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function skillRootsFor(cwdList) {
  const roots = [{ dir: USER_SKILLS_DIR, scope: 'user', project: null }];
  for (const cwd of cwdList || []) {
    roots.push({ dir: path.join(cwd, '.claude', 'skills'), scope: 'project', project: cwd });
  }
  return roots;
}

async function readSkillEntry(p, ent, root) {
  const isDir = ent.isDirectory();
  const isMd = ent.isFile() && /\.md$/i.test(ent.name);
  if (!isDir && !isMd) return null;
  if (ent.name.startsWith('.')) return null;

  let text = '';
  let main = p;
  try {
    if (isDir) {
      main = path.join(p, 'SKILL.md');
      text = await fsp.readFile(main, 'utf8');
    } else {
      text = await fsp.readFile(p, 'utf8');
    }
  } catch { /* 目录里没有 SKILL.md 也列出来，标记为无效 */ }

  // 技能目录里的 SKILL.md 才算；单独的 .md 只有带 name/description frontmatter 才认，避免把 README 当技能
  if (isMd && !/^---\s*\r?\n[\s\S]*?\b(?:name|description)\s*:/i.test(text)) return null;

  const fm = parseSkillFrontmatter(text);
  const body = text.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, '');
  const fallbackDesc = body.split(/\r?\n/).map(s => s.trim())
    .find(s => s && !s.startsWith('#') && !s.startsWith('<!--')) || '';
  let stat = null;
  try { stat = await fsp.lstat(p); } catch { /* ignore */ }

  return {
    name: String(fm.name || path.basename(p, path.extname(p)) || ent.name),
    description: truncate(String(fm.description || fallbackDesc || ''), 240),
    path: p,
    mainFile: main,
    hasSkillMd: isDir ? !!text : true,
    scope: root.scope,
    project: root.project || null,
    size: await pathSize(p),
    updatedAt: stat && stat.mtime ? stat.mtime.toISOString() : null,
    removable: true
  };
}

async function listSkills(cwdList) {
  const roots = skillRootsFor(cwdList);
  const seen = new Set();
  const skills = [];
  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    const entries = await readdirSafe(root.dir);
    for (const ent of entries) {
      const p = path.join(root.dir, ent.name);
      const key = normKey(p);
      if (seen.has(key)) continue;
      const item = await readSkillEntry(p, ent, root);
      if (item) { seen.add(key); skills.push(item); }
    }
  }
  skills.sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'user' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return skills;
}

function mcpTarget(entry) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const type = String(e.type || e.transport || (e.url ? 'http' : 'stdio')).toLowerCase();
  let target = '';
  if (typeof e.url === 'string' && e.url) {
    try {
      const u = new URL(e.url);
      target = u.protocol + '//' + u.host + u.pathname;
    } catch {
      target = '[URL]';
    }
  } else if (typeof e.command === 'string' && e.command) {
    target = path.basename(e.command);
  }
  return { type, target };
}

async function listMcpServers(cwdList) {
  const cfg = readJsonFile(CLAUDE_JSON_FILE);
  const out = [];
  const add = (name, entry, scope, source, cwd, enabled) => {
    const t = mcpTarget(entry);
    out.push({
      name: String(name),
      scope,
      source,
      cwd: cwd || null,
      type: t.type,
      target: t.target,
      enabled
    });
  };

  if (cfg && cfg.mcpServers && typeof cfg.mcpServers === 'object') {
    for (const [name, entry] of Object.entries(cfg.mcpServers)) {
      add(name, entry, 'user', '~/.claude.json', null, true);
    }
  }

  for (const cwd of cwdList || []) {
    const key = projectKeyFor(cfg, cwd);
    const proj = key && cfg.projects ? cfg.projects[key] : null;

    if (proj && proj.mcpServers && typeof proj.mcpServers === 'object') {
      for (const [name, entry] of Object.entries(proj.mcpServers)) {
        add(name, entry, 'local', '~/.claude.json（项目）', cwd, true);
      }
    }

    const mcpJson = path.join(cwd, '.mcp.json');
    if (fs.existsSync(mcpJson)) {
      const m = readJsonFile(mcpJson);
      const servers = m && m.mcpServers && typeof m.mcpServers === 'object' ? m.mcpServers : null;
      if (servers) {
        const disabled = new Set(proj && Array.isArray(proj.disabledMcpjsonServers) ? proj.disabledMcpjsonServers : []);
        const approved = new Set(proj && Array.isArray(proj.enabledMcpjsonServers) ? proj.enabledMcpjsonServers : []);
        for (const [name, entry] of Object.entries(servers)) {
          add(name, entry, 'project', mcpJson, cwd, disabled.has(name) ? false : (approved.has(name) ? true : null));
        }
      }
    }
  }

  const seen = new Set();
  return out.filter(m => {
    const key = `${m.scope}\u0000${m.cwd || ''}\u0000${m.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extensionCwdList(cwdParam) {
  const set = new Set();
  if (cwdParam) set.add(path.resolve(cwdParam));
  for (const f of state.folders || []) { if (f.path) set.add(path.resolve(f.path)); }
  for (const c of Object.values(state.conversations || {})) { if (hasConversationCwd(c)) set.add(path.resolve(c.cwd)); }
  return [...set].slice(0, 60);
}

async function listExtensions(cwdParam) {
  const cwdList = extensionCwdList(cwdParam);
  const [skills, mcp] = await Promise.all([listSkills(cwdList), listMcpServers(cwdList)]);
  return {
    version: readVersion(),
    skills,
    mcp,
    roots: { userSkills: USER_SKILLS_DIR, trash: SKILL_TRASH_DIR, claudeJson: CLAUDE_JSON_FILE }
  };
}

async function removeSkillDir(target, cwdParam) {
  const cwdList = extensionCwdList(cwdParam);
  const roots = skillRootsFor(cwdList);
  const abs = path.resolve(target);
  let root = null;
  for (const r of roots) {
    const rel = path.relative(path.resolve(r.dir), abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep)) {
      root = r;
      break;
    }
  }
  if (!root) throw new Error('只能卸载技能目录里的直接子项');
  const st = await fsp.lstat(abs);
  if (!st.isDirectory() && !st.isFile()) throw new Error('不是技能文件或目录');

  fs.mkdirSync(SKILL_TRASH_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let dest = path.join(SKILL_TRASH_DIR, `${stamp}-${path.basename(abs)}`);
  let n = 1;
  while (fs.existsSync(dest)) dest = path.join(SKILL_TRASH_DIR, `${stamp}-${path.basename(abs)}-${n++}`);
  await fsp.rename(abs, dest);
  return { trashedTo: dest };
}

function execFileP(file, args, opts = {}) {
  return new Promise(resolve => {
    execFile(file, args, {
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
      ...opts
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || '')
      });
    });
  });
}

function stripAnsi(s) {
  return String(s || '').replace(/\u001b\[[0-9;]*m/g, '');
}

async function removeMcpServer(name, scope, cwd) {
  if (!/^[^\r\n]{1,160}$/.test(String(name || ''))) throw new Error('MCP 名称无效');
  if (!['user', 'local', 'project'].includes(scope)) throw new Error('作用域无效');
  let workdir = ROOT;
  if (scope !== 'user') {
    if (!cwd) throw new Error('缺少项目目录');
    const st = await fsp.stat(cwd);
    if (!st.isDirectory()) throw new Error('项目目录不存在');
    workdir = cwd;
  }
  const r = await execFileP(CLAUDE_BIN, ['mcp', 'remove', name, '-s', scope], { cwd: workdir });
  if (!r.ok) {
    const msg = stripAnsi(r.stderr || r.stdout).trim();
    throw new Error(msg || 'claude mcp remove 执行失败');
  }
  return { output: stripAnsi(r.stdout || r.stderr).trim() || '已移除' };
}

// ---------------------------------------------------------------- 插件管理

let pluginCache = { at: 0, installed: [], available: [], availableError: '' };

async function listPlugins(force = false) {
  const now = Date.now();
  if (!force && pluginCache.at && now - pluginCache.at < 60000) return pluginCache;

  let installed = [];
  let available = [];
  let availableError = '';

  const r = await execFileP(CLAUDE_BIN, ['plugin', 'list', '--json', '--available'], { timeout: 60000 });
  if (r.ok) {
    try {
      const j = JSON.parse(r.stdout);
      if (Array.isArray(j)) installed = j;
      else {
        installed = Array.isArray(j.installed) ? j.installed : [];
        available = Array.isArray(j.available) ? j.available : [];
      }
    } catch (e) {
      availableError = '插件列表解析失败：' + e.message;
    }
  } else {
    availableError = stripAnsi(r.stderr || r.stdout).trim() || 'claude plugin list 执行失败';
    const r2 = await execFileP(CLAUDE_BIN, ['plugin', 'list', '--json'], { timeout: 30000 });
    if (r2.ok) {
      try {
        const j2 = JSON.parse(r2.stdout);
        installed = Array.isArray(j2) ? j2 : (Array.isArray(j2.installed) ? j2.installed : []);
      } catch { /* ignore */ }
    }
  }

  const installedIds = new Set(installed.map(p => String(p.id || '')));
  const byId = new Map(available.map(p => [String(p.pluginId || ''), p]));

  const inst = installed.map(p => {
    const id = String(p.id || '');
    const at = id.lastIndexOf('@');
    const name = at > 0 ? id.slice(0, at) : id;
    const marketplace = at > 0 ? id.slice(at + 1) : '';
    const meta = byId.get(id) || {};
    let description = String(meta.description || '');
    let version = String(p.version || '');
    // --available 可能不包含已安装的插件，从插件自己的 manifest 补描述
    if ((!description || !version) && p.installPath) {
      const mf = readJsonFile(path.join(String(p.installPath), '.claude-plugin', 'plugin.json')) ||
        readJsonFile(path.join(String(p.installPath), 'plugin.json'));
      if (mf) {
        if (!description && mf.description) description = String(mf.description);
        if (!version && mf.version) version = String(mf.version);
      }
    }
    return {
      id,
      name,
      marketplace,
      version,
      scope: String(p.scope || ''),
      enabled: !!p.enabled,
      projectEnabled: !!p.projectEnabled,
      description: truncate(description, 300),
      installCount: Number(meta.installCount) || 0,
      installPath: String(p.installPath || '')
    };
  });

  const avail = available
    .filter(p => !installedIds.has(String(p.pluginId || '')))
    .map(p => ({
      id: String(p.pluginId || ''),
      name: String(p.name || String(p.pluginId || '').split('@')[0]),
      marketplace: String(p.marketplaceName || ''),
      description: truncate(String(p.description || ''), 300),
      installCount: Number(p.installCount) || 0
    }))
    .sort((a, b) => b.installCount - a.installCount);

  pluginCache = { at: now, installed: inst, available: avail, availableError };
  return pluginCache;
}

async function pluginAction(action, id, scope) {
  const act = String(action || '');
  if (!['install', 'enable', 'disable', 'uninstall'].includes(act)) throw new Error('不支持的插件操作');
  const pid = String(id || '').trim();
  if (!/^[^\r\n]{1,200}$/.test(pid)) throw new Error('插件标识无效');
  if (act === 'install' && !pid.includes('@')) throw new Error('安装时请使用 name@marketplace 格式');

  const args = ['plugin', act, pid];
  if (act === 'install') {
    args.push('-y', '-s', 'user');
  } else {
    if (act === 'uninstall') args.push('-y');
    if (scope && ['user', 'project', 'local'].includes(scope)) args.push('-s', scope);
  }

  const r = await execFileP(CLAUDE_BIN, args, { timeout: 180000 });
  const out = stripAnsi((r.stdout || '') + (r.stderr ? '\n' + r.stderr : '')).trim();
  if (!r.ok) throw new Error(out || `claude plugin ${act} 失败`);
  pluginCache.at = 0;
  return { output: out || '完成' };
}

// ---------------------------------------------------------------- 会话索引

let convIndex = new Map(); // id -> { cwd, title, updatedAt, ... }
let bootstrapJob = null;
let indexedFolderPaths = [];
let indexedFolderRevision = -1;

function conversationPin(record) {
  return { pinned: !!record?.pinned, pinnedAt: record?.pinned ? Number(record.pinnedAt) || 0 : 0 };
}

async function listFolderSessions(folderPath) {
  const dir = projectDirFor(folderPath);
  const entries = await readdirSafe(dir);
  const files = entries
    .filter(e => e.isFile() && e.name.endsWith('.jsonl'))
    .map(e => path.join(dir, e.name));
  // 并行 stat/解析：冷启动时几十个会话不必排队读
  const out = await Promise.all(files.map(async file => {
    let stat;
    try { stat = await fsp.stat(file); } catch { return null; }
    let meta;
    try { meta = await readSessionMeta(file, stat); } catch { return null; }
    const override = state.conversations[meta.id];
    // Claude's project encoding maps distinct names (including Chinese folders) to the same directory.
    if (hasConversationCwd(override) && path.relative(override.cwd, folderPath) &&
        !path.relative(projectDirFor(override.cwd), dir)) return null;
    return {
      ...meta,
      title: (override && override.title) || meta.title,
      cwd: folderPath,
      ...conversationPin(override)
    };
  }));
  return out.filter(Boolean);
}

async function addFolderIfNeeded(p) {
  const abs = path.resolve(p);
  if (!state.folders.some(f => normKey(f.path) === normKey(abs))) {
    // 放最前面
    state.folders.unshift({ path: abs, addedAt: new Date().toISOString() });
    saveState();
  }
}

// ---------------------------------------------------------------- 流式运行器

// res -> { compact, thinking: Map<convId, Map<key, chars>> }
const sseClients = new Map();
let runners = new Map(); // convId -> Runner
// 手机通知的网页回调与后台轮询共享同一版本。只保留设备内最近的结束状态，不传对话内容。
const phoneTaskEpoch = Number(process.hrtime.bigint() / 1000n);
let phoneTaskRevision = 0;
const phoneTaskEnds = [];
const PHONE_TOOL_STATUS = {
  Bash: '运行命令', Read: '读取文件', Edit: '编辑文件', Write: '编辑文件',
  MultiEdit: '编辑文件', NotebookEdit: '编辑文件', Grep: '正在搜索', Glob: '正在搜索',
  WebSearch: '联网查询中', WebFetch: '联网查询中', Task: '调用子代理', Agent: '调用子代理',
  TodoWrite: '更新待办中', ExitPlanMode: '整理计划中', AskUserQuestion: '等待回答',
  Skill: '调用技能', ToolSearch: '查找工具'
};

function isPhoneToolName(name) {
  return /^(?:mcp__phone__|phone_)/.test(String(name || ''));
}

/** 当前这一轮在做什么：供 App 悬浮状态条显示（正在思考 / 操作手机中 / 运行命令…） */
function phoneRunnerStatus(r) {
  if (!r || !r.busy) return '';
  if (r.compacting) return '正在压缩上下文';
  const live = r.live;
  if (!live) return '正在思考';
  if (live.ask) return '等待回答';
  if (live.permission) return '等待确认';
  const blocks = Array.isArray(live.blocks) ? live.blocks : [];
  const last = blocks.length ? blocks[blocks.length - 1] : null;
  if (!last) return '正在思考';
  if (last.type === 'thinking') return '正在思考';
  if (last.type === 'text') return '正在回复';
  if (last.type === 'tool_use') {
    if (last.done || last.result != null) return '正在思考';
    const name = String(last.name || '');
    if (isPhoneToolName(name)) return '操作手机中';
    return PHONE_TOOL_STATUS[name] || '使用工具';
  }
  return '正在思考';
}

function phoneTaskSnapshot() {
  const active = [...runners.values()].filter(r => r.busy);
  return {
    ok: true, id: active[0]?.id || '', running: !!active.length, count: active.length,
    runningIds: active.map(r => r.id),
    // 单任务时带当前状态；phoneUsedIds 记录本轮已经用过手机操作的会话，App 侧据此保持插话/停止浮窗
    status: active.length === 1 ? phoneRunnerStatus(active[0]) : '',
    statusSeq: active.length === 1 ? (Number(active[0].seq) || 0) : 0,
    statusTurn: active.length === 1 ? (active[0].turnId || '') : '',
    phoneUsedIds: active.filter(r => Array.isArray(r.live?.blocks) && r.live.blocks.some(b =>
      b && b.type === 'tool_use' && isPhoneToolName(b.name))).map(r => r.id),
    epoch: phoneTaskEpoch, revision: phoneTaskRevision, ends: phoneTaskEnds
  };
}

function broadcast(ev) {
  if (sseClients.size === 0) return;
  let payload;
  for (const [res, state] of sseClients) {
    try {
      if (!state.compact) {
        if (!payload) payload = 'data: ' + JSON.stringify(ev) + '\n\n';
        res.write(payload);
        continue;
      }
      const compact = compactEvent(ev, state);
      if (compact) res.write('data: ' + JSON.stringify(compact) + '\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}

// ---------------------------------------------------------------- 手机端精简通道
// 手机页不需要完整思考过程和工具大字段；服务端在发送前截断，
// 桌面端 /api/stream 不带 compact，仍然拿完整事件。
const COMPACT_THINK_CHARS = 80;
const COMPACT_TEXT_FIELDS = ['command', 'file_path', 'path', 'notebook_path', 'pattern', 'glob',
  'query', 'url', 'description', 'prompt', 'task', 'plan', 'old_string', 'new_string',
  'content', 'new_source', 'edit_mode'];

function compactValue(key, value) {
  if (typeof value !== 'string') return value;
  const limits = {
    command: 120, file_path: 260, path: 260, notebook_path: 260,
    pattern: 120, glob: 120, query: 120, url: 240, description: 100,
    prompt: 120, task: 120, plan: 300, old_string: 1200, new_string: 1200,
    content: 1200, new_source: 1200
  };
  const n = limits[key] || 300;
  return value.length > n ? value.slice(0, n) + '\n…' : value;
}

function compactToolInput(input) {
  if (!input || typeof input !== 'object') return input;
  const out = {};
  for (const k of COMPACT_TEXT_FIELDS) {
    if (input[k] != null) out[k] = compactValue(k, input[k]);
  }
  if (Array.isArray(input.todos)) {
    out.todos = input.todos.map(t => t && typeof t === 'object'
      ? { content: String(t.content || '').slice(0, 200), status: t.status || 'pending', activeForm: t.activeForm }
      : t);
  }
  if (Array.isArray(input.edits)) {
    out.edits = input.edits.map(e => e && typeof e === 'object'
      ? {
          old_string: compactValue('old_string', typeof e.old_string === 'string' ? e.old_string : ''),
          new_string: compactValue('new_string', typeof e.new_string === 'string' ? e.new_string : '')
        }
      : e);
  }
  if (!Object.keys(out).length) {
    try {
      const s = JSON.stringify(input);
      out._preview = s.length > 300 ? s.slice(0, 300) + '…' : s;
    } catch { /* ignore */ }
  }
  return out;
}

function compactToolBlock(b, lazyEdits) {
  if (!b || typeof b !== 'object') return b;
  const toolId = b.id || b.toolUseId ||
    (typeof b.key === 'string' && b.key.startsWith('tool:') ? b.key.slice(5) : '');
  const out = {
    key: b.key,
    type: b.type,
    name: b.name,
    toolUseId: b.toolUseId,
    done: b.done,
    status: b.status,
    isError: b.isError
  };
  if (toolId) out.id = toolId;
  if (b.askResult) out.askResult = b.askResult;
  const edit = lazyEdits && compactEdit(b);
  if (edit) Object.assign(out, edit);
  else if (b.input != null) out.input = compactToolInput(b.input);
  if (b.result != null) out.done = true;
  if (Array.isArray(b.images) && b.images.length) out.images = b.images;
  // 手机端过程只展示一行摘要，不接收工具输出。
  return out;
}

function compactBlock(b, lazyEdits) {
  if (!b || typeof b !== 'object') return b;
  if (b.type === 'thinking') {
    const t = b.thinking || b.text || '';
    const short = t.length > COMPACT_THINK_CHARS ? t.slice(0, COMPACT_THINK_CHARS) + '…' : t;
    return { type: 'thinking', ...(b.key && { key: b.key }), thinking: short, text: short };
  }
  if (b.type === 'tool_use') return compactToolBlock(b, lazyEdits);
  return b;
}

function compactMessages(messages, lazyEdits) {
  return (messages || []).map(m => {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.blocks)) return m;
    return { ...m, blocks: m.blocks.map(b => compactBlock(b, lazyEdits)).filter(Boolean) };
  });
}

function thinkingCounts(state, convId) {
  let counts = state.thinking.get(convId);
  if (!counts) state.thinking.set(convId, counts = new Map());
  return counts;
}

function compactEvent(ev, state) {
  if (!ev) return ev;
  const t = ev.t;
  if (t === 'run_start' || t === 'run_end') state.thinking.delete(ev.convId);
  if (t === 'delta') {
    if (state.lazyEdits && ev.kind === 'input_json') return null;
    if (ev.kind !== 'thinking') return ev;
    const key = ev.key || '';
    const counts = thinkingCounts(state, ev.convId);
    const seen = counts.get(key) || 0;
    if (seen >= COMPACT_THINK_CHARS) return null;
    const text = String(ev.text || '');
    const room = COMPACT_THINK_CHARS - seen;
    const short = text.slice(0, room);
    counts.set(key, seen + short.length);
    return { ...ev, text: short };
  }
  if (t === 'block_start') {
    const b = ev.block;
    if (b && b.type === 'thinking') {
      const text = String(b.thinking || b.text || '').slice(0, COMPACT_THINK_CHARS);
      thinkingCounts(state, ev.convId).set(ev.key || '', text.length);
      return { ...ev, block: { type: 'thinking', thinking: text, text } };
    }
    if (b && b.type === 'tool_use') return { ...ev, block: compactToolBlock(b, state.lazyEdits) };
    return ev;
  }
  if (t === 'block_set') {
    if (ev.block && ev.block.type === 'tool_use') return { ...ev, block: compactToolBlock(ev.block, state.lazyEdits) };
    return ev;
  }
  if (t === 'tool_result') {
    return { ...ev, content: '' };
  }
  return ev;
}

// 只有新版精简页确认拿到完整快照后，才允许忽略后续不可见的增量。
// 仍以原始序号对齐 SSE。换轮、结束、未知序号或旧页一律沿用原有校验。
function compactPollUnchanged(current, params, lazyEdits) {
  if (!current?.busy || !current.live?.turnId || params.get('knownTurnId') !== current.live.turnId) return false;
  const raw = params.get('knownSeq');
  if (raw === String(current.seq)) return true;
  if (!lazyEdits || params.get('stableCompact') !== '1') return false;
  const known = Number(raw);
  const lastChange = current.live.compactChangedSeq;
  return Number.isSafeInteger(known) && known >= 0 && String(known) === raw &&
    Number.isSafeInteger(lastChange) && lastChange <= known && known < current.seq;
}

function conversationLiveState(id, compact, lazyEdits) {
  const runner = runners.get(id);
  const running = !!runner?.busy;
  const live = running ? runner.liveSnapshot() : null;
  return {
    running,
    streamSeq: runner?.seq || 0,
    live: compact && live ? compactLive(live, lazyEdits) : live
  };
}

function compactLive(live, lazyEdits) {
  if (!live) return live;
  return { ...live, blocks: (live.blocks || []).map(b => compactBlock(b, lazyEdits)) };
}

/** 计划任务是否还需要保持 CLI 进程存活（与状态面板、托盘提醒共用同一口径）。 */
function scheduledTasksIn(cwd) {
  if (!cwd) return [];
  const data = readJsonFile(path.join(cwd, '.claude', 'scheduled_tasks.json'));
  return data && Array.isArray(data.tasks) ? data.tasks : [];
}

function registeredScheduledTask(t, sessionId) {
  return !!(t && t.id && (!t.createdBySessionId || t.createdBySessionId === sessionId) && (t.recurring || !t.lastFiredAt));
}

function scheduledTaskExpiresAt(t) {
  const created = Number(t.createdAt) || 0;
  const maxAge = t.maxAgeMs ?? 7 * 24 * 3600 * 1000;
  return t.recurring && !t.permanent && created > 0 && Number(maxAge) > 0 ? created + Number(maxAge) : null;
}

function isActiveScheduledTask(t, sessionId, now = Date.now()) {
  if (!registeredScheduledTask(t, sessionId)) return false;
  const expires = scheduledTaskExpiresAt(t);
  return expires === null || now <= expires;
}

// CLI 的持久任务按项目存储。变更只接受服务器登记的会话目录和任务版本。
function scheduleIssue(message, status = 409) {
  return Object.assign(new Error(message), { status });
}

function scheduledTaskRevision(cwd, task) {
  return crypto.createHash('sha256').update(JSON.stringify([path.resolve(cwd), task.id,
    task.createdBySessionId, task.createdUnderSignIn, task.createdAt, task.cron, task.prompt,
    !!task.recurring, !!task.permanent, task.plugin, task.maxAgeMs])).digest('hex');
}

function regularScheduleFile(cwd, allowMissing = false) {
  const root = fs.realpathSync(cwd);
  const dir = path.join(root, '.claude');
  const file = path.join(dir, 'scheduled_tasks.json');
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw scheduleIssue('任务目录使用了链接或不是文件夹');
  const fileStat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (fileStat && !fileStat.isFile()) {
    throw scheduleIssue('任务文件使用了链接，无法在工作台直接修改');
  }
  if (!allowMissing && !fileStat) throw scheduleIssue('项目中已没有此任务，请重新打开详情', 404);
  return file;
}

function parseScheduleCron(value) {
  const fields = typeof value === 'string' && value.length <= 1024 ? value.trim().split(/\s+/) : [];
  const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  if (fields.length !== 5) return null;
  const values = fields.map(() => new Set());
  for (const [i, field] of fields.entries()) {
    const [min, max] = bounds[i];
    for (const part of field.split(',')) {
      const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
      if (!match) return null;
      const [, start, end, step] = match;
      if (step !== undefined && (Number(step) < 1 || (start !== '*' && end === undefined))) return null;
      if (start === '*') {
        if (end !== undefined) return null;
      } else if (+start < min || +start > max || (end !== undefined && (+end < +start || +end > max))) return null;
      const low = start === '*' ? min : Number(start);
      const high = start === '*' ? (i === 4 ? 6 : max) : Number(end ?? start);
      for (let n = low; n <= high; n += Number(step || 1)) values[i].add(i === 4 && n === 7 ? 0 : n);
    }
  }
  // 和 CLI 一样，日期和星期都有限制时取并集。排除没有任何真实日期的组合（例如 2 月 30 日）。
  const maxDays = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (values[4].size === 7 && ![...values[3]].some(month => [...values[2]].some(day => day <= maxDays[month - 1]))) return null;
  return fields.join(' ');
}

function scheduledInput(body) {
  const cron = parseScheduleCron(body?.cron);
  if (!cron) throw scheduleIssue('运行时间格式无效，请检查分钟、小时、日期、月份和星期', 400);
  if (typeof body.prompt !== 'string' || !body.prompt.trim() || typeof body.recurring !== 'boolean' ||
      (body.permanent !== undefined && typeof body.permanent !== 'boolean')) {
    throw scheduleIssue('请填写任务内容并选择执行次数', 400);
  }
  return cron;
}

function writeScheduleFile(cwd, file, original, doc) {
  const content = JSON.stringify(doc, null, 2) + '\n';
  if (Buffer.byteLength(content) > 1024 * 1024) throw scheduleIssue('任务内容超过 CLI 任务文件的 1 MiB 限制', 400);
  if (original === null) fs.mkdirSync(path.dirname(file), { recursive: true });
  regularScheduleFile(cwd, original === null);
  const tmp = path.join(path.dirname(file), '.scheduled-' + crypto.randomUUID() + '.tmp');
  const fd = fs.openSync(tmp, 'wx', original === null ? 0o600 : fs.statSync(file).mode & 0o777);
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (regularScheduleFile(cwd, original === null) !== file) throw scheduleIssue('任务目录已改变，请重试');
    if (original === null) {
      // 首次创建也不能替换同时由 CLI 创建的文件。部分 Android 共享存储不支持硬链接。
      try { fs.linkSync(tmp, file); }
      catch (e) {
        if (!['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'].includes(e.code)) throw e;
        fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL);
      }
    } else {
      if (!fs.readFileSync(file).equals(original)) throw scheduleIssue('任务文件已更新，请重新打开详情再试');
      fs.renameSync(tmp, file);
    }
  } catch (e) {
    if (e.code === 'EEXIST') throw scheduleIssue('任务文件刚刚更新，请重试');
    throw e;
  } finally { fs.rmSync(tmp, { force: true }); }
  workbenchStatusRevision++;
  workbenchStatusCache.clear();
}

function changeScheduledTask(conv, method, body) {
  if (movingConversations.has(conv.id) || deletingConversations.has(conv.id) ||
      state.conversations[conv.id]?.pendingMove || folderBeingDeleted(conv.cwd)) throw scheduleIssue('会话目录正在变更，请稍后重试');
  const create = method === 'POST';
  if (!create && (!body || typeof body.id !== 'string' || typeof body.revision !== 'string' || !body.revision)) {
    throw scheduleIssue('缺少任务版本，请返回详情后重试', 400);
  }
  const file = regularScheduleFile(conv.cwd, create);
  let original = null;
  try { original = fs.readFileSync(file); } catch (e) { if (!create || e.code !== 'ENOENT') throw e; }
  let doc = original === null ? { tasks: [] } : null;
  if (original !== null) try { doc = JSON.parse(original.toString('utf8').replace(/^\uFEFF/, '')); } catch {}
  if (!Array.isArray(doc?.tasks)) throw scheduleIssue('任务文件无法解析，已保留原文件');
  if (create) {
    const cron = scheduledInput(body);
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.requestId || '')) {
      throw scheduleIssue('新增请求编号无效，请重新打开新增窗口', 400);
    }
    const permanent = body.recurring && body.permanent !== false;
    const hash = crypto.createHash('sha256').update(JSON.stringify([cron, body.prompt, body.recurring, permanent])).digest('hex');
    const record = ensureConvState(conv.id);
    if (!record) throw scheduleIssue('会话不存在', 404);
    const receipts = record.scheduleCreateRequests ||= {};
    const prior = receipts[body.requestId];
    if (prior) {
      if (prior.hash !== hash) throw scheduleIssue('同一个新增请求的内容已改变，请重新打开新增窗口');
      if (!doc.tasks.some(t => t?.id === prior.id && t.createdBySessionId === conv.id)) {
        throw scheduleIssue('此前已提交过此请求，任务现已不存在或已重新排期，请核对当前列表');
      }
      return prior.id;
    }
    const runner = runners.get(conv.id);
    const sessionCount = runner?.child && !runner.child.killed ? [...runner.sessionCronIds.values()].filter(t => t.expiresAt > Date.now()).length : 0;
    if (doc.tasks.length + sessionCount >= 50) throw scheduleIssue('计划任务已达到 50 个，请先删除不再需要的任务');
    let id;
    do { id = crypto.randomUUID().slice(0, 8); } while (doc.tasks.some(t => t?.id === id));
    doc.tasks.push({ id, cron, prompt: body.prompt, createdAt: Date.now(), createdBySessionId: conv.id,
      createdByPid: runners.get(conv.id)?.child?.pid || process.pid, createdInProject: conv.cwd,
      ...(body.recurring && { recurring: true }), ...(permanent && { permanent: true }) });
    // 先持久记录请求。重启后迟到的重试也不能重新创建已触发或被用户删除的任务。
    receipts[body.requestId] = { id, hash };
    try {
      persistConversationState();
      writeScheduleFile(conv.cwd, file, original, doc);
    } catch (err) {
      delete receipts[body.requestId];
      persistConversationState();
      throw err;
    }
    return id;
  }
  const matches = doc.tasks.filter(t => t?.id === body.id);
  if (!matches.length) throw scheduleIssue('计划任务已删除或不在当前项目，请重新打开详情', 404);
  const task = matches[0];
  if (!registeredScheduledTask(task, conv.id)) throw scheduleIssue('该任务不在此会话的计划中', 404);
  if (matches.length !== 1 || scheduledTaskRevision(conv.cwd, task) !== body.revision) {
    throw scheduleIssue('任务已发生变化，请重新打开详情再试');
  }
  if (method === 'DELETE') doc.tasks.splice(doc.tasks.indexOf(task), 1);
  else {
    const cron = scheduledInput(body);
    if (cron !== String(task.cron || '').trim().replace(/\s+/g, ' ') || body.recurring !== !!task.recurring) {
      // CLI 缓存每个 ID 的下次触发时间。修改规则相当于从此时重新安排。
      do { task.id = crypto.randomUUID().slice(0, 8); } while (doc.tasks.some(t => t !== task && t?.id === task.id));
      task.createdAt = Date.now();
      delete task.lastFiredAt;
    }
    task.cron = cron;
    task.prompt = body.prompt;
    if (body.recurring) task.recurring = true; else delete task.recurring;
    if (!body.recurring || body.permanent === false) delete task.permanent;
    else if (body.permanent) task.permanent = true;
  }
  writeScheduleFile(conv.cwd, file, original, doc);
}

function cronToolTaskId(result) {
  return String(result || '').match(/\b(?:job|one-shot task)\s+([A-Za-z0-9_-]{4,})/i)?.[1] || '';
}

class Runner {
  constructor(conv) {
    this.id = conv.id;
    this.cwd = conv.cwd;
    this.child = null;
    this.busy = false;
    this.stopping = false;
    this.compacting = false;
    this.stderr = '';
    this.msgSeq = 0;
    this.currentMsgId = null;
    this.lastAssistantId = null;
    this.runUsage = null;
    this.runUsagePeak = null;
    this.runUsageOffpeak = null;
    this.turnModel = '';
    this.initModel = '';
    this.lastCostUsd = 0;
    this.toolByIndex = new Map();
    this.pendingPerms = new Map();
    this.permTimers = new Map();
    this.turnId = null;
    this.interruptedAsk = null;
    this.mode = conv.permissionMode;
    this.model = conv.model || '';
    this.effort = conv.effort || '';
    this.idleTimer = null;
    // 定时任务/自我唤醒期间不要结束 CLI 进程；否则没人发消息时任务不会触发
    this.wakeAt = 0;
    this.pendingWake = new Map();
    // 非持久 Cron 任务只存在 CLI 内存里，进程被杀就没了；记下它们的有效期
    this.pendingCron = new Map();
    this.activeCliTasks = new Set();
    this.recentlyFinishedCliTasks = new Set();
    this.sessionCronIds = new Map();
    this.seq = 0;
    // 当前这轮的实时快照：切走再切回来时用它恢复正在流式输出的内容
    this.live = null;
    // 插话刚好赶在上一轮收尾时，CLI 会把它当成下一轮；先记着，等新的 run_start 使用
    this.pendingSteers = [];
    // “全部放行”在 CLI 侧用 manual + 宿主自动允许实现，这样 AskUserQuestion/ExitPlanMode 仍然可用
    this.autoAllow = false;
    this.askTimers = new Map();
    this.askMeta = new Map();
    this.permMeta = new Map();
  }

  clearPerms() {
    for (const t of this.permTimers.values()) clearTimeout(t);
    this.permTimers.clear();
    this.pendingPerms.clear();
    this.permMeta.clear();
  }

  clearAsks() {
    for (const t of this.askTimers.values()) clearTimeout(t);
    this.askTimers.clear();
    const ids = [...this.askMeta.keys()];
    this.askMeta.clear();
    if (this.live) this.live.ask = null;
    // 让还开着问题面板的客户端知道问题已经作废（停任务、切模型等）
    for (const requestId of ids) {
      this.emit({ t: 'ask_resolved', requestId, answers: null, auto: false, cancelled: true });
    }
  }

  emit(ev) {
    if (this.timing) {
      const sample = this.timing.observe(ev);
      if (sample) {
        const recent = this.recentTimings ||= [];
        recent.push(sample);
        if (recent.length > 12) recent.shift();
        this.timing = null;
      }
    }
    if (ev.t === 'run_start') this.lastRunOutcome = undefined;
    if (ev.t === 'run_end') this.lastRunOutcome = ev.stopped ? 'stopped' : (ev.error || ev.isError) ? 'failed' : 'completed';
    if (ev.t === 'error' && this.busy) this.lastRunOutcome = 'failed';
    if ((ev.t === 'run_start' || ev.t === 'run_end') && state.conversations[this.id]?.pinned) {
      syncPinnedConversation(this.id).catch(logPinError);
      if (ev.t === 'run_end') {
        setTimeout(() => {
          if (state.conversations[this.id]?.pinned) syncPinnedConversation(this.id).catch(logPinError);
        }, 1000).unref?.();
      }
    }
    if (IS_PHONE && (ev.t === 'run_start' || ev.t === 'run_end')) {
      phoneTaskRevision++;
      if (ev.t === 'run_end') {
        phoneTaskEnds.push({ revision: phoneTaskRevision, id: ev.removing ? '' : this.id, outcome: this.lastRunOutcome });
        if (phoneTaskEnds.length > 32) phoneTaskEnds.shift();
      }
      ev.taskSnapshot = phoneTaskSnapshot();
    }
    this.seq += 1;
    if (this.live) {
      // liveAddText 已写入本次增量。刚超过长度上限时摘要会多一个省略号，仍须更新一次。
      // 工具参数在 block_set 才出现在精简视图。所有其他事件（包括插话和审批）都使旧快照失效。
      const b = this.live.lastBlock;
      const hidden = ev.t === 'delta' && (ev.kind === 'input_json' ||
        (ev.kind === 'thinking' && b?.type === 'thinking' && b.key === ev.key &&
          typeof b.text === 'string' && typeof ev.text === 'string' &&
          b.text.length - ev.text.length > COMPACT_THINK_CHARS));
      if (!hidden) this.live.compactChangedSeq = this.seq;
    }
    broadcast({ convId: this.id, seq: this.seq, ...ev });
  }

  liveBlock(key) {
    if (!this.live) return null;
    // 同一块的连续增量只查一次。缓存归当前 live 所有，不随快照发给客户端。
    if (this.live.lastBlock?.key === key) return this.live.lastBlock;
    const block = this.live.blocks.find(b => b.key === key) || null;
    this.live.lastBlock = block;
    return block;
  }

  liveWebActivity(block, tool, detail) {
    if (!this.live || !recordWebActivity(this.live, block, tool, detail)) return;
    this.emit({ t: 'web_activity', turnId: this.live.turnId, webActivity: this.live.webActivity });
  }

  liveAddText(key, kind, text) {
    if (!this.live) return;
    let b = this.liveBlock(key);
    if (!b) {
      b = { key, type: kind === 'thinking' ? 'thinking' : 'text', text: '' };
      this.live.blocks.push(b);
      this.live.lastBlock = b;
    }
    b.text += text;
  }

  /**
   * imageCard 为 { cardKey, images }：cardKey 是这张卡片所属的 tool_use id
   * （连续读图会合并到更早的那次工具调用上），images 是卡片的完整图片列表。
   */
  liveSetToolResult(toolUseId, content, isError, imageCard = null) {
    if (!this.live) return;
    const b = this.live.blocks.find(x => x.type === 'tool_use' && x.id === toolUseId);
    if (!b) return;
    b.result = content;
    b.isError = !!isError;
    b.done = true;
    if (!imageCard || !imageCard.images || !imageCard.images.length) return;
    if (imageCard.cardKey === b.id) {
      b.images = imageCard.images;
      return;
    }
    // 合并到前一张卡：图挂在更早的工具块上，当前工具块保持无图
    const card = this.live.blocks.find(x =>
      x.type === 'tool_use' && x.id === imageCard.cardKey);
    if (card) card.images = imageCard.images;
  }

  /**
   * 工具结果里带图片时，把图片缓存到本地并决定归到哪张卡片。
   * 同一批连续读图（间隔 ≤60 秒，期间没有正文/插话打断）追加到上一张卡。
   */
  captureToolImages(content, block) {
    if (!this.live || !block) return null;
    const imgs = toolResultImages(content);
    if (!imgs.length) return null;
    if (classifyToolImage(block, imgs, this.live.startedAt, this.cwd) === 'working') return null;

    const now = Date.now();
    const card = this.live.imageCardKey
      ? this.live.blocks.find(x => x.type === 'tool_use' && x.id === this.live.imageCardKey)
      : null;
    // 同一次工具结果重复到达时不要重复建卡
    if (card && card.id === block.id) return null;
    const merge = !!(card && !this.live.imageMergeBroken &&
      now - (this.live.lastImageAt || 0) <= TOOL_IMAGE_MERGE_GAP_MS);

    const cardImages = merge && Array.isArray(card.images) ? card.images : [];

    const seen = new Set(cardImages.map(x => x && x.url).filter(Boolean));
    const out = [];
    for (const img of imgs) {
      const saved = saveToolImage(img);
      if (saved && !seen.has(saved.url)) {
        seen.add(saved.url);
        out.push(saved);
      }
    }
    if (!out.length) return null;

    if (merge) {
      this.live.lastImageAt = now;
      this.live.imageMergeBroken = false;
      return { cardKey: card.id, images: cardImages.concat(out) };
    }

    this.live.imageCardKey = block.id;
    this.live.lastImageAt = now;
    this.live.imageMergeBroken = false;
    return { cardKey: block.id, images: out };
  }

  /** 返回给 GET /api/conversation：客户端切回正在运行的对话时据此重建实时视图 */
  liveSnapshot() {
    if (!this.live) return null;
    return {
      turnId: this.live.turnId,
      startedAt: this.live.startedAt,
      seq: this.seq,
      users: this.live.users.map(u => ({ ...u })),
      blocks: this.live.blocks.map(b => ({ ...b })),
      ...(this.live.compacts?.length && { compacts: this.live.compacts.map(c => ({ ...c })) }),
      ...(this.compacting && { compacting: true }),
      ...(this.live.webActivity && { webActivity: this.live.webActivity }),
      permission: this.live.permission ? { ...this.live.permission } : null,
      ask: this.live.ask ? {
        requestId: this.live.ask.requestId,
        toolUseId: this.live.ask.toolUseId,
        questions: (this.live.ask.questions || []).map(q => ({ ...q })),
        major: !!this.live.ask.major,
        autoAt: this.live.ask.autoAt || null,
        cancelAt: this.live.ask.cancelAt || null
      } : null
    };
  }

  async prepareTurnFiles(body, res) {
    const settings = readClaudeSettings();
    if (this.settingsRevision !== cliSettingsRevision(settings)) {
      throw new Error('当前会话的模型或账号配置已更改，请等本轮结束后重新确认附件。');
    }
    const suffix = await prepareCloudFiles(body, deepseekGateway, this.model || envModel(settings), res);
    if (this.settingsRevision !== cliSettingsRevision(readClaudeSettings())) {
      throw new Error('上传期间模型或账号配置已更改，请重新确认附件。');
    }
    return suffix;
  }

  matches(conv) {
    return this.mode === conv.permissionMode && this.model === (conv.model || '') &&
      this.effort === (conv.effort || '');
  }

  async ensure(conv) {
    if (this.launching) await this.launching;
    const job = this.ensureProcess(conv);
    this.launching = job;
    try { await job; } finally { if (this.launching === job) this.launching = null; }
  }

  async ensureProcess(conv) {
    if (this.child && !this.child.killed) {
      const changed = this.settingsRevision !== cliSettingsRevision(readClaudeSettings());
      if (!changed && this.matches(conv)) return;
      if (this.busy) throw new Error('上一条消息还在处理中');
      // 正在后台执行的工具和仅存于进程的唤醒任务不能随配置切换一起丢弃。
      if (changed && (this.activeCliTasks.size || this.pendingWake.size || this.pendingCron.size ||
          this.wakeAt > Date.now() || [...this.sessionCronIds.values()].some(t => t.expiresAt > Date.now()))) {
        throw new Error('本机配置已更改，请等待当前会话的后台任务结束后再发送，或新建会话。');
      }
      this.kill();
    }

    const file = await findResumeTranscript(this.id, conv.cwd);
    if (runners.get(this.id) !== this || !lookupConv(this.id) || deletingConversations.has(this.id)) {
      throw new Error('会话已删除或已关闭');
    }
    if (!file && hadTranscript(this.id, state.conversations[this.id])) {
      throw Object.assign(new Error(MISSING_HISTORY), { code: 'HISTORY_NOT_FOUND' });
    }
    const uiMode = conv.permissionMode || state.settings.defaultPermissionMode;
    // bypassPermissions 会让 CLI 跳过 canUseTool，导致 AskUserQuestion/ExitPlanMode 不可用；
    // 改用 manual + 下面自动 allow 非交互类请求，界面上的“全部放行”语义不变。
    const cliMode = uiMode === 'bypassPermissions' ? 'manual' : uiMode;
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode', cliMode,
      '--permission-prompt-tool', 'stdio',
      '--append-system-prompt', ASK_GUIDE
    ];
    if (conv.model) args.push('--model', conv.model);
    if (conv.effort) args.push('--effort', conv.effort);
    // 接口指向本地 DeepSeek 网关（仅解析用户已确认的云附件），仅覆盖本次 CLI 启动。
    const gatewayBase = deepseekGatewayBase();
    if (!gatewayBase && deepseekGatewayConfig()) {
      throw new Error('文档保护服务未就绪，请重启工作台后重试。为避免发送未确认的文档，已停止本次请求。');
    }
    const launchSettingsFile = writeLaunchSettings(gatewayBase);
    args.push('--settings', launchSettingsFile);
    // 模式由界面控制：不允许模型自己切换模式；非 plan 模式也不让它提交计划
    const disallowed = ['EnterPlanMode'];
    if (uiMode !== 'plan') disallowed.push('ExitPlanMode');
    args.push('--disallowedTools', disallowed.join(','));

    if (file) args.push('--resume', this.id);
    else args.push('--session-id', this.id);

    this.mode = uiMode;
    this.autoAllow = uiMode === 'bypassPermissions';
    this.model = conv.model || '';
    this.effort = conv.effort || '';
    this.initModel = '';
    this.stderr = '';
    this.stopping = false;
    this.compacting = false;

    this.settingsRevision = cliSettingsRevision(readClaudeSettings());
    const child = spawnClaude(args, this.cwd);
    child.once('close', () => removeLaunchSettings(launchSettingsFile));
    this.child = child;
    this.activeCliTasks.clear();
    this.recentlyFinishedCliTasks.clear();
    this.scheduleWatcher = scheduledTasksIn(this.cwd).length > 0;
    this.sessionCronIds.clear();
    this.pendingCron.clear();
    this.lastCostUsd = 0;   // 新进程的累计费用从头算

    child.stdout.setEncoding('utf8');
    let buf = '';
    child.stdout.on('data', chunk => {
      if (this.child !== child) return;
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        try { this.handle(ev); } catch (e) { console.error('[runner] 处理事件出错', e); }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => {
      if (this.child !== child) return;
      this.stderr = (this.stderr + d).slice(-4000);
    });

    child.stdin.on('error', () => {});

    child.on('error', err => {
      if (this.child !== child) return;
      const wasBusy = this.busy;
      this.busy = false;
      this.child = null;
      this.clearProcessWork();
      const message = `无法启动 Claude：${friendlyApiError(err.message)}`;
      if (wasBusy) {
        this.live = null;
        this.compacting = false;
        this.emit({ t: 'run_end', stopped: this.stopping, error: this.stopping ? null : message, cost: null });
      } else this.emit({ t: 'error', message });
    });

    child.on('exit', (code) => {
      // 已被替换掉的旧进程，忽略它的退出事件
      if (this.child !== child) return;
      const wasBusy = this.busy;
      this.child = null;
      this.busy = false;
      if (wasBusy) {
        const msg = this.stopping
          ? '已停止'
          : friendlyApiError(this.stderr.trim() || `进程退出（代码 ${code}）`);
        // 进程被停止/异常退出时不会再收到 result，这里补上本轮用时和用量，
        // 让历史和 PC 一样保留统计和「已停止」标记。
        const stopped = this.stopping;
        const startedAt = this.live && this.live.startedAt;
        this.recordEndMeta(startedAt ? Math.max(0, Date.now() - startedAt) : null,
          null, this.runUsage || null, stopped, stopped ? null : msg);
        this.live = null;
        this.compacting = false;
        this.emit({
          t: 'run_end',
          stopped,
          error: stopped ? null : msg,
          cost: null,
          usagePeak: this.runUsagePeak,
          usageOffpeak: this.runUsageOffpeak,
          model: this.currentTurnModel(),
          effort: this.effort || ''
        });
      }
      this.live = null;
      this.compacting = false;
      this.clearProcessWork();
      this.permMeta.clear();
      this.clearAsks();
      // 手动停止只结束本轮。旧进程退出后再检查磁盘任务，不能回放用户消息或临时唤醒。
      if (this.stopping && this.scheduleWatcher && !shuttingDown) retryScheduleStart(this.id, 1000);
      this.stopping = false;
      this.lastAssistantId = null;
      this.runUsage = null;
      this.runUsagePeak = null;
      this.runUsageOffpeak = null;
    });
    try { await once(child, 'spawn'); }
    catch (err) { throw new Error('无法启动 Claude：' + friendlyApiError(err.message)); }
    if (this.child !== child || child.killed) throw new Error('此次 CLI 启动已取消');
  }

  handle(ev) {
    const t = ev.type;

    if (t === 'system') {
      if (ev.subtype === 'init') {
        if (ev.model) this.initModel = ev.model;
        this.emit({
          t: 'init',
          sessionId: ev.session_id,
          model: ev.model,
          tools: ev.tools,
          cwd: ev.cwd
        });
      } else if (ev.subtype === 'status') {
        const compactError = ev.compact_error || ev.compactError || null;
        this.compacting = ev.status === 'compacting';
        this.emit({
          t: 'status',
          status: ev.status,
          compactResult: ev.compact_result || ev.compactResult || null,
          compactError: compactError ? friendlyApiError(compactError) : null
        });
      } else if (ev.subtype === 'task_started' || ev.subtype === 'task_progress' || ev.subtype === 'task_notification') {
        const id = String(ev.task_id || ev.taskId || '');
        if (!id) return;
        // 只限制最近结束的记录。迟到的进度不能让任务复活，运行中的长任务不设期限。
        const finished = this.recentlyFinishedCliTasks;
        if (ev.subtype === 'task_notification') {
          this.activeCliTasks.delete(id);
          finished.delete(id);
          finished.add(id);
          if (finished.size > 256) finished.delete(finished.values().next().value);
        } else {
          if (ev.subtype === 'task_started') finished.delete(id);
          if (!finished.has(id)) this.activeCliTasks.add(id);
        }
      } else if (ev.subtype === 'thinking_tokens') {
        this.emit({ t: 'thinking_tokens', n: ev.estimated_tokens || 0 });
      } else if (ev.subtype === 'compact_boundary') {
        this.compacting = false;
        const cm = ev.compact_metadata || ev.compactMetadata || {};
        const post = cm.post_tokens || cm.postTokens || 0;
        // 运行中途 CLI 自动压缩：记下当前实时块位置，切回对话时才能把分隔条还原在原位置。
        const afterBlocks = this.live ? this.live.blocks.length : null;
        if (this.live && afterBlocks != null) {
          (this.live.compacts || (this.live.compacts = [])).push({ afterBlocks, post });
        }
        this.emit({
          t: 'compact_boundary',
          trigger: cm.trigger || '',
          pre: cm.pre_tokens || cm.preTokens || 0,
          post,
          ...(afterBlocks != null && { afterBlocks })
        });
      }
      return;
    }

    if (t === 'stream_event') {
      const e = ev.event || {};
      if (e.type === 'message_start') {
        // 插话刚好赶在上一轮收尾时，CLI 可能把它当成下一轮，这里补一个 run_start
        if (!this.busy && this.child) {
          this.busy = true;
          this.runUsage = null;
          this.runUsagePeak = null;
          this.runUsageOffpeak = null;
          this.turnModel = '';
          this.lastAssistantId = null;
          this.turnId = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          this.clearIdle();
          this.live = {
            turnId: this.turnId,
            startedAt: Date.now(),
            users: this.pendingSteers.splice(0).map(u => ({ ...u, afterBlocks: 0 })),
            blocks: [],
            permission: null,
            ask: null,
            imageCardKey: '',
            lastImageAt: 0,
            imageMergeBroken: false
          };
          this.emit({ t: 'run_start', turnId: this.turnId, ts: Date.now() });
        }
        this.currentMsgId = (e.message && e.message.id) || ('m' + (++this.msgSeq));
        if (e.message && e.message.model) this.turnModel = e.message.model;
        this.toolByIndex.clear();
        this.streamText = null;
        this.emit({ t: 'msg_start', msgId: this.currentMsgId, model: e.message && e.message.model });
      } else if (e.type === 'content_block_start') {
        const b = e.content_block || {};
        if (b.type === 'server_tool_use' || b.type === 'web_search_tool_result' || b.type === 'web_fetch_tool_result' || b.citations) this.liveWebActivity(b);
        if (b.type === 'text') {
          const last = this.streamText;
          const join = last?.cited && e.index === last.index + 1 && this.live?.blocks.at(-1)?.key === last.key;
          const key = join ? last.key : this.currentMsgId + ':' + e.index;
          this.streamText = { index: e.index, key, cited: !!b.citations?.length };
          if (!join) {
            if (this.live) this.live.blocks.push({ key, type: 'text', text: '' });
            this.emit({ t: 'block_start', key, block: { type: 'text', text: '' } });
          }
        } else if (b.type === 'thinking') {
          const key = this.currentMsgId + ':' + e.index;
          if (this.live) this.live.blocks.push({ key, type: 'thinking', text: '' });
          this.emit({ t: 'block_start', key, block: { type: 'thinking', thinking: '' } });
        } else if (b.type === 'tool_use') {
          if (!ev.parent_tool_use_id && (b.name === 'WebSearch' || b.name === 'WebFetch')) this.liveWebActivity(b);
          this.toolByIndex.set(e.index, b.id);
          const key = 'tool:' + b.id;
          if (this.live) {
            this.live.blocks.push({
              key, type: 'tool_use', id: b.id, name: b.name || '',
              input: null, result: null, isError: false, done: false
            });
          }
          this.emit({ t: 'block_start', key, block: { type: 'tool_use', id: b.id, name: b.name, input: null } });
        }
      } else if (e.type === 'message_delta') {
        // 每次 API 调用的最终 usage（含真实的 output_tokens）。
        // 同时按调用到达时间分到高峰/空闲桶，费用不再用轮次结束时间一刀切。
        if (e.usage) {
          this.runUsage = addUsage(this.runUsage, e.usage);
          if (isPeakTime(Date.now())) this.runUsagePeak = addUsage(this.runUsagePeak, e.usage);
          else this.runUsageOffpeak = addUsage(this.runUsageOffpeak, e.usage);
        }
      } else if (e.type === 'content_block_delta') {
        const d = e.delta || {};
        if (d.type === 'citations_delta') {
          if (this.streamText && this.streamText.index === e.index) this.streamText.cited = true;
          this.liveWebActivity(d);
        }
        if (d.type === 'text_delta') {
          const key = this.streamText && this.streamText.index === e.index ? this.streamText.key : this.currentMsgId + ':' + e.index;
          // 正文（阶段性总结白字）是图片卡片合并的边界；思考不算
          if (this.live && /\S/.test(d.text || '')) this.live.imageMergeBroken = true;
          this.liveAddText(key, 'text', d.text || '');
          this.emit({ t: 'delta', key, kind: 'text', text: d.text || '' });
        } else if (d.type === 'thinking_delta') {
          const key = this.currentMsgId + ':' + e.index;
          this.liveAddText(key, 'thinking', d.thinking || '');
          this.emit({ t: 'delta', key, kind: 'thinking', text: d.thinking || '' });
        } else if (d.type === 'input_json_delta') {
          const toolId = this.toolByIndex.get(e.index);
          if (toolId) this.emit({ t: 'delta', key: 'tool:' + toolId, kind: 'input_json', text: d.partial_json || '' });
        }
      }
      return;
    }

    if (t === 'assistant' && ev.message) {
      this.lastAssistantId = ev.message.id || this.currentMsgId || this.lastAssistantId;
      if (ev.message.model) this.turnModel = ev.message.model;
      for (const b of ev.message.content || []) {
        if (b?.type === 'server_tool_use' || b?.type === 'web_search_tool_result' || b?.type === 'web_fetch_tool_result' || b?.citations) this.liveWebActivity(b);
        if (b && b.type === 'text' && /\S/.test(b.text || '') && this.live) {
          // 兜底：没走流式事件时，正文同样算图片合并边界
          this.live.imageMergeBroken = true;
          if (b.citations?.length && this.streamText && ev.message.id === this.currentMsgId &&
              this.liveBlock(this.streamText.key)?.text?.endsWith(b.text)) this.streamText.cited = true;
        }
        if (b && b.type === 'tool_use') {
          if (!ev.parent_tool_use_id && (b.name === 'WebSearch' || b.name === 'WebFetch')) this.liveWebActivity(b);
          const key = 'tool:' + b.id;
          if (b.name === 'CronCreate' || b.name === 'CronDelete') {
            this.pendingCron.set(b.id, { name: b.name, input: b.input || {} });
          }
          if (b.name === 'ScheduleWakeup') {
            const input = b.input || {};
            if (input.stop) {
              this.wakeAt = 0;
              this.pendingWake.clear();
            } else {
              const delay = Number(input.delaySeconds);
              if (delay > 0) this.pendingWake.set(b.id, Date.now() + delay * 1000 + 60 * 1000);
            }
          }
          if (this.live) {
            const lb = this.liveBlock(key);
            if (lb) {
              lb.input = b.input || {};
              if (b.name) lb.name = b.name;
            } else {
              this.live.blocks.push({
                key, type: 'tool_use', id: b.id, name: b.name || '',
                input: b.input || {}, result: null, isError: false, done: false
              });
            }
          }
          this.emit({
            t: 'block_set',
            key,
            block: { type: 'tool_use', id: b.id, name: b.name, input: b.input || {} }
          });
        }
      }
      if (ev.message.usage) {
        // 这里只用于界面提示；assistant 事件可能重复且 output_tokens 为 0，
        // 本轮累计以 message_delta 为准。
        this.emit({ t: 'usage', usage: ev.message.usage, model: ev.message.model });
      }
      return;
    }

    if (t === 'user' && ev.message) {
      const c = ev.message.content;
      if (Array.isArray(c)) {
        for (const b of c) {
          if (b && b.type === 'tool_result') {
            if (this.pendingWake.has(b.tool_use_id)) {
              const at = this.pendingWake.get(b.tool_use_id);
              this.pendingWake.delete(b.tool_use_id);
              if (!b.is_error) {
                this.wakeAt = Math.max(this.wakeAt, at);
                this.scheduleWatcher = true;
              }
            }
            const content = truncate(toolResultText(b.content), 24000);
            if (this.pendingCron.has(b.tool_use_id)) {
              const { name, input } = this.pendingCron.get(b.tool_use_id);
              this.pendingCron.delete(b.tool_use_id);
              if (!b.is_error) {
                const id = cronToolTaskId(content);
                if (name === 'CronCreate' && id) this.scheduleWatcher = true;
                if (name === 'CronDelete') this.sessionCronIds.delete(input.id);
                else if (id && !input.durable && !/persisted to .*scheduled_tasks\.json/i.test(content)) {
                  const recurring = input.recurring !== false;
                  this.sessionCronIds.set(id, {
                    createdAt: Date.now(),
                    expiresAt: Date.now() + (recurring ? 7 * 24 * 3600 * 1000 : 24 * 3600 * 1000)
                  });
                }
                workbenchStatusRevision++;
                workbenchStatusCache.delete(this.id);
              }
            }
            const toolBlock = this.live && this.live.blocks.find(x =>
              x.type === 'tool_use' && x.id === b.tool_use_id) || null;
            const imageCard = this.captureToolImages(
              b.content, toolBlock || { id: b.tool_use_id, name: '', input: {} });
            this.liveSetToolResult(b.tool_use_id, content, b.is_error, imageCard);
            if (!ev.parent_tool_use_id && (toolBlock?.name === 'WebSearch' || toolBlock?.name === 'WebFetch')) {
              this.liveWebActivity(b, toolBlock, nativeWebDetail(ev, c));
            }
            this.emit({
              t: 'tool_result',
              toolUseId: b.tool_use_id,
              content,
              isError: !!b.is_error,
              images: imageCard && imageCard.images.length ? imageCard.images : undefined,
              imageCardKey: imageCard && imageCard.images.length ? imageCard.cardKey : undefined
            });
          }
        }
      }
      return;
    }

    if (t === 'result') {
      if (IS_PHONE && !this.busy) return;
      // 仅移除 CLI 确认已处理的插话。收尾时才发出的消息可能在下一轮单独运行。
      if (this.pendingSteers.length) {
        const ids = new Set(Array.isArray(ev.user_message_uuids) ? ev.user_message_uuids : []);
        if (ev.user_message_uuid) ids.add(ev.user_message_uuid);
        this.pendingSteers = this.pendingSteers.filter(user => !ids.has(user.id));
      }
      this.busy = false;

      // usage 是每次 API 调用的，这里用本轮累加值；total_cost_usd 是进程累计，
      // 相减得到本轮的费用。
      const turnUsage = this.runUsage || ev.usage || null;
      const totalCost = typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : null;
      let turnCost = null;
      if (totalCost != null) {
        turnCost = Math.max(0, totalCost - (this.lastCostUsd || 0));
        this.lastCostUsd = totalCost;
      }

      const turnUsagePeak = this.runUsagePeak;
      const turnUsageOffpeak = this.runUsageOffpeak;
      const setupFailed = ev.terminal_reason === 'turn_setup_failed';
      const stopped = this.stopping || this.isAskInterruption(ev);
      this.interruptedAsk = null;
      const isError = !stopped && (setupFailed || !!ev.is_error || (typeof ev.subtype === 'string' && ev.subtype !== 'success'));
      let error = null;
      if (isError) {
        const detail = typeof ev.result === 'string' ? ev.result.trim() : '';
        const messages = Array.isArray(ev.errors) ? ev.errors.filter(s => typeof s === 'string' && s.trim()) : [];
        const fallback = setupFailed ? 'Claude 启动准备失败' : (ev.subtype && ev.subtype !== 'success' ? ev.subtype : 'Claude 执行失败');
        error = friendlyApiError(detail || messages.join('\n') || fallback, ev.api_error_status);
      }
      this.recordEndMeta(
        typeof ev.duration_ms === 'number' ? ev.duration_ms : null,
        turnCost, turnUsage, stopped, error);
      this.runUsage = null;
      this.runUsagePeak = null;
      this.runUsageOffpeak = null;
      this.emit({
        t: 'run_end',
        subtype: ev.subtype,
        isError,
        error,
        stopped,
        cost: turnCost,
        duration: ev.duration_ms,
        usage: turnUsage,
        usagePeak: turnUsagePeak,
        usageOffpeak: turnUsageOffpeak,
        model: this.currentTurnModel(),
        effort: this.effort || '',
        stopReason: ev.stop_reason
      });
      this.live = null;
      this.compacting = false;
      this.permMeta.clear();
      this.clearAsks();
      this.scheduleIdleKill();
      // 之前生成失败（比如网络抖动）时，这一轮结束后再试一次
      scheduleAutoTitle(this.id, null);
      return;
    }

    if (t === 'control_request') {
      const req = ev.request || {};
      const requestId = ev.request_id;
      if (req.subtype === 'can_use_tool') {
        const input = req.input || {};
        const toolName = req.tool_name || '工具';
        const requiresInteraction = !!req.requires_user_interaction ||
          toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode';

        if (toolName === 'AskUserQuestion') {
          this.pendingPerms.set(requestId, input);
          this.startAsk(requestId, req);
          return;
        }

        // 全部放行：普通工具请求直接批准，不打扰用户；需要用户交互的仍然弹 UI
        if (this.autoAllow && !requiresInteraction) {
          this.write({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: requestId,
              response: { behavior: 'allow', updatedInput: input }
            }
          });
          return;
        }

        this.pendingPerms.set(requestId, input);
        this.permMeta.set(requestId, {
          toolName,
          requiresUserInteraction: requiresInteraction,
          suggestions: req.permission_suggestions || []
        });
        if (this.live) {
          this.live.permission = {
            requestId,
            toolName,
            input,
            suggestions: req.permission_suggestions || [],
            requiresUserInteraction: requiresInteraction
          };
          // 权限弹窗打断连续读图的合并
          this.live.imageMergeBroken = true;
        }
        this.emit({
          t: 'permission',
          requestId,
          toolName,
          input,
          suggestions: req.permission_suggestions || [],
          requiresUserInteraction: requiresInteraction
        });
        // 普通权限 5 分钟无响应就拒绝；方向性交互（如 ExitPlanMode）等 30 分钟，
        // 仍无人处理就安全取消，避免进程一直挂着。
        const timer = setTimeout(() => {
          this.permTimers.delete(requestId);
          if (!this.pendingPerms.has(requestId)) return;
          this.respondPermission(
            requestId,
            false,
            requiresInteraction
              ? '用户长时间没有确认，这个操作已自动取消。请先结束这一轮并等用户回来后再继续。'
              : undefined
          );
        }, requiresInteraction ? ASK_MAJOR_MS : 5 * 60 * 1000);
        this.permTimers.set(requestId, timer);
      }
      return;
    }
  }

  // 只读模型给出的分级。同组有多选时，不替用户猜选项组合。
  askTimeoutAction(questions) {
    if (!questions.length || questions.length > 4) return 'stop';
    const seen = new Set();
    for (const q of questions) {
      if (typeof q?.header !== 'string' || !q.header.trimStart().startsWith('【次要】') ||
          q.header.includes('【重要】') || typeof q.question !== 'string' ||
          !q.question.trim() || seen.has(q.question)) return 'stop';
      seen.add(q.question);
      if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) return 'stop';
      const labels = q.options.map(opt => typeof opt?.label === 'string' ? opt.label.trim() : '');
      if (labels.includes('') || new Set(labels).size !== labels.length) return 'stop';
    }
    return questions.some(q => q.multiSelect) ? 'decide' : 'first';
  }

  startAsk(requestId, req) {
    const input = req.input || {};
    const questions = Array.isArray(input.questions) ? input.questions : [];
    const toolUseId = req.tool_use_id || this.live?.blocks.findLast(b =>
      b.name === 'AskUserQuestion' && !b.done && !b.askResult &&
      b.input?.questions?.length === questions.length &&
      questions.every((q, i) => q?.question === b.input.questions[i]?.question))?.id || requestId;
    const onTimeout = this.askTimeoutAction(questions);
    const major = onTimeout === 'stop';
    const meta = {
      requestId,
      toolUseId,
      questions,
      onTimeout,
      major,
      autoAt: major ? null : Date.now() + ASK_AUTO_MS,
      cancelAt: major ? Date.now() + ASK_MAJOR_MS : null
    };
    this.askMeta.set(requestId, meta);
    if (this.live) {
      this.live.ask = { ...meta };
      // 提问弹窗打断连续读图的合并
      this.live.imageMergeBroken = true;
    }
    this.emit({
      t: 'ask',
      requestId,
      toolUseId: meta.toolUseId,
      questions,
      major,
      autoAt: meta.autoAt,
      cancelAt: meta.cancelAt
    });
    this.scheduleAskTimeout(meta);
  }

  /** 重置提问的自动继续/自动暂停计时（用户正在操作弹窗时调用） */
  scheduleAskTimeout(meta) {
    const old = this.askTimers.get(meta.requestId);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      if (!this.pendingPerms.has(meta.requestId)) return;
      if (meta.major) {
        this.respondAsk(meta.requestId, null, { cancel: true, timeout: true });
      } else if (meta.onTimeout === 'decide') {
        this.respondAsk(meta.requestId, null, { cancel: true, decide: true });
      } else {
        this.respondAsk(meta.requestId, null, { auto: true });
      }
    }, meta.major ? ASK_MAJOR_MS : ASK_AUTO_MS);
    timer.unref?.();
    this.askTimers.set(meta.requestId, timer);
  }

  extendAsk(requestId) {
    const meta = this.askMeta.get(requestId);
    if (!meta || !this.pendingPerms.has(requestId)) return null;
    const now = Date.now();
    if (meta.major) meta.cancelAt = now + ASK_MAJOR_MS;
    else meta.autoAt = now + ASK_AUTO_MS;
    if (this.live && this.live.ask && this.live.ask.requestId === requestId) {
      this.live.ask.autoAt = meta.autoAt;
      this.live.ask.cancelAt = meta.cancelAt;
    }
    this.scheduleAskTimeout(meta);
    const info = {
      autoAt: meta.autoAt,
      cancelAt: meta.cancelAt,
      autoInMs: meta.major ? null : ASK_AUTO_MS,
      cancelInMs: meta.major ? ASK_MAJOR_MS : null
    };
    this.emit({ t: 'ask_extend', requestId, ...info });
    return info;
  }

  // 中断一轮不会关闭 CLI。仅将该提问对应的中断结果标为已停止，保留其他错误。
  isAskInterruption(ev) {
    const pending = this.interruptedAsk;
    return !!pending && pending.turnId === this.turnId && ev.subtype === 'error_during_execution' &&
      ev.stop_reason === 'tool_use' && !ev.api_error_status && ev.terminal_reason !== 'turn_setup_failed' &&
      Array.isArray(ev.permission_denials) && ev.permission_denials.some(d =>
        d?.tool_name === 'AskUserQuestion' && d.tool_use_id === pending.toolUseId);
  }

  respondAsk(requestId, answers, opts = {}) {
    const meta = this.askMeta.get(requestId);
    if (!meta || !this.pendingPerms.has(requestId)) return false;

    const finalAnswers = Object.create(null);
    let response;
    if (opts.cancel) {
      const message = opts.timeout
        ? '问题等待超时，未获授权，停止本轮，等待用户明确答复。'
        : (opts.decide ? '用户未回答这组次要问题。' : '用户跳过了这个问题。') +
          '请根据已有信息自行判断继续，这不代表授权。';
      response = { behavior: 'deny', message };
      if (opts.timeout) response.interrupt = true;
    } else {
      if (opts.auto) {
        if (meta.onTimeout !== 'first') return false;
        answers = Object.fromEntries(meta.questions.map(q => [q.question, q.options[0].label]));
      }
      if (!answers || typeof answers !== 'object' || Array.isArray(answers) || !meta.questions.length) return false;
      for (const q of meta.questions) {
        const text = q?.question;
        if (typeof text !== 'string' || !text.trim() || Object.hasOwn(finalAnswers, text) ||
            !Object.hasOwn(answers, text) || typeof answers[text] !== 'string' || !answers[text].trim()) return false;
        finalAnswers[text] = answers[text].trim();
      }
      response = { behavior: 'allow', updatedInput: { questions: meta.questions, answers: finalAnswers } };
    }
    // 校验完整且已写入 CLI 后才移除待答状态，防止空白提交被替换为首项。
    if (!this.write({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response }
    })) return false;
    this.pendingPerms.delete(requestId);
    this.askMeta.delete(requestId);
    const timer = this.askTimers.get(requestId);
    if (timer) { clearTimeout(timer); this.askTimers.delete(requestId); }
    if (this.live?.ask?.requestId === requestId) this.live.ask = null;

    if (opts.cancel) {
      if (response.interrupt) this.interruptedAsk = { turnId: this.turnId, toolUseId: meta.toolUseId };
      this.emit({
        t: 'ask_resolved', requestId, answers: null,
        auto: false, cancelled: true, timeout: !!opts.timeout, decide: !!opts.decide
      });
      return true;
    }
    const result = answeredQuestions(meta.questions, finalAnswers, !!opts.auto);
    if (result && this.live) {
      const key = 'tool:' + meta.toolUseId;
      const block = this.liveBlock(key);
      if (block) block.askResult = result;
      else this.live.blocks.push({ key, type: 'tool_use', id: meta.toolUseId, name: 'AskUserQuestion',
        input: { questions: meta.questions }, done: true, askResult: result });
    }
    this.emit({
      t: 'ask_resolved',
      toolUseId: meta.toolUseId,
      questions: result?.questions || [],
      requestId,
      answers: finalAnswers,
      auto: !!opts.auto,
      cancelled: false
    });
    return true;
  }

  respondPermission(requestId, allow, message) {
    if (this.askMeta.has(requestId)) return false;   // 提问必须走 respondAsk
    if (!this.pendingPerms.has(requestId)) return false;
    const input = this.pendingPerms.get(requestId);
    const meta = this.permMeta.get(requestId) || {};
    const timer = this.permTimers.get(requestId);
    if (timer) {
      clearTimeout(timer);
      this.permTimers.delete(requestId);
    }
    this.pendingPerms.delete(requestId);
    this.permMeta.delete(requestId);
    if (this.live && this.live.permission && this.live.permission.requestId === requestId) {
      this.live.permission = null;
    }
    const response = {
      subtype: 'success',
      request_id: requestId,
      response: allow
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: message || '用户在界面中拒绝了该操作' }
    };
    this.write({ type: 'control_response', response });
    this.emit({ t: 'permission_resolved', requestId, allow });

    // 计划批准后退出 plan 模式：切到“自动接受编辑”，下一条消息按新模式重启
    if (allow && meta.toolName === 'ExitPlanMode') {
      const st = ensureConvState(this.id);
      if (!st) return true;
      const mode = 'acceptEdits';
      st.permissionMode = mode;
      st.updatedAt = new Date().toISOString();
      saveState();
      broadcast({
        t: 'conv_meta', id: this.id, title: st.title, permissionMode: mode,
        model: st.model, effort: st.effort || ''
      });
    }
    return true;
  }

  write(obj) {
    if (!this.child || !this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  async start(conv, text, images = [], clientMs, cloud) {
    if (this.busy) throw new Error('上一条消息还在处理中');
    this.clearIdle();
    const previous = this.child;
    const timing = createTurnTiming(clientMs);
    let activeChild = previous;
    let cloudSuffix = '';
    try {
      await this.ensure(conv);
      activeChild = this.child;
      if (cloud) cloudSuffix = await this.prepareTurnFiles(cloud.body, cloud.res);
      if (cloud && (this.child !== activeChild || this.stopping)) throw new Error('会话已变化，请确认后重新发送。');
    } catch (e) {
      if (activeChild && this.child === activeChild && !activeChild.killed && runners.get(this.id) === this &&
          !this.busy && !this.stopping && !this.idleTimer) {
        this.scheduleIdleKill();
      }
      throw e;
    }
    timing.ready(previous === this.child);
    if (this.busy) throw new Error('上一条消息还在处理中');
    if (!this.child) throw new Error('Claude 进程启动失败');

    this.busy = true;
    this.stopping = false;
    this.compacting = false;
    this.runUsage = null;
    this.runUsagePeak = null;
    this.runUsageOffpeak = null;
    this.turnModel = '';
    this.pendingSteers = [];
    this.turnId = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    const userId = crypto.randomUUID();
    const ok = this.write({
      type: 'user', uuid: userId,
      message: { role: 'user', content: buildUserContent(text + cloudSuffix, images) },
      parent_tool_use_id: null
    });
    if (!ok) {
      this.busy = false;
      throw new Error('写入失败，Claude 进程可能已退出');
    }

    const userTs = new Date().toISOString();
    const userMsg = {
      id: userId,
      role: 'user',
      text,
      images: images.length ? images : undefined,
      ts: userTs
    };
    this.live = {
      turnId: this.turnId,
      startedAt: Date.now(),
      users: [{ id: userId, text, images: images.length ? images : undefined, steer: false, ts: userTs, afterBlocks: 0 }],
      blocks: [],
      permission: null,
      ask: null,
      imageCardKey: '',
      lastImageAt: 0,
      imageMergeBroken: false
    };
    this.timing = timing;
    this.emit({ t: 'user_echo', message: userMsg });
    this.emit({ t: 'run_start', turnId: this.turnId, ts: Date.now() });
    this.clearIdle();

    // 第一条消息发出后就开始起标题，和正文生成并行，不阻塞对话
    scheduleAutoTitle(this.id, text);
  }

  /** 运行中插话：把消息写进正在跑的 Claude 进程，当前工具结束后生效 */
  steer(text, images = [], cloudSuffix = '') {
    if (!this.busy) throw new Error('本轮已经结束，请重新发送');
    if (!this.child || this.child.killed) throw new Error('Claude 进程已退出');
    const userId = crypto.randomUUID();
    const ok = this.write({
      type: 'user', uuid: userId,
      message: { role: 'user', content: buildUserContent(text + cloudSuffix, images) },
      parent_tool_use_id: null
    });
    if (!ok) throw new Error('插话写入失败，Claude 进程可能已退出');

    const ts = new Date().toISOString();
    const msg = {
      id: userId,
      role: 'user',
      text,
      images: images.length ? images : undefined,
      steer: true,
      ts
    };
    const rec = {
      id: userId, text, images: msg.images, steer: true, ts,
      afterBlocks: this.live ? this.live.blocks.length : 0
    };
    if (this.live) {
      this.live.users.push(rec);
      // 用户插话打断连续读图的合并
      this.live.imageMergeBroken = true;
    }
    this.pendingSteers.push(rec);
    this.emit({ t: 'user_echo', message: msg });
  }

  /** 本轮实际使用的模型：优先流式消息里的模型，其次是启动参数和 CLI 初始化值 */
  currentTurnModel() {
    return this.turnModel || this.model || this.initModel || '';
  }

  /** 记录本轮用时/用量；停止时没有助手输出就记到用户消息上。 */
  recordEndMeta(duration, costUsd, usage, stopped, error = null) {
    const assistantId = this.lastAssistantId;
    this.lastAssistantId = null;
    // stream message_start can precede a durable assistant record. A queued steer may never be consumed.
    const user = this.live?.users[0];
    // 失败原因跟着用户消息存：API 错误消息通常不会写进转录，按助手 id 存历史里会找不到。
    const errorUserId = error && !user?.steer ? user?.id : null;
    const userId = errorUserId || (stopped && !assistantId && !user?.steer ? user?.id : null);
    const keyAssistantId = errorUserId ? null : assistantId;
    if (!keyAssistantId && !userId) return;
    // 按轮记录实际使用的模型和档位，历史统计刷新后仍能保留当时的值。
    const model = this.currentTurnModel();
    const asks = this.live?.blocks?.filter(b => b.askResult && b.id) || [];
    recordTurnMeta(this.id, {
      ...(asks.length && { askModes: Object.fromEntries(asks.map(b => [b.id, !!b.askResult.auto])) }),
      ...(keyAssistantId ? { assistantId: keyAssistantId } : { userId }),
      ...(stopped && { stopped: true }),
      ...(error && { error }),
      ...(model && { model }),
      ...(this.effort && { effort: this.effort }),
      ...(this.runUsagePeak && { usagePeak: this.runUsagePeak }),
      ...(this.runUsageOffpeak && { usageOffpeak: this.runUsageOffpeak }),
      billing: relayPricing.currentTurnBilling(model),
      duration, costUsd, usage, ts: new Date().toISOString()
    });
  }

  stop() {
    if (!this.child) {
      this.clearPerms();
      this.clearAsks();
      return;
    }
    this.stopping = true;
    this.clearPerms();
    this.clearAsks();
    try { this.child.kill(); } catch { /* ignore */ }
  }

  /** 工作台退出/重启时给仍在运行的一轮补收尾记录：重开后仍能看到「■ 已停止」和已产生的用量统计 */
  recordShutdownStop() {
    if (!this.busy) return;
    const startedAt = this.live && this.live.startedAt;
    const duration = startedAt ? Math.max(0, Date.now() - startedAt) : null;
    this.recordEndMeta(duration, null, this.runUsage || null, true, null);
  }

  kill({ removing = false } = {}) {
    const wasBusy = this.busy;
    this.stopping = true;
    if (this.child) {
      try { this.child.kill(); } catch { /* ignore */ }
    }
    this.child = null;
    this.busy = false;
    if (IS_PHONE && wasBusy) this.emit({ t: 'run_end', stopped: true, removing, cost: null });
    this.live = null;
    this.compacting = false;
    this.clearProcessWork();
    this.clearPerms();
    this.clearAsks();
    this.clearIdle();
  }

  clearIdle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  // 这些状态属于刚结束的 CLI。磁盘任务仍由 scheduledTasksIn 单独判断。
  clearProcessWork() {
    if (this.wakeAt || this.sessionCronIds.size) {
      workbenchStatusRevision++;
      workbenchStatusCache.delete(this.id);
    }
    this.wakeAt = 0;
    this.sessionCronIds.clear();
    this.pendingWake.clear();
    this.pendingCron.clear();
    this.pendingSteers = [];
    this.activeCliTasks.clear();
    this.recentlyFinishedCliTasks.clear();
  }

  hasPendingScheduledWork() {
    const now = Date.now();
    if (this.wakeAt > now) return true;
    for (const [id, info] of this.sessionCronIds) {
      if (now < info.expiresAt) return true;
      this.sessionCronIds.delete(id);
    }
    return scheduledTasksIn(this.cwd).some(t => isActiveScheduledTask(t, this.id, now));
  }

  scheduleIdleKill() {
    this.clearIdle();
    const check = () => {
      this.idleTimer = null;
      if (this.busy) return;
      if (this.child && !this.child.killed && (this.activeCliTasks.size || this.hasPendingScheduledWork())) {
        // 主轮结束后，子任务、计划任务和定时唤醒仍可能需要这个 CLI。
        this.idleTimer = setTimeout(check, 20 * 60 * 1000);
        return;
      }
      this.kill();
      runners.delete(this.id);
    };
    this.idleTimer = setTimeout(check, 20 * 60 * 1000);
  }
}

function runnerFor(conv) {
  let r = runners.get(conv.id);
  if (!r) {
    r = new Runner(conv);
    runners.set(conv.id, r);
  }
  // 注意：不要在这里覆盖 r.mode / r.model，ensure() 会对比后决定是否重启进程
  return r;
}

// ---------------------------------------------------------------- 会话查找

function hasConversationCwd(c) {
  return typeof c?.cwd === 'string' && c.cwd.trim() !== '';
}

function lookupConv(id) {
  const s = state.conversations[id];
  if (hasConversationCwd(s)) {
    return {
      id,
      cwd: s.cwd,
      title: s.title || null,
      model: s.model || '',
      effort: s.effort || '',
      permissionMode: s.permissionMode || state.settings.defaultPermissionMode
    };
  }
  const i = convIndex.get(id);
  if (i) {
    return {
      id,
      cwd: i.cwd,
      title: i.title || null,
      model: '',
      effort: '',
      permissionMode: state.settings.defaultPermissionMode
    };
  }
  return null;
}

function ensureConvState(id) {
  const record = state.conversations[id];
  if (hasConversationCwd(record)) return record;
  const i = convIndex.get(id);
  if (!hasConversationCwd(i)) return null;
  if (record != null) {
    if (typeof record !== 'object' || Array.isArray(record)) return null;
    record.cwd = i.cwd;
  } else {
    state.conversations[id] = {
      cwd: i.cwd,
      title: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      model: '',
      effort: '',
      permissionMode: state.settings.defaultPermissionMode
    };
  }
  return state.conversations[id];
}

// ---------------------------------------------------------------- 文件系统浏览

async function listDrives() {
  if (!IS_WIN) return ['/'];
  const drives = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const p = letter + ':\\';
    try { await fsp.access(p); drives.push(p); } catch { /* 不存在 */ }
  }
  return drives;
}

function quickLinks() {
  return [
    { name: '主目录', path: HOME },
    { name: '桌面', path: path.join(HOME, 'Desktop') },
    { name: '文档', path: path.join(HOME, 'Documents') },
    { name: '下载', path: path.join(HOME, 'Downloads') }
  ].filter(q => fs.existsSync(q.path));
}

async function browseDir(dir, includeFiles = false, namesOnly = false) {
  const target = dir ? path.resolve(dir) : '';
  if (target && includeFiles && namesOnly) {
    // 文件卡片只取名称和类型；带点的目录也能作为后续相对路径的基目录。
    const entries = await fsp.readdir(target, { withFileTypes: true });
    return { entries: entries.filter(d => (d.isFile() || d.isDirectory()) && d.name !== '$RECYCLE.BIN' && d.name !== 'System Volume Information')
      .map(d => ({ name: d.name, isDir: d.isDirectory() })) };
  }
  const quick = quickLinks();
  if (!target) {
    const drives = await listDrives();
    return {
      path: '',
      parent: null,
      drives,
      quick,
      entries: drives.map(d => ({ name: d, path: d, isDir: true }))
    };
  }

  const stat = await fsp.stat(target);
  if (!stat.isDirectory()) throw new Error('不是文件夹');

  const parent = path.dirname(target);
  const createdKeys = new Set((state.createdFolders || []).map(normKey));
  const entries = [];
  // 目录选择器必须区分“无法读取”和“没有子目录”。
  for (const d of await fsp.readdir(target, { withFileTypes: true })) {
    if (d.name === '$RECYCLE.BIN' || d.name === 'System Volume Information') continue;
    const full = path.join(target, d.name);
    if (d.isDirectory()) {
      entries.push({
        name: d.name, path: full, isDir: true, hidden: d.name.startsWith('.'),
        created: createdKeys.has(normKey(full))
      });
    } else if (includeFiles && d.isFile()) {
      let size = 0;
      try { size = (await fsp.stat(full)).size; } catch { /* ignore */ }
      entries.push({ name: d.name, path: full, isDir: false, size, hidden: d.name.startsWith('.') });
    }
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  return {
    path: target,
    parent: parent === target ? null : parent,
    drives: await listDrives(),
    quick,
    entries
  };
}

// ---------------------------------------------------------------- 启动数据

function buildBootstrap() {
  if (!bootstrapJob) {
    bootstrapJob = refreshBootstrap().finally(() => { bootstrapJob = null; });
  }
  return bootstrapJob;
}

async function refreshBootstrap() {
  // 扫描时继续使用上一次完整的索引。期间有会话增删或改名时，重新读取后再一起发布。
  for (;;) {
    const revision = bootstrapRevision;
    const nextIndex = new Map();
    await refreshPinnedHistories(true);
    const result = await scanBootstrap(nextIndex);
    if (revision !== bootstrapRevision) continue;
    convIndex = nextIndex;
    indexedFolderPaths = result.folders.map(f => f.path);
    indexedFolderRevision = revision;
    // 记录已确认的历史，索引缓存淘汰后仍能识别遗留标题。
    let repaired = false;
    for (const [id, c] of Object.entries(state.conversations)) {
      if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
      const indexed = nextIndex.get(id);
      if (!hasConversationCwd(c) && indexed) {
        c.cwd = indexed.cwd;
        repaired = true;
      }
      if (!c.hadTranscript && (indexed?.turns > 0 || hadTranscript(id, c))) {
        c.hadTranscript = true;
        repaired = true;
      }
    }
    if (repaired) saveState(false);
    return result;
  }
}

async function scanBootstrap(nextIndex) {
  const folderMap = new Map(); // norm -> {path, addedAt, auto}

  for (const f of state.folders) {
    folderMap.set(normKey(f.path), { path: f.path, addedAt: f.addedAt, auto: false });
  }

  for (const d of await readdirSafe(PROJECTS_DIR)) {
    if (!d.isDirectory()) continue;
    const cwd = await cwdOfProjectDir(d.name);
    if (!cwd) continue;
    const key = normKey(cwd);
    if (!folderMap.has(key)) folderMap.set(key, { path: cwd, addedAt: null, auto: true });
  }

  const folders = [];

  for (const info of folderMap.values()) {
    const exists = fs.existsSync(info.path);
    const sessions = exists ? await listFolderSessions(info.path) : [];
    const sessionIds = new Set(sessions.map(s => s.id));
    for (const c of sessions) nextIndex.set(c.id, c);

    // 占位会话（还没产生任何消息）
    for (const [id, c] of Object.entries(state.conversations)) {
      if (!hasConversationCwd(c) || normKey(c.cwd) !== normKey(info.path)) continue;
      if (sessionIds.has(id)) continue;
      // A protected transcript may live in a legacy project directory, or its
      // working folder may be offline while the chat history remains readable.
      if (c.pinned && c.hadTranscript) {
        const file = await findLiveSessionFile(id, c.cwd, true);
        if (file) {
          try {
            const meta = await readSessionMeta(file, await fsp.stat(file));
            const entry = { ...meta, title: c.title || meta.title, cwd: c.cwd, ...conversationPin(c) };
            sessions.push(entry);
            sessionIds.add(id);
            nextIndex.set(id, entry);
            continue;
          } catch (e) { logPinError(e); }
        }
      }
      if (!runners.get(id)?.busy && hadTranscript(id, c)) continue;
      sessionIds.add(id);
      sessions.push({
        id,
        title: c.title || '新对话',
        preview: '还没有消息',
        ...conversationPin(c),
        cwd: info.path,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        turns: 0,
        placeholder: true
      });
      nextIndex.set(id, { id, cwd: info.path, title: c.title });
    }

    // 排序规则：未发过消息的新对话永远排在最前面（最新的在前）；
    // 已经发过消息的对话再按最近更新时间排。这样正在运行的任务不会把刚开的新对话挤下去。
    sessions.sort((a, b) => {
      const aNew = !!a.placeholder || a.turns === 0;
      const bNew = !!b.placeholder || b.turns === 0;
      if (aNew !== bNew) return aNew ? -1 : 1;
      const at = new Date(aNew ? (a.createdAt || a.updatedAt) : a.updatedAt).getTime();
      const bt = new Date(bNew ? (b.createdAt || b.updatedAt) : b.updatedAt).getTime();
      return (isFinite(bt) ? bt : 0) - (isFinite(at) ? at : 0);
    });

    if (sessions.length || !info.auto) {
      folders.push({
        path: info.path,
        name: path.basename(info.path) || info.path,
        exists,
        addedAt: info.addedAt,
        conversations: sessions.map(s => {
          const r = runners.get(s.id);
          return {
            ...s,
            running: !!(r && r.busy),
            lastRunOutcome: r?.lastRunOutcome,
            asking: !!(r && r.live && r.live.ask),
            waiting: !!(r && r.live && (r.live.ask || r.live.permission))
          };
        })
      });
    }
  }

  // 按添加时间倒序，自动发现的排后面
  folders.sort((a, b) => {
    if (!!a.addedAt !== !!b.addedAt) return a.addedAt ? -1 : 1;
    if (a.addedAt && b.addedAt) return new Date(b.addedAt) - new Date(a.addedAt);
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  const cliModel = envModel();
  return {
    folders,
    stateSaveStatus,
    settings: {
      ...state.settings,
      smartDocuments: state.settings.smartDocuments !== false,
      cloudDocumentsAvailable: !!deepseekGatewayBase(),
      // 非官方 Key 的计费配置指纹：变化时前端重新获取站点计价
      relayPricingKey: relayPricing.activeRelayPricingKey(),
      // 新建对话用工作台默认值，已有对话的空选择跟随 CLI。
      defaultModel: state.settings.defaultModel || cliModel,
      defaultModelChoice: state.settings.defaultModel || '',
      envModel: cliModel,
      availableModels: localModels(),
      envEffort: envEffort(),
      effortLevels: EFFORT_LEVELS
    },
    lastConversation: nextIndex.has(state.lastConversation) ? state.lastConversation : null,
    app: {
      version: CLAUDE_VERSION,
      claude: CLAUDE_BIN,
      token: TOKEN,
      home: HOME,
      permissionModes: PERMISSION_MODES
    }
  };
}

function readClaudeSettings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(HOME, '.claude', 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
}

function envModel(settings) {
  const s = settings || readClaudeSettings();
  return (s.env && s.env.ANTHROPIC_MODEL) || s.model || '';
}

/** settings.json / 环境变量里配置的默认推理档位（CLAUDE_CODE_EFFORT_LEVEL） */
function envEffort() {
  const s = readClaudeSettings();
  const raw = ((s.env && s.env.CLAUDE_CODE_EFFORT_LEVEL) || process.env.CLAUDE_CODE_EFFORT_LEVEL || '')
    .trim().toLowerCase();
  return EFFORT_LEVELS.includes(raw) ? raw : '';
}

// 本机 ~/.claude/settings.json 里配置的模型，按「默认」优先去重后提供给下拉框
function localModels(settings) {
  const s = settings || readClaudeSettings();
  const env = s.env || {};
  const entries = [
    [s.model, '默认'],
    [env.ANTHROPIC_MODEL, '默认'],
    [env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'opus'],
    [env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'sonnet'],
    [env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'haiku'],
    [env.ANTHROPIC_SMALL_FAST_MODEL, 'haiku'],
    [env.CLAUDE_CODE_SUBAGENT_MODEL, '子代理']
  ];
  const map = new Map();
  for (const [raw, role] of entries) {
    const id = String(raw || '').trim();
    if (!id) continue;
    if (!map.has(id)) map.set(id, []);
    if (role && !map.get(id).includes(role)) map.get(id).push(role);
  }
  // 非官方 Key 保存的其它已勾选模型也进入模型选择器
  const relayEntry = relayPricing.relayKeyEntryForSettings(s);
  for (const id of relayEntry?.models || []) {
    if (!id) continue;
    if (!map.has(id)) map.set(id, []);
  }
  // 没配置任何模型时退回 Claude Code 自带别名
  if (!map.size) {
    for (const id of ['sonnet', 'opus', 'haiku']) map.set(id, []);
  }
  return [...map.entries()].map(([id, roles]) => ({ id, roles }));
}

// ---------------------------------------------------------------- 路由

// ---------------------------------------------------------------- 工作台状态

const workbenchStatusCache = new Map();
let workbenchStatusRevision = 0;
const WORKBENCH_STATUS_TTL = 3000;

function clipStr(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

async function readGitStatus(cwd) {
  const base = { isGitRepo: false, cwd, error: null, repoRoot: '', branch: '', head: '', upstream: '', ahead: 0, behind: 0, dirty: 0, entries: [] };
  if (!cwd || !fs.existsSync(cwd)) return { ...base, error: '目录不存在' };
  const st = await execFileP('git', ['--no-optional-locks', '-C', cwd, 'status', '--porcelain=v2', '--branch'], {
    timeout: 5000, maxBuffer: 1024 * 1024
  });
  if (!st.ok) {
    if (/not a git repository/i.test(st.stderr)) return base;
    if (st.code === -1 && !st.stderr) return { ...base, error: 'git 不可用' };
    return { ...base, error: clipStr(st.stderr || st.stdout, 200) };
  }

  let branch = '';
  let head = '';
  let upstream = '';
  let ahead = 0;
  let behind = 0;
  let dirty = 0;
  for (const line of st.stdout.split('\n')) {
    if (line.startsWith('# branch.head ')) branch = line.slice(14).trim();
    else if (line.startsWith('# branch.oid ')) head = line.slice(13).trim();
    else if (line.startsWith('# branch.upstream ')) upstream = line.slice(18).trim();
    else if (line.startsWith('# branch.ab ')) {
      const m = line.match(/\+(\d+)\s+-(\d+)/);
      if (m) { ahead = Number(m[1]) || 0; behind = Number(m[2]) || 0; }
    } else if (/^[12u?] /.test(line)) dirty += 1;
  }

  const wt = await execFileP('git', ['--no-optional-locks', '-C', cwd, 'worktree', 'list', '--porcelain'], {
    timeout: 5000, maxBuffer: 1024 * 1024
  });
  const entries = [];
  let cur = null;
  for (const line of wt.stdout.split('\n')) {
    if (!line.trim()) {
      if (cur) { entries.push(cur); cur = null; }
      continue;
    }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const val = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') {
      if (cur) entries.push(cur);
      cur = { path: val, head: '', branch: '', detached: false, bare: false, locked: false, prunable: false };
    } else if (cur) {
      if (key === 'HEAD') cur.head = val;
      else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '');
      else if (key === 'detached') cur.detached = true;
      else if (key === 'bare') cur.bare = true;
      else if (key === 'locked') cur.locked = true;
      else if (key === 'prunable') cur.prunable = true;
    }
  }
  if (cur) entries.push(cur);

  const norm = p => path.resolve(p).toLowerCase();
  const cwdNorm = norm(cwd);
  for (const e of entries) {
    e.isCurrent = cwdNorm === norm(e.path) || cwdNorm.startsWith(norm(e.path) + path.sep);
    e.isClaudeManaged = /[\\/]\.claude[\\/]worktrees[\\/]/i.test(e.path);
  }
  return {
    ...base,
    isGitRepo: true,
    repoRoot: entries[0] ? entries[0].path : cwd,
    branch, head, upstream, ahead, behind, dirty,
    entries
  };
}

/** 客户端重启后，项目里的持久计划任务需要重新挂到一个 CLI 进程上才会触发。 */
function conversationsWithScheduledTasks() {
  const now = Date.now();
  const ids = new Set();
  for (const [id, c] of Object.entries(state.conversations || {})) {
    if (!hasConversationCwd(c)) continue;
    const data = readJsonFile(path.join(c.cwd, '.claude', 'scheduled_tasks.json'));
    const list = data && Array.isArray(data.tasks) ? data.tasks : [];
    if (list.some(t => isActiveScheduledTask(t, id, now))) ids.add(id);
  }
  return ids;
}

async function resumeScheduledRunners() {
  for (const id of conversationsWithScheduledTasks()) {
    const conv = lookupConv(id);
    if (!conv || movingConversations.has(id) || state.conversations[id]?.pendingMove) continue;
    const r = runnerFor(conv);
    if (r.child) continue;
    try {
      await r.ensure(conv);
      r.scheduleIdleKill();
    } catch (e) {
      console.error('[schedule] 恢复计划任务失败：' + e.message);
    }
  }
}

// 首次外部写入的任务不会唤醒一个以空目录启动的 CLI。等待现有工作结束后，
// 以原会话重新打开 stdin，CLI 会从磁盘装入任务，无需发送模型消息。
const scheduleStarts = new Map();
const scheduleRetries = new Map();
function retryScheduleStart(id, delay = 2000) {
  if (scheduleRetries.has(id)) return;
  const timer = setTimeout(() => {
    scheduleRetries.delete(id);
    const conv = lookupConv(id);
    if (shuttingDown || !conv || deletingConversations.has(id) || movingConversations.has(id) ||
        state.conversations[id]?.pendingMove || folderBeingDeleted(conv.cwd) ||
        !scheduledTasksIn(conv.cwd).some(t => isActiveScheduledTask(t, id))) return;
    activateSchedule(conv).catch(() => retryScheduleStart(id, 30000));
  }, delay);
  timer.unref?.();
  scheduleRetries.set(id, timer);
}

async function activateSchedule(conv) {
  if (scheduleStarts.has(conv.id)) return scheduleStarts.get(conv.id);
  const start = (async () => {
    const r = runnerFor(conv);
    if (r.launching) await r.launching;
    if (r.child && !r.child.killed) {
      if (r.scheduleWatcher || r.wakeAt > Date.now() || [...r.sessionCronIds.values()].some(t => t.expiresAt > Date.now())) return 'active';
      if (r.busy || r.starting || r.pendingSteers.length || r.pendingPerms.size ||
          r.pendingWake.size || r.pendingCron.size || r.activeCliTasks.size) {
        retryScheduleStart(conv.id);
        return 'pending';
      }
      const previous = r.child;
      const exited = waitChildExit(previous);
      r.kill();
      await exited;
      if (previous.exitCode === null && previous.signalCode == null) throw new Error('旧调度进程尚未退出');
    }
    if (lookupConv(conv.id)?.cwd !== conv.cwd || !scheduledTasksIn(conv.cwd).some(t => registeredScheduledTask(t, conv.id))) {
      throw new Error('会话或任务已改变');
    }
    if (!r.child || r.child.killed) await r.ensure(conv);
    if (!r.busy) r.scheduleIdleKill();
    return 'active';
  })();
  scheduleStarts.set(conv.id, start);
  try { return await start; }
  finally { if (scheduleStarts.get(conv.id) === start) scheduleStarts.delete(conv.id); }
}

async function buildWorkbenchStatus(conv) {
  const errors = [];
  const file = await findSessionFile(conv.id);
  let parsed = { messages: [], lastCwd: null, gitBranch: null, version: null };
  if (file) {
    try { parsed = await transcriptCache.read(file); } catch (e) { errors.push('读取会话失败：' + e.message); }
  }
  const movedSize = state.conversations[conv.id]?.movedTranscriptSize;
  const movedSinceLastTurn = file && movedSize != null && (await fsp.stat(file).catch(() => null))?.size === movedSize;
  const statusCwd = movedSinceLastTurn ? conv.cwd : (parsed.lastCwd || conv.cwd);
  const runner = runners.get(conv.id);
  const running = !!(runner && runner.busy);

  const toolCalls = [];
  for (const m of parsed.messages || []) {
    for (const b of m.blocks || []) {
      if (!b || b.type !== 'tool_use') continue;
      toolCalls.push({
        id: b.id,
        name: b.name,
        input: b.input || {},
        result: b.result || '',
        isError: !!b.isError,
        ts: m.ts || null
      });
    }
  }

  // 计划任务：项目 .claude/scheduled_tasks.json + 会话里的 Cron/ScheduleWakeup 记录
  const durableCwds = [...new Set([statusCwd, conv.cwd].filter(Boolean))];
  let canCreate = false;
  try {
    const dir = path.dirname(regularScheduleFile(conv.cwd, true));
    fs.accessSync(fs.existsSync(dir) ? dir : conv.cwd, fs.constants.W_OK);
    canCreate = stateWritable;
  } catch { /* 只读或已移除的项目不能创建文件 */ }
  const durableFiles = durableCwds.map(cwd => path.join(cwd, '.claude', 'scheduled_tasks.json'));
  const durableById = new Map();
  for (const cwd of durableCwds) {
    const list = scheduledTasksIn(cwd);
    const idCounts = new Map();
    for (const t of list) if (t?.id) idCounts.set(t.id, (idCounts.get(t.id) || 0) + 1);
    let folderIssue = '';
    if (list.length) {
      if (path.relative(conv.cwd, cwd) !== '') folderIssue = '任务来自会话之前的目录，请在所属项目中管理';
      else try { regularScheduleFile(cwd); } catch { folderIssue = '任务文件不可直接写入，请在所属项目中管理'; }
    }
    for (const t of list) {
      if (!registeredScheduledTask(t, conv.id)) continue;
      const readOnlyReason = folderIssue || (idCounts.get(t.id) > 1 ? '项目里有多个同名任务 ID，请先核对任务文件' : '');
      durableById.set(t.id, {
        id: t.id,
        cron: String(t.cron || ''),
        prompt: String(t.prompt || ''),
        recurring: !!t.recurring,
        permanent: !!t.permanent,
        createdAt: Number(t.createdAt) || null,
        expiresAt: scheduledTaskExpiresAt(t),
        lastFiredAt: Number(t.lastFiredAt) || null,
        createdInProject: t.createdInProject || '',
        source: 'durable',
        editable: !readOnlyReason,
        readOnlyReason,
        revision: readOnlyReason ? undefined : scheduledTaskRevision(cwd, t)
      });
    }
  }
  const transcriptCron = new Map();
  for (const c of toolCalls) {
    if (c.isError) continue;
    if (c.name === 'CronCreate') {
      const id = cronToolTaskId(c.result);
      if (!id || c.input.durable || /persisted to .*scheduled_tasks\.json/i.test(c.result)) continue;
      const info = runner?.sessionCronIds.get(id);
      const manageInSession = !!(runner?.child && !runner.child.killed && info?.expiresAt > Date.now());
      const createdAt = Date.parse(c.ts) || null;
      const days = Number(String(c.result || '').match(/auto-expires after (\d+(?:\.\d+)?) days?\b/i)?.[1]);
      transcriptCron.set(id, {
        id,
        cron: String(c.input.cron || ''),
        prompt: String(c.input.prompt || ''),
        recurring: c.input.recurring !== false,
        durable: false,
        createdAt,
        expiresAt: createdAt && days > 0 && c.input.recurring !== false ? createdAt + days * 86400000 : null,
        result: truncate(c.result, 200),
        source: 'session',
        editable: false,
        manageInSession,
        readOnlyReason: manageInSession ? '临时任务在当前 CLI 进程内运行，可通过此会话修改或取消' : '会话创建记录，当前未确认任务仍在运行'
      });
    } else if (c.name === 'CronDelete') {
      const id = String(c.input.id || '').trim();
      if (id) transcriptCron.delete(id);
    }
  }
  const scheduledTasks = [...durableById.values()];
  for (const t of transcriptCron.values()) {
    if (durableById.has(t.id)) continue;
    scheduledTasks.push(t);
  }
  const wakeups = toolCalls
    .filter(c => c.name === 'ScheduleWakeup' && !c.isError)
    .slice(-8)
    .map(c => ({
      delaySeconds: Number(c.input.delaySeconds) || null,
      reason: String(c.input.reason || ''),
      prompt: String(c.input.prompt || ''),
      stop: !!c.input.stop,
      noop: !!c.input.noop,
      ts: c.ts || null
    }));

  // 代理：本机运行的会话 + 当前会话的子代理 + 团队配置
  const sessions = [];
  try {
    const dir = path.join(HOME, '.claude', 'sessions');
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const d = readJsonFile(path.join(dir, name));
      if (!d || typeof d.pid !== 'number') continue;
      sessions.push({
        pid: d.pid,
        sessionId: d.sessionId || '',
        name: d.name || '',
        cwd: d.cwd || '',
        status: d.status || '',
        kind: d.kind || '',
        updatedAt: Number(d.updatedAt) || null,
        isCurrent: d.sessionId === conv.id
      });
    }
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch { /* ignore */ }

  const subagents = [];
  if (file) {
    try {
      const dir = path.join(path.dirname(file), conv.id, 'subagents');
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.meta.json')) continue;
        const meta = readJsonFile(path.join(dir, name));
        if (!meta) continue;
        const agentId = name.replace(/^agent-/, '').replace(/\.meta\.json$/, '');
        subagents.push({
          agentId,
          agentType: meta.agentType || '',
          description: clipStr(meta.description, 200),
          toolUseId: meta.toolUseId || '',
          spawnDepth: Number(meta.spawnDepth) || 0,
          requestShape: meta.requestShape || '',
          finished: meta.finished === true
        });
      }
    } catch { /* ignore */ }
  }
  const teams = [];
  try {
    const teamsDir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'teams');
    for (const name of fs.readdirSync(teamsDir)) {
      const cfg = readJsonFile(path.join(teamsDir, name, 'config.json'));
      if (!cfg || !Array.isArray(cfg.members)) continue;
      const members = cfg.members.map(m => ({
        agentId: m.agentId || '',
        name: m.name || '',
        agentType: m.agentType || '',
        cwd: m.cwd || ''
      }));
      const relevant = cfg.leadSessionId === conv.id ||
        members.some(m => m.cwd && statusCwd && path.resolve(m.cwd).toLowerCase() === path.resolve(statusCwd).toLowerCase());
      if (!relevant) continue;
      teams.push({
        teamName: cfg.name || name,
        leadAgentId: cfg.leadAgentId || '',
        leadSessionId: cfg.leadSessionId || '',
        createdAt: Number(cfg.createdAt) || null,
        members
      });
    }
  } catch { /* ignore */ }

  // Git / Worktree
  let worktrees = { isGitRepo: false, cwd: statusCwd, entries: [], error: null };
  try { worktrees = await readGitStatus(statusCwd); }
  catch (e) { errors.push('读取 Git 状态失败：' + e.message); }

  return {
    ok: true,
    generatedAt: Date.now(),
    conv: {
      id: conv.id,
      cwd: conv.cwd,
      title: conv.title || '',
      running,
      transcriptCwd: parsed.lastCwd || conv.cwd,
      gitBranch: movedSinceLastTurn ? '' : (parsed.gitBranch || ''),
      version: parsed.version || ''
    },
    scheduled: {
      canCreate,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      tasks: scheduledTasks,
      taskCount: scheduledTasks.length,
      historyCount: scheduledTasks.filter(t => t.source === 'session' && !t.manageInSession).length,
      wakeups,
      durableFiles: durableFiles.filter(f => fs.existsSync(f)),
      errors: []
    },
    agents: {
      sessions: sessions.slice(0, 8),
      subagents: subagents.slice(0, 12),
      teams: teams.slice(0, 5)
    },
    worktrees,
    errors
  };
}

/** 当前 CLI 服务商/模型配置指纹（不含 Key 本身），用来判断切换/保存 Key 是否更换了模型集合。 */
function providerModelFingerprint(settings) {
  const env = settings?.env || {};
  return JSON.stringify([
    String(env.ANTHROPIC_BASE_URL || '').trim().replace(/\/+$/, ''),
    env.ANTHROPIC_MODEL || '',
    env.ANTHROPIC_DEFAULT_OPUS_MODEL || '',
    env.ANTHROPIC_DEFAULT_SONNET_MODEL || '',
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '',
    env.ANTHROPIC_SMALL_FAST_MODEL || '',
    env.CLAUDE_CODE_SUBAGENT_MODEL || '',
    settings?.model || ''
  ]);
}

/** 保存/同步非官方 Key 模型后让模型跟随接口：把新接口不可用的显式模型选择恢复为“跟随默认模型”。 */
function reconcileModelsAfterKeySwitch(beforeSettings, beforeModelIds) {
  const after = readClaudeSettings();
  const beforeModels = Array.isArray(beforeModelIds)
    ? beforeModelIds : localModels(beforeSettings).map(m => m.id);
  const available = new Set(localModels(after).map(m => m.id));
  const sameModels = beforeModels.length === available.size && beforeModels.every(id => available.has(id));
  if (providerModelFingerprint(beforeSettings) === providerModelFingerprint(after) && sameModels) return [];
  let changed = false;
  if (state.settings.defaultModel && state.settings.defaultModel !== 'default' && !available.has(state.settings.defaultModel)) {
    state.settings.defaultModel = '';
    changed = true;
  }
  const changedConvs = [];
  for (const [id, record] of Object.entries(state.conversations || {})) {
    if (!record || typeof record.model !== 'string' || !record.model || available.has(record.model)) continue;
    record.model = '';
    changed = true;
    changedConvs.push({ id, effort: record.effort || '' });
  }
  if (changed) saveState();
  return changedConvs;
}

function broadcastConversationModels(changedConvs) {
  for (const item of changedConvs) {
    broadcast({ t: 'conv_meta', id: item.id, model: '', effort: item.effort });
  }
}

async function handleApi(req, res, url) {
  const p = url.pathname;

  if (p === '/api/ping') {
    const info = { app: 'claude-gui', port: SERVER_PORT };
    const challenge = url.searchParams.get('challenge');
    if (IS_PHONE && /^[a-f0-9-]{36}$/.test(challenge || '')) {
      // App 先确认当前端口由自己的服务监听，然后才发送私有凭据。
      info.proof = crypto.createHmac('sha256', TOKEN).update('phone:' + req.socket.localPort + ':' + challenge).digest('base64');
    }
    return json(res, info);
  }

  const token = requestToken(req, url);
  if (token !== TOKEN) return json(res, { error: '未授权' }, 401);

  // 非官方 Key 计费设置、站点价与模型展示（手机本机服务的 Key 由 App 原生管理，元数据经下方接口同步）
  if (p === '/api/deepseek-key' && req.method === 'GET') {
    return json(res, { ok: true, ...relayPricing.deepseekKeyInfo() });
  }

  if (p === '/api/deepseek-key/billing' && req.method === 'POST') {
    let body;
    try { body = await readJson(req, 8 * 1024); } catch (e) { return json(res, { ok: false, error: e.message }, 400); }
    const cur = relayPricing.currentApiKeyState();
    if (!cur || cur.provider !== 'relay') return json(res, { ok: false, error: '当前没有使用非官方 Key。' }, 400);
    const parsed = relayPricing.parseRelayBilling(body?.billing, true);
    if (parsed.error) return json(res, { ok: false, error: parsed.error }, 400);
    const { keys } = relayPricing.deepseekKeyStore();
    const entry = keys.find(e => e.id === cur.id);
    if (!entry) return json(res, { ok: false, error: '找不到当前非官方 Key，请重新保存。' }, 404);
    const beforeSettings = readClaudeSettings();
    const beforeModelIds = localModels(beforeSettings).map(m => m.id);
    let modelChanged = false;
    if (body?.model !== undefined) {
      const cleanModel = relayPricing.cleanRelayModel(body.model);
      if (cleanModel.error) return json(res, { ok: false, error: cleanModel.error }, 400);
      if (entry.model !== cleanModel.model) {
        entry.model = cleanModel.model;
        modelChanged = true;
      }
    }
    let models = null;
    if (body?.models !== undefined) {
      const parsedModels = relayPricing.parseRelayModels(body.models, entry.model);
      if (parsedModels.error) return json(res, { ok: false, error: parsedModels.error }, 400);
      models = parsedModels.models;
    }
    entry.billing = parsed.billing;
    if (models) entry.models = models;
    else if (modelChanged) entry.models = relayPricing.normalizeRelayModels(entry.models, entry.model);
    relayPricing.writeDeepSeekKeyStore(keys);
    relayPricing.warmRelayPricing(entry);
    if (models || modelChanged) broadcastConversationModels(reconcileModelsAfterKeySwitch(beforeSettings, beforeModelIds));
    console.log('[api-key] 已更新非官方 Key 计费设置（' + relayPricing.deepseekKeyHint(entry.key) + '，' + entry.baseUrl + '）');
    return json(res, { ok: true, ...relayPricing.deepseekKeyInfo() });
  }

  if (p === '/api/deepseek-relay/pricing' && req.method === 'GET') {
    const cur = relayPricing.currentApiKeyState();
    if (!cur || cur.provider !== 'relay') return json(res, { ok: false, error: '当前没有使用非官方 Key。' }, 400);
    const { keys } = relayPricing.deepseekKeyStore();
    const entry = keys.find(e => e.id === cur.id)
      || { id: cur.id, key: cur.key, provider: 'relay', baseUrl: cur.baseUrl, model: cur.model, billing: { mode: 'auto' } };
    const pricing = await relayPricing.resolveRelayPricing(entry, { force: url.searchParams.get('refresh') === '1' });
    if (pricing.ok) return json(res, { ok: true, pricing });
    return json(res, { ok: false, mode: pricing.mode || 'auto', unsupported: !!pricing.unsupported, error: pricing.error || '未获取到站点计价。' });
  }

  if (p === '/api/deepseek-relay/pricing' && req.method === 'POST') {
    let body;
    try { body = await readJson(req, 8 * 1024); } catch (e) { return json(res, { ok: false, error: e.message }, 400); }
    const base = relayPricing.normalizeRelayBaseUrl(body?.baseUrl);
    if (base.error) return json(res, { ok: false, error: base.error }, 400);
    let key = typeof body?.key === 'string' ? body.key.trim() : '';
    if (!key && body?.useCurrentKey) {
      const cur = relayPricing.currentApiKeyState();
      if (cur && cur.provider === 'relay' && relayPricing.normalizeRelayBaseUrl(cur.baseUrl).baseUrl === base.baseUrl) key = cur.key;
    }
    const model = typeof body?.model === 'string' ? body.model.trim() : '';
    const group = typeof body?.group === 'string' ? body.group.trim() : '';
    const result = await relayPricing.probeRelayPricing(base.baseUrl, key, model, group, body?.billing);
    if (result.error && !result.ok && !result.unsupported && !result.detected) return json(res, { ok: false, error: result.error }, 400);
    return json(res, result);
  }

  if (p === '/api/scheduled-task' && ['POST', 'PATCH', 'DELETE'].includes(req.method)) {
    const conv = lookupConv(String(url.searchParams.get('conv') || ''));
    if (!conv) return json(res, { error: '会话不存在' }, 404);
    let body;
    try { body = await readJson(req, 1280 * 1024); } catch (e) { return json(res, { error: e.message }, 400); }
    try {
      if (lookupConv(conv.id)?.cwd !== conv.cwd) throw scheduleIssue('会话目录已改变，请重新打开详情');
      const id = changeScheduledTask(conv, req.method, body);
      if (req.method === 'POST') {
        try {
          const activation = await activateSchedule(conv);
          return json(res, { ok: true, id, activation, ...(activation === 'pending' && { message: '任务已保存，当前会话空闲后启用调度' }) });
        } catch (e) {
          retryScheduleStart(conv.id, 30000);
          return json(res, { ok: false, saved: true, id, error: '任务已保存，暂未启动调度：' + e.message + '。可重试启动。' }, 503);
        }
      }
      return json(res, { ok: true });
    } catch (e) {
      if (e.code === 'ENOENT') return json(res, { error: '项目中已没有此任务，请重新打开详情' }, 404);
      return json(res, { error: e.status ? e.message : '无法写入计划任务文件：' + e.message }, e.status || 500);
    }
  }

  if (p === '/api/workbench-status' && req.method === 'GET') {
    const id = String(url.searchParams.get('conv') || '');
    const conv = lookupConv(id);
    if (!conv) return json(res, { error: '会话不存在' }, 404);
    if (url.searchParams.get('timingOnly') === '1')
      return json(res, { recent: runners.get(id)?.recentTimings || [] });
    const details = url.searchParams.get('scheduleDetails') === '1';
    try {
      let cached = workbenchStatusCache.get(id);
      if (!cached || Date.now() - cached.at >= WORKBENCH_STATUS_TTL) {
        let data, revision;
        do {
          revision = workbenchStatusRevision;
          data = await buildWorkbenchStatus(conv);
        } while (revision !== workbenchStatusRevision);
        const schedule = data.scheduled;
        const overview = { ...data, scheduled: { ...schedule,
          tasks: schedule.tasks.slice(0, 30).map(t => ({ ...t, prompt: truncate(t.prompt, 240) })),
          wakeups: schedule.wakeups.map(w => ({ ...w, reason: truncate(w.reason, 100), prompt: truncate(w.prompt, 160) }))
        } };
        cached = { at: Date.now(), data, overview };
        workbenchStatusCache.set(id, cached);
        if (workbenchStatusCache.size > 30) workbenchStatusCache.delete(workbenchStatusCache.keys().next().value);
      }
      return json(res, details ? cached.data : cached.overview);
    } catch (e) {
      return json(res, { error: '读取工作台状态失败：' + e.message }, 500);
    }
  }

  if (p === '/api/document-recommendation' && req.method === 'POST') {
    if (state.settings.smartDocuments === false || !deepseekGatewayBase()) {
      return json(res, { recommended: false, reason: '智能推荐未启用或云解析不可用' });
    }
    let body;
    try { body = await readJson(req, 16384); }
    catch { return json(res, { error: '无法读取文档引用' }, 400); }
    if (typeof body?.path !== 'string' || !refDigest.canParseCloudFile(body) || !path.isAbsolute(body.path)) {
      return json(res, { recommended: false, reason: '无法判断此文件，默认不勾选' });
    }
    const { recommendDocument } = require('./public/document-recommendation.js');
    return json(res, await recommendDocument(body.path));
  }

  if (p === '/api/upload' && req.method === 'POST') {
    const id = url.searchParams.get('id') || '';
    const conv = lookupConv(id);
    if (!conv) return json(res, { error: '会话不存在' }, 404);
    let cwdStat;
    try { cwdStat = await fsp.stat(conv.cwd); } catch { return json(res, { error: '对话文件夹不存在' }, 400); }
    if (!cwdStat.isDirectory()) return json(res, { error: '对话文件夹不存在' }, 400);

    const len = Number(req.headers['content-length'] || 0);
    if (len > MAX_UPLOAD_BYTES) return json(res, { error: '文件超过 100MB' }, 413);

    let rawName = String(req.headers['x-file-name'] || '');
    try { rawName = decodeURIComponent(rawName); } catch { /* 保持原样 */ }
    const safeName = (path.basename(rawName).replace(/[\\/:*?"<>|\r\n]/g, '_').trim() || 'upload').slice(0, 120);

    const dir = path.join(conv.cwd, '.workbench-uploads');
    try {
      await fsp.mkdir(dir, { recursive: true });
    } catch (e) {
      return json(res, { error: '无法创建上传目录：' + e.message }, 500);
    }

    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const ext = path.extname(safeName);
    const stem = safeName.slice(0, safeName.length - ext.length) || 'upload';
    const part = path.join(dir, '.' + crypto.randomUUID() + '.part');
    let ownsPart = false;
    let size = 0;
    let saving = false;
    try {
      const fd = await fsp.open(part, 'wx');
      ownsPart = true;
      try {
        // Keep the HTTP socket available for the 413 response on chunked uploads.
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > MAX_UPLOAD_BYTES) throw Object.assign(new Error('文件超过 100MB'), { status: 413 });
          await fd.writeFile(chunk);
        }
      } finally { await fd.close(); }

      saving = true;
      for (let i = 1; ; i++) {
        const storedName = stamp + '-' + stem + (i === 1 ? '' : '-' + i) + ext;
        const target = path.join(dir, storedName);
        try {
          try { await fsp.link(part, target); }
          catch (err) {
            // Android shared storage and FAT volumes may not support hard links.
            if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EINVAL'].includes(err.code)) throw err;
            await fsp.copyFile(part, target, fs.constants.COPYFILE_EXCL);
          }
        } catch (err) {
          if (err.code === 'EEXIST') continue;
          throw err;
        }
        return json(res, { ok: true, path: target, name: safeName, storedName, size });
      }
    } catch (err) {
      req.resume();
      if (err.status === 413) return json(res, { error: err.message }, 413);
      return json(res, { error: (saving ? '保存失败：' : '上传失败：') + err.message }, 500);
    } finally {
      if (ownsPart) await fsp.rm(part, { force: true }).catch(err => console.error('[upload] 临时文件清理失败：', err.message));
    }
  }

  if (p === '/api/download' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    const rawPath = url.searchParams.get('path') || '';
    const conv = lookupConv(id);
    if (!conv) return json(res, { error: '会话不存在' }, 404);

    let targetReal;
    let stat;
    try {
      const cwdReal = fs.realpathSync(conv.cwd);
      const target = path.resolve(conv.cwd, rawPath);
      targetReal = fs.realpathSync(target);
      const rel = path.relative(cwdReal, targetReal);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return json(res, { error: '只能下载当前对话目录内的文件' }, 403);
      }
      stat = fs.statSync(targetReal);
      if (!stat.isFile()) return json(res, { error: '不是文件' }, 400);
    } catch {
      return json(res, { error: '文件不存在' }, 404);
    }

    const name = path.basename(targetReal);
    const ext = path.extname(targetReal).toLowerCase();
    const type = MIME[ext] || DOWNLOAD_MIME[ext] || 'application/octet-stream';
    const fallback = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    res.writeHead(200, {
      'content-type': type,
      'content-length': stat.size,
      'content-disposition':
        `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    });
    const stream = fs.createReadStream(targetReal);
    stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    stream.pipe(res);
    return;
  }

  if (p === '/api/tool-image' && req.method === 'GET') {
    const name = String(url.searchParams.get('name') || '');
    if (!/^[a-f0-9]{20}\.(png|jpg|webp|gif)$/.test(name)) {
      return json(res, { error: '图片无效' }, 400);
    }
    let data;
    try { data = await fsp.readFile(path.join(TOOL_IMAGE_DIR, name)); }
    catch { return json(res, { error: '图片不存在' }, 404); }
    res.writeHead(200, {
      'content-type': sniffImageType(data) || 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff'
    });
    res.end(data);
    return;
  }

  if (p === '/api/local-image' && req.method === 'GET') {
    const convId = String(url.searchParams.get('conv') || '');
    const conv = convId ? lookupConv(convId) : null;
    const file = resolveLocalImagePath(url.searchParams.get('path'), conv);
    if (!file) return json(res, { error: '图片路径无效' }, 400);
    if (!LOCAL_IMAGE_TYPES.has(path.extname(file).toLowerCase())) {
      return json(res, { error: '不是支持的图片格式' }, 415);
    }
    let stat;
    try { stat = await fsp.stat(file); }
    catch { return json(res, { error: '图片不存在' }, 404); }
    if (!stat.isFile()) return json(res, { error: '不是文件' }, 400);
    if (stat.size > MAX_LOCAL_IMAGE_BYTES) return json(res, { error: '图片超过 20MB' }, 413);
    const etag = `W/"${Math.round(stat.mtimeMs).toString(36)}-${stat.size.toString(36)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'private, no-cache' });
      res.end();
      return;
    }
    let data;
    try { data = await fsp.readFile(file); }
    catch { return json(res, { error: '读取图片失败' }, 500); }
    const type = sniffImageType(data);
    if (!type) return json(res, { error: '不是有效图片' }, 415);
    const imageHeaders = {
      'content-type': type,
      'content-length': data.length,
      etag,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff'
    };
    if (type === 'image/svg+xml') imageHeaders['content-security-policy'] = SVG_IMAGE_CSP;
    res.writeHead(200, imageHeaders);
    res.end(data);
    return;
  }

  if (p === '/api/html-preview' && req.method === 'POST') {
    let body;
    try { body = await readJson(req, 16384); }
    catch { return json(res, { error: '参数无效' }, 400); }
    const conv = lookupConv(String(body?.conv || ''));
    if (!conv) return json(res, { error: '会话不存在' }, 404);
    try {
      return json(res, createPreviewSession(await resolvePreviewHtml(conv, body?.path)));
    } catch (e) {
      return json(res, { error: e.message || '无法预览网页' }, e.status || 400);
    }
  }

  if (p === '/api/balance' && req.method === 'GET') {
    const petBase = await findPetSidecar();
    if (!petBase) return json(res, { ok: false, error: '桌宠服务未启动' }, 503);
    try {
      // 页面首屏用缓存（不触发 DeepSeek 请求），只有点余额刷新时才 forced
      const refresh = url.searchParams.get('refresh') === '1' ? '1' : '0';
      const r = await fetch(petBase + '/api/balance?refresh=' + refresh + '&bubble=0', {
        signal: AbortSignal.timeout(15000)
      });
      const data = await r.json().catch(() => ({}));
      return json(res, data, r.ok ? 200 : 502);
    } catch (e) {
      return json(res, { ok: false, error: e.message || '查询余额失败' }, 502);
    }
  }

  if (p === '/api/remote' && req.method === 'GET') {
    return json(res, {
      enabled: remoteEnabled,
      port: SERVER_PORT,
      loopback: isLoopback(req),
      urls: remoteUrls()
    });
  }

  if (p === '/api/remote' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) { return json(res, { error: e.message }, 400); }
    const enabled = !!body.enabled;
    const changed = enabled !== remoteEnabled;
    if (changed) {
      remoteEnabled = enabled;
      writeRemoteEnabled(enabled);
    }
    // 先回包，再重绑端口：closeAllConnections() 会把当前这条请求也断掉。
    const result = { ok: true, enabled: remoteEnabled, changed, urls: remoteUrls() };
    json(res, result);
    if (changed) {
      setTimeout(() => {
        applyRemoteBind(remoteEnabled).catch(err => {
          console.error('[remote] 切换监听地址失败：' + err.message);
          remoteEnabled = !remoteEnabled;
          writeRemoteEnabled(remoteEnabled);
        });
      }, 150);
    }
    return;
  }

  if (p === '/api/browser/open' && req.method === 'POST') {
    try {
      const result = await openChromeBrowser();
      // Chrome 缺失是可恢复状态：客户端会弹原生目录选择框，让用户指定安装目录。
      return json(res, result);
    } catch (e) {
      return json(res, { ok: false, error: e.message }, 500);
    }
  }

  if (p === '/api/browser/chrome-path' && req.method === 'GET') {
    return json(res, {
      ok: true,
      config: readChromeConfig(),
      detected: findChromePath()
    });
  }

  if (p === '/api/browser/chrome-path' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) { return json(res, { error: e.message }, 400); }
    const picked = String(body.path || body.dir || '').trim();
    const chromeExe = resolveChromePath(picked);
    if (!chromeExe) {
      return json(res, { ok: false, error: '所选目录里没有找到 chrome.exe' }, 400);
    }
    try {
      writeChromeConfig({ path: chromeExe, updatedAt: new Date().toISOString() });
    } catch (e) {
      return json(res, { ok: false, error: '保存 Chrome 路径失败：' + e.message }, 500);
    }
    return json(res, { ok: true, path: chromeExe });
  }

  if (p === '/api/update/check' && req.method === 'GET') {
    try {
      return json(res, await getUpdateStatus(url.searchParams.get('refresh') === '1'));
    } catch (e) {
      return json(res, { configured: true, available: false, error: e.message });
    }
  }

  if (p === '/api/bootstrap' && req.method === 'GET') {
    const boot = await buildBootstrap();
    return json(res, { ...boot, subagentDetails: false, desktopFolderOrder: state.desktopFolderOrder });
  }

  if (p === '/api/extensions' && req.method === 'GET') {
    try {
      return json(res, await listExtensions(url.searchParams.get('cwd') || ''));
    } catch (e) {
      return json(res, { error: '读取技能/MCP 失败：' + e.message }, 500);
    }
  }

  if (p === '/api/extensions/skill/remove' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) { return json(res, { error: e.message }, 400); }
    try {
      const r = await removeSkillDir(String(body.path || ''), String(body.cwd || ''));
      return json(res, { ok: true, ...r });
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  if (p === '/api/extensions/mcp/remove' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) { return json(res, { error: e.message }, 400); }
    try {
      const r = await removeMcpServer(String(body.name || ''), String(body.scope || ''), String(body.cwd || ''));
      return json(res, { ok: true, ...r });
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  if (p === '/api/plugins' && req.method === 'GET') {
    try {
      return json(res, await listPlugins(url.searchParams.get('refresh') === '1'));
    } catch (e) {
      return json(res, { error: '读取插件失败：' + e.message }, 500);
    }
  }

  if (p === '/api/plugins/action' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) { return json(res, { error: e.message }, 400); }
    try {
      const r = await pluginAction(String(body.action || ''), String(body.id || ''), String(body.scope || ''));
      return json(res, { ok: true, ...r });
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  if (p === '/api/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.write('retry: 3000\n\n');
    sseClients.set(res, {
      compact: url.searchParams.get('compact') === '1',
      lazyEdits: url.searchParams.get('lazyEdits') === '1',
      thinking: new Map()
    });
    res.write('data: ' + JSON.stringify({ t: 'state_save_status', status: stateSaveStatus }) + '\n\n');
    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* ignore */ }
    }, 15000);
    req.on('close', () => {
      clearInterval(ping);
      sseClients.delete(res);
    });
    return;
  }

  if (p === '/api/quote-positions' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      if (req.method === 'GET') {
        const position = quotePositions.get(Object.fromEntries(url.searchParams));
        return position ? json(res, position) : json(res, { error: '引用位置不存在' }, 404);
      }
      let body;
      try { body = await readJson(req, 192 * 1024); }
      catch (err) { return json(res, { error: err.message }, err.message === '请求体过大' ? 413 : 400); }
      return json(res, quotePositions.save(body?.records));
    } catch (err) {
      return json(res, { error: err.status ? err.message : '读写引用位置失败' }, err.status || 500);
    }
  }

  if (p === '/api/edit-diff' && req.method === 'POST') {
    let body;
    try { body = await readJson(req, 40 * 1024); }
    catch (err) { return json(res, { error: err.message }, 400); }
    if (typeof body?.id !== 'string' || !validToolIds(body.toolIds)) {
      return json(res, { error: '无效的改动请求' }, 400);
    }
    const conv = lookupConv(body.id);
    if (!conv) return json(res, { error: '会话不存在' }, 404);
    let diff;
    try {
      diff = await readEditDiff(body.toolIds, runners.get(body.id)?.live?.blocks, async () => {
        const file = await findSessionFile(body.id, conv.cwd);
        return file ? (await transcriptCache.read(file)).messages : [];
      });
    } catch (err) {
      console.error('[edit-diff]', err.message);
      return json(res, { error: '无法读取改动，请稍后重试。' }, 503);
    }
    return diff ? json(res, diff) : json(res, { error: '找不到这次改动' }, 404);
  }

  if (p === '/api/conversation' && req.method === 'GET') return conversationSnapshot();

  async function conversationSnapshot(retry = true) {
    const id = url.searchParams.get('id');
    const initial = runners.get(id);
    const turnId = initial?.turnId;
    const running = !!initial?.busy;
    const conv = lookupConv(id);
    if (!conv) return json(res, { error: '会话不存在' }, 404);
    const handoff = url.searchParams.get('handoff') === '1';
    const contextOnly = handoff && url.searchParams.get('contextOnly') === '1';
    const light = url.searchParams.get('light') === '1';
    const compact = url.searchParams.get('compact') === '1';
    const lazyEdits = url.searchParams.get('lazyEdits') === '1';
    const limitParam = url.searchParams.get('limit');
    const stateOnly = url.searchParams.get('stateOnly') === '1';
    const polling = stateOnly || (!handoff && limitParam === '1' && (light || compact) && !url.searchParams.has('before'));
    const file = await findSessionFile(id, conv.cwd, polling);
    if (!file && !runners.get(id)?.busy && hadTranscript(id, state.conversations[id])) {
      return json(res, { error: MISSING_HISTORY }, 404);
    }
    let messages = [];
    let contextTokens = -1;
    let compacted = false;
    if (file) {
      try {
        const r = await transcriptCache.read(file);
        if (!contextOnly) messages = handoff ? handoffMessages(r.messages) : r.messages;
        contextTokens = r.contextTokens;
        compacted = r.compacted;
      } catch (e) {
        console.error('[read]', e.message);
        return json(res, { error: '无法读取对话历史，请稍后重试。' }, 503);
      }
    }

    // 手机端分页：默认不传 limit 保持电脑端行为（返回全部）。
    // 手机传 limit + light + compact，只返回最后一页并只带摘要。
    // 先按原始条数切片，再只压缩当前页；否则 limit=1 的轮询也会为整份历史建对象。
    const total = messages.length;
    if (stateOnly) return json(res, { id, cwd: conv.cwd, running: !!runners.get(id)?.busy, total });
    // 弱网补帧仍需准确的历史条数和上下文用量，无需整理最后一条历史消息或子代理。
    if (polling && compact && url.searchParams.get('liveOnly') === '1') {
      // 只在客户端持有同一轮的完整快照时省去重复数据。结束、换轮和旧客户端仍返回原响应。
      const current = runners.get(id);
      if (compactPollUnchanged(current, url.searchParams, lazyEdits)) {
        return json(res, { id, cwd: conv.cwd, total, contextTokens, running: true,
          streamSeq: current.seq, unchanged: true, live: null });
      }
      return json(res, { id, cwd: conv.cwd, total, contextTokens, ...conversationLiveState(id, compact, lazyEdits) });
    }
    let start = 0;
    let end = total;
    let hasMore = false;
    if (!handoff && limitParam != null) {
      const limit = Math.max(1, Math.min(100, Number(limitParam) || 30));
      const beforeRaw = url.searchParams.get('before');
      if (beforeRaw != null && beforeRaw !== '') {
        end = Math.max(0, Math.min(total, Number(beforeRaw) || 0));
      }
      start = Math.max(0, end - limit);
      hasMore = start > 0;
      messages = messages.slice(start, end);
    }
    if (!handoff && messages.length) messages = withTurnMeta(messages, id);
    if (compact) messages = compactMessages(messages, lazyEdits);
    else if (light) messages = lightenMessages(messages);

    const s = state.conversations[id];
    // 引用只需摘要与上下文用量，不复制正在运行的原图、思考和工具结果。旧请求仍返回完整快照。
    if (contextOnly) return json(res, { contextTokens });
    const handoffOnly = handoff && url.searchParams.get('handoffOnly') === '1';
    const liveState = handoffOnly ? null : conversationLiveState(id, compact, lazyEdits);
    // 用户可能清空了标题；仅在没有 state 记录时才回退到索引。
    const title = (s || convIndex.get(id))?.title || null;
    if (handoffOnly) return json(res, { id, cwd: conv.cwd, title, messages, contextTokens });
    // 读取历史期间若恰好收尾，旧尾页不能带着新序号返回，否则前端会跳过最后的事件。
    // 只在跨轮或状态切换时补读一次，正常的逐字增量仍由实时快照和 SSE 接续。
    if (retry && !handoff && (running !== liveState.running || turnId !== runners.get(id)?.turnId)) {
      return conversationSnapshot(false);
    }
    return json(res, {
      id,
      cwd: conv.cwd,
      ...conversationPin(s),
      title,
      model: conv.model,
      effort: conv.effort,
      permissionMode: conv.permissionMode,
      messages,
      start,
      end,
      total,
      hasMore,
      contextTokens,
      compacted,
      ...liveState,
      file
    });
  }

  if (p === '/api/conversation' && req.method === 'POST') {
    const body = await readJson(req);
    const cwd = String(body.cwd || '').trim();
    if (!cwd) return json(res, { error: '请先选择文件夹' }, 400);
    let stat;
    try { stat = await fsp.stat(cwd); } catch { return json(res, { error: '文件夹不存在' }, 400); }
    if (!stat.isDirectory()) return json(res, { error: '不是文件夹' }, 400);

    const id = crypto.randomUUID();
    const conv = {
      cwd: path.resolve(cwd),
      title: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      model: state.settings.defaultModel === 'default' ? '' : (state.settings.defaultModel || ''),
      effort: state.settings.defaultEffort || '',
      permissionMode: state.settings.defaultPermissionMode
    };
    state.conversations[id] = conv;
    await addFolderIfNeeded(cwd);
    state.lastConversation = id;
    convIndex.set(id, { id, cwd: conv.cwd, title: '新对话' });
    saveState();
    broadcast({ t: 'conv_created', id, cwd: conv.cwd });
    return json(res, { id, cwd: conv.cwd, title: null, model: conv.model, effort: conv.effort, permissionMode: conv.permissionMode, messages: [], running: false });
  }

  if (p === '/api/conversation' && req.method === 'PATCH') {
    const id = url.searchParams.get('id');
    const body = await readJson(req);
    const s = ensureConvState(id);
    if (!s) return json(res, { error: '会话不存在' }, 404);
    if (typeof body.cwd === 'string' && body.cwd.trim()) {
      try { await moveConversation(id, body.cwd.trim()); }
      catch (e) { return json(res, { error: e.message }, e.status || 400); }
    }
    const hasPin = typeof body.pinned === 'boolean';
    const pinOnly = hasPin && Object.keys(body).length === 1;
    if (hasPin) {
      try { await setConversationPin(id, s, body.pinned); }
      catch (e) { return json(res, { error: '更改置顶失败：' + e.message }, e.status || 500); }
    }
    if (typeof body.title === 'string') {
      s.title = body.title.trim() || null;
      const cached = convIndex.get(id);
      if (cached) cached.title = s.title;
    }
    if (typeof body.model === 'string') s.model = body.model;
    if (typeof body.effort === 'string' && (body.effort === '' || EFFORT_LEVELS.includes(body.effort))) {
      s.effort = body.effort;
    }
    if (typeof body.permissionMode === 'string' && PERMISSION_MODES.includes(body.permissionMode)) {
      s.permissionMode = body.permissionMode;
    }
    // Pinning is list organization; keep the original activity time for unpinning.
    if (!pinOnly) s.updatedAt = new Date().toISOString();
    saveState();
    broadcast({
      t: 'conv_meta', id, ...(hasPin ? conversationPin(s) : {}),
      ...(!pinOnly ? {
        title: s.title, permissionMode: s.permissionMode, model: s.model, effort: s.effort || ''
      } : {})
    });
    // 用户清空了标题 → 恢复自动生成
    if (typeof body.title === 'string' && !s.title) {
      titleAttempts.delete(id);
      titleSkipped.delete(id);
      scheduleAutoTitle(id, null);
    }
    return json(res, { ok: true, conversation: { ...s, ...conversationPin(s) } });
  }

  if (p === '/api/conversation' && req.method === 'DELETE') {
    const id = url.searchParams.get('id');
    if (movingConversations.has(id) || state.conversations[id]?.pendingMove || deletingConversations.has(id)) {
      return json(res, { error: '会话正在变更，请稍后重试' }, 409);
    }
    deletingConversations.add(id);
    try {
      const r = runners.get(id);
      if (r) { r.kill({ removing: true }); runners.delete(id); }
      await pinJobs.get(id)?.catch(() => {});
      const file = await findSessionFile(id);
      if (file) { try { await fsp.unlink(file); } catch (e) { return json(res, { error: '删除失败：' + e.message }, 500); } }
      await discardDeletedPin(id, file);
      delete state.conversations[id];
      convIndex.delete(id);
      bootstrapRevision++;
      if (state.lastConversation === id) state.lastConversation = null;
      sessionFileCache.delete(id);
      pollSessionSearches.delete(id);
      quotePositions.remove(id);
      dropTurnMeta(id);
      saveState();
      broadcast({ t: 'conv_removed', id });
      return json(res, { ok: true });
    } finally { deletingConversations.delete(id); }
  }

  if (p === '/api/chat' && req.method === 'POST') {
    let body;
    try {
      body = await readJson(req, MAX_CHAT_BODY);
    } catch (e) {
      return json(res, { error: e.message }, e.message === '请求体过大' ? 413 : 400);
    }

    const id = String(body.id || '');
    const text = stripCloudMarker(String(body.text || ''));
    let images;
    try { images = validateImages(body.images); }
    catch (e) { return json(res, { error: e.message }, 400); }

    if (!text.trim() && !images.length) return json(res, { error: '消息为空' }, 400);

    if (movingConversations.has(id) || deletingConversations.has(id) || state.conversations[id]?.pendingMove) return json(res, { error: '会话移动尚未完成，请稍后重试' }, 409);
    const conv = lookupConv(id);
    if (!conv) return json(res, { error: '会话不存在' }, 404);
    if (!fs.existsSync(conv.cwd)) return json(res, { error: '文件夹不存在：' + conv.cwd }, 400);

    const r = runnerFor(conv);
    if (r.busy || r.starting) return json(res, { error: '上一条消息还在处理中' }, 409);
    r.starting = true;

    try {
      await r.start(conv, text, images, Number(req.headers['x-client-prep-ms']),
        body.cloudFiles ? { body, res } : null);
    } catch (e) {
      const message = friendlyApiError(e.message);
      broadcast({ convId: id, t: 'error', message });
      return json(res, { error: message }, e.code === 'HISTORY_NOT_FOUND' ? 404 : 500);
    } finally { r.starting = false; }
    return json(res, { ok: true });
  }

  if (p === '/api/steer' && req.method === 'POST') {
    let body;
    try {
      body = await readJson(req, MAX_CHAT_BODY);
    } catch (e) {
      return json(res, { error: e.message }, e.message === '请求体过大' ? 413 : 400);
    }

    const id = String(body.id || '');
    const text = stripCloudMarker(String(body.text || ''));
    let images;
    try { images = validateImages(body.images); }
    catch (e) { return json(res, { error: e.message }, 400); }

    if (!text.trim() && !images.length) return json(res, { error: '消息为空' }, 400);

    const conv = lookupConv(id);
    if (!conv) return json(res, { error: '会话不存在' }, 404);
    if (!fs.existsSync(conv.cwd)) return json(res, { error: '文件夹不存在：' + conv.cwd }, 400);

    const r = runnerFor(conv);
    if (!r || !r.busy) {
      return json(res, { error: '本轮刚刚结束，请重新发送', notRunning: true }, 409);
    }

    let cloudSuffix = '';
    if (body.cloudFiles) {
      const turn = r.turnId;
      try { cloudSuffix = await r.prepareTurnFiles(body, res); }
      catch (e) { return json(res, { error: e.message }, 400); }
      if (r.turnId !== turn) return json(res, { error: '当前任务已切换，请核对附件后重新发送。' }, 409);
    }
    try {
      r.steer(text, images, cloudSuffix);
    } catch (e) {
      return json(res, { error: e.message, notRunning: !r.busy }, 409);
    }
    return json(res, { ok: true });
  }

  if (p === '/api/phone/current' && req.method === 'GET') {
    if (!IS_PHONE) return json(res, { error: '仅手机端可用' }, 404);
    return json(res, phoneTaskSnapshot());
  }

  if (p === '/api/stop' && req.method === 'POST') {
    const body = await readJson(req);
    const id = String(body.id || '');
    if (id) {
      const r = runners.get(id);
      if (r) r.stop();
    } else {
      // 悬浮窗「停止」：没有指定会话时停掉当前所有运行中的会话。
      for (const r of runners.values()) r.stop();
    }
    return json(res, { ok: true });
  }

  if (p === '/api/permission' && req.method === 'POST') {
    const body = await readJson(req);
    const r = runners.get(String(body.id || ''));
    if (!r) return json(res, { error: '会话未运行' }, 400);
    const message = typeof body.message === 'string' ? body.message.slice(0, 500) : '';
    const ok = r.respondPermission(String(body.requestId || ''), !!body.allow, message);
    return json(res, { ok });
  }

  if (p === '/api/ask/extend' && req.method === 'POST') {
    const body = await readJson(req);
    const r = runners.get(String(body.id || ''));
    if (!r) return json(res, { error: '会话未运行' }, 400);
    const info = r.extendAsk(String(body.requestId || ''));
    if (!info) return json(res, { error: '问题已经结束' }, 409);
    return json(res, { ok: true, ...info });
  }

  if (p === '/api/ask' && req.method === 'POST') {
    const body = await readJson(req);
    const id = String(body.id || '');
    const r = runners.get(id);
    if (!r) return json(res, { error: '会话未运行' }, 400);
    const requestId = String(body.requestId || '');
    if (!r.askMeta.has(requestId)) return json(res, { error: '问题已经结束' }, 409);
    const ok = r.respondAsk(requestId, body.answers, { cancel: body.cancel === true });
    if (!ok) return json(res, { error: '未能提交，请检查每道题的答案和当前会话状态。' }, 400);
    return json(res, { ok: true });
  }

  if (p === '/api/fs' && req.method === 'GET') {
    try {
      const dir = url.searchParams.get('path') || '';
      return json(res, await browseDir(dir, url.searchParams.get('files') === '1', url.searchParams.get('namesOnly') === '1'));
    } catch (e) {
      return json(res, { error: e.message }, 400);
    }
  }

  if (p === '/api/fs/mkdir' && req.method === 'POST') {
    const body = await readJson(req);
    const parent = String(body.path || '');
    const name = String(body.name || '').trim();
    if (!parent || !name) return json(res, { error: '参数不完整' }, 400);
    if (/[\\/:*?"<>|]/.test(name)) return json(res, { error: '文件夹名不能包含 \\ / : * ? " < > |' }, 400);
    const target = path.join(parent, name);
    try {
      await fsp.mkdir(target, { recursive: false });
      const key = normKey(target);
      if (!Array.isArray(state.createdFolders)) state.createdFolders = [];
      if (!state.createdFolders.some(p => normKey(p) === key)) {
        state.createdFolders.push(target);
        saveState();
      }
      return json(res, { ok: true, path: target });
    } catch (e) {
      return json(res, { error: e.code === 'EEXIST' ? '文件夹已存在' : e.message }, 400);
    }
  }

  if (p === '/api/fs/delete' && req.method === 'POST') {
    if (!IS_PHONE) return json(res, { error: '当前模式不允许删除文件夹' }, 403);
    const body = await readJson(req);
    const target = path.resolve(String(body.path || ''));
    const roots = ['/workspace', '/sdcard'].map(r => path.resolve(r));
    const root = roots.find(r => target === r || target.startsWith(r + path.sep));
    if (!root) return json(res, { error: '只能删除手机工作区或存储里的文件夹' }, 400);
    if (target === root) return json(res, { error: '不能删除根目录' }, 400);
    const rel = path.relative(root, target);
    if (rel.split(path.sep).includes('Android')) {
      return json(res, { error: '不能删除 Android 系统目录' }, 400);
    }
    let st;
    try { st = await fsp.lstat(target); } catch { return json(res, { error: '文件夹不存在' }, 400); }
    if (!st.isDirectory() && !st.isSymbolicLink()) return json(res, { error: '不是文件夹' }, 400);
    const created = (state.createdFolders || []).some(p => normKey(p) === normKey(target));
    if (!created) {
      return json(res, { error: '只能删除通过 APP 新建的文件夹' }, 403);
    }
    const key = normKey(target);
    const prefix = key.endsWith(path.sep) ? key : key + path.sep;
    const touchesFolder = cwd => {
      const rel = path.relative(target, cwd);
      return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
    };
    if ([...movingConversations.values()].some(m => touchesFolder(m.source) || touchesFolder(m.target)) ||
        Object.values(state.conversations).some(c => c?.pendingMove && touchesFolder(c.cwd))) {
      return json(res, { error: '有会话正在移动，请稍后重试' }, 409);
    }
    if (folderBeingDeleted(target)) return json(res, { error: '文件夹正在删除' }, 409);
    deletingFolders.add(target);
    try {
      for (const [id, r] of runners) {
        const c = state.conversations[id];
        if (!hasConversationCwd(c)) continue;
        const ck = normKey(c.cwd);
        if (ck !== key && !ck.startsWith(prefix)) continue;
        try { r.kill({ removing: true }); } catch { /* ignore */ }
        runners.delete(id);
      }
      try {
        await fsp.rm(target, { recursive: st.isDirectory(), force: false });
        const removedConversations = await deleteConversationsUnder(target);
        state.folders = (state.folders || []).filter(f => {
          if (!f || !f.path) return true;
          const fk = normKey(f.path);
          return fk !== key && !fk.startsWith(prefix);
        });
        state.createdFolders = (state.createdFolders || []).filter(p => {
          const pk = normKey(p);
          return pk !== key && !pk.startsWith(prefix);
        });
        saveState();
        return json(res, { ok: true, path: target, removedConversations });
      } catch (e) {
        return json(res, { error: '删除失败：' + e.message }, 500);
      }
    } finally { deletingFolders.delete(target); }
  }

  if (p === '/api/folder/order' && req.method === 'PATCH') {
    const { from, target, after } = await readJson(req);
    if (typeof from !== 'string' || !from || typeof target !== 'string' || !target || typeof after !== 'boolean') {
      return json(res, { error: '文件夹排序参数无效' }, 400);
    }
    if (indexedFolderRevision !== bootstrapRevision) await buildBootstrap();
    const known = new Map(indexedFolderPaths.map(p => [normKey(p), p]));
    const source = known.get(normKey(from)), anchor = known.get(normKey(target));
    if (!source || !anchor || source === anchor) return json(res, { error: '文件夹列表已变更，请刷新后重试' }, 409);
    // 在当前顺序上移动一项。来自其他窗口的操作不会覆盖整个列表，新发现的目录保留原本的位置。
    const previous = state.desktopFolderOrder;
    const ranked = new Set((previous?.paths || []).map(p => known.get(normKey(p))).filter(Boolean));
    const saved = [...ranked];
    let index = 0;
    const paths = indexedFolderPaths.map(p => ranked.has(p) ? saved[index++] : p);
    paths.splice(paths.indexOf(source), 1);
    paths.splice(paths.indexOf(anchor) + Number(after), 0, source);
    const order = { revision: (previous?.revision || 0) + 1, paths };
    state.desktopFolderOrder = order;
    try { persistConversationState(); }
    catch (e) {
      state.desktopFolderOrder = previous;
      return json(res, { error: '文件夹顺序未保存：' + e.message }, 500);
    }
    broadcast({ t: 'folder_order', order });
    return json(res, { order });
  }

  if (p === '/api/folder' && req.method === 'POST') {
    const body = await readJson(req);
    const folder = String(body.path || '');
    try {
      const st = await fsp.stat(folder);
      if (!st.isDirectory()) throw new Error('不是文件夹');
    } catch {
      return json(res, { error: '文件夹不存在' }, 400);
    }
    await addFolderIfNeeded(folder);
    return json(res, { ok: true });
  }

  if (p === '/api/folder' && req.method === 'DELETE') {
    const folder = url.searchParams.get('path');
    state.folders = state.folders.filter(f => normKey(f.path) !== normKey(folder));
    saveState();
    return json(res, { ok: true });
  }

  if (p === '/api/reveal' && req.method === 'POST') {
    const body = await readJson(req);
    const target = String(body.path || '');
    if (!target) return json(res, { error: '请选择要打开的文件或文件夹' }, 400);
    try {
      await fsp.access(target);
      const command = IS_WIN ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = spawn(command, [target], { detached: true, stdio: 'ignore' });
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      child.unref();
      return json(res, { ok: true });
    } catch (err) {
      const missing = err.syscall === 'access' && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
      return json(res, { error: missing ? '原路径已不存在，文件或文件夹可能已移动或改名' : '打开失败：' + err.message }, missing ? 404 : 500);
    }
  }

  if (p === '/api/settings' && req.method === 'POST') {
    const body = await readJson(req);
    if (typeof body.smartDocuments === 'boolean') state.settings.smartDocuments = body.smartDocuments;
    if (typeof body.defaultPermissionMode === 'string' && PERMISSION_MODES.includes(body.defaultPermissionMode)) {
      state.settings.defaultPermissionMode = body.defaultPermissionMode;
    }
    if (typeof body.defaultModel === 'string') state.settings.defaultModel = body.defaultModel;
    if (typeof body.defaultEffort === 'string' && (body.defaultEffort === '' || EFFORT_LEVELS.includes(body.defaultEffort))) {
      state.settings.defaultEffort = body.defaultEffort;
    }
    saveState();
    return json(res, { ok: true, settings: state.settings });
  }

  return json(res, { error: '未知接口' }, 404);
}

async function serveStatic(req, res, url) {
  const pathname = url.pathname;
  const loopback = isLoopback(req);
  const isPage = pathname === '/' || pathname === '/m' || pathname === '/m/index.html' ||
    pathname === '/remote' || pathname === '/index.html' || pathname === '/m.html';
  // 手机/平板（非本机）默认进移动版；桌面端仍然用完整工作台
  const isMobilePage = pathname === '/m' || pathname === '/m/index.html' || pathname === '/remote' ||
    (!loopback && (pathname === '/' || pathname === '/index.html'));
  const rel = isMobilePage ? '/m.html' : (isPage ? '/index.html' : pathname);

  // 非本机请求：静态资源也要令牌，否则局域网里任何人都能拿到注入了令牌的页面
  const phoneAsset = IS_PHONE && /^\/[\w.-]+\.(?:js|css|png|svg|ico|woff2?)$/i.test(pathname) &&
    cookieValue(req, 'wb_phone_assets') === phoneAssetToken;
  if ((IS_PHONE || !loopback) && !phoneAsset && requestToken(req, url) !== TOKEN) {
    if (!IS_PHONE && isPage) return serveRemoteLogin(res, pathname, !!url.searchParams.get('token'));
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('需要访问令牌');
    return;
  }

  const file = path.join(PUBLIC_DIR, decodeURIComponent(rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }

  let data;
  try { data = await fsp.readFile(file); } catch { res.writeHead(404); res.end('Not Found'); return; }

  // 页面和 PWA manifest 都需要令牌：只有通过鉴权的请求才会走到这里
  const base = path.basename(file);
  if (base === 'index.html' || base === 'm.html' || base === 'manifest.webmanifest') {
    const text = data.toString('utf8').replace(/__TOKEN__/g, TOKEN);
    data = Buffer.from(text, 'utf8');
  }

  const headers = {
    'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-cache'
  };
  // 页面用 ?token= 打开一次后写入 Cookie，后续 app.js / styles.css / manifest 由浏览器自动带上
  if (IS_PHONE) {
    headers['referrer-policy'] = 'no-referrer';
    if (base === 'index.html' || base === 'm.html') {
      headers['set-cookie'] = `wb_phone_assets=${phoneAssetToken}; Path=/; HttpOnly; SameSite=Strict`;
    }
    if (isPage || base === 'manifest.webmanifest') headers['cache-control'] = 'no-store';
  } else if (!loopback && url.searchParams.get('token')) {
    headers['set-cookie'] = `gui_token=${encodeURIComponent(TOKEN)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`;
  }
  res.writeHead(200, headers);
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/preview/')) return await serveHtmlPreview(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    return await serveStatic(req, res, url);
  } catch (e) {
    console.error('[http]', e);
    if (!res.headersSent) json(res, { error: e.message }, 500);
    else res.end();
  }
});

function writeRuntime() {
  try {
    fs.writeFileSync(RUNTIME_FILE, JSON.stringify({
      pid: process.pid,
      port: SERVER_PORT,
      host: remoteEnabled ? '0.0.0.0' : '127.0.0.1',
      remote: remoteEnabled,
      updatedAt: new Date().toISOString()
    }, null, 2) + '\n', 'utf8');
  } catch { /* 仅用于给脚本读端口，写失败不影响服务 */ }
}

let rebindChain = Promise.resolve();

/** 运行时切换监听地址：远程开 → 0.0.0.0，关 → 127.0.0.1 */
function applyRemoteBind(enabled) {
  const host = enabled ? '0.0.0.0' : '127.0.0.1';
  const run = async () => {
    await new Promise(resolve => {
      try { server.close(() => resolve()); } catch { resolve(); }
      // SSE / keep-alive 连接会拖住 close 回调，必须主动断掉；界面会自动重连
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    await new Promise((resolve, reject) => {
      const onError = err => { server.removeListener('listening', onListen); reject(err); };
      const onListen = () => { server.removeListener('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListen);
      server.listen(SERVER_PORT, host);
    });
    writeRuntime();
  };
  rebindChain = rebindChain.then(run, run);
  return rebindChain;
}

// ---------------------------------------------------------------- 启动

let SERVER_PORT = Number(process.env.PORT || 4711);
let triedPort = 0;

function openBrowser(url) {
  if (process.env.NO_OPEN) return;
  try {
    // 空标题的 start 在部分 Windows 上会报「Not enough memory resources…」，给个标题。
    if (IS_WIN) spawn('cmd.exe', ['/c', 'start', 'Claude Workbench', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch { /* ignore */ }
}

async function isOurInstance(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: 800 }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(body).app === 'claude-gui'); } catch { resolve(false); }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function readChromeConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(CHROME_CONFIG, 'utf8'));
    if (!data || typeof data !== 'object') return null;
    const pathValue = typeof data.path === 'string' ? data.path.trim() : '';
    const dirValue = typeof data.dir === 'string' ? data.dir.trim() : '';
    return pathValue || dirValue ? { path: pathValue, dir: dirValue } : null;
  } catch {
    return null;
  }
}

function resolveChromePath(input) {
  if (!input) return '';
  const candidates = [input];
  try {
    if (fs.statSync(input).isDirectory()) {
      candidates.push(
        path.join(input, 'chrome.exe'),
        path.join(input, 'Application', 'chrome.exe'),
        path.join(input, 'chrome-win64', 'chrome.exe'),
        path.join(input, 'chrome-win32', 'chrome.exe')
      );
    }
  } catch { /* 不存在时按文件判断 */ }
  return candidates.find(file => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  }) || '';
}

function findChromePath() {
  const config = readChromeConfig();
  const configured = config ? resolveChromePath(config.path || config.dir) : '';
  if (configured) return configured;

  const candidates = [
    process.env.CHROME_PATH,
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  ].filter(Boolean);
  return candidates.map(resolveChromePath).find(Boolean) || '';
}

function writeChromeConfig(config) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CHROME_CONFIG, JSON.stringify(config, null, 2) + '\n', 'utf8');
}

function openChromeBrowser() {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(process.execPath, [CHROME_BROWSER_JS], {
        cwd: ROOT,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (e) {
      reject(e);
      return;
    }

    let out = '';
    let err = '';
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, error: 'Chrome 启动超时' });
    }, 60000);

    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', code => {
      if (settled) return;
      if (code === 0) {
        let data = null;
        try {
          const line = out.trim().split(/\r?\n/).filter(Boolean).pop();
          data = JSON.parse(line);
        } catch { /* ignore */ }
        finish(data && data.ok ? data : { ok: true });
        return;
      }
      const raw = (err || out || `Chrome 启动失败（退出码 ${code}）`).trim();
      const needChrome = /CHROME_NOT_FOUND/i.test(raw);
      const message = raw.replace(/^CHROME_NOT_FOUND:\s*/i, '');
      finish({ ok: false, error: message, needChrome });
    });
  });
}

async function main() {
  state = await loadState();
  await recoverConversationMoves();
  await refreshPinnedHistories();
  const pinTimer = setInterval(() => { refreshPinnedHistories().catch(logPinError); }, 5 * 60 * 1000);
  pinTimer.unref?.();
  migrateLegacyCreatedFolders();
  ensureBundledSkills();
  await startDeepSeekGateway();
  await resolveClaude();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  pruneToolImages();

  const startPort = SERVER_PORT;
  let port = startPort;
  for (let i = 0; i < 20; i++) {
    triedPort = port;
    const ok = await new Promise(resolve => {
      const onError = e => { server.removeListener('listening', onListen); resolve(e.code); };
      const onListen = () => { server.removeListener('error', onError); resolve('ok'); };
      server.once('error', onError);
      server.once('listening', onListen);
      server.listen(port, remoteEnabled ? '0.0.0.0' : '127.0.0.1');
    });

    if (ok === 'ok') {
      SERVER_PORT = port;
      const url = `http://127.0.0.1:${port}/`;
      writeRuntime();
      console.log('');
      console.log('  Claude Code 工作台已启动');
      console.log(`  ${url}`);
      if (remoteEnabled) {
        const urls = remoteUrls();
        if (urls.length) {
          console.log('');
          console.log('  远程访问已开启（手机与本机需在同一局域网或 Tailscale）：');
          for (const u of urls) console.log(`  ${u.url}`);
        } else {
          console.log('');
          console.log('  远程访问已开启，但没有检测到可用的局域网 IPv4 地址。');
        }
      }
      console.log('');
      console.log('  关闭这个窗口即可停止服务。');
      console.log('');
      openBrowser(url);
      setTimeout(() => { backfillTitles().catch(() => {}); }, 1500);
      setTimeout(() => { resumeScheduledRunners().catch(() => {}); }, 4000).unref?.();
      return;
    }

    if (ok === 'EADDRINUSE') {
      if (!IS_PHONE && await isOurInstance(port)) {
        const url = `http://127.0.0.1:${port}/`;
        console.log('  工作台已经在运行，正在打开浏览器…');
        openBrowser(url);
        process.exit(0);
      }
      port++;
      continue;
    }

    console.error('启动失败：', ok);
    process.exit(1);
  }
  console.error('找不到可用端口');
  process.exit(1);
}

/** 退出前给仍在运行的轮次写一条「已停止」收尾记录；写盘失败不影响退出 */
function recordBusyRunnersForExit() {
  for (const r of runners.values()) {
    try { r.recordShutdownStop(); } catch (e) { console.error('[shutdown] 记录运行中任务失败', e.message); }
  }
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  recordBusyRunnersForExit();
  for (const r of runners.values()) r.kill();
  try {
    await Promise.allSettled([...pinJobs.values()]);
    if (state) await refreshPinnedHistories();
  } finally { process.exit(0); }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  for (const file of [...launchSettingsFiles]) removeLaunchSettings(file);
  try { deepseekGateway?.close(); } catch { /* ignore */ }
  recordBusyRunnersForExit();
  turnMeta.close();
  try { writeDirtyState(); } catch (e) { console.error('[state] 退出保存失败', e.message); }
  for (const r of runners.values()) {
    try { r.kill(); } catch { /* ignore */ }
  }
});

main();
