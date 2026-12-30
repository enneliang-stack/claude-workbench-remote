'use strict';

/**
 * 手机端工作台：只做「看进度 / 发消息 / 插话 / 回应确认 / 新建对话」，
 * 实际任务仍由本机的 claude 进程执行。复用 server.js 的 /api/* 接口。
 */
(async () => {
  // Android 11 预装 WebView 可能没有 replaceChildren，兼容路径只用于工作台内的元素。
  if (!Element.prototype.replaceChildren) {
    Object.defineProperty(Element.prototype, 'replaceChildren', { configurable: true, writable: true,
      value(...nodes) { this.textContent = ''; this.append(...nodes); } });
  }
  const retryDelay = () => new Promise(resolve => setTimeout(resolve, 600));
  // 新版 App 只给主文档授权。与离线模块加载并行，旧版 App 和普通浏览器无需等待。
  const nativeReady = window.WorkbenchNative && window === top && !window.AndroidDownloads
    ? new Promise(resolve => {
        const done = () => { clearTimeout(timer); window.removeEventListener('workbench-bridge-ready', done); resolve(); };
        const timer = setTimeout(done, 8000);
        window.addEventListener('workbench-bridge-ready', done);
        window.WorkbenchNative.attach();
      }) : null;
  const artifacts = await import('/artifact-files.js?v=20261214f').catch(async err => {
    if (err.name !== 'TypeError') return null;
    // 同一页面内失败的模块 URL 可能被记住，重试时保留版本号并换一个请求地址。
    await retryDelay();
    return import('/artifact-files.js?v=20261214f&retry=1').catch(() => null);
  });
  if (nativeReady) await nativeReady;
  if (!artifacts || (nativeReady && !window.AndroidDownloads)) {
    document.getElementById('pageLoadError').hidden = false;
    return;
  }
  const { createArtifactFiles, inlineDestination, editToolPath, editToolInfo, editChanges, fileDiffRows } = artifacts;
  const markup = window.ReplyMarkup;
  const replaceMarkdownTargets = markup?.replaceMarkdownTargets || fallbackMarkdownTargets;
  const { artifactPath, artifactDirPath, artifactSplit, extractArtifactPaths,
    verifyArtifactFiles } = createArtifactFiles({
    mobilePaths: true, replaceImages: replaceMarkdownTargets,
    listFiles: dir => api('/api/fs?path=' + encodeURIComponent(dir) + '&files=1&namesOnly=1')
  });
  const TOKEN = window.__GUI_TOKEN__ || '';
  let mdImageScope = '';
  const MOBILE_COMPACT = '&compact=1&lazyEdits=1';
  const IS_APP = new URLSearchParams(location.search).get('app') === '1';
  const IS_PHONE_LOCAL = !!document.querySelector('meta[name="workbench-phone"]');

  const $ = sel => document.querySelector(sel);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const escapeHtml = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  const S = {
    boot: null,
    convId: null,
    conv: null,
    loadSeq: 0,             // 快速切换对话时丢弃过期请求
    live: null,
    running: false,
    needsResumeSync: false, // 后台期间可能漏 run_end：回前台/发送前要重新对齐服务器状态
    needsHistoryRender: false, // 用户在看历史时暂缓重建消息 DOM
    lastResumeSyncAt: 0,
    liveEls: new Map(),     // block key -> { textEl } / { tool }
    pendingPerm: null,
    pendingAsk: null,
    askSel: null,
    askOther: null,
    askTimer: null,
    pendingEcho: null,      // 新消息的 user_echo 可能先于 run_start 到达
    deleteId: null,         // 当前要删除的对话（列表删除或对话设置删除）
    pendingImages: [],      // 已选、待发送的图片
    pendingRefs: [],        // 已引用、待发送的其它对话
    pendingQuotes: [],      // 待发送的文字引用
    refSel: new Map(),
    pendingFiles: [],       // 待发送/引用的文件（手机上传或电脑路径）
    filter: 'all',          // 对话列表筛选：all / running / waiting
    todos: null,            // 最新 TodoWrite 清单
    todoOpen: false,
    quoteTarget: null,      // 「引用至其他对话」待选择的引用
    pcPath: '',
    pcParent: null,
    pcEntries: [],
    pcSel: new Map(),
    pickPath: '',
    pickParent: null,
    pickEntries: [],
    pickQuick: [],
    collapsedFolders: new Set(),
    drafts: new Map(),      // convId -> { text, images, refs, files, quotes }
    downloads: [],          // 手机 App 已下载的文件
    downloadsReadFailed: false,
    downloadSelecting: false,
    downloadSel: new Set(),
    status: { data: null, convId: '', open: false, details: false, detailsLoaded: false, createRequested: false, request: null, timer: 0 },
    subagentSummaryApi: true,
    subagentTimelineApi: true,
    subagentEnabled: false,        // 旧服务没有子代理接口时不挂空面板
    subagents: [],                 // 当前会话的子代理摘要
    subagentByToolId: new Map(),
    subagentById: new Map(),
    subagentByPrompt: new Map(),
    subagentByDesc: new Map(),
    subagentUsageByTool: {},
    subagentClaimed: new Map(),
    subagentTimer: 0,
    subagentFetching: false,
    subagentRefreshQueued: false,
    agentGroupCollapsed: new Set(),
    loadingOlder: false,
    sends: new Map(),       // 每个会话独立等待发送回执，切换页面不会解除锁
    get sending() { return this.sends.has(this.convId); },
    liveProcessEl: null,
    liveProcessBody: null,
    liveProcessMeta: null,
    liveProcessState: null,
    liveGroupKind: '',
    liveGroupEl: null,
    liveGroupBody: null,
    liveSubagentStartEl: null,
    liveSubagentDoneEl: null,
    agentSheetOpen: false,
    agentSheetTimer: 0,
    agentView: null,
    conn: false,
    wasDown: false,
    es: null
  };

  // ---------------------------------------------------------------- 基础

  async function api(path, opts = {}) {
    const headers = { 'x-gui-token': TOKEN };
    if (opts.body != null) headers['content-type'] = 'application/json';
    const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : 20000;
    const { timeout: _timeout, signal, ...fetchOpts } = opts;
    const ctrl = new AbortController();
    const cancel = () => ctrl.abort();
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(path, {
        ...fetchOpts,
        signal: ctrl.signal,
        headers: { ...headers, ...(opts.headers || {}) }
      });
      let data = null;
      try {
        data = await res.json();
      } catch (e) {
        if (e && e.name === 'AbortError') {
          throw new Error('请求超时，网络太慢或服务未响应');
        }
      }
      if (!res.ok) {
        const err = new Error((data && data.error) || `HTTP ${res.status}`);
        err.status = res.status;
        err.notRunning = !!(data && data.notRunning);
        throw err;
      }
      return data || {};
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('请求超时，网络太慢或服务未响应');
      throw e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  let toastTimer = null;
  let toastFadeTimer = null;
  function toast(msg, kind = '') {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (kind === 'err' ? ' err' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    clearTimeout(toastFadeTimer);
    toastFadeTimer = setTimeout(() => t.classList.add('fading'), 2640);
    toastTimer = setTimeout(hideToast, 2800);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    clearTimeout(toastFadeTimer);
    const t = $('#toast');
    if (t) t.hidden = true;
  }

  let lastStateSaveRevision = -1;
  function showStateSaveWarning(status) {
    if (!status || !Number.isFinite(status.revision) || status.revision <= lastStateSaveRevision) return;
    lastStateSaveRevision = status.revision;
    if (status.message) toast(status.message, 'err');
  }

  function fmtTok(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(n);
  }

  /** 用时：与 PC 客户端一致，超过 1 分钟用 m/s，超过 1 小时用 h/m/s */
  function fmtDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const s = ms / 1000;
    const total = Math.round(s);
    if (total < 60) return `${s.toFixed(1)}s`;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    if (!h) return `${m}m${rest ? ' ' + rest + 's' : ''}`;
    return `${h}h${m ? ' ' + m + 'm' : ''}${rest ? ' ' + rest + 's' : ''}`;
  }

  function setConn(on) {
    S.conn = on;
    $('#connDot').className = 'conn-dot ' + (on ? 'on' : 'off');
    $('#connBanner').hidden = on;
    $('#connBanner2').hidden = on;
  }

  let bootTimer = null;
  function scheduleBootRefresh() {
    clearTimeout(bootTimer);
    bootTimer = setTimeout(() => { loadBoot().catch(() => {}); }, 1200);
  }

  // ---------------------------------------------------------------- 列表

  // 仅记录见过的运行与尚未查看的结果。重载后用服务端快照补上离线期间的结束事件。
  const listActivityKey = 'm.listActivity.' + (IS_PHONE_LOCAL ? 'phone' : 'remote');
  const listActivity = new Map();
  try {
    const stored = JSON.parse(localStorage.getItem(listActivityKey) || '[]');
    for (const [id, state] of stored) {
      if (typeof id === 'string' && (state === 'running' || state === 'unread')) listActivity.set(id, state);
    }
  } catch { /* 存储不可用时在本页内记录 */ }

  function saveListActivity() {
    try { localStorage.setItem(listActivityKey, JSON.stringify([...listActivity])); } catch { /* ignore */ }
  }

  function updateListActivity(id, running, hasResult = listActivity.has(id)) {
    const viewing = S.conv?.id === id && !document.hidden;
    const next = running ? 'running' : hasResult && !viewing ? 'unread' : '';
    if (next === (listActivity.get(id) || '')) return false;
    if (next) listActivity.set(id, next);
    else listActivity.delete(id);
    return true;
  }

  async function readBoot() {
    const data = await api('/api/bootstrap');
    // 断流、认证网页或残缺目录不能当作空列表，尤其不能清空已有对话和未读状态。
    if (!Array.isArray(data.folders) || data.folders.some(f =>
      !Array.isArray(f?.conversations) || f.conversations.some(c => !c?.id))) {
      throw new Error('对话列表数据不完整');
    }
    return data;
  }

  function showBootError(err) {
    const box = $('#pageLoadError');
    $('#listLoading').hidden = true;
    box.querySelector('.empty-title').textContent = '读取对话列表失败';
    box.querySelector('.empty-sub').textContent = err.status === 401 || err.status === 403
      ? '请核对工作台的连接地址和访问权限。' : '请检查网络连接后重试。';
    const button = box.querySelector('button');
    button.textContent = '重新读取';
    button.disabled = false;
    button.onclick = () => {
      button.disabled = true;
      button.textContent = '正在读取…';
      loadBoot(true).catch(e => toast(e.message, 'err'));
    };
    box.hidden = false;
  }

  let bootRequest = null;
  function loadBoot(sharePending = false) {
    if (sharePending && bootRequest) return bootRequest.promise;
    const request = { runEvents: new Map() };
    request.promise = readBoot().catch(async err => {
      if (bootRequest !== request) return;
      if (S.boot || (err.status >= 400 && err.status < 500)) throw err;
      // 仅在首次列表尚未出现时重试这一次 GET，沿用同一份 SSE 变更记录。
      await retryDelay();
      if (bootRequest === request) return readBoot();
    }).then(data => {
      if (bootRequest !== request || !data) return;
      let changed = false;
      const present = new Set();
      for (const folder of data.folders || []) {
        for (const c of folder.conversations || []) {
          present.add(c.id);
          // 请求发出后到达的 SSE 更新比这份列表快照新。
          if (request.runEvents.has(c.id)) {
            c.running = request.runEvents.get(c.id);
            if (!c.running) c.waiting = false;
          }
          const interrupted = !request.runEvents.has(c.id) &&
            listActivity.get(c.id) === 'running' && c.lastRunOutcome === 'stopped';
          if (updateListActivity(c.id, c.running, !interrupted && !c.waiting && listActivity.has(c.id))) changed = true;
        }
      }
      for (const id of listActivity.keys()) {
        if (!present.has(id) && !request.runEvents.has(id)) { listActivity.delete(id); changed = true; }
      }
      if (changed) saveListActivity();
      const prevCloudAvailable = S.boot?.settings?.cloudDocumentsAvailable;
      S.boot = data;
      documentSuggestions?.boot();
      // 切换官方/非官方 Key 后，云解析按钮的置灰状态需要立刻反映到已有附件上。
      if (prevCloudAvailable !== data.settings?.cloudDocumentsAvailable && S.pendingFiles.length) renderPendingFiles();
      // 非官方 Key 按当前计费配置获取站点价 / 手动单价 / 官方价折扣；官方 Key 清空。
      syncRelayPricingMobile();
      if (typeof data.subagentDetails === 'boolean') {
        S.subagentSummaryApi = data.subagentDetails;
        S.subagentTimelineApi = data.subagentDetails;
      }
      scanMobileQuotePositions(present);
      const notice = $('#delegationWarning');
      if (notice) {
        notice.textContent = data.app?.delegationWarning || '';
        notice.hidden = !notice.textContent;
      }
      if (S.conv) updateQuickEffort();
      applyFolderOrder(data.desktopFolderOrder);
      showStateSaveWarning(data.stateSaveStatus);
      renderList();
    }, err => {
      if (bootRequest !== request) return;
      if (S.boot) throw err;
      showBootError(err);
    }).finally(() => {
      if (bootRequest === request) bootRequest = null;
    });
    bootRequest = request;
    return request.promise;
  }

  // 余额气泡状态：点右上角余额按钮后在按钮下方弹出小卡片，带刷新和充值入口
  const BALANCE_RECHARGE_URL = 'https://platform.deepseek.com/top_up';
  const balanceView = { status: 'idle', value: '', error: '', needsKey: false, relay: false, items: null };
  // 已保存的 DeepSeek Key 列表（接口只返回尾号和 id）；手机本机模式由 App 原生配置管理，不显示切换菜单
  const balanceKeys = { list: [], activeId: '', loaded: false, loading: null, error: '', switching: '', deleting: '', menuOpen: false, balances: {}, balancesSeq: 0 };
  let balanceRequest = null;
  let balanceRequestForce = false;
  let balanceSeq = 0;

  function balanceAmount(info) {
    const symbol = info && info.currency === 'CNY' ? '¥' : info && info.currency === 'USD' ? '$' : '';
    return `${symbol}${(info && info.total_balance) ?? '-'}`;
  }

  function formatBalance(data) {
    const list = Array.isArray(data && data.balances) ? data.balances : [];
    if (!list.length) {
      return data && data.isAvailable === false ? '余额不可用' : '余额 --';
    }
    return list.map(balanceAmount).join(' / ');
  }

  // 非官方余额的结构化额度项（与电脑端一致）：有币种符号按金额显示，无符号按原始点数显示
  function formatRelayMoney(amount, symbol) {
    const n = Number(amount) || 0;
    if (!symbol) return Math.round(n).toLocaleString('en-US') + ' 点';
    const digits = n !== 0 && Math.abs(n) < 0.01 ? 4 : 2;
    return symbol + n.toFixed(digits);
  }

  function relayMoneyPercent(item) {
    if (!item || item.kind !== 'money' || !(item.total > 0) || !(item.remaining >= 0)) return null;
    return Math.max(0, Math.min(100, Math.round((item.remaining / item.total) * 100)));
  }

  function formatRelayTime(iso, withTime) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = n => String(n).padStart(2, '0');
    const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    return withTime ? `${date} ${p(d.getHours())}:${p(d.getMinutes())}` : date;
  }

  // 按额度项类型通用渲染：新增站点适配器只要返回 items，无需改界面
  function renderRelayBalanceItems(container, items) {
    container.innerHTML = '';
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const row = el('div', 'bal-item');
      const main = el('div', 'bal-item-main');
      const sub = el('div', 'bal-item-sub');
      const addMain = (cls, text) => main.appendChild(el('span', cls, text));
      if (item.kind === 'money') {
        addMain('bal-item-value', formatRelayMoney(item.remaining, item.symbol));
        if (item.total > 0) {
          addMain('bal-item-total', '/ ' + formatRelayMoney(item.total, item.symbol));
          const pct = relayMoneyPercent(item);
          if (pct != null) sub.textContent = '剩余 ' + pct + '%';
        }
      } else if (item.kind === 'percent') {
        const pct = Math.max(0, Math.min(100, Number(item.remainingPercent) || 0));
        addMain('bal-item-value', '剩余 ' + pct + '%');
        if (item.label) addMain('bal-item-label', String(item.label));
        const bits = [];
        if (item.window) bits.push(String(item.window));
        const reset = item.resetAt ? formatRelayTime(item.resetAt, true) : '';
        if (reset) bits.push(reset + ' 重置');
        sub.textContent = bits.join(' · ');
      } else if (item.kind === 'count' && Number.isFinite(Number(item.limit))) {
        const used = Number.isFinite(Number(item.used)) ? Number(item.used) : '';
        addMain('bal-item-value', `${used} / ${Number(item.limit)} 次`);
        if (item.label) addMain('bal-item-label', String(item.label));
        const reset = item.resetAt ? formatRelayTime(item.resetAt, true) : '';
        if (reset) sub.textContent = reset + ' 重置';
      } else if (item.kind === 'unlimited') {
        addMain('bal-item-value', '不限量');
      } else if (item.kind === 'expiry') {
        const date = formatRelayTime(item.expiresAt, false);
        if (date) sub.textContent = '有效期至 ' + date;
      } else {
        continue;
      }
      if (main.childNodes.length) row.appendChild(main);
      if (sub.textContent) row.appendChild(sub);
      if (row.childNodes.length) container.appendChild(row);
    }
  }

  function isBalanceErrorText(message) {
    return /余额不足|insufficient[\s_-]*balance|API\s*Error:\s*402\b|HTTP\s*402\b/i.test(String(message || ''));
  }

  function isApiKeyErrorText(message) {
    return /API\s*Key|设置 DeepSeek API|please run \/login|not logged in|authentication[ _-]?(?:fails|failed|error)|invalid api key/i.test(String(message || ''));
  }

  function needsApiKeyError(message) {
    return /未配置\s*DeepSeek\s*密钥|未配置\s*API\s*Key|API\s*Key\s*无效|HTTP\s*401\b|HTTP\s*403\b|invalid api key|authentication/i.test(String(message || ''));
  }

  /** 余额耗尽的结论错误行后面带「充值」按钮；没有 Key / Key 无效时带「填写」按钮，和 PC 客户端一致 */
  function errorBlockNode(message) {
    const div = el('div', 'err-block', message);
    if (isBalanceErrorText(message)) {
      div.classList.add('has-recharge');
      const a = el('a', 'err-recharge');
      a.href = BALANCE_RECHARGE_URL;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.appendChild(el('span', 'err-recharge-label', '充值'));
      div.appendChild(a);
    } else if (isApiKeyErrorText(message)) {
      div.classList.add('has-keyfill');
      const btn = el('button', 'err-recharge err-keyfill');
      btn.type = 'button';
      btn.title = '填写 DeepSeek API Key';
      btn.appendChild(el('span', 'err-recharge-label', '填写'));
      btn.addEventListener('click', () => openApiKeyEntry());
      div.appendChild(btn);
    }
    return div;
  }

  function renderBalancePopover() {
    const pop = $('#balancePopover');
    if (!pop) return;
    const card = pop.querySelector('.balance-card');
    if (!card) return;
    const busy = balanceView.status === 'loading';
    const failed = balanceView.status === 'error';
    const warn = balanceView.status === 'warn';
    const relayMuted = balanceView.status === 'relay';
    const relay = !!balanceView.relay || relayMuted;
    card.classList.toggle('busy', busy);
    card.classList.toggle('error', failed || warn);
    card.classList.toggle('relay', relayMuted);
    const refresh = $('#balanceRefresh');
    if (refresh) {
      refresh.disabled = busy;
      refresh.classList.toggle('spinning', busy);
    }
    const spinner = pop.querySelector('.balance-spinner');
    if (spinner) spinner.hidden = !busy;
    const items = balanceView.status === 'ok' && Array.isArray(balanceView.items) && balanceView.items.length
      ? balanceView.items : null;
    const itemsEl = pop.querySelector('.balance-items');
    if (itemsEl) {
      itemsEl.hidden = !items;
      if (items) renderRelayBalanceItems(itemsEl, items);
      else itemsEl.innerHTML = '';
    }
    const value = pop.querySelector('.balance-value');
    if (value) {
      value.hidden = !!items;
      value.textContent = busy ? '正在查询…' : failed ? balanceView.error : items ? '' : balanceView.value;
    }
    // 没有 Key / Key 无效时，把「充值」换成「填写」；填好后再显示「充值」；非官方 Key 两者都不显示
    const fill = !!balanceView.needsKey;
    const recharge = $('#balanceRecharge');
    const fillBtn = $('#balanceFillKey');
    if (recharge) recharge.hidden = fill || relay;
    if (fillBtn) fillBtn.hidden = !fill;
    const help = $('#balanceHelp');
    if (help) help.hidden = relay;
    if (relay) setBalanceHelpTip(false);
    const title = pop.querySelector('.balance-title > b');
    if (title) title.textContent = relay ? '非官方余额' : 'DeepSeek 余额';
    updateBalancePeriodTip();
    // 宽高随内容变化（如错误文案变长），先统一收起/展开宽度，再重算右对齐位置
    if (!pop.hidden) {
      syncBalanceCardWidth();
      positionBalancePopover();
    }
  }

  function positionBalancePopover() {
    const layer = $('#balancePopover');
    if (!layer || layer.hidden) return;
    const btn = $('#balanceBtn');
    const card = layer.querySelector('.balance-card');
    if (!btn || !card) return;
    const rect = btn.getBoundingClientRect();
    const vv = window.visualViewport;
    const hd = document.querySelector('.hd');
    const hdRect = hd ? hd.getBoundingClientRect() : null;
    const padRight = hd ? (parseFloat(getComputedStyle(hd).paddingRight) || 0) : 12;
    const leftEdge = (vv?.offsetLeft || 0) + 8;
    // 贴在右上角：右边缘和顶栏右侧内容对齐，顶部落在顶栏下方
    const rightEdge = (vv?.offsetLeft || 0) + (vv?.width || innerWidth) - Math.max(8, padRight);
    const width = card.offsetWidth;
    const left = Math.max(leftEdge, rightEdge - width);
    const topBase = hdRect ? Math.max(rect.bottom, hdRect.bottom) : rect.bottom;
    card.style.top = Math.round(topBase + 6) + 'px';
    card.style.left = Math.round(left) + 'px';
  }

  function updateBalancePeriodTip() {
    const peak = isPeakTimeMobile(Date.now());
    const row = $('#balancePeriodRow');
    const label = $('#balancePeriod');
    if (label) label.textContent = peak ? '高峰时段' : '空闲时段';
    if (row) {
      row.classList.toggle('peak', peak);
      row.classList.toggle('offpeak', !peak);
    }
  }

  function setBalanceHelpTip(open) {
    const title = document.querySelector('#balancePopover .balance-title');
    if (title) title.classList.toggle('open', !!open);
  }

  function balanceKeyLabel(item) {
    if (!item) return 'API Key';
    const label = item.hint || 'API Key';
    return item.provider === 'relay' ? '非官方 · ' + label : '官方 · ' + label;
  }

  /** 手机本机模式：原生桥接的同步/异步调用（异步结果由 App 通过 __wbPhoneBridgeResult 回传） */
  const phoneBridgePending = new Map();
  let phoneBridgeSeq = 0;
  window.__wbPhoneBridgeResult = function (id, json) {
    const key = String(id || '');
    const pending = phoneBridgePending.get(key);
    if (!pending) return;
    phoneBridgePending.delete(key);
    if (pending.timer) clearTimeout(pending.timer);
    let data = null;
    try { data = typeof json === 'string' ? JSON.parse(json) : json; }
    catch { pending.reject(new Error('原生返回数据无效')); return; }
    pending.resolve(data || {});
  };

  function phoneBridgeHas(method) {
    if (!IS_PHONE_LOCAL) return false;
    const bridge = window.AndroidDownloads;
    return !!(bridge && typeof bridge[method] === 'function');
  }

  function phoneBridgeSync(method, ...args) {
    if (!phoneBridgeHas(method)) return null;
    try {
      const raw = window.AndroidDownloads[method](...args);
      if (raw == null || raw === '') return null;
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch { return null; }
  }

  function phoneBridgeCall(method, ...args) {
    if (!phoneBridgeHas(method)) return Promise.reject(new Error('当前 App 版本不支持该操作，请更新 App 后重试'));
    return new Promise((resolve, reject) => {
      const id = 'k' + (++phoneBridgeSeq);
      const timer = setTimeout(() => {
        if (!phoneBridgePending.has(id)) return;
        phoneBridgePending.delete(id);
        reject(new Error('操作超时，请稍后重试'));
      }, 70000);
      phoneBridgePending.set(id, { resolve, reject, timer });
      let accepted = false;
      try { accepted = window.AndroidDownloads[method](id, ...args); }
      catch (e) { clearTimeout(timer); phoneBridgePending.delete(id); reject(e); return; }
      if (accepted === false) {
        clearTimeout(timer);
        phoneBridgePending.delete(id);
        reject(new Error('原生接口暂时不可用，请重试'));
      }
    });
  }

  /** 手机本机模式：App 原生桥接提供的已保存 Key 列表与切换（老版本 App 没有时为 null） */
  function phoneKeyBridge() {
    if (!IS_PHONE_LOCAL) return null;
    const bridge = window.AndroidDownloads;
    if (!bridge || typeof bridge.listApiKeys !== 'function' || typeof bridge.switchApiKey !== 'function') return null;
    return bridge;
  }

  function phoneKeyInfo() {
    return IS_PHONE_LOCAL ? phoneBridgeSync('apiKeyInfo') : null;
  }

  /** 手机本机：把原生保存的非官方 Key 计费/模型元数据同步给本机服务端，供站点价和每轮费用估算使用 */
  async function syncPhoneRelayMeta(info) {
    if (!IS_PHONE_LOCAL || !info || info.provider !== 'relay' || !info.baseUrl || !info.model) return;
    const billing = info.billing && typeof info.billing === 'object' ? info.billing : { mode: 'auto' };
    const models = Array.isArray(info.models) && info.models.length ? info.models : [info.model];
    try {
      await api('/api/deepseek-key/billing', {
        method: 'POST',
        body: JSON.stringify({ billing, models, model: info.model }),
        timeout: 20000
      });
    } catch { /* 本机服务暂不可用时忽略，下次保存会再次同步 */ }
  }

  /** 新版 App 支持原生保存/删除/获取模型：手机本机也使用与连接电脑端相同的网页弹窗 */
  function phoneCanUseWebKeySheet() {
    return phoneBridgeHas('apiKeyInfo') && phoneBridgeHas('listApiKeys') && phoneBridgeHas('switchApiKey') &&
      phoneBridgeHas('saveApiKey') && phoneBridgeHas('fetchRelayModels');
  }

  async function loadBalanceKeys(force = false) {
    if (balanceKeys.loading) return balanceKeys.loading;
    if (balanceKeys.loaded && !force) return;
    if (IS_PHONE_LOCAL) {
      const bridge = phoneKeyBridge();
      try {
        if (bridge) {
          const data = JSON.parse(bridge.listApiKeys() || '{}');
          if (data && Array.isArray(data.keys)) {
            balanceKeys.list = data.keys;
            balanceKeys.activeId = String(data.activeId || '');
            balanceKeys.error = '';
          }
        } else {
          // 老版本 App 没提供列表桥接：保留“添加新 Key”入口，由原生配置窗口处理
          balanceKeys.list = [];
          balanceKeys.activeId = '';
          balanceKeys.error = '';
        }
        balanceKeys.loaded = true;
      } catch (e) {
        balanceKeys.error = e.message || '读取 API Key 列表失败';
      }
      renderBalanceKeyButton();
      renderBalanceKeyMenu();
      return;
    }
    const pending = (async () => {
      try {
        const data = await api('/api/deepseek-keys');
        if (data && Array.isArray(data.keys)) {
          balanceKeys.list = data.keys;
          balanceKeys.activeId = String(data.activeId || '');
          balanceKeys.loaded = true;
          balanceKeys.error = '';
        }
      } catch (e) {
        balanceKeys.error = e.message || '读取 API Key 列表失败';
      } finally {
        balanceKeys.loading = null;
        renderBalanceKeyButton();
        // 菜单收起时也更新隐藏的菜单内容，宽度测量才能把展开态算进去
        renderBalanceKeyMenu();
      }
    })();
    balanceKeys.loading = pending;
    return pending;
  }

  async function loadKeyBalances() {
    if (IS_PHONE_LOCAL) { balanceKeys.balances = {}; return; }
    const seq = ++balanceKeys.balancesSeq;
    try {
      const data = await api('/api/deepseek-keys/balances');
      if (seq !== balanceKeys.balancesSeq) return;
      const map = data && data.balances && typeof data.balances === 'object' ? data.balances : {};
      const next = {};
      for (const item of balanceKeys.list) {
        if (item.active) continue;
        const entry = map[item.id];
        next[item.id] = entry && typeof entry === 'object' ? entry : { ok: false, error: '余额查询不可用' };
      }
      balanceKeys.balances = next;
    } catch (e) {
      if (seq !== balanceKeys.balancesSeq) return;
      const next = {};
      for (const item of balanceKeys.list) {
        if (!item.active) next[item.id] = { ok: false, error: e.message || '余额查询失败' };
      }
      balanceKeys.balances = next;
    } finally {
      if (seq === balanceKeys.balancesSeq) renderBalanceKeyMenu();
    }
  }

  function renderBalanceKeyButton() {
    const btn = $('#balanceKeyBtn');
    if (!btn) return;
    const active = balanceKeys.list.find(k => k.active) || balanceKeys.list.find(k => k.id === balanceKeys.activeId);
    const hint = active ? balanceKeyLabel(active) : '';
    btn.setAttribute('aria-label', hint ? `切换 API Key，当前 ${hint}` : '切换或添加 API Key');
    btn.classList.toggle('busy', !!(balanceKeys.switching || balanceKeys.deleting));
  }

  function renderBalanceKeyMenu() {
    const menu = $('#balanceKeyMenu');
    if (!menu) return;
    menu.innerHTML = '';
    if (balanceKeys.error && !balanceKeys.list.length) {
      menu.appendChild(el('div', 'balance-key-empty', balanceKeys.error));
    } else if (!balanceKeys.list.length) {
      menu.appendChild(el('div', 'balance-key-empty', balanceKeys.loading ? '正在读取…' : '暂无已保存的 Key'));
    } else {
      for (const item of balanceKeys.list) {
        const wrap = el('div', 'balance-key-row');
        const row = el('button', 'balance-key-item' + (item.active ? ' active' : ''));
        row.type = 'button';
        row.setAttribute('role', 'menuitemradio');
        row.setAttribute('aria-checked', item.active ? 'true' : 'false');
        row.disabled = !!(balanceKeys.switching || balanceKeys.deleting);
        const pending = balanceKeys.switching === item.id || balanceKeys.deleting === item.id;
        row.appendChild(el('span', '', balanceKeyLabel(item)));
        if (item.active || pending || IS_PHONE_LOCAL) {
          row.appendChild(el('span', 'balance-key-mark', pending ? '…' : item.active ? '✓' : ''));
        } else {
          wrap.classList.add('has-balance');
          const bal = el('span', 'balance-key-bal');
          const info = balanceKeys.balances[item.id];
          if (info && info.ok === true && info.display) bal.textContent = String(info.display);
          else if (info && info.unsupported) bal.textContent = '不支持';
          else if (info) bal.textContent = '—';
          else bal.textContent = '…';
          if (info && info.ok !== true && info.error) bal.title = String(info.error);
          row.appendChild(bal);
        }
        row.addEventListener('click', () => switchBalanceKey(item.id));
        wrap.appendChild(row);
        // 手机本机模式需要新版 App 的删除桥接；老版本 App 不显示删除按钮
        if (!IS_PHONE_LOCAL || phoneBridgeHas('deleteApiKey')) {
          const del = el('button', 'balance-key-del');
          del.type = 'button';
          del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>';
          del.setAttribute('aria-label', item.active
            ? balanceKeyLabel(item) + ' 当前使用中，不能删除'
            : '删除 ' + balanceKeyLabel(item));
          del.disabled = item.active || !!(balanceKeys.switching || balanceKeys.deleting);
          if (!item.active) del.addEventListener('click', e => { e.stopPropagation(); void deleteBalanceKey(item); });
          wrap.appendChild(del);
        }
        menu.appendChild(wrap);
      }
    }
    const add = el('button', 'balance-key-add', '＋ 添加新 Key');
    add.type = 'button';
    add.setAttribute('role', 'menuitem');
    add.disabled = !!(balanceKeys.switching || balanceKeys.deleting);
    add.addEventListener('click', () => {
      setBalanceKeyMenu(false);
      closeBalancePopover();
      openApiKeyEntry({ onSaved: () => openBalancePopover() });
    });
    menu.appendChild(add);
    syncBalanceCardWidth();
  }

  /** 收起 / 展开切换菜单时保持同一宽度：按两种状态的自然宽度取较大值固定，避免卡片跳宽。 */
  function syncBalanceCardWidth() {
    const pop = $('#balancePopover');
    const card = pop && pop.querySelector('.balance-card');
    const menu = $('#balanceKeyMenu');
    if (!pop || !card || pop.hidden) return;
    const menuWasHidden = menu ? menu.hidden : true;
    // 同一次打开期间只增不减（余额加载、切换 Key 后内容变窄也不跳回）
    const previous = parseFloat(card.style.width) || 0;
    card.style.width = '';
    if (menu) menu.hidden = true;
    const collapsed = card.getBoundingClientRect().width;
    let expanded = collapsed;
    if (menu) {
      menu.hidden = false;
      expanded = card.getBoundingClientRect().width;
      menu.hidden = menuWasHidden;
    }
    const target = Math.max(collapsed, expanded, previous);
    if (target > 0) card.style.width = Math.ceil(target) + 'px';
  }

  function setBalanceKeyMenu(open) {
    const menu = $('#balanceKeyMenu');
    const btn = $('#balanceKeyBtn');
    balanceKeys.menuOpen = !!open && !!menu;
    if (btn) btn.setAttribute('aria-expanded', String(balanceKeys.menuOpen));
    if (menu) menu.hidden = !balanceKeys.menuOpen;
    if (balanceKeys.menuOpen) {
      renderBalanceKeyMenu();
      const loaded = loadBalanceKeys(true);
      if (!IS_PHONE_LOCAL) {
        void Promise.resolve(loaded).then(() => {
          if (balanceKeys.menuOpen) return loadKeyBalances();
        });
      }
    }
    const pop = $('#balancePopover');
    if (pop && !pop.hidden) positionBalancePopover();
  }

  function toggleBalanceKeyMenu() {
    setBalanceKeyMenu(!balanceKeys.menuOpen);
  }

  function hasRunningTasks() {
    if (S.running) return true;
    for (const state of listActivity.values()) if (state === 'running') return true;
    return false;
  }

  let keySwitchConfirmResolve = null;

  function resolveKeySwitchConfirm(ok) {
    const sheet = $('#confirmKeySwitch');
    if (sheet && !sheet.hidden) sheet.hidden = true;
    const resolve = keySwitchConfirmResolve;
    keySwitchConfirmResolve = null;
    if (resolve) resolve(!!ok);
  }

  function confirmKeySwitch() {
    const sheet = $('#confirmKeySwitch');
    if (!sheet) return Promise.resolve(true);
    if (keySwitchConfirmResolve) return Promise.resolve(false);
    sheet.hidden = false;
    return new Promise(resolve => { keySwitchConfirmResolve = resolve; });
  }

  let keyDeleteConfirmResolve = null;

  function resolveKeyDeleteConfirm(ok) {
    const sheet = $('#confirmKeyDelete');
    if (sheet && !sheet.hidden) sheet.hidden = true;
    const resolve = keyDeleteConfirmResolve;
    keyDeleteConfirmResolve = null;
    if (resolve) resolve(!!ok);
  }

  function confirmKeyDelete(item) {
    const sheet = $('#confirmKeyDelete');
    if (!sheet) return Promise.resolve(true);
    if (keyDeleteConfirmResolve) return Promise.resolve(false);
    const note = $('#confirmKeyDeleteNote');
    if (note) note.textContent = '将从本机已保存列表移除「' + balanceKeyLabel(item) + '」，之后不再出现在切换菜单里；不会修改或吊销服务商那边的 Key。';
    sheet.hidden = false;
    return new Promise(resolve => { keyDeleteConfirmResolve = resolve; });
  }

  let cloudUploadConfirmResolve = null;

  function resolveCloudUploadConfirm(ok) {
    const sheet = $('#confirmCloudUpload');
    if (sheet && !sheet.hidden) sheet.hidden = true;
    const resolve = cloudUploadConfirmResolve;
    cloudUploadConfirmResolve = null;
    if (resolve) resolve(!!ok);
  }

  function confirmCloudUpload(cloud) {
    const sheet = $('#confirmCloudUpload');
    if (!sheet) return Promise.resolve(true);
    if (cloudUploadConfirmResolve) return Promise.resolve(false);
    const title = $('#confirmCloudUploadTitle');
    if (title) title.textContent = cloud.title || '确认上传云解析文档？';
    const desc = $('#confirmCloudUploadDesc');
    if (desc) desc.textContent = cloud.intro || '';
    const list = $('#confirmCloudUploadList');
    if (list) {
      list.textContent = '';
      for (const item of cloud.items || []) {
        const li = el('li', 'cloud-confirm-item');
        const ic = el('span', 'cloud-confirm-ic', '📄');
        ic.setAttribute('aria-hidden', 'true');
        li.appendChild(ic);
        const metaText = ((item.prefix || '') + (item.folder || '')).trim();
        if (metaText) li.appendChild(el('span', 'cloud-confirm-meta', metaText));
        li.appendChild(el('span', 'cloud-confirm-name', item.name || ''));
        if (item.suggested) li.appendChild(el('span', 'cloud-confirm-badge', '智能推荐'));
        list.appendChild(li);
      }
    }
    const notes = cloud.notes || [];
    const note = $('#confirmCloudUploadNote');
    if (note) note.textContent = notes[0] || '';
    const footnote = $('#confirmCloudUploadFootnote');
    if (footnote) footnote.textContent = notes[1] || '';
    sheet.hidden = false;
    return new Promise(resolve => { cloudUploadConfirmResolve = resolve; });
  }

  async function deleteBalanceKey(item) {
    if (!item || item.active || balanceKeys.switching || balanceKeys.deleting) return;
    const ok = await confirmKeyDelete(item);
    if (!ok || balanceKeys.switching || balanceKeys.deleting) return;
    const id = item.id;
    balanceKeys.deleting = id;
    renderBalanceKeyButton();
    renderBalanceKeyMenu();
    try {
      let data;
      if (IS_PHONE_LOCAL) {
        data = phoneBridgeSync('deleteApiKey', id);
        if (!data) throw new Error('当前 App 版本不支持删除 API Key，请更新 App 后重试');
      } else {
        data = await api('/api/deepseek-key/delete', { method: 'POST', body: JSON.stringify({ id }), timeout: 20000 });
      }
      if (data && data.ok === false) throw new Error(data.error || '删除 API Key 失败');
      balanceKeys.list = balanceKeys.list.filter(k => k.id !== id);
      delete balanceKeys.balances[id];
      toast('已删除 API Key（' + balanceKeyLabel(item) + '）', '');
    } catch (e) {
      toast(e.message || '删除 API Key 失败', 'err');
    } finally {
      balanceKeys.deleting = '';
      renderBalanceKeyButton();
      renderBalanceKeyMenu();
    }
  }

  async function switchBalanceKey(id) {
    if (balanceKeys.switching || balanceKeys.deleting) return;
    const item = balanceKeys.list.find(k => k.id === id);
    if (!item) return;
    if (item.active) { setBalanceKeyMenu(false); return; }
    if (hasRunningTasks()) {
      const ok = await confirmKeySwitch();
      if (!ok || balanceKeys.switching) return;
    }
    balanceKeys.switching = id;
    renderBalanceKeyButton();
    renderBalanceKeyMenu();
    try {
      let data;
      if (IS_PHONE_LOCAL) {
        const bridge = phoneKeyBridge();
        if (!bridge) throw new Error('当前 App 版本不支持切换 API Key，请更新 App 后重试');
        if (!bridge.switchApiKey(id)) throw new Error('切换 API Key 失败');
        data = { ok: true, activeId: id };
        await syncPhoneRelayMeta(phoneKeyInfo());
      } else {
        data = await api('/api/deepseek-key/switch', { method: 'POST', body: JSON.stringify({ id }), timeout: 50000 });
      }
      if (data && data.ok === false) throw new Error(data.error || '切换 API Key 失败');
      balanceKeys.activeId = id;
      balanceKeys.list = balanceKeys.list.map(k => ({ ...k, active: k.id === id }));
      balanceKeys.balances = {};
      balanceKeys.switching = '';
      setBalanceKeyMenu(false);
      renderBalanceKeyButton();
      renderBalanceKeyMenu();
      toast('已切换 API Key（' + balanceKeyLabel(item) + '）', '');
      resetBalanceQuery();
      if (IS_PHONE_LOCAL) void loadBalanceKeys(true);
      loadBoot().catch(() => {});
      syncRelayPricingMobile(true);
      void loadBalance(true);
    } catch (e) {
      balanceKeys.switching = '';
      renderBalanceKeyButton();
      if (balanceKeys.menuOpen) renderBalanceKeyMenu();
      toast(e.message || '切换 API Key 失败', 'err');
    }
  }

  function resetBalanceQuery() {
    balanceSeq += 1;
    balanceRequest = null;
    balanceRequestForce = false;
  }

  function applyBalanceResult(data) {
    const list = Array.isArray(data && data.balances) ? data.balances : [];
    balanceView.error = '';
    balanceView.value = '';
    balanceView.needsKey = false;
    balanceView.relay = false;
    balanceView.items = null;
    if (!list.length) {
      if (data && data.isAvailable === false) {
        balanceView.status = 'error';
        balanceView.error = 'DeepSeek 余额不可用';
      } else {
        balanceView.status = 'ok';
        balanceView.value = '暂无数据';
      }
      return;
    }
    balanceView.status = data && data.isAvailable === false ? 'warn' : 'ok';
    balanceView.value = list.map(balanceAmount).join(' / ');
  }

  function openBalancePopover() {
    const pop = $('#balancePopover');
    if (!pop || !pop.hidden) return;
    pop.hidden = false;
    const card = pop.querySelector('.balance-card');
    if (card) card.style.width = '';
    setBalanceKeyMenu(false);
    setBalanceHelpTip(false);
    renderBalancePopover();
    void loadBalanceKeys(true);
    void loadBalance(true);
  }

  function closeBalancePopover() {
    const pop = $('#balancePopover');
    if (!pop || pop.hidden) return;
    pop.hidden = true;
    setBalanceKeyMenu(false);
    setBalanceHelpTip(false);
  }

  function toggleBalancePopover() {
    const pop = $('#balancePopover');
    if (!pop) return;
    if (pop.hidden) openBalancePopover();
    else closeBalancePopover();
  }

  function friendlyBalanceError(message) {
    const text = String(message || '').trim();
    if (!text) return 'DeepSeek 余额查询失败，请检查网络或 API Key 后重试。';
    if (/HTTP\s*401|HTTP\s*403|invalid api key|authentication/i.test(text)) {
      return 'DeepSeek 余额查询失败：API Key 无效或权限不足。';
    }
    if (/HTTP\s*402/i.test(text)) return 'DeepSeek 余额查询被拒绝（HTTP 402）：请检查账户状态或稍后重试。';
    if (/HTTP\s*429|rate[ _-]?limit/i.test(text)) return 'DeepSeek 余额接口请求过于频繁，请稍后重试。';
    if (/HTTP\s*5\d\d/i.test(text)) return 'DeepSeek 余额接口暂时不可用，请稍后重试。';
    if (/HTTP\s*4\d\d/i.test(text)) return 'DeepSeek 余额查询失败：请检查 API Key 后重试。';
    if (/超时|timeout/i.test(text)) return 'DeepSeek 余额查询超时，请检查网络后重试。';
    if (/failed|fail|fetch|network|econn|enotfound|ssl|certificate/i.test(text)) {
      return 'DeepSeek 余额查询失败，请检查网络后重试。';
    }
    return text;
  }

  function loadBalance(force) {
    const btn = $('#balanceBtn');
    if (balanceRequest) {
      if (!force || balanceRequestForce) return balanceRequest;
      // 启动时的后台查询还没回来，弹窗里先保持“正在查询…”，等它结束后再强制刷新
      const seq = balanceSeq;
      balanceView.status = 'loading';
      balanceView.error = '';
      renderBalancePopover();
      return balanceRequest.then(() => (seq === balanceSeq ? loadBalance(true) : balanceRequest || ''));
    }
    balanceRequestForce = !!force;
    const seq = ++balanceSeq;
    if (force) {
      if (btn) btn.textContent = '查询中…';
      balanceView.status = 'loading';
      balanceView.error = '';
      balanceView.items = null;
      renderBalancePopover();
    }
    const request = (async () => {
      let result = '';
      try {
        let relayBalance = null;
        if (IS_PHONE_LOCAL) {
          // 手机本机：新版 App 通过原生桥接判断并查询非官方余额；官方 Key 继续查本机服务端余额接口
          const info = phoneKeyInfo();
          if (info && info.configured && info.provider === 'relay') {
            balanceView.relay = true;
            balanceView.needsKey = false;
            balanceView.error = '';
            relayBalance = await phoneBridgeCall('relayBalance');
          } else {
            balanceView.relay = false;
          }
        } else {
          // 连接电脑端：先看当前 Key 类型，非官方 Key 走中转站自己的余额接口
          let keyInfo = null;
          try { keyInfo = await api('/api/deepseek-key'); } catch { /* 读不到状态时按余额接口结果判断 */ }
          if (seq !== balanceSeq) return '';
          if (keyInfo && keyInfo.configured && keyInfo.provider === 'relay') {
            balanceView.relay = true;
            balanceView.needsKey = false;
            balanceView.error = '';
            relayBalance = await api('/api/deepseek-relay/balance', { timeout: 25000 });
          } else {
            balanceView.relay = false;
          }
        }
        if (balanceView.relay) {
          if (seq !== balanceSeq) return '';
          const items = relayBalance && Array.isArray(relayBalance.items)
            ? relayBalance.items.filter(it => it && typeof it === 'object') : [];
          if (relayBalance && relayBalance.ok === true && (relayBalance.display || items.length)) {
            result = relayBalance.display || '';
            balanceView.status = 'ok';
            balanceView.value = result;
            balanceView.items = items.length ? items : null;
            if (btn) { btn.textContent = result; btn.title = '非官方余额 ' + result; }
          } else if (relayBalance && relayBalance.unsupported) {
            balanceView.status = 'relay';
            balanceView.value = '非官方 Key · 不支持余额查询';
            balanceView.items = null;
            if (btn) { btn.textContent = '余额 --'; btn.title = '非官方 Key 不支持余额查询'; }
          } else {
            throw new Error((relayBalance && relayBalance.error) || '中转站余额查询失败');
          }
          return result;
        }
        const data = await api('/api/balance' + (force ? '?refresh=1' : ''), { timeout: 25000 });
        if (seq !== balanceSeq) return '';
        if (!data || data.ok === false) {
          throw new Error((data && data.error) || '余额不可用');
        }
        result = formatBalance(data);
        if (btn) {
          btn.textContent = result;
          btn.title = result;
        }
        applyBalanceResult(data);
      } catch (e) {
        if (seq !== balanceSeq) return '';
        const raw = /未知接口/.test(e.message)
          ? '余额接口需要重启一次工作台客户端后生效'
          : e.message;
        const msg = balanceView.relay ? (raw || '中转站余额查询失败，请稍后重试。') : friendlyBalanceError(raw);
        if (btn) {
          btn.textContent = '余额 --';
          btn.title = msg;
        }
        balanceView.status = 'error';
        balanceView.value = '';
        balanceView.items = null;
        balanceView.error = msg;
        balanceView.needsKey = !balanceView.relay && needsApiKeyError(raw);
      } finally {
        if (seq === balanceSeq) {
          balanceRequest = null;
          balanceRequestForce = false;
          renderBalancePopover();
        }
      }
      return result;
    })();
    balanceRequest = request;
    return request;
  }

  // ------------------------------------------------------------ 填写 DeepSeek API Key

  const apiKeySheetState = {
    saving: false, onSaved: null, seq: 0,
    kind: 'official', touchedKind: false, info: null, fetchingModels: false,
    detectingPricing: false, billingSeq: 0, billingDetected: null, modelChecksBase: ''
  };
  const API_KEY_SHEET_BILLING_HINT = '自动读取站点的 /api/pricing；取不到时不会套用官方价。';
  const API_KEY_SHEET_CUSTOM_SELECTS = [
    { select: '#apiKeySheetBillingMode', wrapper: '#apiKeySheetBillingModeSelect', trigger: '#apiKeySheetBillingModeTrigger', value: '#apiKeySheetBillingModeValue', menu: '#apiKeySheetBillingModeMenu', triggerLabels: { auto: '自动识别站点价' } },
    { select: '#apiKeySheetPricingGroup', wrapper: '#apiKeySheetPricingGroupSelect', trigger: '#apiKeySheetPricingGroupTrigger', value: '#apiKeySheetPricingGroupValue', menu: '#apiKeySheetPricingGroupMenu' },
    { select: '#apiKeySheetRateCurrency', wrapper: '#apiKeySheetRateCurrencySelect', trigger: '#apiKeySheetRateCurrencyTrigger', value: '#apiKeySheetRateCurrencyValue', menu: '#apiKeySheetRateCurrencyMenu' }
  ];

  function setApiKeySheetStatus(message, kind) {
    const status = $('#apiKeySheetStatus');
    if (!status) return;
    status.textContent = message || '';
    status.className = 'api-key-sheet-status' + (kind ? ' ' + kind : '');
  }

  function setApiKeySheetPricingStatus(message, kind) {
    const el = $('#apiKeySheetPricingStatus');
    if (!el) return;
    el.textContent = message || '';
    el.className = 'api-key-sheet-hint' + (kind ? ' ' + kind : '');
  }

  function syncApiKeySheetBillingBlocks() {
    const mode = $('#apiKeySheetBillingMode')?.value || 'auto';
    const auto = $('#apiKeySheetBillingAuto'); if (auto) auto.hidden = mode !== 'auto';
    const manual = $('#apiKeySheetBillingManual'); if (manual) manual.hidden = mode !== 'manual';
    const mult = $('#apiKeySheetBillingMultiplier'); if (mult) mult.hidden = mode !== 'official_multiplier';
    const detect = $('#apiKeySheetDetectPricing'); if (detect) detect.hidden = mode !== 'auto';
    syncApiKeySheetCustomSelects();
  }

  function setApiKeySheetPricingGroups(groups, selected) {
    const sel = $('#apiKeySheetPricingGroup');
    if (!sel) return;
    const prev = selected || sel.value || '';
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = '默认分组（自动选择）';
    sel.appendChild(def);
    const seen = new Set();
    for (const g of groups || []) {
      if (!g || !g.id || seen.has(g.id)) continue;
      seen.add(g.id);
      const opt = document.createElement('option');
      opt.value = g.id;
      const ratio = Number(g.ratio);
      const fmtRatio = Number.isFinite(ratio) ? String(Math.round(ratio * 10000) / 10000) : '';
      opt.textContent = (g.label || g.id) + (fmtRatio ? '（×' + fmtRatio + '）' : '') + (g.supported === false ? ' · 不支持该模型' : '');
      if (g.desc) opt.title = g.desc;
      if (g.supported === false) opt.disabled = true;
      sel.appendChild(opt);
    }
    if (prev && !seen.has(prev)) {
      const opt = document.createElement('option');
      opt.value = prev;
      opt.textContent = '已有分组：' + prev;
      sel.appendChild(opt);
    }
    if (prev && [...sel.options].some(o => o.value === prev && !o.disabled)) sel.value = prev;
    else sel.value = '';
    syncApiKeySheetCustomSelects();
  }

  function resetApiKeySheetBillingForm() {
    apiKeySheetState.billingDetected = null;
    apiKeySheetState.billingSeq++;
    const mode = $('#apiKeySheetBillingMode'); if (mode) mode.value = 'auto';
    const group = $('#apiKeySheetPricingGroup');
    if (group) group.innerHTML = '<option value="">默认分组（自动选择）</option>';
    for (const id of ['#apiKeySheetRateInput', '#apiKeySheetRateCacheRead', '#apiKeySheetRateCacheWrite',
      '#apiKeySheetRateOutput', '#apiKeySheetMultiplierInput']) {
      const el = $(id); if (el) el.value = '';
    }
    const cur = $('#apiKeySheetRateCurrency'); if (cur) cur.value = 'CNY';
    const detect = $('#apiKeySheetDetectPricing'); if (detect) { detect.disabled = false; detect.textContent = '检测站点价'; }
    setApiKeySheetPricingStatus(API_KEY_SHEET_BILLING_HINT, '');
    syncApiKeySheetBillingBlocks();
  }

  function fillApiKeySheetBillingForm(billing) {
    resetApiKeySheetBillingForm();
    const b = billing && typeof billing === 'object' ? billing : { mode: 'auto' };
    const modeEl = $('#apiKeySheetBillingMode');
    if (b.mode === 'manual') {
      if (modeEl) modeEl.value = 'manual';
      const r = b.rates || {};
      for (const [id, key] of [['#apiKeySheetRateInput', 'input'], ['#apiKeySheetRateCacheRead', 'cacheRead'],
        ['#apiKeySheetRateCacheWrite', 'cacheWrite'], ['#apiKeySheetRateOutput', 'output']]) {
        const el = $(id); if (el) el.value = r[key] != null ? String(r[key]) : '';
      }
      const cur = $('#apiKeySheetRateCurrency'); if (cur) cur.value = b.currency === 'USD' ? 'USD' : 'CNY';
    } else if (b.mode === 'official_multiplier') {
      if (modeEl) modeEl.value = 'official_multiplier';
      const el = $('#apiKeySheetMultiplierInput'); if (el) el.value = b.multiplier != null ? String(b.multiplier) : '';
    } else {
      if (modeEl) modeEl.value = 'auto';
      setApiKeySheetPricingGroups([], typeof b.group === 'string' ? b.group : '');
    }
    syncApiKeySheetBillingBlocks();
  }

  function collectApiKeySheetBilling() {
    const mode = $('#apiKeySheetBillingMode')?.value || 'auto';
    if (mode === 'auto') {
      const group = ($('#apiKeySheetPricingGroup')?.value || '').trim();
      return { billing: group ? { mode: 'auto', group } : { mode: 'auto' } };
    }
    if (mode === 'manual') {
      const rates = {};
      for (const [key, id] of [['input', '#apiKeySheetRateInput'], ['cacheRead', '#apiKeySheetRateCacheRead'],
        ['cacheWrite', '#apiKeySheetRateCacheWrite'], ['output', '#apiKeySheetRateOutput']]) {
        const raw = ($(id)?.value || '').trim();
        if (raw === '') return { error: '请填写完整的手动单价（输入、缓存命中、缓存写入、输出）。' };
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) return { error: '手动单价需要填写有效的非负数字（每百万 token）。' };
        rates[key] = n;
      }
      if (!Object.values(rates).some(n => n > 0)) return { error: '手动单价不能全部为 0。' };
      const currency = $('#apiKeySheetRateCurrency')?.value === 'USD' ? 'USD' : 'CNY';
      return { billing: { mode: 'manual', currency, rates } };
    }
    const raw = ($('#apiKeySheetMultiplierInput')?.value || '').trim();
    const m = Number(raw);
    if (raw === '' || !Number.isFinite(m) || m <= 0 || m > 1000) {
      return { error: '官方价倍率需要是大于 0 且不超过 1000 的数字，例如 0.5。' };
    }
    return { billing: { mode: 'official_multiplier', multiplier: m } };
  }

  function fmtPricingRateMobile(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '-';
    if (v === 0) return '0';
    if (Math.abs(v) < 0.001) return String(Math.round(v * 1e6) / 1e6);
    return String(Math.round(v * 1e4) / 1e4);
  }

  function formatPricingPreviewMobile(p) {
    if (!p || !p.ok) return '';
    if (p.mode === 'official_multiplier') return '官方价 × ' + String(Math.round(Number(p.multiplier) * 10000) / 10000);
    const r = p.rates || {};
    const sym = p.symbol || '¥';
    const label = p.groupLabel ? `${p.label || '站点价'}（${p.groupLabel}）` : (p.label || '站点价');
    return `${label}：输入 ${sym}${fmtPricingRateMobile(r.input)} / 缓存命中 ${sym}${fmtPricingRateMobile(r.cacheRead)} / 缓存写入 ${sym}${fmtPricingRateMobile(r.cacheWrite)} / 输出 ${sym}${fmtPricingRateMobile(r.output)} 每百万 token`;
  }

  async function detectApiKeySheetPricing() {
    if (apiKeySheetState.detectingPricing || apiKeySheetState.saving || apiKeySheetState.kind !== 'relay') return;
    const baseInput = $('#apiKeySheetBaseUrl');
    const modelInput = $('#apiKeySheetModel');
    const keyInput = $('#apiKeySheetInput');
    const baseUrl = baseInput ? baseInput.value.trim() : '';
    const model = modelInput ? modelInput.value.trim() : '';
    if (!baseUrl) {
      setApiKeySheetPricingStatus('请先填写接口地址（Base URL）。', 'error');
      try { baseInput?.focus(); } catch { /* ignore */ }
      return;
    }
    if (!model) {
      setApiKeySheetPricingStatus('请先选择默认模型再检测站点价。', 'error');
      try { modelInput?.focus(); } catch { /* ignore */ }
      return;
    }
    const key = keyInput ? keyInput.value.trim() : '';
    const group = ($('#apiKeySheetPricingGroup') && $('#apiKeySheetPricingGroup').value) || '';
    apiKeySheetState.detectingPricing = true;
    const btn = $('#apiKeySheetDetectPricing');
    if (btn) { btn.disabled = true; btn.textContent = '检测中…'; }
    setApiKeySheetPricingStatus('正在读取站点计价…', '');
    const seq = ++apiKeySheetState.billingSeq;
    try {
      const body = { baseUrl, model };
      if (group) body.group = group;
      if (key) body.key = key; else body.useCurrentKey = true;
      const data = await api('/api/deepseek-relay/pricing', { method: 'POST', body: JSON.stringify(body), timeout: 25000 });
      if (seq !== apiKeySheetState.billingSeq || apiKeySheetState.kind !== 'relay') return;
      if (data && data.ok && data.detected) {
        apiKeySheetState.billingDetected = data;
        setApiKeySheetPricingGroups(data.groups || [], data.pricing && data.pricing.group ? data.pricing.group : group);
        if (data.pricing) setApiKeySheetPricingStatus(formatPricingPreviewMobile(data.pricing), 'ok');
        else setApiKeySheetPricingStatus(data.error || '站点价目表里没有这个模型，可以改用手动填写单价。', 'error');
      } else {
        apiKeySheetState.billingDetected = null;
        setApiKeySheetPricingStatus((data && data.error) || '这个站点没有公开的计费接口，可以改用手动填写单价。', 'error');
      }
    } catch (e) {
      if (seq !== apiKeySheetState.billingSeq || apiKeySheetState.kind !== 'relay') return;
      apiKeySheetState.billingDetected = null;
      setApiKeySheetPricingStatus((e && e.message) || '获取站点计价失败，可以改用手动填写单价。', 'error');
    } finally {
      apiKeySheetState.detectingPricing = false;
      if (btn) { btn.disabled = apiKeySheetState.saving; btn.textContent = '检测站点价'; }
    }
  }

  function resetApiKeySheetModelChecks() {
    apiKeySheetState.modelChecksBase = '';
    const box = $('#apiKeySheetModelChecks');
    if (box) box.innerHTML = '';
    const wrap = $('#apiKeySheetModelChecksWrap');
    if (wrap) wrap.hidden = true;
    const count = $('#apiKeySheetModelChecksCount');
    if (count) count.textContent = '';
  }

  function updateApiKeySheetModelChecksCount() {
    const box = $('#apiKeySheetModelChecks');
    const count = $('#apiKeySheetModelChecksCount');
    if (!box || !count) return;
    const all = box.querySelectorAll('input[type="checkbox"]');
    const checked = box.querySelectorAll('input[type="checkbox"]:checked');
    count.textContent = all.length ? `已选 ${checked.length}/${all.length}` : '';
  }

  function setApiKeySheetModelOptions(models, preferred = '', opts = {}) {
    const select = $('#apiKeySheetModel');
    if (!select) return '';
    const unique = [];
    for (const raw of models || []) {
      const id = String(raw == null ? '' : raw).trim();
      if (id && !unique.includes(id)) unique.push(id);
    }
    const prev = String(preferred == null ? '' : preferred).trim();
    let chosen = prev && unique.includes(prev) ? prev : '';
    if (!chosen && unique.length) {
      chosen = (opts.preferFlash && unique.find(id => id.toLowerCase() === 'deepseek-flash')) || unique[0];
    }
    select.innerHTML = '';
    if (!unique.length) {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = opts.placeholder || '请先获取模型';
      select.appendChild(placeholder);
      select.value = '';
      renderApiKeySheetModelMenu();
      return '';
    }
    for (const id of unique) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id;
      select.appendChild(opt);
    }
    select.value = chosen;
    renderApiKeySheetModelMenu();
    return chosen;
  }

  function closeApiKeySheetModelMenu() {
    const menu = $('#apiKeySheetModelMenu');
    const trigger = $('#apiKeySheetModelTrigger');
    if (menu) menu.hidden = true;
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }

  function renderApiKeySheetModelMenu() {
    const select = $('#apiKeySheetModel');
    const menu = $('#apiKeySheetModelMenu');
    const trigger = $('#apiKeySheetModelTrigger');
    const valueEl = $('#apiKeySheetModelValue');
    if (!select || !menu || !trigger || !valueEl) return;
    const options = [...select.options].map(o => ({ value: o.value, text: o.textContent || '' }));
    const real = options.filter(o => o.value);
    const selected = select.value || '';
    const current = options.find(o => o.value === selected);
    const placeholder = options.find(o => !o.value);
    valueEl.textContent = current ? current.text : ((placeholder && placeholder.text) || '请先点击「获取模型」');
    trigger.disabled = !!apiKeySheetState.saving || real.length === 0;
    trigger.classList.toggle('placeholder', !current);
    if (!real.length) closeApiKeySheetModelMenu();
    menu.innerHTML = '';
    for (const opt of real) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'api-key-sheet-model-option';
      btn.setAttribute('role', 'option');
      btn.dataset.value = opt.value;
      btn.setAttribute('aria-selected', String(opt.value === selected));
      btn.title = opt.value;
      const label = document.createElement('span');
      label.className = 'api-key-sheet-model-option-label';
      label.textContent = opt.value;
      const check = document.createElement('span');
      check.className = 'api-key-sheet-model-option-check';
      check.textContent = '✓';
      btn.append(label, check);
      btn.addEventListener('click', () => {
        select.value = opt.value;
        closeApiKeySheetModelMenu();
        renderApiKeySheetModelMenu();
        select.dispatchEvent(new Event('change', { bubbles: true }));
        try { trigger.focus({ preventScroll: true }); } catch { /* ignore */ }
      });
      menu.appendChild(btn);
    }
  }

  function openApiKeySheetModelMenu() {
    const menu = $('#apiKeySheetModelMenu');
    const trigger = $('#apiKeySheetModelTrigger');
    if (!menu || !trigger || trigger.disabled) return;
    renderApiKeySheetModelMenu();
    if (trigger.disabled) return;
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    const selected = menu.querySelector('[aria-selected="true"]') || menu.querySelector('.api-key-sheet-model-option');
    if (selected) { try { selected.focus({ preventScroll: true }); } catch { /* ignore */ } }
  }

  function toggleApiKeySheetModelMenu() {
    const menu = $('#apiKeySheetModelMenu');
    if (!menu) return;
    if (menu.hidden) openApiKeySheetModelMenu();
    else closeApiKeySheetModelMenu();
  }

  function closeApiKeySheetCustomMenu(cfg) {
    const menu = $(cfg.menu);
    const trigger = $(cfg.trigger);
    if (menu) menu.hidden = true;
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }

  function closeApiKeySheetCustomMenus() {
    for (const cfg of API_KEY_SHEET_CUSTOM_SELECTS) closeApiKeySheetCustomMenu(cfg);
  }

  function renderApiKeySheetCustomSelect(cfg) {
    const select = $(cfg.select);
    const menu = $(cfg.menu);
    const trigger = $(cfg.trigger);
    const valueEl = $(cfg.value);
    if (!select || !menu || !trigger || !valueEl) return;
    const options = [...select.options];
    const current = options.find(o => o.value === select.value) || options[0];
    valueEl.textContent = current
      ? ((cfg.triggerLabels && cfg.triggerLabels[current.value]) || current.textContent || '')
      : '';
    trigger.title = current ? (current.textContent || '') : '';
    trigger.disabled = select.disabled || !!apiKeySheetState.saving || !options.length;
    if (trigger.disabled) closeApiKeySheetCustomMenu(cfg);
    menu.innerHTML = '';
    for (const opt of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'api-key-sheet-select-option';
      btn.setAttribute('role', 'option');
      btn.dataset.value = opt.value;
      btn.setAttribute('aria-selected', String(opt.value === select.value));
      btn.disabled = !!opt.disabled;
      btn.title = opt.title || opt.textContent || '';
      const label = document.createElement('span');
      label.className = 'api-key-sheet-select-option-label';
      label.textContent = opt.textContent || '';
      const check = document.createElement('span');
      check.className = 'api-key-sheet-select-option-check';
      check.textContent = '✓';
      btn.append(label, check);
      btn.addEventListener('click', () => {
        if (opt.disabled) return;
        select.value = opt.value;
        closeApiKeySheetCustomMenu(cfg);
        renderApiKeySheetCustomSelect(cfg);
        select.dispatchEvent(new Event('change', { bubbles: true }));
        try { trigger.focus({ preventScroll: true }); } catch { /* ignore */ }
      });
      menu.appendChild(btn);
    }
  }

  function syncApiKeySheetCustomSelects() {
    for (const cfg of API_KEY_SHEET_CUSTOM_SELECTS) renderApiKeySheetCustomSelect(cfg);
  }

  function openApiKeySheetCustomMenu(cfg) {
    const menu = $(cfg.menu);
    const trigger = $(cfg.trigger);
    if (!menu || !trigger || trigger.disabled) return;
    closeApiKeySheetModelMenu();
    for (const other of API_KEY_SHEET_CUSTOM_SELECTS) {
      if (other !== cfg) closeApiKeySheetCustomMenu(other);
    }
    renderApiKeySheetCustomSelect(cfg);
    if (trigger.disabled) return;
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    const rect = trigger.getBoundingClientRect();
    const box = (trigger.closest('.api-key-sheet') || document.documentElement).getBoundingClientRect();
    const spaceBelow = Math.min(window.innerHeight, box.bottom) - rect.bottom;
    const spaceAbove = rect.top - Math.max(0, box.top);
    menu.classList.toggle('drop-up', spaceBelow < Math.min(menu.scrollHeight, 220) + 12 && spaceAbove > spaceBelow);
    const selected = menu.querySelector('[aria-selected="true"]:not(:disabled)') || menu.querySelector('.api-key-sheet-select-option:not(:disabled)');
    if (selected) {
      try { selected.focus({ preventScroll: true }); } catch { /* ignore */ }
      menu.scrollTop = Math.max(0, selected.offsetTop - menu.clientHeight / 2 + selected.offsetHeight / 2);
    }
  }

  function toggleApiKeySheetCustomMenu(cfg) {
    const menu = $(cfg.menu);
    if (!menu) return;
    if (menu.hidden) openApiKeySheetCustomMenu(cfg);
    else closeApiKeySheetCustomMenu(cfg);
  }

  function bindApiKeySheetCustomSelect(cfg) {
    const trigger = $(cfg.trigger);
    const menu = $(cfg.menu);
    if (!trigger || !menu) return;
    trigger.addEventListener('click', () => toggleApiKeySheetCustomMenu(cfg));
    trigger.addEventListener('keydown', e => {
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.currentTarget.disabled) {
        e.preventDefault();
        openApiKeySheetCustomMenu(cfg);
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        closeApiKeySheetCustomMenu(cfg);
      }
    });
    menu.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeApiKeySheetCustomMenu(cfg);
        try { trigger.focus(); } catch { /* ignore */ }
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = [...menu.querySelectorAll('.api-key-sheet-select-option:not(:disabled)')];
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement);
        const next = e.key === 'ArrowDown'
          ? (idx + 1) % items.length
          : (idx <= 0 ? items.length - 1 : idx - 1);
        try { items[next].focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    });
  }

  function syncApiKeySheetModelSelectToChecks() {
    const checked = apiKeySheetCheckedModels();
    if (checked === null) return;
    setApiKeySheetModelOptions(checked, '', { placeholder: checked.length ? '' : '请先勾选模型' });
  }

  function renderApiKeySheetModelChecks(models, baseUrl = '') {
    const wrap = $('#apiKeySheetModelChecksWrap');
    const box = $('#apiKeySheetModelChecks');
    if (!wrap || !box) return;
    const unique = [];
    for (const raw of models || []) {
      const id = String(raw == null ? '' : raw).trim();
      if (id && !unique.includes(id)) unique.push(id);
    }
    box.innerHTML = '';
    if (!unique.length) { resetApiKeySheetModelChecks(); return; }
    for (const id of unique) {
      const label = document.createElement('label');
      label.className = 'api-key-sheet-model-check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = id;
      input.checked = true;
      input.addEventListener('change', () => {
        updateApiKeySheetModelChecksCount();
        syncApiKeySheetModelSelectToChecks();
      });
      const span = document.createElement('span');
      span.textContent = id;
      span.title = id;
      label.append(input, span);
      box.appendChild(label);
    }
    apiKeySheetState.modelChecksBase = String(baseUrl || '').trim();
    wrap.hidden = false;
    updateApiKeySheetModelChecksCount();
  }

  function setApiKeySheetModelChecksAll(checked) {
    const box = $('#apiKeySheetModelChecks');
    if (!box) return;
    for (const input of box.querySelectorAll('input[type="checkbox"]')) input.checked = !!checked;
    updateApiKeySheetModelChecksCount();
    syncApiKeySheetModelSelectToChecks();
  }

  function apiKeySheetCheckedModels() {
    const box = $('#apiKeySheetModelChecks');
    if (!box) return null;
    const inputs = [...box.querySelectorAll('input[type="checkbox"]')];
    if (!inputs.length) return null;
    return inputs.filter(input => input.checked).map(input => input.value);
  }

  function syncApiKeySheetModelChecksFromBase() {
    const baseInput = $('#apiKeySheetBaseUrl');
    if (apiKeySheetState.modelChecksBase) {
      const base = baseInput ? baseInput.value.trim().replace(/\/+$/, '') : '';
      const saved = apiKeySheetState.modelChecksBase.trim().replace(/\/+$/, '');
      if (base !== saved) {
        resetApiKeySheetModelChecks();
        setApiKeySheetModelOptions([], '', { placeholder: '请先点击「获取模型」' });
      }
    }
  }

  function setApiKeySheetSaving(saving) {
    apiKeySheetState.saving = saving;
    const save = $('#apiKeySheetSave');
    if (!save) return;
    save.disabled = saving;
    save.textContent = saving ? '正在验证…' : '保存并验证';
    for (const id of ['#apiKeySheetCancel', '#apiKeySheetClose', '#apiKeySheetInput', '#apiKeySheetShow',
      '#apiKeySheetKindOfficial', '#apiKeySheetKindRelay', '#apiKeySheetBaseUrl', '#apiKeySheetModel', '#apiKeySheetFetchModels',
      '#apiKeySheetBillingMode', '#apiKeySheetDetectPricing', '#apiKeySheetPricingGroup', '#apiKeySheetRateInput',
      '#apiKeySheetRateCacheRead', '#apiKeySheetRateCacheWrite', '#apiKeySheetRateOutput', '#apiKeySheetRateCurrency',
      '#apiKeySheetMultiplierInput', '#apiKeySheetModelsAll', '#apiKeySheetModelsNone']) {
      const node = $(id);
      if (node) {
        node.disabled = saving || (id === '#apiKeySheetFetchModels' && apiKeySheetState.fetchingModels) ||
          (id === '#apiKeySheetDetectPricing' && apiKeySheetState.detectingPricing);
      }
    }
    renderApiKeySheetModelMenu();
    syncApiKeySheetCustomSelects();
  }

  function updateApiKeySheetHintText() {
    const note = $('#apiKeySheetNote');
    const input = $('#apiKeySheetInput');
    if (!note || !input) return;
    const info = apiKeySheetState.info;
    const relay = apiKeySheetState.kind === 'relay';
    const configured = !!(info && info.configured);
    const currentRelay = configured && info.provider === 'relay';
    const hint = configured && info.hint ? '（' + info.hint + '）' : '';
    if (relay) {
      if (currentRelay) {
        note.textContent = '当前正在使用非官方 Key' + hint + '；修改地址/模型或粘贴新 Key 会保存并切换为当前使用，留空 Key 可直接更新计费设置；密钥只保存在本机。';
        input.placeholder = '已保存' + hint + '，粘贴新 Key 添加并切换';
      } else {
        note.textContent = configured
          ? '当前已保存官方 Key' + hint + '，粘贴非官方 Key 会添加并切换为当前使用；密钥只保存在本机。'
          : '密钥只保存在本机；验证和调用时会发送给所填写的接口地址。';
        input.placeholder = 'sk-...';
      }
    } else if (configured && !currentRelay) {
      note.textContent = '当前已保存 DeepSeek API Key' + hint + '，粘贴新的 Key 会添加并切换为当前使用；密钥只保存在本机。';
      input.placeholder = '已保存' + hint + '，粘贴新 Key 添加并切换';
    } else if (currentRelay) {
      note.textContent = '当前正在使用非官方 Key' + hint + '；粘贴官方 Key 会添加并切换为当前使用，密钥只保存在本机。';
      input.placeholder = 'sk-...';
    } else {
      note.textContent = '密钥只保存在本机；验证和调用时会发送给 DeepSeek。';
      input.placeholder = 'sk-...';
    }
  }

  function setApiKeySheetKind(kind, opts = {}) {
    const value = kind === 'relay' ? 'relay' : 'official';
    apiKeySheetState.kind = value;
    if (opts.user) {
      apiKeySheetState.touchedKind = true;
      setApiKeySheetStatus('', '');
    }
    for (const [id, active] of [['#apiKeySheetKindOfficial', value === 'official'], ['#apiKeySheetKindRelay', value === 'relay']]) {
      const btn = $(id);
      if (!btn) continue;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const [id, show] of [['#apiKeySheetOfficialBlock', value === 'official'],
      ['#apiKeySheetRelayBlock', value === 'relay'], ['#apiKeySheetRelayFields', value === 'relay']]) {
      const node = $(id);
      if (node) node.hidden = !show;
    }
    updateApiKeySheetHintText();
  }

  async function refreshApiKeySheetHint() {
    const seq = apiKeySheetState.seq;
    try {
      const info = IS_PHONE_LOCAL ? phoneKeyInfo() : await api('/api/deepseek-key');
      if (seq !== apiKeySheetState.seq) return;
      apiKeySheetState.info = info || null;
      // 当前正在使用非官方 Key：默认切到非官方页，并带出已保存的地址和模型
      if (info && info.configured && info.provider === 'relay' && !apiKeySheetState.touchedKind && apiKeySheetState.kind !== 'relay') {
        const baseInput = $('#apiKeySheetBaseUrl');
        if (baseInput && !baseInput.value.trim() && info.baseUrl) baseInput.value = info.baseUrl;
        const infoModels = Array.isArray(info.models) && info.models.length ? info.models : (info.model ? [info.model] : []);
        renderApiKeySheetModelChecks(infoModels, info.baseUrl || '');
        setApiKeySheetModelOptions(infoModels, info.model || '', { preferFlash: true, placeholder: '请先点击「获取模型」' });
        fillApiKeySheetBillingForm(info.billing);
        setApiKeySheetKind('relay');
      } else {
        updateApiKeySheetHintText();
      }
    } catch { /* 读不到已保存状态时保留默认提示 */ }
  }

  /** 手机本机模式的 API Key 由 App 原生配置管理：让原生打开「手机端配置」窗口 */
  function openNativeApiKeySettings() {
    if (!IS_PHONE_LOCAL) return false;
    const bridge = window.AndroidDownloads;
    if (bridge && typeof bridge.openApiKeySettings === 'function') {
      try { if (bridge.openApiKeySettings()) return true; } catch { /* 退回下方提示 */ }
    }
    return false;
  }

  function openApiKeyEntry(opts = {}) {
    if (IS_PHONE_LOCAL) {
      // 新版 App 与连接电脑端共用同一个网页添加弹窗；老版本 App 仍回退到原生配置窗口
      if (phoneCanUseWebKeySheet()) { openApiKeySheet(opts); return; }
      if (openNativeApiKeySettings()) return;
      toast('请在 App 主页「设置 → API Key 与模型」中填写 DeepSeek API Key', 'err');
      return;
    }
    openApiKeySheet(opts);
  }

  /** App 原生「手机端配置」保存并同步到本机服务后回调 */
  window.__wbApiKeySaved = function () {
    resetBalanceQuery();
    const info = phoneKeyInfo();
    if (IS_PHONE_LOCAL) {
      void loadBalanceKeys(true);
      void loadBalance(true);
      // 先把原生保存的计费/模型元数据同步给本机服务端，再刷新页面使用的模型列表与站点价
      void syncPhoneRelayMeta(info).then(() => {
        loadBoot().catch(() => {});
        syncRelayPricingMobile(true);
      });
    } else {
      loadBoot().catch(() => {});
      syncRelayPricingMobile(true);
    }
    toast(info && info.provider === 'relay' ? '非官方 API Key 已保存，可以开始使用了' : 'API Key 已保存，可以开始使用了', '');
  };

  /** 手机本机页 App 设置里的「API Key 与模型」：页面可用时直接打开与电脑端一致的网页弹窗 */
  window.__wbOpenApiKeySheetFromNative = function () {
    if (!phoneCanUseWebKeySheet()) return false;
    try { openApiKeySheet({}); return true; } catch { return false; }
  };

  function openApiKeySheet(opts = {}) {
    const sheet = $('#apiKeySheet');
    if (!sheet) return;
    apiKeySheetState.onSaved = typeof opts.onSaved === 'function' ? opts.onSaved : null;
    apiKeySheetState.seq++;
    apiKeySheetState.touchedKind = false;
    apiKeySheetState.info = null;
    apiKeySheetState.fetchingModels = false;
    const input = $('#apiKeySheetInput');
    if (!input) return;
    input.value = '';
    input.type = 'password';
    input.placeholder = 'sk-...';
    const baseInput = $('#apiKeySheetBaseUrl');
    if (baseInput) baseInput.value = '';
    setApiKeySheetModelOptions([], '', { placeholder: '请先点击「获取模型」' });
    const fetchBtn = $('#apiKeySheetFetchModels');
    if (fetchBtn) fetchBtn.textContent = '获取模型';
    const show = $('#apiKeySheetShow');
    if (show) { show.setAttribute('aria-pressed', 'false'); show.textContent = '显示'; }
    setApiKeySheetKind('official');
    resetApiKeySheetModelChecks();
    resetApiKeySheetBillingForm();
    setApiKeySheetSaving(false);
    setApiKeySheetStatus('', '');
    sheet.hidden = false;
    refreshApiKeySheetHint();
  }

  function closeApiKeySheet() {
    const sheet = $('#apiKeySheet');
    if (!sheet || sheet.hidden) return;
    sheet.hidden = true;
    closeApiKeySheetModelMenu();
    closeApiKeySheetCustomMenus();
    apiKeySheetState.onSaved = null;
    apiKeySheetState.info = null;
    apiKeySheetState.seq++;
    const input = $('#apiKeySheetInput');
    if (input) input.value = '';
  }

  async function fetchApiKeySheetModels() {
    if (apiKeySheetState.saving || apiKeySheetState.fetchingModels) return;
    const baseInput = $('#apiKeySheetBaseUrl');
    const modelInput = $('#apiKeySheetModel');
    const keyInput = $('#apiKeySheetInput');
    const baseUrl = baseInput.value.trim();
    const key = keyInput.value.trim();
    if (!baseUrl) {
      setApiKeySheetStatus('请先填写接口地址（Base URL）。', 'error');
      try { baseInput.focus(); } catch { /* ignore */ }
      return;
    }
    if (!key) {
      setApiKeySheetStatus('请先填写 API Key，再获取模型。', 'error');
      try { keyInput.focus(); } catch { /* ignore */ }
      return;
    }
    apiKeySheetState.fetchingModels = true;
    let autoDetect = false;
    const btn = $('#apiKeySheetFetchModels');
    if (btn) { btn.disabled = true; btn.textContent = '获取中…'; }
    setApiKeySheetStatus('正在获取模型列表…', '');
    try {
      let data;
      if (IS_PHONE_LOCAL) {
        data = await phoneBridgeCall('fetchRelayModels', baseUrl, key);
        if (!data || data.ok === false) throw new Error((data && (data.error || data.message)) || '获取模型列表失败，请稍后重试。');
      } else {
        data = await api('/api/deepseek-relay/models', { method: 'POST', body: JSON.stringify({ baseUrl, key }), timeout: 25000 });
      }
      const sheet = $('#apiKeySheet');
      if (!sheet || sheet.hidden || apiKeySheetState.kind !== 'relay') return;
      const models = Array.isArray(data && data.models) ? data.models.filter(m => typeof m === 'string' && m) : [];
      if (!models.length) {
        setApiKeySheetStatus('接口没有返回可用模型，请检查接口地址或 Key。', 'error');
        return;
      }
      const previous = modelInput ? modelInput.value.trim() : '';
      renderApiKeySheetModelChecks(models, baseUrl);
      apiKeySheetState.modelChecksBase = String(baseUrl || '').trim();
      // 列表里有 deepseek-flash 且原来没选模型时默认选它；否则保留原选择或选第一个
      const chosen = setApiKeySheetModelOptions(models, previous, { preferFlash: true });
      const picked = !previous || !models.includes(previous) ? chosen : '';
      const mode = ($('#apiKeySheetBillingMode') && $('#apiKeySheetBillingMode').value) || 'auto';
      autoDetect = mode === 'auto' && !!modelInput.value.trim();
      setApiKeySheetStatus(picked
        ? '已获取 ' + models.length + ' 个模型，已默认选用 ' + picked + '，全部模型已勾选。'
        : '已获取 ' + models.length + ' 个模型，已全部勾选。', 'ok');
    } catch (e) {
      const sheet = $('#apiKeySheet');
      if (sheet && !sheet.hidden && apiKeySheetState.kind === 'relay') {
        setApiKeySheetStatus(e.message || '获取模型列表失败，请稍后重试。', 'error');
      }
    } finally {
      apiKeySheetState.fetchingModels = false;
      if (btn) { btn.disabled = apiKeySheetState.saving; btn.textContent = '获取模型'; }
      const sheet = $('#apiKeySheet');
      if (autoDetect && sheet && !sheet.hidden && apiKeySheetState.kind === 'relay') {
        void detectApiKeySheetPricing();
      }
    }
  }

  async function submitApiKeySheet() {
    if (apiKeySheetState.saving) return;
    const relay = apiKeySheetState.kind === 'relay';
    const input = $('#apiKeySheetInput');
    if (!input) return;
    const key = input.value.trim();
    let payload = { key };
    let billingOnly = false;
    let checkedModels = null;
    let infoSnapshot = null;
    if (relay) {
      const baseInput = $('#apiKeySheetBaseUrl');
      const modelInput = $('#apiKeySheetModel');
      const baseUrl = baseInput.value.trim();
      let model = modelInput.value.trim();
      const rawChecked = apiKeySheetCheckedModels();
      const normBase = v => String(v || '').trim().replace(/\/+$/, '');
      const checksBase = apiKeySheetState.modelChecksBase;
      const checked = rawChecked && (!checksBase || normBase(checksBase) === normBase(baseUrl)) ? rawChecked : null;
      checkedModels = checked;
      if (checked) {
        if (!checked.length) {
          setApiKeySheetStatus('请至少勾选一个支持的模型。', 'error');
          return;
        }
        if (!checked.includes(model)) {
          if (checked.length === 1) {
            model = checked[0];
            modelInput.value = model;
            renderApiKeySheetModelMenu();
          } else if (model) {
            setApiKeySheetStatus('默认模型 ID 需要包含在已勾选的模型里，请从列表里选择默认模型，或取消勾选其他模型。', 'error');
            try { modelInput.focus(); } catch { /* ignore */ }
            return;
          } else {
            model = checked[0];
            modelInput.value = model;
          }
        }
      }
      if (!key) {
        const info = apiKeySheetState.info;
        if (info && info.provider === 'relay' && baseUrl && model &&
            baseUrl === info.baseUrl && model === info.model) {
          infoSnapshot = info;
          const collected = collectApiKeySheetBilling();
          if (collected.error) { setApiKeySheetStatus(collected.error, 'error'); return; }
          billingOnly = true;
          payload = { billing: collected.billing };
          const savedModels = Array.isArray(info.models) && info.models.length ? info.models : [info.model];
          if (checked && (checked.length !== savedModels.length || checked.some(id => !savedModels.includes(id)))) {
            payload.models = checked;
          }
        } else {
          setApiKeySheetStatus('请先粘贴 API Key。', 'error');
          try { input.focus(); } catch { /* ignore */ }
          return;
        }
      } else {
        if (key.length > 512 || /[\s\u0000-\u001f\u007f]/.test(key)) {
          setApiKeySheetStatus('Key 格式看起来不对：不能包含空格或换行。', 'error');
          try { input.focus(); input.select(); } catch { /* ignore */ }
          return;
        }
        if (!baseUrl) {
          setApiKeySheetStatus('请填写接口地址（Base URL）。', 'error');
          try { baseInput.focus(); } catch { /* ignore */ }
          return;
        }
        if (!model) {
          setApiKeySheetStatus('请选择默认模型 ID。', 'error');
          try { modelInput.focus(); } catch { /* ignore */ }
          return;
        }
        payload = { key, provider: 'relay', baseUrl, model };
        if (checked && checked.length > 1) payload.models = checked;
        const collected = collectApiKeySheetBilling();
        if (collected.error) { setApiKeySheetStatus(collected.error, 'error'); return; }
        const billing = collected.billing;
        if (!(billing && billing.mode === 'auto' && !billing.group)) payload.billing = billing;
      }
    } else if (!key) {
      setApiKeySheetStatus('请先粘贴 API Key。', 'error');
      try { input.focus(); } catch { /* ignore */ }
      return;
    } else if (key.length > 512 || !/^sk-[A-Za-z0-9_-]{10,}$/.test(key)) {
      setApiKeySheetStatus('Key 格式看起来不对，DeepSeek 的 Key 通常以 sk- 开头。', 'error');
      try { input.focus(); input.select(); } catch { /* ignore */ }
      return;
    }
    setApiKeySheetSaving(true);
    setApiKeySheetStatus(billingOnly ? '正在保存计费设置…' : '正在验证并保存…', '');
    try {
      let data;
      if (IS_PHONE_LOCAL) {
        if (billingOnly) {
          const info = infoSnapshot;
          const savedModels = payload.models && payload.models.length ? payload.models
            : (Array.isArray(info && info.models) && info.models.length ? info.models : [info && info.model || '']);
          data = await phoneBridgeCall('updateRelayBilling', JSON.stringify(savedModels.filter(Boolean)),
            JSON.stringify(payload.billing || { mode: 'auto' }));
        } else {
          const sendModels = relay ? (checkedModels && checkedModels.length ? checkedModels : (payload.model ? [payload.model] : [])) : [];
          data = await phoneBridgeCall('saveApiKey', key,
            relay ? 'relay' : 'official',
            relay ? payload.baseUrl : '',
            relay ? payload.model : '',
            relay ? JSON.stringify(sendModels) : '',
            relay ? JSON.stringify(payload.billing || { mode: 'auto' }) : '');
        }
        if (!data || data.ok === false) {
          throw new Error((data && (data.message || data.error)) || (billingOnly ? '保存计费设置失败，请稍后重试。' : '保存 API Key 失败，请稍后重试。'));
        }
        if (relay) await syncPhoneRelayMeta(phoneKeyInfo() || data);
      } else if (billingOnly) {
        data = await api('/api/deepseek-key/billing', { method: 'POST', body: JSON.stringify(payload), timeout: 20000 });
      } else {
        data = await api('/api/deepseek-key', { method: 'POST', body: JSON.stringify(payload), timeout: 50000 });
      }
      const onSaved = apiKeySheetState.onSaved;
      const noBalance = !relay && !!(data && data.state === 'NoBalance');
      const balanceText = data && data.balance ? '（当前余额：' + data.balance + '）' : '';
      setApiKeySheetSaving(false);
      closeApiKeySheet();
      toast(billingOnly
        ? '计费设置已更新'
        : (relay
          ? '非官方 API Key 已保存，可以开始使用了'
          : (noBalance ? 'API Key 已保存，但账户余额不足，请先充值' + balanceText : 'API Key 已保存，可以开始使用了')), noBalance ? 'err' : '');
      // 旧 Key 的余额查询可能还没回来：作废它，重新打开余额卡片时按新 Key 查询
      resetBalanceQuery();
      if (IS_PHONE_LOCAL) {
        void loadBalanceKeys(true);
        void loadBalance(true);
      }
      try { await loadBoot(); } catch { /* ignore */ }
      syncRelayPricingMobile(true);
      if (onSaved) { try { onSaved(data); } catch (e) { console.error(e); } }
    } catch (e) {
      const sheet = $('#apiKeySheet');
      if (!sheet || sheet.hidden) return;
      setApiKeySheetSaving(false);
      setApiKeySheetStatus(e.message || '保存 API Key 失败，请稍后重试。', 'error');
      try { input.focus(); input.select(); } catch { /* ignore */ }
    }
  }

  function saveFolderCollapsed() {
    try {
      localStorage.setItem('m.collapsedFolders', JSON.stringify([...S.collapsedFolders]));
    } catch { /* ignore */ }
  }

  function loadFolderCollapsed() {
    try {
      S.collapsedFolders = new Set(JSON.parse(localStorage.getItem('m.collapsedFolders') || '[]'));
    } catch {
      S.collapsedFolders = new Set();
    }
  }

  // 弹层打开时压一条 history；返回键先关弹层，不直接退页面。
  const sheetStack = [];
  let sheetObserver = null;
  let sheetHistoryCleanup = false;
  let pendingSheetPush = null;

  function setupSheetBackHandling() {
    if (sheetObserver) return;
    const els = [...document.querySelectorAll('.sheet')];
    const viewer = document.getElementById('imgViewer');
    if (viewer) els.push(viewer);
    if ($('#tableViewer')) els.push($('#tableViewer'));
    sheetObserver = new MutationObserver(records => {
      for (const r of records) {
        const el = r.target;
        if (!el || !el.id) continue;
        if (el !== viewer) el.classList.toggle('over-image-viewer', !el.hidden && sheetStack.includes(viewer));
        if (el.hidden) {
          const i = sheetStack.lastIndexOf(el);
          if (i >= 0) sheetStack.splice(i, 1);
          if (!sheetHistoryCleanup && history.state && history.state.sheet === el.id) {
            sheetHistoryCleanup = true;
            setTimeout(() => {
              try { history.back(); } catch { sheetHistoryCleanup = false; }
            }, 0);
          }
        } else if (!sheetStack.includes(el)) {
          sheetStack.push(el);
          if (sheetHistoryCleanup) {
            // 上一个弹层关闭时的 history.back() 还没完成，等 popstate 后再入栈，
            // 否则新弹层会把回退项顶掉，历史栈多一层、返回要按两次
            pendingSheetPush = el.id;
          } else {
            try {
              history.pushState({ ...(history.state || {}), sheet: el.id }, '');
            } catch { /* ignore */ }
          }
        }
      }
    });
    els.forEach(el => sheetObserver.observe(el, { attributes: true, attributeFilter: ['hidden'] }));
  }

  function closeTopSheetFromHistory() {
    if (!sheetStack.length) return false;
    const top = sheetStack.pop();
    if (top.id === 'tableViewer') closeTableViewer();
    else if (top.id === 'imgViewer') closeImageViewer();
    else if (top.id === 'diffSheet') closeDiffSheet();
    else if (top.id === 'folderSheet') closeFolderPicker();
    else if (top.id === 'newFolderSheet') closeNewFolderDialog();
    else if (top.id === 'agentSheet') closeAgentSheet();
    else if (top.id === 'statusSheet') closeStatusSheet();
    else if (top.id === 'mobileQuoteNote') closeMobileQuoteNote();
    else if (top.id === 'balancePopover') closeBalancePopover();
    else if (top.id === 'confirmKeySwitch') resolveKeySwitchConfirm(false);
    else if (top.id === 'confirmKeyDelete') resolveKeyDeleteConfirm(false);
    else if (top.id === 'confirmCloudUpload') resolveCloudUploadConfirm(false);
    else top.hidden = true;
    return true;
  }

  function convTime(iso) {
    const d = iso ? new Date(iso) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toTimeString().slice(0, 5);
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return '昨天';
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  function convMatchesFilter(c, filter) {
    if (filter === 'running') return listActivity.get(c.id) === 'running';
    if (filter === 'waiting') return !!c.waiting;
    return true;
  }

  function emptyState(query, filter) {
    const q = String(query || '').trim();
    if (q) {
      return `<div class="empty-state"><div class="empty-art" aria-hidden="true"><svg class="empty-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="10" cy="10" r="6.75"/><path d="m15 15 5.5 5.5"/></svg></div>` +
        `<div class="empty-title">没有匹配的对话</div>` +
        `<div class="empty-sub">换个关键词，或清空搜索</div></div>`;
    }
    const logo = `<div class="empty-art logo" aria-hidden="true">${PROCESS_STAR_SVG}</div>`;
    if (filter !== 'all') {
      return `<div class="empty-state">${logo}` +
        `<div class="empty-title">这个筛选下没有对话</div>` +
        `<button type="button" class="empty-act" data-empty-act="all">看全部对话</button></div>`;
    }
    return `<div class="empty-state">${logo}` +
      `<div class="empty-title">还没有对话</div>` +
      `<div class="empty-sub">选一个工作文件夹，让 Claude 开始干活</div>` +
      `<button type="button" class="empty-act primary" data-empty-act="new">新建对话</button></div>`;
  }

  function listStatusIcon(state) {
    const label = state === 'running' ? '正在运行' : '有未读结果';
    return `<span class="list-state" role="img" aria-label="${label}"><i class="list-${state}" aria-hidden="true"></i></span>`;
  }

  function conversationRow(c, cwd, pattern = null) {
    const state = listActivity.get(c.id);
    const row = el('button', 'conv-row' + (state ? ' with-state' : '') + (state === 'running' ? ' running' : ''));
    row.type = 'button';
    row.dataset.convId = c.id;
    row.setAttribute('aria-haspopup', 'dialog');
    const waiting = c.waiting ? '<span class="badge wait">待确认</span>' : '';
    row.innerHTML =
      (state ? listStatusIcon(state) : '') +
      `<div class="conv-top">` +
      `<span class="conv-title">${searchMarkText(c.title || '未命名对话', pattern)}</span>` +
      (state ? '' : `<span class="conv-time">${escapeHtml(convTime(c.updatedAt))}</span>`) + '</div>' +
      `<div class="conv-sub">${state ? waiting : ''}<span class="conv-preview">${searchMarkText(c.preview || '', pattern)}</span>${state ? '' : waiting}</div>`;
    let pressTimer = 0;
    let longPressed = false;
    let pressX, pressY;
    const clearPress = () => clearTimeout(pressTimer);
    const showActions = () => {
      clearPress();
      if (!row.isConnected) return;
      longPressed = true;
      openConvActions(row, c, cwd);
    };
    row.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button !== 0) return;
      longPressed = false;
      pressX = e.clientX;
      pressY = e.clientY;
      clearPress();
      pressTimer = setTimeout(showActions, 550);
    });
    row.addEventListener('pointermove', e => {
      if (Math.abs(e.clientX - pressX) > 10 || Math.abs(e.clientY - pressY) > 10) clearPress();
    });
    for (const name of ['pointerup', 'pointercancel', 'pointerleave']) row.addEventListener(name, clearPress);
    row.addEventListener('contextmenu', e => e.preventDefault());
    row.onkeydown = e => {
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault();
        showActions();
        $('#convPin').focus();
      }
    };
    row.onclick = e => {
      if (longPressed) {
        longPressed = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      openConv(c.id);
    };
    return row;
  }

  let folderOrder = { revision: 0, paths: [] };
  let folderTouch = null;
  let filterTouch = null;
  let listRenderDeferred = false;

  function applyFolderOrder(order) {
    if (!order || !Number.isSafeInteger(order.revision) || !Array.isArray(order.paths) ||
        order.revision <= folderOrder.revision) return false;
    folderOrder = order;
    return true;
  }

  function orderedConversationFolders() {
    const folders = S.boot?.folders || [];
    if (!folderOrder.paths.length) return folders;
    const known = new Map(folders.map(f => [folderKey(f.path), f]));
    const ranked = new Set(folderOrder.paths.map(path => known.get(folderKey(path))).filter(Boolean));
    const ordered = [...ranked];
    let index = 0;
    // 新发现的目录沿用服务端的原位置，已排序目录只交换各自占用的位置。
    return folders.map(f => ranked.has(f) ? ordered[index++] : f);
  }

  async function reorderFolder(from, target, after) {
    try {
      const { order } = await api('/api/folder/order', {
        method: 'PATCH', body: JSON.stringify({ from, target, after })
      });
      if (!order || !Array.isArray(order.paths)) throw new Error('当前服务未确认文件夹排序，请检查工作台版本');
      if (applyFolderOrder(order)) renderList();
    } catch (err) { toast(err.message, 'err'); }
  }

  function bindFolderSorting(box) {
    let frame = 0;
    const screen = box.closest('.screen');
    const inListScreen = (g, list) => {
      const bounds = screen.getBoundingClientRect();
      return g.x >= list.left && g.x < list.right && g.y >= bounds.top && g.y < bounds.bottom;
    };
    const updateTarget = () => {
      const g = folderTouch;
      const list = box.getBoundingClientRect();
      let target = null;
      if (inListScreen(g, list)) {
        // Extend the first and last drop zones through the pinned area and empty space.
        if (g.y < list.top || g.y < g.first.getBoundingClientRect().top) {
          target = g.first;
          g.after = false;
        } else if (g.y >= list.bottom || g.y >= g.last.getBoundingClientRect().bottom) {
          target = g.last;
          g.after = true;
        } else {
          target = document.elementFromPoint(g.x, g.y)?.closest('#convList section[data-folder-path]');
          if (target) {
            const r = target.querySelector('.folder-head').getBoundingClientRect();
            g.after = g.y >= r.top + r.height / 2;
          }
        }
        if (target === g.section) target = null;
      }
      if (g.target && g.target !== target) delete g.target.dataset.folderInsert;
      g.target = target;
      if (target) target.dataset.folderInsert = g.after ? 'after' : 'before';
    };
    const scrollAtEdge = () => {
      frame = 0;
      const g = folderTouch;
      if (!g?.ghost) return;
      const r = box.getBoundingClientRect();
      if (!inListScreen(g, r)) return;
      const edge = Math.min(48, r.height / 2);
      const y = Math.max(r.top, Math.min(r.bottom, g.y));
      const step = Math.max(0, y - (r.bottom - edge)) - Math.max(0, (r.top + edge) - y);
      if (!step) return;
      const previous = box.scrollTop;
      box.scrollTop += Math.sign(step) * Math.ceil(Math.abs(step) / 4);
      if (box.scrollTop === previous) return;
      updateTarget();
      frame = requestAnimationFrame(scrollAtEdge);
    };
    function finish(commit, point) {
      const g = folderTouch;
      if (!g) return;
      if (commit && g.moved && point) {
        g.x = point.clientX;
        g.y = point.clientY;
        updateTarget();
      }
      folderTouch = null;
      clearTimeout(g.timer);
      cancelAnimationFrame(frame);
      frame = 0;
      if (g.ghost) {
        g.ghost.remove();
        g.section.classList.remove('sorting-folder');
        if (g.target) delete g.target.dataset.folderInsert;
        if (commit && g.target) void reorderFolder(g.section.dataset.folderPath, g.target.dataset.folderPath, g.after);
      }
      if (listRenderDeferred) renderList();
    }
    box.addEventListener('touchstart', e => {
      if (folderTouch) finish(false);
      if (e.touches.length !== 1) return;
      const head = e.target.closest('button.folder-head');
      const section = head?.closest('section[data-folder-path]');
      if (!section) return;
      const sections = box.querySelectorAll(':scope > section[data-folder-path]');
      if (sections.length < 2) return;
      const touch = e.touches[0];
      const g = { section, first: sections[0], last: sections[sections.length - 1],
        x: touch.clientX, y: touch.clientY, target: null, ghost: null };
      folderTouch = g;
      g.timer = setTimeout(() => {
        const r = head.getBoundingClientRect();
        g.offsetY = g.y - r.top;
        g.ghost = head.cloneNode(true);
        g.ghost.setAttribute('aria-hidden', 'true');
        g.ghost.tabIndex = -1;
        g.ghost.classList.add('folder-drag-preview');
        Object.assign(g.ghost.style, { left: r.left + 'px', top: '0', width: r.width + 'px', transform: 'translateY(' + r.top + 'px)' });
        document.body.appendChild(g.ghost);
        section.classList.add('sorting-folder');
      }, 480);
    }, { passive: true });
    // 快速滑动保持原生惯性滚动；只有长按已触发，才接管手指的后续移动。
    box.addEventListener('touchmove', e => {
      const g = folderTouch;
      if (!g) return;
      if (e.touches.length !== 1) { finish(false); return; }
      const touch = e.touches[0];
      if (!g.ghost) {
        if (Math.hypot(touch.clientX - g.x, touch.clientY - g.y) > 8) finish(false);
        return;
      }
      if (!e.cancelable) { finish(false); return; }
      e.preventDefault();
      g.moved = true;
      g.x = touch.clientX;
      g.y = touch.clientY;
      g.ghost.style.transform = 'translateY(' + (g.y - g.offsetY) + 'px)';
      updateTarget();
      if (!frame) frame = requestAnimationFrame(scrollAtEdge);
    }, { passive: false });
    box.addEventListener('touchend', e => {
      if (folderTouch?.ghost) e.preventDefault();
      finish(e.touches.length === 0, e.changedTouches[0]);
    }, { passive: false });
    box.addEventListener('touchcancel', () => finish(false));
    box.addEventListener('contextmenu', e => {
      if (e.target.closest('button.folder-head')) e.preventDefault();
    });
    window.addEventListener('pagehide', () => finish(false));
    document.addEventListener('visibilitychange', () => { if (document.hidden) finish(false); });
  }

  /** 与电脑端一致的搜索高亮：只保留首个命中附近的文字，命中部分用 mark 标出。 */
  function searchPattern(q) {
    if (!q) return null;
    return new RegExp('(' + q.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&') + ')', 'iu');
  }

  function searchMarkText(text, pattern) {
    if (!pattern) return escapeHtml(text);
    const index = text.search(pattern);
    if (index < 0) return escapeHtml(text);
    // 命中位置太靠后时截取前文，保证窄屏列表里也能看到命中词。
    const prefix = Array.from(text.slice(0, index));
    const snippet = prefix.length > 9 ? '…' + prefix.slice(-5).join('') + text.slice(index) : text;
    return snippet.split(pattern).map((part, i) =>
      i % 2 ? '<mark>' + escapeHtml(part) + '</mark>' : escapeHtml(part)).join('');
  }

  function paintConversationList(box, filter) {
    if (!S.boot) return; // 首个有效快照前保留重试入口，避免显示“还没有对话”。
    box.innerHTML = '';
    const q = ($('#searchInput').value || '').trim();
    const pattern = searchPattern(q);
    let total = 0;

    const folders = orderedConversationFolders();
    const matches = c => convMatchesFilter(c, filter) && (!pattern ||
      pattern.test(c.title || '未命名对话') || pattern.test(c.preview || ''));
    const pinsById = new Map();
    for (const folder of folders) {
      for (const c of folder.conversations || []) {
        if (c.pinned && !pinsById.has(c.id)) pinsById.set(c.id, { c, cwd: folder.path });
      }
    }
    const pinned = [...pinsById.values()].filter(({ c }) => matches(c));
    if (pinned.length) {
      pinned.sort((a, b) => (Number(b.c.pinnedAt) || 0) - (Number(a.c.pinnedAt) || 0) ||
        String(a.c.id).localeCompare(String(b.c.id)));
      const section = el('section', 'folder pinned-section');
      section.setAttribute('aria-label', '已置顶');
      const head = el('div', 'folder-head-sticky');
      const label = el('div', 'folder-head');
      label.innerHTML = '<span class="fname">置顶</span><span class="fcount">' + pinned.length + '</span>';
      head.appendChild(label);
      section.appendChild(head);
      const body = el('div', 'folder-body');
      for (const { c, cwd } of pinned) body.appendChild(conversationRow(c, cwd, pattern));
      section.appendChild(body);
      box.appendChild(section);
      total += pinned.length;
    }
    for (const folder of folders) {
      const convs = (folder.conversations || []).filter(c => !pinsById.has(c.id) && matches(c));
      if (!convs.length) continue;
      total += convs.length;

      const sec = el('section', 'folder');
      if (folder.path) sec.dataset.folderPath = folder.path;
      const key = folder.path || folder.name;
      const collapsed = !q && S.collapsedFolders.has(key);
      let state = '';
      if (collapsed) {
        for (const c of folder.conversations || []) {
          const status = listActivity.get(c.id);
          if (status === 'running') { state = status; break; }
          if (status === 'unread') state = status;
        }
      }
      const head = el('button', 'folder-head');
      head.type = 'button';
      head.setAttribute('aria-expanded', String(!collapsed));
      head.innerHTML =
        `<span class="chev">${collapsed ? '▸' : '▾'}</span>` +
        `<span class="fname">${escapeHtml(folder.name)}</span>` +
        (state ? listStatusIcon(state) : `<span class="fcount">${convs.length}</span>`);
      head.onclick = () => {
        if (collapsed) S.collapsedFolders.delete(key);
        else S.collapsedFolders.add(key);
        saveFolderCollapsed();
        renderList();
      };
      const headWrap = el('div', 'folder-head-sticky');
      headWrap.appendChild(head);
      sec.appendChild(headWrap);

      const body = el('div', 'folder-body');
      sec.appendChild(body);
      if (!collapsed) {
        for (const c of convs) body.appendChild(conversationRow(c, folder.path, pattern));
      }
      box.appendChild(sec);
    }

    if (!total) box.innerHTML = emptyState(q, filter);
    else syncListSpinners(box);
  }

  function syncListSpinners(box) {
    if (S.convId || !box.querySelector('.list-running')) return;
    for (const animation of box.getAnimations?.({ subtree: true }) || []) {
      if (animation.animationName === 'agentSpinMobile') animation.startTime = 0;
    }
  }

  function renderList() {
    // Keep the original touch target attached until the gesture has been classified.
    if (folderTouch || filterTouch) { listRenderDeferred = true; return; }
    listRenderDeferred = false;
    paintConversationList($('#convList'), S.filter);
    updateFilterChips();
    if (!$('#convActions').hidden && actionConversation) {
      const current = allConversations().find(c => c.id === actionConversation.id);
      if (current) {
        Object.assign(actionConversation, { cwd: current.folder, running: current.running, pinned: !!current.pinned });
        updatePinAction();
      }
      positionConvActions();
    }
  }

  const pinRequests = new Map();
  let actionConversation = null;
  let pressedBackdrop = false;

  function openConvActions(row, conv, cwd) {
    pressedBackdrop = false;
    actionConversation = { id: conv.id, cwd, running: conv.running, pinned: !!conv.pinned };
    updatePinAction();
    $('#convActions').hidden = false;
    positionConvActions(row);
  }

  function updatePinAction() {
    const button = $('#convPin');
    button.textContent = actionConversation.pinned ? '取消置顶' : '置顶';
    button.disabled = pinRequests.has(actionConversation.id);
  }

  function applyPinChange(id, pinned, pinnedAt) {
    if (typeof pinned !== 'boolean') return;
    const at = pinned ? Number(pinnedAt) || 0 : 0;
    let changed = false;
    for (const folder of S.boot?.folders || []) {
      const conv = folder.conversations?.find(c => c.id === id);
      if (!conv || (!!conv.pinned === pinned && (Number(conv.pinnedAt) || 0) === at)) continue;
      Object.assign(conv, { pinned, pinnedAt: at });
      changed = true;
    }
    if (changed) {
      // An older bootstrap response must not undo a newer server acknowledgement.
      bootRequest = null;
      renderList();
    }
  }

  async function toggleConvPin() {
    if (!actionConversation) return;
    const { id, pinned } = actionConversation;
    if (pinRequests.has(id)) return;
    const request = { sawEvent: false };
    pinRequests.set(id, request);
    updatePinAction();
    try {
      const result = await api('/api/conversation?id=' + encodeURIComponent(id), {
        method: 'PATCH', body: JSON.stringify({ pinned: !pinned })
      });
      if (result.conversation?.pinned !== !pinned) throw new Error('服务端未确认置顶设置');
      if (actionConversation?.id === id) $('#convActions').hidden = true;
      if (!request.sawEvent) applyPinChange(id, result.conversation.pinned, result.conversation.pinnedAt);
      scheduleBootRefresh();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      pinRequests.delete(id);
      if (actionConversation?.id === id) updatePinAction();
    }
  }

  function positionConvActions(row) {
    const layer = $('#convActions');
    if (layer.hidden || !actionConversation) return;
    if (!row) row = document.querySelector('#convList .conv-row[data-conv-id="' + CSS.escape(actionConversation.id) + '"]');
    if (!row) { layer.hidden = true; return; }
    const rect = row.getBoundingClientRect();
    const card = layer.firstElementChild;
    const vv = window.visualViewport;
    const left = (vv?.offsetLeft || 0) + 8;
    const top = (vv?.offsetTop || 0) + 8;
    const right = left + (vv?.width || innerWidth) - 16;
    const bottom = top + (vv?.height || innerHeight) - 16;
    const above = rect.top - card.offsetHeight - 5;
    card.style.top = Math.max(top, Math.min(above < top ? rect.bottom + 5 : above, bottom - card.offsetHeight)) + 'px';
    card.style.left = Math.max(left, Math.min(rect.left + (rect.width - card.offsetWidth) / 2, right - card.offsetWidth)) + 'px';
  }

  function bindListFilters() {
    const screen = $('#listScreen'), tabs = $('#filterRow');
    const list = $('#convList'), track = list.parentElement;
    const viewport = $('#listViewport');
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    let preview = null, animation = null;

    function clearSlide() {
      if (animation) {
        animation.onfinish = null;
        animation.cancel();
        animation = null;
      }
      preview?.remove();
      preview = null;
      track.style.transform = '';
    }
    const translate = offset => 'translateX(' + offset + 'px)';

    function prepare(filter, side) {
      if (preview?.dataset.filter === filter) return;
      preview?.remove();
      preview = el('div', 'conv-list');
      preview.dataset.filter = filter;
      preview.inert = true;
      preview.setAttribute('aria-hidden', 'true');
      preview.style.transform = 'translateX(' + (side * 100) + '%)';
      track.appendChild(preview);
      paintConversationList(preview, filter);
      preview.scrollTop = list.scrollTop;
    }

    // The live list keeps its identity and delegated handlers. Exchange the already
    // painted contents at release, preserving the scroll positions of both pages.
    function settle(filter, side, offset) {
      const width = viewport.clientWidth;
      if (filter !== S.filter) {
        S.filter = filter;
        updateFilterChips();
        if (!S.boot || reducedMotion.matches || !width) {
          clearSlide();
          renderList();
          return;
        }
        prepare(filter, side);
        const incoming = Array.from(preview.children);
        const sourceTop = list.scrollTop, targetTop = preview.scrollTop;
        preview.replaceChildren(...list.children);
        list.replaceChildren(...incoming);
        list.scrollTop = targetTop;
        preview.scrollTop = sourceTop;
        syncListSpinners(track);
        preview.style.transform = 'translateX(' + (-side * 100) + '%)';
        offset += side * width;
      }
      if (listRenderDeferred) renderList();
      if (!preview || !offset || reducedMotion.matches) { clearSlide(); return; }
      track.style.transform = '';
      animation = track.animate([{ transform: translate(offset) }, { transform: 'none' }], {
        duration: Math.max(90, 220 * Math.min(1, Math.abs(offset) / width)), easing: 'cubic-bezier(.2,.7,.25,1)'
      });
      animation.onfinish = clearSlide;
    }

    function select(filter) {
      if (filter === S.filter) return;
      cancelGesture();
      const buttons = Array.from(tabs.children, tab => tab.dataset.filter);
      settle(filter, Math.sign(buttons.indexOf(filter) - buttons.indexOf(S.filter)), 0);
    }
    tabs.addEventListener('click', e => {
      const tab = e.target.closest('[data-filter]');
      if (tab) select(tab.dataset.filter);
    });
    list.addEventListener('click', e => {
      const button = e.target.closest('[data-empty-act]');
      if (button?.dataset.emptyAct === 'new') openSheet();
      else if (button) select('all');
    });

    function cancelGesture() {
      filterTouch = null;
      clearSlide();
      if (listRenderDeferred) renderList();
    }
    screen.addEventListener('touchstart', e => {
      if (e.touches.length !== 1 || !e.target.closest('#listViewport, #filterRow')) {
        cancelGesture();
        return;
      }
      clearSlide(); // A new gesture starts from the selected page, even during settling.
      const point = e.touches[0];
      filterTouch = { x: point.clientX, y: point.clientY, horizontal: false, offset: 0 };
    }, { passive: true });

    function drag(g, point) {
      const dx = point.clientX - g.x, dy = Math.abs(point.clientY - g.y);
      if (!g.horizontal) {
        if (dy > 10 && dy >= Math.abs(dx)) { cancelGesture(); return; }
        if (Math.abs(dx) <= 10 || Math.abs(dx) < 1.5 * dy) return;
        g.horizontal = true;
      }
      const current = tabs.querySelector('.on');
      const side = dx < 0 ? 1 : -1;
      const next = side > 0 ? current.nextElementSibling : current.previousElementSibling;
      g.next = next?.dataset.filter;
      g.side = side;
      if (!S.boot || !g.next || reducedMotion.matches) { g.offset = 0; clearSlide(); return; }
      prepare(g.next, side);
      g.offset = Math.sign(dx) * Math.min(Math.abs(dx), viewport.clientWidth);
      track.style.transform = translate(g.offset);
    }

    screen.addEventListener('touchmove', e => {
      if (!filterTouch) return;
      if (e.defaultPrevented || !$('#convActions').hidden) { cancelGesture(); return; }
      drag(filterTouch, e.touches[0]);
      // Claim horizontal motion before Chrome suppresses the tap following a fling.
      if (filterTouch?.horizontal && e.cancelable) e.preventDefault();
    }, { passive: false });
    screen.addEventListener('touchend', e => {
      const g = filterTouch;
      if (!g) return;
      if (e.defaultPrevented || !$('#convActions').hidden) { cancelGesture(); return; }
      const point = e.changedTouches[0];
      drag(g, point);
      filterTouch = null;
      if (!g.horizontal) {
        // A pending redraw must wait for the compatibility click on this row.
        if (listRenderDeferred) requestAnimationFrame(() => { if (listRenderDeferred) renderList(); });
        return;
      }
      if (e.cancelable) e.preventDefault();
      const commit = g.next && Math.abs(point.clientX - g.x) >= 48;
      settle(commit ? g.next : S.filter, g.side, g.offset);
    }, { passive: false });
    screen.addEventListener('touchcancel', () => {
      const g = filterTouch;
      filterTouch = null;
      if (g) settle(S.filter, g.side, g.offset);
    }, { passive: true });
    reducedMotion.addEventListener('change', cancelGesture);
    window.addEventListener('resize', cancelGesture);
    window.addEventListener('pagehide', cancelGesture);
    document.addEventListener('visibilitychange', () => { if (document.hidden) cancelGesture(); });
  }

  function updateFilterChips() {
    const row = $('#filterRow');
    if (!row) return;
    row.querySelectorAll('[data-filter]').forEach(b => {
      const on = b.dataset.filter === S.filter;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  // ---------------------------------------------------------------- 会话

  function showChat(on) {
    const list = $('#listScreen');
    list.classList.toggle('returning', !on && list.hidden);
    list.hidden = on;
    $('#chatScreen').hidden = !on;
    $('#scrollDown').hidden = true;
    if (!on) {
      const collapseBtn = document.getElementById('processCollapseBtn');
      if (collapseBtn) collapseBtn.hidden = true;
      try {
        if (window.AndroidDownloads && AndroidDownloads.phoneChatHidden) {
          AndroidDownloads.phoneChatHidden();
        }
      } catch { /* 非 App 环境 */ }
    }
  }

  const DRAFT_LS_PREFIX = 'm.draft.';
  const draftImageSnapshots = new Map();
  let draftTimer = null;
  let draftTimerId = null;

  // App 里用原生桥，草稿和 origin 无关（LAN / Tailscale / tsproxy 都能恢复）；
  // 浏览器/PWA 退回 localStorage，只保证同一 origin 内重载不丢。
  function nativeDraftStore() {
    return !!(window.AndroidDownloads
      && typeof AndroidDownloads.saveDraft === 'function'
      && typeof AndroidDownloads.loadDraft === 'function');
  }

  // 未上传的 File 在页面重建后失效。只保存名称和大小，恢复时明确提示重新选择。
  function missingAttachment(item, image = false) {
    return { id: item.id || 'lost-' + Math.random().toString(36).slice(2), name: item.name || (image ? '图片' : '文件'),
      size: item.size || 0, missing: image ? 'image' : 'file', status: '需重选' };
  }

  function draftPack(d, withImages, missingImages = []) {
    const imgs = withImages ? (d.images || []).map(im => ({
      media_type: im.media_type || '',
      data: im.data || '',
      name: im.name || '图片'
    })).filter(im => im.data) : [];
    // 已上传的手机文件也有工作区路径，重开页面后可直接重试，不必再选文件。
    const files = (d.files || []).filter(Boolean).map(f => f.missing ? f : !f.path ? missingAttachment(f) : ({
      id: f.id, name: f.name, size: f.size || 0, path: f.path, source: f.source, status: '', cloud: f.cloud === true,
      smartCandidate: !!f.smartCandidate, cloudManual: !!f.cloudManual, cloudAdvice: f.cloudAdvice
    }));
    for (const image of missingImages) files.push(missingAttachment(image, true));
    return {
      text: d.text || '',
      refs: d.refs || [],
      quotes: d.quotes || [],
      files,
      images: imgs
    };
  }

  function draftRawWrite(id, packed) {
    const raw = JSON.stringify(packed);
    try {
      if (nativeDraftStore()) return !!AndroidDownloads.saveDraft(id, raw);
      if (raw.length > 900 * 1024) return false;
      localStorage.setItem(DRAFT_LS_PREFIX + id, raw);
      return true;
    } catch { return false; }
  }

  function draftRawClear(id) {
    try {
      if (nativeDraftStore() && AndroidDownloads.deleteDraft) AndroidDownloads.deleteDraft(id);
      localStorage.removeItem(DRAFT_LS_PREFIX + id);
    } catch { /* ignore */ }
  }

  function draftRawRead(id) {
    try {
      if (nativeDraftStore()) {
        // App 内以原生存储为准；不要再回落到同 origin 的旧 localStorage 草稿。
        const raw = AndroidDownloads.loadDraft(id);
        return raw ? JSON.parse(raw) : null;
      }
      const raw = localStorage.getItem(DRAFT_LS_PREFIX + id);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  function rememberDraftImages(id, revision, images) {
    draftImageSnapshots.set(id, {
      revision, native: nativeDraftStore(), count: images.length,
      indexes: new WeakMap(images.map((im, i) => [im, i]))
    });
  }

  function persistDraftNow(id, withImages = false) {
    if (!id) return;
    if (draftTimerId === id) {
      clearTimeout(draftTimer);
      draftTimer = null;
      draftTimerId = null;
    }
    const d = S.drafts.get(id);
    const editId = id + '.edit';
    if (!d) {
      draftRawClear(id);
      draftRawClear(editId);
      draftImageSnapshots.delete(id);
      return;
    }
    const snapshot = draftImageSnapshots.get(id);
    const images = (d.images || []).filter(im => im && im.data);
    const indexes = snapshot ? images.map(im => snapshot.indexes.get(im)) : [];
    // App 的单个 WebView 独占原生草稿；普通网页可能有其他标签重写同一快照。
    const canReuse = snapshot && images.length === snapshot.count &&
      indexes.every((index, i) => index === i) &&
      (!withImages || (snapshot.native && snapshot.revision !== 'legacy' && nativeDraftStore()));
    const writeEdit = () => draftRawWrite(editId, {
      ...draftPack(d, false, images.filter((_, i) => !Number.isInteger(indexes[i]))), revision: snapshot.revision,
      imageIndexes: indexes.filter(Number.isInteger)
    });
    if (images.length && canReuse && writeEdit()) return;
    if (images.length) {
      const imgChars = images.reduce((n, im) => n + im.data.length, 0);
      if (imgChars < 4 * 1024 * 1024) {
        const revision = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
        if (draftRawWrite(id, { ...draftPack(d, true), revision })) {
          rememberDraftImages(id, revision, images);
          draftRawClear(editId);
          return;
        }
      }
      // 超限时仍可沿用上一份快照中未被移除的图片。
      if (snapshot && writeEdit()) return;
    }
    if (draftRawWrite(id, draftPack(d, false, images))) {
      draftImageSnapshots.delete(id);
      if (snapshot) draftRawClear(editId);
    }
  }

  function schedulePersistDraft(id) {
    if (!id) return;
    draftTimerId = id;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      const target = draftTimerId;
      draftTimer = null;
      draftTimerId = null;
      if (target) persistDraftNow(target, false);
    }, 600);
  }

  function composerDraft() {
    return {
      text: $('#input').value, images: S.pendingImages.slice(), refs: S.pendingRefs.slice(),
      files: S.pendingFiles.slice(), quotes: S.pendingQuotes.slice()
    };
  }

  function numberMobileQuotes(quotes) {
    return quotes.map((q, i) => q.number === i + 1 ? q : { ...q, number: i + 1 });
  }

  // 原生桥按键读取；维护仅含会话 ID 的索引，查看原文时不必扫描每份草稿的图片。
  const quoteOwnerIndexKey = 'quote-owners.v1';
  const mobileQuoteOwners = new Map(Object.entries(draftRawRead(quoteOwnerIndexKey) || {}));

  function indexMobileQuotes(owner, quotes) {
    const sources = [...new Set(quotes.map(q => q.sourceId).filter(Boolean))];
    const old = mobileQuoteOwners.get(owner) || [];
    if (sources.length !== old.length || sources.some(id => !old.includes(id))) {
      if (sources.length) mobileQuoteOwners.set(owner, sources);
      else mobileQuoteOwners.delete(owner);
      draftRawWrite(quoteOwnerIndexKey, Object.fromEntries(mobileQuoteOwners));
    }
    if (sources.includes(S.convId) || old.includes(S.convId)) scheduleMobileQuoteMarkers();
  }

  function mobileEntryForPending(q) { return { owner: S.convId, q }; }

  function currentMobileQuoteEntry(entry) {
    const quotes = entry.owner === S.convId ? S.pendingQuotes : readMobileDraft(entry.owner)?.quotes;
    const q = quotes?.find(item => item.id === entry.q.id);
    return q ? { ...entry, q } : null;
  }

  function mobileQuotesForSource(sourceId) {
    if (!sourceId) return [];
    const entries = [];
    for (const [owner, sources] of mobileQuoteOwners) {
      if (!sources.includes(sourceId)) continue;
      const quotes = owner === S.convId ? S.pendingQuotes : readMobileDraft(owner)?.quotes;
      if (!quotes?.length) continue;
      const ownerTitle = owner === S.convId ? S.conv?.title : allConversations().find(c => c.id === owner)?.title;
      for (const q of quotes) if (q.sourceId === sourceId) entries.push({ owner, q, ownerTitle: ownerTitle || '对话' });
    }
    return entries;
  }

  function changeMobileQuote(entry, comment, options) {
    const active = S.convId === entry.owner;
    const original = active ? composerDraft() : readMobileDraft(entry.owner);
    const current = original?.quotes.find(q => q.id === entry.q.id);
    if (!current) { toast('这条引用已发送或移除'); return false; }
    if (comment !== null && (current.comment || '') === comment) return true;
    const draft = { ...original };
    draft.quotes = numberMobileQuotes(comment === null ? draft.quotes.filter(q => q.id !== current.id)
      : draft.quotes.map(q => q.id === current.id ? { ...q, comment } : q));
    if (active) S.pendingQuotes = draft.quotes;
    storeDraft(entry.owner, draft);
    if (active && options?.inline) schedulePersistDraft(entry.owner);
    else persistDraftNow(entry.owner);
    if (active && !options?.inline) { renderPendingQuotes(); updateSendState(); }
    return true;
  }

  function setMobileQuoteComment(entry, comment, options) {
    return changeMobileQuote(entry, options?.inline ? String(comment) : String(comment).trim(), options);
  }
  function removeMobileQuote(entry) { return changeMobileQuote(entry, null); }

  function storeDraft(id, draft) {
    const previous = S.drafts.get(id)?.quotes || [];
    if (previous.length !== draft.quotes.length || previous.some((q, i) => q !== draft.quotes[i])) {
      indexMobileQuotes(id, draft.quotes);
    }
    if (!draft.text.trim() && !draft.images.length && !draft.refs.length && !draft.files.length && !draft.quotes.length) {
      S.drafts.delete(id);
    } else S.drafts.set(id, draft);
  }

  function saveDraft(id) {
    if (!id) return;
    storeDraft(id, composerDraft());
    if (S.drafts.has(id)) schedulePersistDraft(id);
    else persistDraftNow(id);
  }

  function readMobileDraft(id) {
    let d = S.drafts.get(id);
    if (!d) {
      let p = draftRawRead(id);
      if (p) {
        let images = (p.images || []).map(im => ({
          media_type: im.media_type || 'image/jpeg',
          data: im.data || '',
          preview: im.data ? 'data:' + (im.media_type || 'image/jpeg') + ';base64,' + im.data : '',
          name: im.name || '图片'
        })).filter(im => im.preview);
        if (images.length) {
          const revision = p.revision || 'legacy';
          rememberDraftImages(id, revision, images);
          const edit = draftRawRead(id + '.edit');
          if (edit && edit.revision === revision && Array.isArray(edit.imageIndexes)) {
            images = edit.imageIndexes.filter(Number.isInteger).map(i => images[i]).filter(Boolean);
            p = edit;
          }
        }
        d = {
          text: p.text || '',
          images,
          refs: p.refs || [],
          files: window.ClaudeRefDigest?.restoreDraftFiles?.(p.files || []) || p.files || [],
          quotes: numberMobileQuotes(Array.isArray(p.quotes) ? p.quotes.filter(q => q?.id != null) : [])
        };
        S.drafts.set(id, d);
      }
    }
    return d;
  }

  function restoreDraft(id) {
    const d = readMobileDraft(id);
    $('#input').value = d ? d.text : '';
    S.pendingImages = d ? d.images.slice() : [];
    S.pendingRefs = d ? d.refs.slice() : [];
    S.pendingFiles = d && d.files ? d.files.slice() : [];
    if (S.pendingFiles.some(f => f.missing)) toast('部分附件未恢复，点“需重选”的附件重新选择', 'err');
    if (S.pendingFiles.length) queueMicrotask(() => documentSuggestions?.refresh());
    S.pendingQuotes = d && d.quotes ? d.quotes.slice() : [];
    indexMobileQuotes(id, S.pendingQuotes);
    S.refSel = new Map(S.pendingRefs.map(r => [r.id, r]));
    renderPendingImages();
    renderPendingRefs();
    renderPendingFiles();
    renderPendingQuotes();
    autoGrow();
    updateSendState();
  }

  async function openConv(id, push = true) {
    if (S.convId !== id) {
      closeTableViewer();
      closeImageViewer();
      closeDiffSheet();
    }
    closeChatSettings();
    closeBalancePopover();
    endComposerComposition();
    if (S.convId) {
      saveDraft(S.convId);
      persistDraftNow(S.convId, true);
    }
    const seq = ++S.loadSeq;
    currentFolderEvent = null;
    currentSettings = {};
    deferredRefresh = null;
    deferredBlocks = null;
    finishedLivePending = false;
    finishingTail = null;
    S.needsHistoryRender = false;
    clearTimeout(olderPumpTimer);
    olderPumpTimer = 0;
    olderChainPending = false;
    olderRetryAt = 0;
    S.loadingOlder = false;
    stopConvSync();
    if (push) {
      try { history.pushState({ conv: id }, '', '#c=' + encodeURIComponent(id)); } catch { /* ignore */ }
    }
    if (S.convId !== id && S.status.open) closeStatusSheet();
    S.convId = id;
    S.conv = null;
    S.live = null;
    S.running = false;
    stopLivePolling();
    S.pendingPerm = null;
    S.pendingAsk = null;
    S.askSel = null;
    S.askOther = null;
    S.pendingEcho = null;
    S.todos = null;
    S.todoOpen = false;
    // 草稿独立于历史请求；等待期间再次切走或输入，也属于这个会话。
    restoreDraft(id);
    closeStopConfirm();
    setRunProgress('', '');
    renderTodoBar();
    showChat(true);
    $('#chatTitle').textContent = '加载中…';
    $('#chatMeta').textContent = '';
    $('#messages').innerHTML = '';
    $('#panels').innerHTML = '';
    updateComposer();
    const request = openingRequest = beginSnapshot();
    try {
      const data = await api('/api/conversation?id=' + encodeURIComponent(id) + '&limit=30&light=1' + MOBILE_COMPACT, { timeout: 30000 });
      if (seq !== S.loadSeq || S.convId !== id || S.conv) return;
      rebaseSnapshot(request, data);
      renderConversation(data);
    } catch (e) {
      // 首屏和回前台快照可能交错，先等仍在读取这页的快照再判断打开是否失败。
      while (seq === S.loadSeq && !S.conv && snapshotRequest?.view === seq) {
        await snapshotRequest.promise;
      }
      if (seq !== S.loadSeq || S.convId !== id || S.conv) return;
      toast('打开失败：' + e.message, 'err');
      closeChat(false);
    } finally {
      if (openingRequest === request) openingRequest = null;
    }
  }

  function closeChat(push = true) {
    closeTableViewer();
    closeImageViewer();
    closeDiffSheet();
    closeChatSettings();
    endComposerComposition();
    S.loadSeq++;
    if (push && history.state && history.state.conv) {
      history.back();
      return;
    }
    stopConvSync();
    if (S.convId) {
      saveDraft(S.convId);
      persistDraftNow(S.convId, true);
    }
    if (S.status.open) closeStatusSheet();
    S.convId = null;
    readingAnchor = null;
    S.conv = null;
    S.live = null;
    deferredBlocks = null;
    finishedLivePending = false;
    finishingTail = null;
    S.liveEls.clear();
    resetLiveProcess();
    S.running = false;
    stopLivePolling();
    resetSubagentDataMobile();
    S.pendingPerm = null;
    S.pendingAsk = null;
    S.askSel = null;
    S.askOther = null;
    S.pendingImages = [];
    S.pendingRefs = [];
    S.pendingQuotes = [];
    S.pendingFiles = [];
    S.todos = null;
    S.todoOpen = false;
    S.refSel = new Map();
    $('#input').value = '';
    closeStopConfirm();
    clearAskTimer();
    setRunProgress('', '');
    renderPendingImages();
    renderPendingRefs();
    renderPendingQuotes();
    renderPendingFiles();
    renderTodoBar();
    hideSelToolbar();
    try {
      const sel = window.getSelection();
      if (sel) sel.removeAllRanges();
    } catch { /* ignore */ }
    showChat(false);
    renderList();
    loadBoot().catch(() => {});
  }

  function renderConversation(data, keepScroll = false) {
    const prevConvId = S.conv && S.conv.id;
    const wasLive = !!S.live;
    if (snapshotIncludesTail(data)) finishingTail = null;
    S.conv = data;
    S.convId = data.id;
    if (!prevConvId || prevConvId !== data.id) resetSubagentDataMobile();
    S.subagentEnabled = !!(data && data.subagents);
    ingestSubagentDataMobile(data.subagents || { agents: [], usageByTool: {} });
    S.live = data.live || null;
    S.running = !!data.running;
    // 实时回合刚结束（含后台期间漏掉 run_end、回前台才确认结束）：历史刷新后必须
    // 把露在外面的阶段总结收进过程栏，不能因为没在底部/在看历史就继续暂缓。
    const finishedLive = !S.running && (wasLive || finishedLivePending);
    if (finishedLive) finishedLivePending = true;
    if (updateListActivity(data.id, S.running)) {
      saveListActivity();
      renderList();
    }
    S.todos = extractTodosFromMessages(data.messages || []);
    renderTodoBar();
    // 任务已经结束：历史里已经有这条用户消息，本地乐观回声不能再画一次
    if (!S.running || (S.pendingEcho && S.live?.users?.some(u =>
        (u.id && u.id === S.pendingEcho.id) || (S.pendingEcho.optimistic && sameUserPayload(u, S.pendingEcho))))) {
      S.pendingEcho = null;
    }
    if (S.running) notifyPageTask(true);
    S.conv.start = Number.isFinite(data.start) ? data.start : 0;
    S.conv.hasMore = !!data.hasMore;
    S.conv.total = Number.isFinite(data.total) ? data.total : (data.messages || []).length;
    S.pendingPerm = (S.live && S.live.permission) || null;
    const prevAskId = S.pendingAsk && S.pendingAsk.requestId;
    S.pendingAsk = (S.live && S.live.ask) || null;
    // 还是同一条提问就保留已填内容；重连/回到前台刷新不能把用户正在输入的字清掉
    if (S.pendingAsk && S.pendingAsk.requestId !== prevAskId) initAskState();
    else if (!S.pendingAsk) { S.askSel = null; S.askOther = null; }
    if (S.pendingAsk) syncAskDeadline();

    $('#chatTitle').textContent = data.title || '未命名对话';
    syncChatSettingFields();
    try {
      if (window.AndroidDownloads && AndroidDownloads.phoneChatVisible) {
        AndroidDownloads.phoneChatVisible(data.id || '');
      }
      if (!keepScroll && window.AndroidDownloads?.phoneChatEntered) {
        AndroidDownloads.phoneChatEntered(data.id || '');
      }
    } catch { /* 非 App 环境 */ }
    updateHeader();
    updateComposer();
    if (!keepScroll) {
      readingHistory = false;
      lastScrollTop = 0;
      lastUserScrollAt = 0;
      scrollHoldUntil = 0;
      olderBoundaryHit = false;
      scrollVelocity = 0;
      lastScrollEventAt = 0;
    }
    // 用户正在看历史/流式输出途中暂缓重建消息 DOM；但回合已经结束后，即使不在底部
    // 也要重建一次把历史里的「过程」折叠出来，阅读历史时按锚点保持位置。
    const previewingLiveTable = activeTableView?.root?.closest('#liveTurn');
    if (finishedLive && document.hidden && !previewingLiveTable) {
      // 后台不测量布局，等回到前台刷新时再收拢，pending 标记会保留。
      deferHistoryRender();
    } else if (keepScroll && !previewingLiveTable && (readingHistory || !isNearBottom()) && !finishedLive) {
      deferHistoryRender();
    } else if (finishedLive && !readingHistory && !previewingLiveTable) {
      renderMessages(true);
    } else {
      renderMessages(!keepScroll);
    }
    renderPanels();
    if (S.running) { syncProgressFromLive(); startLivePolling(); }
    else { setRunProgress('', ''); stopLivePolling(); }
    startConvSync();
  }

  /** readTranscript 只会在压缩后填 contextTokens；没压缩过的会话用最后一条 usage 估算 */
  function contextTokensOf(conv) {
    if (!conv) return 0;
    if (conv.contextTokens > 0) return conv.contextTokens;
    const msgs = conv.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== 'assistant' || !m.usage) continue;
      const u = m.usage;
      return (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    }
    return 0;
  }

  function updateHeader() {
    const parts = [];
    const cwd = String((S.conv && S.conv.cwd) || '').trim();
    const folderName = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() : '';
    if (folderName) {
      parts.push('<span class="folder" title="' + escapeHtml(cwd) + '">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>' +
        '<span class="name">' + escapeHtml(folderName) + '</span></span>');
    }
    const ctx = contextTokensOf(S.conv);
    if (ctx > 0) {
      const pct = Math.max(0, Math.min(1, ctx / 1000000));
      const cls = pct >= 0.8 ? 'ctx-bad' : pct >= 0.5 ? 'ctx-warn' : 'ctx-ok';
      const dash = Math.round(pct * 100);
      parts.push(`<span class="ctx-ring ${cls}" title="上下文 ${fmtTok(ctx)} tokens（${dash}%）">` +
        `<svg viewBox="0 0 18 18" aria-hidden="true">` +
        `<circle class="ctx-track" cx="9" cy="9" r="6.4"/>` +
        `<circle class="ctx-fill" cx="9" cy="9" r="6.4" pathLength="100" ` +
        `stroke-dasharray="${dash} 100" transform="rotate(-90 9 9)"/>` +
        `</svg><span class="ctx-pct">${dash}%</span></span>`);
    }
    if (S.pendingAsk) parts.push('<span class="wait">等待回答</span>');
    else if (S.pendingPerm) parts.push('<span class="wait">等待确认</span>');
    $('#chatMeta').innerHTML = parts.join('<span class="meta-sep">·</span>');
    updateQuickEffort();
  }

  /** 推理档位放在对话设置里，用滑条调节，松手立即生效 */
  function updateQuickEffort() {
    if (S.pendingFiles.length) documentSuggestions?.refresh();
    const sel = $('#setEffort');
    if (!sel) return;
    const cur = effortPreview ?? currentEffortValue();
    const levels = [...effortLevels()];
    if (!S.boot?.settings?.envEffort) levels.unshift('');
    if (!levels.includes(cur)) levels.unshift(cur);
    const values = [...sel.options].map(o => o.value);
    if (!sel.dataset.filled || values.join(',') !== levels.join(',')) {
      fillSelect(sel, levels.map(e => ({ value: e, label: EFFORT_LABELS[e] || e })));
      sel.dataset.filled = '1';
    }
    sel.value = cur;
    paintEffortSlider();
  }

  /** 把隐藏 select 的当前档位画到滑条上（和 PC 端推理选择器一致） */
  function paintEffortSlider() {
    const sel = $('#setEffort');
    const range = $('#setEffortRange');
    if (!sel || !range) return;
    const levels = [...sel.options].map(o => o.value);
    const index = Math.max(0, levels.indexOf(sel.value));
    range.max = String(Math.max(0, levels.length - 1));
    range.value = String(index);
    range.disabled = levels.length < 2;
    range.setAttribute('aria-valuetext', EFFORT_LABELS[sel.value] || sel.value || 'Auto');
    const ticks = $('#setEffortTicks');
    if (ticks && ticks.childElementCount !== levels.length) {
      ticks.replaceChildren(...levels.map(() => document.createElement('i')));
    }
    const box = $('#setEffortBox');
    if (box) {
      box.style.setProperty('--progress', (levels.length > 1 ? index * 100 / (levels.length - 1) : 0) + '%');
      box.classList.toggle('is-max', sel.value === 'max');
    }
    const name = $('#setEffortName');
    if (name) name.textContent = EFFORT_LABELS[sel.value] || sel.value || 'Auto';
    const low = $('#setEffortLow');
    const high = $('#setEffortHigh');
    if (low) low.textContent = levels.length ? (EFFORT_LABELS[levels[0]] || levels[0]) : '';
    if (high) high.textContent = levels.length
      ? (EFFORT_LABELS[levels[levels.length - 1]] || levels[levels.length - 1]) : '';
  }

  // 同一会话的多次保存按点击顺序提交，其他会话仍可独立保存。
  const settingsWrites = new Map();
  async function patchConversationSettings(id, body) {
    const send = () => api('/api/conversation?id=' + encodeURIComponent(id), {
      method: 'PATCH', body: JSON.stringify(body)
    });
    const previous = settingsWrites.get(id);
    const request = previous ? previous.then(send, send) : send();
    settingsWrites.set(id, request);
    try {
      return await request;
    } finally {
      if (settingsWrites.get(id) === request) settingsWrites.delete(id);
    }
  }

  let quickEffortSeq = 0;
  let currentSettings = {};
  const settingFields = ['title', 'model', 'permissionMode', 'effort'];

  // 每个字段单独记录，避免旧快照或迟到的保存回执覆盖另一端刚做的选择。
  function applyConversationMeta(values, before) {
    for (const field of settingFields) {
      if (values[field] === undefined || (before && before[field] !== currentSettings[field])) continue;
      currentSettings[field] = { value: values[field] };
      if (S.conv) S.conv[field] = values[field];
    }
    if (!S.conv) return;
    $('#chatTitle').textContent = S.conv.title || '未命名对话';
    updateQuickEffort();
    syncChatSettingFields();
  }
  let effortPreview = null;  // 滑条拖动中的档位，避免后台状态刷新把旋钮弹回
  async function changeQuickEffort(effort) {
    if (!S.convId || (effort && !effortLevels().includes(effort))) return;
    const id = S.convId;
    const view = S.loadSeq;
    const seq = ++quickEffortSeq;
    const effortAtRequest = currentSettings.effort;
    const current = () => seq === quickEffortSeq && view === S.loadSeq && S.convId === id && S.conv;
    try {
      const data = await patchConversationSettings(id, { effort });
      if (!current()) return;
      const conv = (data && data.conversation) || {};
      const saved = conv.effort ?? effort;
      effortPreview = null;
      if (effortAtRequest !== currentSettings.effort && currentSettings.effort?.value !== saved) {
        void refreshConversation();
        return;
      }
      currentSettings.effort = { value: saved };
      S.conv.effort = saved;
      updateHeader();
      toast('推理档位：' + (EFFORT_LABELS[saved] || saved));
    } catch (e) {
      if (!current()) return;
      effortPreview = null;
      toast(e.message, 'err');
      updateHeader();
    }
  }

  function updateComposer() {
    const running = !!S.running;
    $('#stopBtn').hidden = !running;
    const btn = $('#sendBtn');
    btn.textContent = running ? '插话' : '发送';
    btn.classList.toggle('steer', running);
    btn.title = running ? '插话：当前步骤结束后生效' : '';
    // 插话提示放在按钮 title 里，输入框只留短占位，避免 placeholder 换行把输入框撑高
    $('#input').placeholder = running ? '插话…' : '发消息…';
    autoGrow();
    updateSendState();
  }

  function updateSendState() {
    const has = !!$('#input').value.trim() || S.pendingImages.length > 0 ||
      S.pendingRefs.length > 0 || S.pendingFiles.length > 0 || S.pendingQuotes.length > 0;
    $('#sendBtn').disabled = S.sending || !has;
  }

  // ---------------------------------------------------------------- 渲染消息

  // 收尾快照尚未返回就收到下一条输入。保留已完成的实际节点（包括停止提示、
  // 编辑卡和未刷新的末段文字），不把临时消息拼进分页数据。正式快照整体接管。
  let finishingTail = null;
  function separateFinishedTurn() {
    if (S.running || !S.live || !S.conv) return;
    if (S.needsHistoryRender) renderMessages();
    const box = $('#liveTurn');
    if (box?.childElementCount) {
      if (!finishingTail) {
        const prefix = historyForRender().length;
        finishingTail = { start: S.conv.start + prefix, nodes: [], minRows: 0 };
        // 长任务的首条输入可能还在更早一页。补入时也要剔除实时区已有的同轮内容。
        if (!prefix && S.conv.start > 0) {
          finishingTail.boundary = { users: S.live.users, blocks: S.live.blocks?.map(b => ({ key: b.key })) };
        }
      }
      finishingTail.nodes.push(box);
      finishingTail.minRows += S.live.users?.length && S.live.blocks?.length ? 2 : 1;
      finishingTail.stopped = finishingTail.stopped || !!S.live.stopMeta;
      for (const b of S.live.blocks || []) {
        if (b.type === 'text' && b.text?.trim()) {
          finishingTail.answer = b.text.trim();
          finishingTail.answerId = b.key?.match(/^(.+):\d+$/)?.[1];
        }
      }
      box.removeAttribute('id');
      const next = el('div', 'live-turn');
      next.id = 'liveTurn';
      box.after(next);
    }
    S.live = null;
    S.liveEls.clear();
    resetLiveProcess();
  }

  // 下一轮已开始，但快照里的上一轮可能只写入了用户输入。此时等下次完整
  // 刷新再接管。切换轮次、窗口已越过旧消息或任务结束时，以最新历史为准。
  function snapshotIncludesTail(data) {
    if (!finishingTail || !data.running || (data.start || 0) > finishingTail.start ||
        (S.live?.turnId && data.live?.turnId !== S.live.turnId)) return true;
    const saved = historyBeforeTurn(data.messages, data.live).slice(finishingTail.start - (data.start || 0));
    return saved.length >= finishingTail.minRows &&
      (!finishingTail.stopped || saved.some(m => m.meta?.stopped)) &&
      (!finishingTail.answer || saved.some(m => (!finishingTail.answerId || m.id === finishingTail.answerId) && m.blocks?.some(b =>
        b.type === 'text' && b.text?.trim() === finishingTail.answer)));
  }

  /** 运行中的这一轮交给实时快照渲染，避免和转录里已落盘的消息重复 */
  function historyForRender() {
    const arr = S.conv?.messages || [];
    if (finishingTail) {
      const prefix = arr.slice(0, Math.max(0, finishingTail.start - S.conv.start));
      return finishingTail.boundary ? historyBeforeTurn(prefix, finishingTail.boundary) : prefix;
    }
    return historyBeforeTurn(arr, S.live);
  }

  function sameLiveUser(m, user) {
    if (user.id && m.id === user.id) return true;
    // 部分 CLI 会另分配 UUID，落盘时间不会早于这次输入。
    const delay = Date.parse(m.ts) - Date.parse(user.ts);
    return delay >= 0 && delay < 15000 && sameUserPayload(m, user);
  }

  function historyBeforeTurn(arr, live) {
    if (!live) return arr.slice();
    const anchor = live.users?.[0];
    // 新一轮可能紧跟上一条结论。只截到本轮用户消息，不跨过它向前猜测。
    if (anchor) {
      for (let i = arr.length - 1; i >= 0; i--) {
        const m = arr[i];
        if (m.role !== 'user') continue;
        if (sameLiveUser(m, anchor)) return arr.slice(0, i);
        if (!m.steer) break;
      }
    }
    // 自动续跑、首条输入已在上一页或尚未落盘时，只剔除实时区已包含的消息。
    const keys = new Set((live.blocks || []).map(b => b.key));
    let end = arr.length;
    let userIndex = (live.users?.length || 0) - 1;
    while (end) {
      const m = arr[end - 1];
      if (m.role === 'user' && m.steer) {
        // 长任务的首条输入可能在上页。只跳过能按顺序与实时插话一一对应的记录。
        while (userIndex >= 0 && !(live.users[userIndex].steer && sameLiveUser(m, live.users[userIndex]))) userIndex--;
        if (userIndex < 0) break;
        userIndex--;
        end--;
        continue;
      }
      if (m.role !== 'assistant' || !m.blocks?.length || !m.blocks.every((b, i) =>
        keys.has(b.type === 'tool_use' ? 'tool:' + b.id : m.id + ':' + i))) break;
      end--;
    }
    return arr.slice(0, end);
  }

  // ---------------------------------------------------------------- 消息时间分隔条
  // 和电脑端一致：按用户输入之间的间隔显示，不按消息条数。
  const CHAT_TIME_GAP = 10 * 60 * 1000;

  function chatPad2(n) { return String(n).padStart(2, '0'); }

  function chatDayKey(d) {
    return d.getFullYear() + '-' + chatPad2(d.getMonth() + 1) + '-' + chatPad2(d.getDate());
  }

  function chatTimeLabel(d) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const that = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diff = Math.round((today - that) / 86400000);
    const hm = chatPad2(d.getHours()) + ':' + chatPad2(d.getMinutes());
    const wdFull = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][d.getDay()];
    const wdShort = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
    if (diff <= 0) return '今天 ' + hm;
    if (diff === 1) return '昨天 ' + hm;
    if (diff < 7) return wdFull + ' ' + hm;
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + wdShort + ' ' + hm;
  }

  function parseChatTime(ts) {
    const d = new Date(ts || '');
    const t = d.getTime();
    return isFinite(t) ? { d, t, day: chatDayKey(d) } : null;
  }

  /** 距上一条用户输入超过 10 分钟或跨天时，返回要显示的时间文案。 */
  function chatTimeLabelAt(lastTs, lastDay, at) {
    if (!at) return '';
    return (!lastTs || at.t - lastTs > CHAT_TIME_GAP || at.day !== lastDay)
      ? chatTimeLabel(at.d) : '';
  }

  /** 按转录顺序预判每条用户消息/插话前是否显示时间条；插话计入连续聊天判断。 */
  function chatTimeLabelsFor(list) {
    const labels = new WeakMap();
    let lastTs = 0;
    let lastDay = '';
    for (const m of list || []) {
      if (!m || m.role === 'assistant' || isCompactSummaryMessage(m)) continue;
      const at = parseChatTime(m.ts);
      if (!at) continue;
      labels.set(m, chatTimeLabelAt(lastTs, lastDay, at));
      lastTs = at.t;
      lastDay = at.day;
    }
    return labels;
  }

  /** 最后一条用户/插话的时间，实时区和本地回声用它判断间隔。 */
  function lastChatActivity(list) {
    for (let i = (list?.length || 0) - 1; i >= 0; i--) {
      const m = list[i];
      if (!m || m.role === 'assistant' || isCompactSummaryMessage(m)) continue;
      const at = parseChatTime(m.ts);
      if (at) return { ts: at.t, day: at.day };
    }
    return { ts: 0, day: '' };
  }

  function chatTimeDividerNode(label) {
    return el('div', 'time-divider', label);
  }

  /** 时间条单独插入，避免影响消息节点的 data-mi 锚点编号。 */
  function syncChatTimeDividers(box, chatTimes) {
    for (const node of box.querySelectorAll(':scope > .time-divider')) node.remove();
    for (const node of box.querySelectorAll(':scope > .msg.user')) {
      if (chatTimes && node._chatMsg) node.dataset.chatTime = chatTimes.get(node._chatMsg) || '';
      const label = node.dataset.chatTime || '';
      if (label) box.insertBefore(chatTimeDividerNode(label), node);
    }
  }

  /** 本地回声/实时消息直接追加时，按它之前最后一条用户输入判断是否显示时间。 */
  function appendUserNodeWithTime(box, m) {
    if (box._historyRows) {
      const list = box.parentElement;
      // user_echo 与 run_start 可能在同一帧交付，新气泡此时还没来得及贴底。
      box._wasAtBottom = list.scrollHeight - list.scrollTop - list.clientHeight <= 2;
    }
    let label = '';
    const at = parseChatTime(m.ts);
    if (at && !m.steer) {
      const prev = lastRenderedLiveActivity(box);
      label = chatTimeLabelAt(prev.ts, prev.day, at);
    }
    if (label) box.appendChild(chatTimeDividerNode(label));
    box.appendChild(userNode(m));
  }

  function lastRenderedLiveActivity(box) {
    for (let turn = box; turn?.classList.contains('live-turn'); turn = turn.previousElementSibling) {
      const nodes = turn.querySelectorAll(':scope > .msg.user');
      for (let i = nodes.length - 1; i >= 0; i--) {
        const t = Number(nodes[i].dataset.chatTs || 0);
        if (t > 0) return { ts: t, day: chatDayKey(new Date(t)) };
      }
    }
    return lastChatActivity(historyForRender());
  }

  function mergeMeta(a, b) {
    if (!a) return b;
    if (!b) return a;
    const ua = a.usage || {};
    const ub = b.usage || {};
    const out = {
      duration: (a.duration || 0) + (b.duration || 0),
      costUsd: (a.costUsd || 0) + (b.costUsd || 0),
      usage: {
        input_tokens: (ua.input_tokens || 0) + (ub.input_tokens || 0),
        output_tokens: (ua.output_tokens || 0) + (ub.output_tokens || 0),
        cache_creation_input_tokens:
          (ua.cache_creation_input_tokens || 0) + (ub.cache_creation_input_tokens || 0),
        cache_read_input_tokens:
          (ua.cache_read_input_tokens || 0) + (ub.cache_read_input_tokens || 0)
      },
      ts: b.ts || a.ts
    };
    // 合并多段时沿用最近一段实际使用的模型/档位，避免回退成会话当前设置
    const model = b.model || a.model;
    const effort = b.effort || a.effort;
    if (model) out.model = model;
    if (effort) out.effort = effort;
    const usagePeak = sumUsageMobile(a.usagePeak, b.usagePeak);
    if (usagePeak) out.usagePeak = usagePeak;
    const usageOffpeak = sumUsageMobile(a.usageOffpeak, b.usageOffpeak);
    if (usageOffpeak) out.usageOffpeak = usageOffpeak;
    const subagentUsage = sumUsageMobile(a.subagentUsage, b.subagentUsage);
    if (subagentUsage) out.subagentUsage = subagentUsage;
    const agentIds = [...new Set([...(a.subagentAgentIds || []), ...(b.subagentAgentIds || [])]
      .map(String))];
    if (agentIds.length) out.subagentAgentIds = agentIds;
    const subUsage = sumUsageMobile(a.subUsage, b.subUsage);
    if (subUsage) out.subUsage = subUsage;
    // 停止标记只属于最近一跳；并轮时别被后面的空 meta 抹掉。
    if (a.stopped || b.stopped) out.stopped = true;
    const error = b.error || a.error;
    if (error) out.error = error;
    return out;
  }

  function sumUsageMobile(a, b) {
    if (!b) return a || null;
    const out = a ? { ...a } : {
      input_tokens: 0, output_tokens: 0,
      cache_creation_input_tokens: 0, cache_read_input_tokens: 0
    };
    out.input_tokens = (out.input_tokens || 0) + (b.input_tokens || 0);
    out.output_tokens = (out.output_tokens || 0) + (b.output_tokens || 0);
    out.cache_creation_input_tokens = (out.cache_creation_input_tokens || 0) + (b.cache_creation_input_tokens || 0);
    out.cache_read_input_tokens = (out.cache_read_input_tokens || 0) + (b.cache_read_input_tokens || 0);
    return out;
  }

  function subtractUsageMobile(a, b) {
    if (!a || !b) return a || null;
    const out = {};
    let any = false;
    for (const key of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
      const value = Math.max(0, (a[key] || 0) - (b[key] || 0));
      out[key] = value;
      if (value) any = true;
    }
    return any ? out : null;
  }

  function usageTokenTotalMobile(u) {
    if (!u) return 0;
    return (u.input_tokens || 0) + (u.output_tokens || 0) +
      (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  }

  /** 没有 turn-meta 记录时，用转录消息上的 usage / model / effort / 时间补出这一块的统计 */
  function deriveTurnMetaMobile(msgs, userTs) {
    let usage = null;
    let usagePeak = null;
    let usageOffpeak = null;
    let model = '';
    let effort = '';
    for (const m of msgs || []) {
      if (!m) continue;
      if (m.model) model = m.model;
      if (m.effort) effort = m.effort;
      const u = m.usage;
      if (!u) continue;
      if (m.ts) {
        if (isPeakTimeMobile(m.ts)) usagePeak = sumUsageMobile(usagePeak, u);
        else usageOffpeak = sumUsageMobile(usageOffpeak, u);
      }
      usage = sumUsageMobile(usage, u);
    }
    let duration = null;
    const last = msgs && msgs[msgs.length - 1];
    if (last && last.ts && userTs) {
      const d = new Date(last.ts).getTime() - new Date(userTs).getTime();
      if (isFinite(d) && d >= 0) duration = d;
    }
    if (!usage && duration == null) return null;
    const out = { usage, duration, ts: last && last.ts };
    if (model) out.model = model;
    if (effort) out.effort = effort;
    if (usagePeak) out.usagePeak = usagePeak;
    if (usageOffpeak) out.usageOffpeak = usageOffpeak;
    return out;
  }

  function subagentMaybeLiveMobile(a) {
    if (!a || a.finished) return false;
    if (a.live) return true;
    const t = Number(a.updatedAt) || Number(a.startedAt) || 0;
    return !!t && Date.now() - t < 10 * 60 * 1000;
  }

  const AGENT_AVATAR_KEYS_M = ['avatar-c0', 'avatar-c1', 'avatar-c2', 'avatar-c3', 'avatar-c4', 'avatar-c5'];
  const AGENT_STAR_ICON_M = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.2 6.3L20.5 12l-6.3 2.2L12 20.5l-2.2-6.3L3.5 12l6.3-2.2z"/></svg>';

  function agentAvatarKeyMobile(a) {
    const key = String((a && (a.agentId || a.description || a.agentType)) || 'agent');
    let h = 0;
    for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    return AGENT_AVATAR_KEYS_M[h % AGENT_AVATAR_KEYS_M.length];
  }

  function makeAgentAvatarMobile(a, size) {
    const node = el('span', 'agent-avatar ' + agentAvatarKeyMobile(a) +
      (size ? ' ' + size : '') + (a && !a.finished ? ' running' : ''));
    node.innerHTML = AGENT_STAR_ICON_M;
    return node;
  }

  function subagentDisplayNameMobile(a) {
    const desc = String(a && a.description || '').trim();
    if (desc) return desc;
    const head = String(a && a.promptHead || '').trim()
      .replace(/^[#>*`\s-]+/, '');
    const line = head.split(/\r?\n/)[0].trim();
    if (line) return line.length > 42 ? line.slice(0, 42) + '…' : line;
    return (a && a.agentType) || '子代理';
  }

  /** 与 PC 客户端一致：DeepSeek 模型名（compact 时用 DS- 前缀）+ 推理档位 */
  const AGENT_EFFORT_NAMES_M = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra' };
  function displayModelNameMobile(id, { compact = false } = {}) {
    const match = /^deepseek-(.+?)(?:\s*(?:\[(\d+(?:\.\d+)?[km])\]|\((\d+(?:\.\d+)?[km])\)))?$/i.exec(id);
    if (!match) return id || '默认模型';
    const model = match[1].split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join('-');
    return (compact ? 'DS-' : 'DeepSeek-') + model;
  }
  function effortNameMobile(level) {
    return AGENT_EFFORT_NAMES_M[level] || level || 'Auto';
  }
  function subagentModelLabelMobile(a, options) {
    a = a || {};
    return [a.model && displayModelNameMobile(a.model, options), a.effort && effortNameMobile(a.effort)]
      .filter(Boolean).join(' ');
  }

  function subagentStatusLineMobile(a) {
    a = a || {};
    const bits = [subagentModelLabelMobile(a)].filter(Boolean);
    if (a.usage) bits.push(fmtTok(usageTokenTotalMobile(a.usage)) + ' tokens');
    return bits.join(' · ');
  }

  /** 当前会话的子代理：优先用实时轮询数据，状态接口兜底 */
  function statusSubagentGroupsMobile(data) {
    const fromStatus = data && data.agents && Array.isArray(data.agents.subagents)
      ? data.agents.subagents : [];
    const all = (S.subagentEnabled && Array.isArray(S.subagents) && S.subagents.length)
      ? S.subagents : fromStatus;
    return {
      all,
      running: all.filter(a => a && !a.finished)
        .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)),
      done: all.filter(a => a && a.finished)
        .sort((a, b) => (b.updatedAt || b.startedAt || 0) - (a.updatedAt || a.startedAt || 0))
    };
  }

  /** 某个时间窗里开始的子代理：Agent 工具块 + startedAt 落在窗口里的代理 */
  function subagentStartIdsForTurnMobile(blocks, startTs, endTs) {
    const ids = new Set();
    const start = Number(startTs) || 0;
    const end = Number(endTs) || 0;
    if (!start) return ids;
    for (const b of blocks || []) {
      if (!b) continue;
      const name = b.name || (b.data && b.data.name) || '';
      if (!isSubagentToolNameM(name)) continue;
      const id = toolIdOfMobileBlock(b);
      if (!id) continue;
      const a = S.subagentByToolId && S.subagentByToolId.get(String(id));
      if (!a || !a.agentId) continue;
      const t = Number(a.startedAt) || 0;
      if (!t || (t >= start && (!end || t <= end))) ids.add(a.agentId);
    }
    for (const a of S.subagents || []) {
      if (!a || !a.agentId) continue;
      const t = Number(a.startedAt) || 0;
      if (t && t >= start && (!end || t <= end)) ids.add(a.agentId);
    }
    return ids;
  }

  /** 某个时间窗里完成的子代理 */
  function subagentDoneIdsForTurnMobile(startTs, endTs) {
    const ids = new Set();
    const start = Number(startTs) || 0;
    const end = Number(endTs) || 0;
    if (!start) return ids;
    for (const a of S.subagents || []) {
      if (!a || !a.agentId || !a.finished) continue;
      const t = Number(a.updatedAt) || 0;
      if (t && t >= start && (!end || t <= end)) ids.add(a.agentId);
    }
    return ids;
  }

  function subagentSummaryAgentsMobile(ids) {
    const agents = [];
    for (const id of ids || []) {
      const a = S.subagentById && S.subagentById.get(String(id));
      if (a) agents.push(a);
    }
    return agents;
  }

  function minSubagentTimeMobile(ids, key) {
    let min = 0;
    for (const a of subagentSummaryAgentsMobile(ids)) {
      const t = Number(a[key]) || 0;
      if (t && (!min || t < min)) min = t;
    }
    return min;
  }

  function openAgentsMobile(ids) {
    const list = [...(ids || [])].filter(Boolean);
    if (!list.length) return;
    if (list.length === 1) openAgentDetailSheetMobile(list[0]);
    else openAgentSheet();
  }

  /** 运行中/过程栏里的子代理计数条，点击打开对应子智能体 */
  function makeSubagentSummaryElMobile(ids, kind = 'done') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'subagent-summary';
    btn.dataset.kind = kind;
    btn.innerHTML = '<span class="ss-avatars"></span><span class="ss-text"></span><span class="ss-chev">›</span>';
    btn.dataset.agentIds = [...(ids || [])].join(',');
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      openAgentsMobile(String(btn.dataset.agentIds || '').split(',').filter(Boolean));
    });
    updateSubagentSummaryElMobile(btn);
    return btn;
  }

  function updateSubagentSummaryElMobile(node) {
    if (!node) return;
    const kind = node.dataset.kind === 'start' ? 'start' : 'done';
    const ids = String(node.dataset.agentIds || '').split(',').filter(Boolean);
    const agents = subagentSummaryAgentsMobile(ids);
    const textEl = node.querySelector('.ss-text');
    const avatars = node.querySelector('.ss-avatars');
    if (!textEl) return;
    if (!agents.length) {
      node.hidden = true;
      return;
    }
    node.hidden = false;
    if (avatars) {
      avatars.textContent = '';
      for (const a of agents.slice(0, 3)) avatars.appendChild(makeAgentAvatarMobile(a, 'sm'));
    }
    textEl.textContent = kind === 'start'
      ? `${agents.length} 个智能体开始工作`
      : `${agents.length} 个智能体已完成`;
    node.title = agents.slice(0, 12)
      .map(a => a.description || a.agentType || a.agentId.slice(0, 8))
      .join('\n');
  }

  function updateAllSubagentSummaryElsMobile() {
    for (const node of document.querySelectorAll('.subagent-summary')) {
      updateSubagentSummaryElMobile(node);
    }
  }

  function syncLiveSubagentSummaryMobile() {
    if (!S.running || !S.live || !S.liveProcessBody) return;
    const now = Date.now();
    const started = Number(S.live.startedAt) || now;
    const startIds = subagentStartIdsForTurnMobile(S.live.blocks || [], started - 1000, now + 1000);
    const doneIds = subagentDoneIdsForTurnMobile(started - 5000, now + 1000);
    const sync = (kind, ids, refKey) => {
      let node = S[refKey];
      if (!ids.size) {
        if (node) node.remove();
        S[refKey] = null;
        return;
      }
      if (!node || !node.isConnected) {
        node = makeSubagentSummaryElMobile(ids, kind);
        S.liveProcessBody.appendChild(node);
        S[refKey] = node;
      } else {
        node.dataset.agentIds = [...ids].join(',');
        updateSubagentSummaryElMobile(node);
      }
    };
    sync('start', startIds, 'liveSubagentStartEl');
    sync('done', doneIds, 'liveSubagentDoneEl');
    if (S.liveSubagentStartEl && S.liveSubagentDoneEl &&
        S.liveSubagentStartEl.nextSibling !== S.liveSubagentDoneEl) {
      S.liveProcessBody.appendChild(S.liveSubagentStartEl);
      S.liveProcessBody.appendChild(S.liveSubagentDoneEl);
    }
  }

  /** 手机页的 compact 历史会去掉工具 id，只剩 key（tool:<id>） */
  function toolIdOfMobileBlock(b) {
    if (!b || b.type !== 'tool_use') return '';
    if (b.id) return b.id;
    if (b.data && b.data.id) return b.data.id;
    if (typeof b.key === 'string' && b.key.startsWith('tool:')) return b.key.slice(5);
    return '';
  }

  function subagentUsageAndRootsForBlocksMobile(blocks) {
    let usage = null;
    const roots = [];
    const seen = new Set();
    const byTool = S.subagentUsageByTool || {};
    for (const b of blocks || []) {
      const id = toolIdOfMobileBlock(b);
      if (!id || seen.has(id)) continue;
      const u = byTool[id];
      const a = S.subagentByToolId && S.subagentByToolId.get(id);
      if (!u && !a) continue;
      seen.add(id);
      if (u) usage = sumUsageMobile(usage, u);
      if (a) roots.push(a);
    }
    return { usage, roots };
  }

  function subagentUsageForBlocksMobile(blocks) {
    return subagentUsageAndRootsForBlocksMobile(blocks).usage;
  }

  let subagentChildrenCacheMobile = null;
  function subagentChildrenMapMobile() {
    const agents = S.subagents || [];
    if (subagentChildrenCacheMobile && subagentChildrenCacheMobile.agents === agents) {
      return subagentChildrenCacheMobile.map;
    }
    const map = new Map();
    for (const a of agents) {
      if (!a || !a.parentAgentId) continue;
      if (!map.has(a.parentAgentId)) map.set(a.parentAgentId, []);
      map.get(a.parentAgentId).push(a);
    }
    subagentChildrenCacheMobile = { agents, map };
    return map;
  }

  /** 按每个子代理自身的模型计价，父代理只算自己的 usage，避免嵌套子代理重复计价 */
  function subagentCostCnyMobile(roots, totalSub, ts, mainModel, ctx) {
    if (!roots.length || !totalSub) return null;
    const pctx = ctx || officialPricingCtxMobile();
    if (pctx.kind === 'unknown') return null;
    const children = subagentChildrenMapMobile();
    const seen = new Set();
    let cost = 0;
    let counted = null;
    const visit = a => {
      if (!a || seen.has(a.agentId)) return;
      seen.add(a.agentId);
      if (a.usage) {
        const est = usageSplitCnyMobile(a.usagePeak, a.usageOffpeak, a.usage, ts, a.model || mainModel, pctx) ||
          estimateCnyMobile(a.usage, ts, a.model || mainModel, undefined, pctx);
        if (est) {
          cost += est.cny;
          counted = sumUsageMobile(counted, a.usage);
        }
      }
      for (const child of children.get(a.agentId) || []) visit(child);
    };
    for (const a of roots) visit(a);
    if (usageTokenTotalMobile(totalSub) > usageTokenTotalMobile(counted) + 1) {
      const est = estimateCnyMobile(subtractUsageMobile(totalSub, counted), ts, mainModel, undefined, pctx);
      if (est) cost += est.cny;
    }
    return cost;
  }

  function withSubagentUsageMobile(meta, blocks) {
    const block = subagentUsageAndRootsForBlocksMobile(blocks);
    const totalSub = sumUsageMobile(block.usage, meta && meta.subagentUsage);
    if (!totalSub) return meta;
    const roots = block.roots.slice();
    if (meta && Array.isArray(meta.subagentAgentIds)) {
      for (const id of meta.subagentAgentIds) {
        const a = S.subagentById && S.subagentById.get(String(id));
        if (a) roots.push(a);
      }
    }
    const next = { ...(meta || {}) };
    if (block.usage) next.subUsage = block.usage;
    const ctx = pricingCtxForMetaMobile(meta);
    const cost = subagentCostCnyMobile(roots, totalSub, meta && meta.ts, turnModelIdMobile(meta), ctx);
    if (cost != null) next.subCostCny = cost;
    else delete next.subCostCny;
    return next;
  }

  /** 过程/最终结论的分界：最后一个过程块或最后一次插话之前。 */
  function groupCut(g) {
    if (!g || !Array.isArray(g.blocks) || !g.blocks.length) return -1;
    let lastNonText = -1;
    g.blocks.forEach((b, i) => {
      if (b && b.type !== 'text') lastNonText = i;
    });
    let lastSteerAt = 0;
    for (const s of g.steers || []) lastSteerAt = Math.max(lastSteerAt, s.at || 0);
    return Math.max(lastNonText, lastSteerAt - 1, (g.webAt || 0) - 1);
  }

  /** 这一组在最后一个过程块或最后一次插话之后有没有最终文字。 */
  function groupHasFinalText(g) {
    if (!g || !Array.isArray(g.blocks) || !g.blocks.length) return false;
    const cut = groupCut(g);
    for (let i = cut + 1; i < g.blocks.length; i++) {
      const b = g.blocks[i];
      if (b && b.type === 'text' && String(b.text || '').trim()) return true;
    }
    return false;
  }

  /** 一轮任务里连续的 assistant 消息合并成一张卡片，过程只留一行；
      最后一次工具调用之后的最终结论全部保留，避免被最后一条覆盖。 */
  function groupedHistory(list, chatTimes = null) {
    const out = [];
    let cur = null;
    let pendingUserStop = null;
    let curUserTs = null;
    let afterCompact = false;
    let compactPrior = null;
    let lastCompactTs = null;
    // 压缩前各块的转录用量（含高峰/空闲桶）：整轮记录缺失时给后一块兜底合并显示
    const addCompactPrior = (usage, ts) => {
      if (!usage) return;
      const prev = compactPrior || { usage: null, usagePeak: null, usageOffpeak: null };
      const next = { usage: sumUsageMobile(prev.usage, usage), usagePeak: prev.usagePeak, usageOffpeak: prev.usageOffpeak };
      if (ts) {
        if (isPeakTimeMobile(ts)) next.usagePeak = sumUsageMobile(next.usagePeak, usage);
        else next.usageOffpeak = sumUsageMobile(next.usageOffpeak, usage);
      }
      compactPrior = next;
    };
    // 停止标记记在用户消息上、后面又没有助手输出时，单独补一条空轮次。
    const flushUserStop = () => {
      if (!pendingUserStop) return;
      out.push({ role: 'assistant', id: '', blocks: [], conclusions: [],
        meta: pendingUserStop, ts: pendingUserStop.ts });
      pendingUserStop = null;
    };
    for (const m of (list || historyForRender())) {
      if (m.role === 'assistant') {
        // 主轮已有最终结论才另起一组；主轮停在工具上时，通知续跑并入同一组。
        if (m.breakBefore && cur && groupHasFinalText(cur)) cur = null;
        if (!cur) {
          // meta 先留空，下面的 mergeMeta 会并入当前消息一次；先赋值会把这第一条重复累计。
          cur = { id: m.id, role: 'assistant', blocks: [], conclusions: [], segments: [],
            steers: [], ts: m.ts, meta: null, msgs: [], userTs: curUserTs,
            compactPrior: afterCompact ? compactPrior : null,
            compactTs: afterCompact ? lastCompactTs : null,
            userStopped: !!(pendingUserStop && pendingUserStop.stopped),
            userError: (pendingUserStop && pendingUserStop.error) || '' };
          pendingUserStop = null;
          out.push(cur);
        }
        const blocks = Array.isArray(m.blocks) ? m.blocks.filter(Boolean) : [];
        // compact 历史里的块本身没有时间戳；补上所在消息的时间，过程栏才能把
        // 子智能体开始/完成计数条按步骤位置摆进去。
        if (m.ts) {
          for (const b of blocks) {
            if (b && b.ts == null) b.ts = m.ts;
          }
        }
        blocks.forEach((b, index) => mobileQuoteBlockIds.set(b, { row: m.id || '', block: index }));
        (cur.quoteRows = cur.quoteRows || []).push(m.id);
        cur.msgs.push(m);
        const texts = blocks.filter(b => b.type === 'text');
        cur.blocks.push(...blocks);
        if (m.webActivity) (cur.webActivities = cur.webActivities || []).push(m.webActivity);
        cur.segments.push({ texts, meta: m.meta || null, blocks, webActivity: m.webActivity });
        if (m.ts) cur.ts = m.ts;
        if (m.meta) cur.meta = mergeMeta(cur.meta, m.meta);
      } else if (m.steer) {
        // 插话留在同一轮里：收起时露在过程条上方，展开时按原位置插回过程。
        if (cur) {
          cur.steers.push({ id: m.id, text: m.text || '', images: m.images, at: cur.blocks.length });
          if (m.ts) cur.ts = m.ts;
        } else {
          m.chatTime = chatTimes ? (chatTimes.get(m) || '') : '';
          out.push(m);
          curUserTs = m.ts || null;
        }
      } else if (isCompactSummaryMessage(m)) {
        // 压缩摘要把同一轮切成前后两块：压缩前的那一块只保留用时和命中率
        if (cur) {
          cur.cutByCompact = true;
          for (const mm of cur.msgs || []) addCompactPrior(mm.usage, mm.ts);
        }
        cur = null;
        flushUserStop();
        m.chatTime = chatTimes ? (chatTimes.get(m) || '') : '';
        out.push(m);
        curUserTs = null;
        afterCompact = true;
        lastCompactTs = m.ts || null;
      } else {
        cur = null;
        flushUserStop();
        m.chatTime = chatTimes ? (chatTimes.get(m) || '') : '';
        out.push(m);
        curUserTs = m.ts || null;
        afterCompact = false;
        compactPrior = null;
        lastCompactTs = null;
        // 还没等助手输出就停止/出错：服务端把 stopped / error 记在用户消息上，
        // 和 PC 一样在这一轮下面补一条「已停止」或失败原因。
        if (m.meta && (m.meta.stopped || m.meta.error)) pendingUserStop = m.meta;
      }
    }
    flushUserStop();

    // 和 PC 一样：最后一次过程或最后一次插话之后的文字才是最终结论；
    // 中间插话产生的白字结论收进过程。
    for (const item of out) {
      if (item.role !== 'assistant' || !item.segments) continue;
      if (item.webActivities) item.webAt = markup?.webPosition?.(item.segments);
      const cut = groupCut(item);
      item.cut = cut;
      const tail = [];
      for (const seg of item.segments) {
        const after = seg.texts.filter(b => item.blocks.indexOf(b) > cut);
        after.forEach((b, i) => {
          // 同一段消息里只有最后一块带统计，避免一条统计重复贴在多段文字后。
          tail.push({ block: b, meta: i === after.length - 1 ? seg.meta : null });
        });
      }
      item.conclusions = tail;
      // 这一轮里 Agent/Task 调用的子代理用量和按轮归属的根代理，计入整轮 tokens 和费用。
      // 最后一段的 meta 可能只带自己的 unlinked 归属，需要补上整轮合并后的值。
      const subUsage = subagentUsageForBlocksMobile(item.blocks);
      const extraSub = {
        ...(subUsage && { subUsage }),
        ...(item.meta?.subagentUsage && { subagentUsage: item.meta.subagentUsage }),
        ...(item.meta?.subagentAgentIds && { subagentAgentIds: item.meta.subagentAgentIds })
      };
      if (Object.keys(extraSub).length) {
        item.meta = { ...(item.meta || {}), ...extraSub };
        if (tail.length) {
          const last = tail[tail.length - 1];
          last.meta = { ...(last.meta || {}), ...extraSub };
        }
      }
      // 压缩摘要把同一轮切成前后两块：和 PC 一致，前一块只留用时和命中率；
      // 后一块优先用整轮累计记录，整轮记录缺失时用本块 + 压缩前转录用量兜底合并。
      if (item.cutByCompact || (item.compactPrior && item.compactPrior.usage)) {
        const stored = item.meta || null;
        const ownMeta = deriveTurnMetaMobile(item.msgs, item.userTs);
        const subFields = src => ({
          ...(src && src.subUsage && { subUsage: src.subUsage }),
          ...(src && src.subagentUsage && { subagentUsage: src.subagentUsage }),
          ...(src && src.subagentAgentIds && { subagentAgentIds: src.subagentAgentIds })
        });
        let compactMeta = null;
        if (item.cutByCompact) {
          const base = stored || ownMeta;
          compactMeta = {
            duration: ownMeta ? ownMeta.duration : null,
            usage: ownMeta ? ownMeta.usage : null,
            ts: ownMeta ? ownMeta.ts : (base && base.ts),
            ...(base && base.model && { model: base.model }),
            ...(base && base.effort && { effort: base.effort }),
            ...subFields(base),
            hideTokensCost: true
          };
        } else {
          let own = 0;
          for (const mm of item.msgs || []) own += usageTokenTotalMobile(mm.usage);
          const priorTokens = usageTokenTotalMobile(item.compactPrior.usage);
          const expected = own + priorTokens;
          const total = stored ? usageTokenTotalMobile(stored.usage) : 0;
          const last = item.msgs && item.msgs[item.msgs.length - 1];
          const sinceCompact = () => {
            if (!item.compactTs || !last || !last.ts) return null;
            const d = new Date(last.ts).getTime() - new Date(item.compactTs).getTime();
            return isFinite(d) && d >= 0 ? d : null;
          };
          if (stored && total > 0 && Math.abs(total - expected) <= Math.max(5000, expected * 0.02)) {
            let duration = ownMeta ? ownMeta.duration : null;
            if (duration == null) duration = sinceCompact();
            compactMeta = {
              duration,
              usage: ownMeta ? ownMeta.usage : null,
              ts: stored.ts,
              ...(stored.model && { model: stored.model }),
              ...(stored.effort && { effort: stored.effort }),
              ...(stored.usagePeak && { usagePeak: stored.usagePeak }),
              ...(stored.usageOffpeak && { usageOffpeak: stored.usageOffpeak }),
              ...subFields(stored),
              ...(stored.stopped && { stopped: true }),
              ...(stored.error && { error: stored.error }),
              totals: stored.usage
            };
          } else if (!stored || !total) {
            const ownUsage = ownMeta ? ownMeta.usage : null;
            const totals = sumUsageMobile(ownUsage, item.compactPrior.usage);
            if (totals && usageTokenTotalMobile(totals) > 0) {
              const peak = sumUsageMobile(ownMeta && ownMeta.usagePeak, item.compactPrior.usagePeak);
              const offpeak = sumUsageMobile(ownMeta && ownMeta.usageOffpeak, item.compactPrior.usageOffpeak);
              const model = (stored && stored.model) || (ownMeta && ownMeta.model);
              const effort = (stored && stored.effort) || (ownMeta && ownMeta.effort);
              let duration = ownMeta && ownMeta.duration != null ? ownMeta.duration : (stored ? stored.duration : null);
              if (duration == null) duration = sinceCompact();
              compactMeta = {
                duration,
                usage: ownUsage,
                ts: (stored && stored.ts) || (ownMeta && ownMeta.ts),
                ...(model && { model }),
                ...(effort && { effort }),
                ...subFields(stored),
                ...(stored && stored.stopped && { stopped: true }),
                ...(stored && stored.error && { error: stored.error }),
                totals,
                ...(peak && { usagePeak: peak }),
                ...(offpeak && { usageOffpeak: offpeak })
              };
            }
          }
        }
        if (compactMeta) {
          item.meta = compactMeta;
          for (const c of item.conclusions) c.meta = null;
        }
      }
      delete item.segments;
    }

    // 「已编辑文件」按整个任务轮次聚合一次，放在本轮最后一个助手分组的结论后面。
    // 插话只分隔过程，不重复生成编辑卡片；后台通知续跑也并回同一轮。
    let turnGroups = [];
    const flushTurnEdits = () => {
      if (!turnGroups.length) return;
      const blocks = [];
      for (const g of turnGroups) {
        for (const b of g.blocks || []) blocks.push(b);
        g.editBlocks = [];
      }
      turnGroups[turnGroups.length - 1].editBlocks = blocks;
      turnGroups = [];
    };
    for (const item of out) {
      if (item.role === 'assistant') turnGroups.push(item);
      else if (!item.steer) flushTurnEdits();
    }
    flushTurnEdits();
    return out;
  }

  /** 新对话没有消息时，显示与客户端一致的空状态。 */
  function chatEmptyNode() {
    const cwd = (S.conv && S.conv.cwd) || '';
    const d = el('div', 'chat-empty');
    d.innerHTML = `
      <div class="chat-empty-mark" aria-hidden="true">${PROCESS_STAR_SVG}</div>
      <div class="chat-empty-title">开始对话</div>
      <p class="chat-empty-sub">在下面的输入框里写下任务，点「发送」开始。</p>
      ${cwd ? `<button type="button" class="chat-empty-folder" title="切换工作文件夹">当前文件夹 <code>${escapeHtml(cwd)}</code> <span>切换</span></button>` : ''}
      <div class="chat-empty-tips">点左下角回形针添加文件或图片</div>`;
    const folder = d.querySelector('.chat-empty-folder');
    if (folder) folder.onclick = () => chooseMoveFolder(S.convId, S.conv.cwd, S.running);
    return d;
  }

  function clearChatEmpty() {
    const e = document.querySelector('#messages .chat-empty');
    if (e) e.remove();
  }

  let deferredBlocks = null;
  let finishedLivePending = false;
  function deferHistoryRender() {
    S.needsHistoryRender = true;
    deferredBlocks = S.live ? new Map((S.live.blocks || []).map(b => [b.key, b])) : null;
  }

  const NEAR_BOTTOM_PX = 100;
  let readingAnchor = null;

  // 加载更早的消息时序号会重排，按原消息 ID 恢复。图片/公式稍晚撑开时沿用同一锚点。
  function settleReadingAnchor() {
    const a = readingAnchor;
    if (!a || !readingHistory || !a.node.isConnected || performance.now() > a.until) {
      readingAnchor = null;
      return;
    }
    const box = $('#messages');
    const delta = a.node.getBoundingClientRect().top - box.getBoundingClientRect().top - a.offset;
    if (Math.abs(delta) > 1) {
      box.scrollTop += delta;
      lastScrollTop = box.scrollTop;
    }
  }

  function renderMessages(forceBottom = false, anchor = null) {
    S.needsHistoryRender = false;
    deferredBlocks = null;
    finishedLivePending = false;
    const box = $('#messages');
    const restoreWeb = markup?.rememberWebActivity?.(box);
    // 历史 DOM 重建后旧卡片已不存在，重新按 toolUseId / prompt 认领子代理
    S.subagentClaimed = new Map();
    // 强制贴底或按补页锚点定位时，不需要测量即将移除的旧消息。
    const keepPosition = !forceBottom && !anchor;
    const oldTop = keepPosition ? box.scrollTop : 0;
    const oldGap = keepPosition ? box.scrollHeight - oldTop - box.clientHeight : 0;
    const wasNear = oldGap < NEAR_BOTTOM_PX;
    let liveVisible = false, scrollAnchor = null, precedingAnchor = null;
    readingAnchor = null;
    const oldWindowStart = renderedStart;
    if (keepPosition && (readingHistory || !wasNear)) {
      const bounds = box.getBoundingClientRect();
      const boxTop = bounds.top;
      // 用户正在看历史时只按已渲染消息做锚点，不再测量旧的实时区（可能很大且马上被替换）。
      const live = readingHistory ? null : box.querySelector('#liveTurn')?.getBoundingClientRect();
      liveVisible = !!live && live.bottom > boxTop + 1 && live.top < bounds.bottom - 1;
      // 记录第一条可见消息的位置，避免它上方的内容变化导致跳动。
      const nodes = box.querySelectorAll('[data-mi]');
      for (const node of nodes) {
        const r = node.getBoundingClientRect();
        if (r.bottom > boxTop + 1) {
          scrollAnchor = { id: node.dataset.quoteRow, mi: node.dataset.mi, offset: r.top - boxTop };
          break;
        }
      }
      // 视口停在实时区（历史消息都已滑出屏幕上方）时，记下最后一条历史消息的位置：
      // 结束刷新可能往窗口上方补入更早的消息，靠它补偿整段历史下移。
      if (!scrollAnchor && nodes.length) {
        const node = nodes[nodes.length - 1];
        precedingAnchor = { id: node.dataset.quoteRow, mi: node.dataset.mi, offset: node.getBoundingClientRect().top - boxTop };
      }
    }
    box.innerHTML = '';
    const historyMsgs = (S.conv && S.conv.messages) || [];
    if (!historyMsgs.length && !finishingTail && !S.live && !S.running && !S.pendingEcho) {
      box.appendChild(chatEmptyNode());
    }

    if (S.conv && S.conv.hasMore) {
      // 加载中途或自动补页链未结束时若有实时事件触发重建，新按钮也要保持“正在加载”状态。
      const busy = olderUiBusy();
      const older = el('button', 'load-older',
        busy ? '正在加载更早消息…' : '↑ 加载更早消息');
      older.type = 'button';
      older.disabled = busy;
      older.classList.toggle('loading', busy);
      older.onclick = () => {
        if (olderUiBusy()) return;
        loadOlderMessages(true);
      };
      box.appendChild(older);
    }

    const historyList = historyForRender();
    const chatTimes = chatTimeLabelsFor(historyList);
    let mi = 0;
    let turnOrdinal = 0;
    let curTurnSeq = 0;
    for (const m of groupedHistory(historyList, chatTimes)) {
      if (m.role !== 'assistant' && !m.steer && !isCompactSummaryMessage(m)) {
        turnOrdinal += 1;
        curTurnSeq = turnOrdinal;
      }
      const node = messageNode(m);
      if (node) {
        node.dataset.mi = String(mi++);
        if (curTurnSeq) {
          for (const card of node.querySelectorAll('.image-view')) {
            card.dataset.turnSeq = String(curTurnSeq);
          }
        }
        box.appendChild(node);
      }
    }
    // 图片卡片只保留最近两次已完成任务的图，更早的保留标题、清空缩略图
    clearOldImageCards(box, Math.max(1, turnOrdinal - 1));
    syncChatTimeDividers(box, chatTimes);
    if (finishingTail) box.append(...finishingTail.nodes);
    const live = el('div', 'live-turn');
    live.id = 'liveTurn';
    if (historyList.length && !S.live && !S.pendingEcho && !finishingTail) {
      live._historyRows = historyList;
      live._historyDay = chatDayKey(new Date());
    }
    box.appendChild(live);
    if (S.live) renderLiveTurn();
    else {
      reconnectTableViewer();
      // 没有运行中的实时区了：旧 liveEls/过程引用指向已脱离文档的节点，顺手释放。
      S.liveEls.clear();
      resetLiveProcess();
      if (S.pendingEcho) {
        // 服务器历史里已经有这条用户消息时不再重复画（后台回来/任务刚结束的常见情况）
        const echo = S.pendingEcho;
        const msgs = (S.conv && S.conv.messages) || [];
        let lastUser = null;
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i] && msgs[i].role === 'user') { lastUser = msgs[i]; break; }
        }
        let dup = false;
        if (lastUser && String(lastUser.text || '') === String(echo.text || '') &&
            !!lastUser.steer === !!echo.steer) {
          const lt = lastUser.ts ? Date.parse(lastUser.ts) : 0;
          const et = echo.ts ? Date.parse(echo.ts) : 0;
          dup = !lt || !et || Math.abs(lt - et) < 120000;
        }
        if (finishingTail || !dup) appendUserNodeWithTime(live, echo);
      }
    }
    restoreWeb?.();

    if (anchor) {
      // 往上补了内容：保持当前正在看的那一段不动
      box.scrollTop = Math.max(0, anchor.top + (box.scrollHeight - anchor.h));
      readingHistory = true;
      lastScrollTop = box.scrollTop;
    } else if (forceBottom || (!readingHistory && (wasNear || oldGap < box.clientHeight))) {
      // 离底部不足一屏：说明在看当前任务/结论，直接跟到最新内容
      maybeScroll(true);
    } else if (liveVisible && !readingHistory) {
      // 正在看流式结论：保持离底部的距离，跟着最终结论走，而不是按旧 scrollTop 恢复
      const maxTop = Math.max(0, box.scrollHeight - box.clientHeight);
      box.scrollTop = Math.max(0, maxTop - oldGap);
      readingHistory = false;
      lastScrollTop = box.scrollTop;
    } else {
      readingHistory = true;
      const windowGrew = !!(S.conv && Number.isFinite(S.conv.start) && S.conv.start < oldWindowStart);
      const findNode = a => {
        if (!a) return null;
        const { id, mi } = a;
        if (id) return [...box.querySelectorAll('[data-mi]')].find(n =>
          n.dataset.quoteRow === id || n.quoteRows?.includes(id)) || null;
        // 无消息 id 的旧节点按序号查找；窗口向上扩过页时序号整体后移，不能沿用旧序号。
        return windowGrew ? null : box.querySelector('[data-mi="' + mi + '"]');
      };
      let pinned = scrollAnchor || precedingAnchor;
      let node = pinned ? findNode(pinned) : null;
      if (!node && scrollAnchor && precedingAnchor) {
        pinned = precedingAnchor;
        node = findNode(pinned);
      }
      box.scrollTop = oldTop;
      if (node) {
        readingAnchor = { node, offset: pinned.offset, until: performance.now() + 1800 };
        settleReadingAnchor();
      } else if (windowGrew) {
        // 没有可用的历史消息锚点（整屏都是实时区），刷新又往窗口上方补了更早的消息：
        // 沿用旧 scrollTop 会落到刚补进来的旧消息上，改按离底部的距离恢复。
        const maxTop = Math.max(0, box.scrollHeight - box.clientHeight);
        box.scrollTop = Math.max(0, maxTop - oldGap);
      }
      lastScrollTop = box.scrollTop;
    }
    rememberRenderedBase();
    scheduleProcessCollapseUpdate();
    // 打开对话/重建后如果已经停在顶部，继续补到有可滚动余量为止。
    if (S.conv && S.conv.hasMore) scheduleOlderPump(180);
  }

  // 记录当前 DOM 对应到哪一版消息：后台同步若只换了数组、没来得及重建 DOM，就不能增量插入。
  let renderedBase = 0;
  let renderedFirstId = '';
  let renderedStart = 0;

  function messageKey(m) {
    if (!m) return '';
    if (m.id) return 'id:' + m.id;
    return [m.role || '', m.ts || '', String(m.text || '').slice(0, 48)].join('|');
  }

  function rememberRenderedBase() {
    const all = (S.conv && S.conv.messages) || [];
    renderedBase = all.length;
    renderedFirstId = messageKey(all[0]);
    renderedStart = Number.isFinite(S.conv && S.conv.start) ? S.conv.start : 0;
  }

  /** 普通用户消息/压缩摘要会强制结束上一轮，可作为“新旧分组不会再合并”的硬边界。 */
  function startsNewTurn(m) {
    return !!m && m.role !== 'assistant' && !m.steer;
  }

  function isTurnBoundaryNode(node) {
    if (node.classList.contains('compact-divider')) return true;
    if (!node.classList.contains('msg') || node.classList.contains('assistant')) return false;
    return !node.querySelector(':scope > .steer-tag');
  }

  /** 只重建新一页和跨页那一轮，其余旧消息节点、展开状态和滚动惯性都保留。 */
  function prependOlderMessages(box, older, anchor) {
    const msgs = historyForRender();
    const chatTimes = chatTimeLabelsFor(msgs);
    const base = older.length;
    // 页边界经常落在一轮任务中间：这一轮的编辑/统计卡片需要连同新页一起重算，
    // 但下一个普通用户消息之后的分组不受前缀影响，可以继续复用旧节点。
    let cut = base;
    while (cut < msgs.length && !startsNewTurn(msgs[cut])) cut += 1;

    const frag = document.createDocumentFragment();
    for (const m of groupedHistory(msgs.slice(0, cut), chatTimes)) {
      const node = messageNode(m);
      if (node) frag.appendChild(node);
    }

    // 旧的跨页轮次节点会被重算的节点替代；边界之后的节点保持原样。
    const replaced = [];
    let firstKept = null;
    for (const node of box.children) {
      if (!node.matches('.msg, .compact-divider')) continue;
      if (isTurnBoundaryNode(node)) { firstKept = node; break; }
      replaced.push(node);
    }
    for (const node of replaced) node.remove();
    const live = document.getElementById('liveTurn');
    box.insertBefore(frag, firstKept || finishingTail?.nodes[0] || live || null);

    // 插入后重新编号：data-mi 供滚动锚点使用，data-turnSeq 决定哪些旧图被清理。
    let mi = 0;
    let turnOrdinal = 0;
    for (const node of box.querySelectorAll(':scope > .msg, :scope > .compact-divider')) {
      if (node.classList.contains('msg') && !node.classList.contains('assistant')
          && !node.querySelector(':scope > .steer-tag')) {
        turnOrdinal += 1;
      }
      node.dataset.mi = String(mi++);
      if (turnOrdinal) {
        for (const card of node.querySelectorAll('.image-view')) {
          card.dataset.turnSeq = String(turnOrdinal);
        }
      }
    }
    clearOldImageCards(box, Math.max(1, turnOrdinal - 1));
    // 补页后旧的第一条用户消息可能不再是第一段，重新对齐时间条。
    syncChatTimeDividers(box, chatTimes);
    // 仅在原有部分仍逐条一致时，才把补页后的整段登记为可复用历史。
    if (live?._historyRows && !S.live && !S.pendingEcho && !finishingTail) {
      live._historyRows = sameHistoryRows(live._historyRows, msgs, base) ? msgs : null;
    }

    // 浏览器可能已经按滚动锚定补齐了位置；已对齐时不再写 scrollTop，避免打断正在进行的惯性。
    const expected = anchor.top + (box.scrollHeight - anchor.h);
    if (Math.abs(box.scrollTop - expected) > 1) {
      box.scrollTop = Math.max(0, expected);
    }
    readingHistory = true;
    lastScrollTop = box.scrollTop;
    rememberRenderedBase();
    scheduleProcessCollapseUpdate();
  }

  function quotePreview(text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(s);
    return chars.slice(0, 5).join('') + (chars.length > 5 ? '…' : '');
  }

  function quoteSourceText(q) {
    const src = String((q && q.source) || '').trim();
    const role = q && q.role === 'user' ? '我的消息' : q && q.role === 'assistant' ? 'Claude 回复' : '';
    return '引自「' + (src || '未知对话') + '」' + (role ? ' · ' + role : '');
  }

  function parseQuoteBlocks(text) {
    const src = String(text || '');
    const re = /\s*<gui-quote>[ \t]*\r?\n([^\n]*)\r?\n([\s\S]*?)<\/gui-quote>/y;
    const quotes = [];
    let last = 0;
    let m;
    while ((m = re.exec(src))) {
      let meta;
      try { meta = JSON.parse(m[1]); } catch { break; }
      if (typeof meta?.source !== 'string') break;
      let t = m[2].replace(/\r\n?/g, '\n').replace(/\n$/, '');
      if (meta.escapedQuoteTags) t = t.replace(/&lt;(\/?gui-quote)/gi, '<$1').replace(/&amp;/g, '&');
      if (t) quotes.push({ text: t, source: meta.source, sourceId: String(meta.conv || ''), role: String(meta.role || ''),
        loc: meta.loc || null,
        linkId: typeof meta.linkId === 'string' && /^[a-f0-9]{32}$/.test(meta.linkId) ? meta.linkId : '',
        comment: typeof meta.comment === 'string' ? meta.comment : '',
        number: Number.isSafeInteger(meta.number) && meta.number > 0 ? meta.number : null });
      last = re.lastIndex;
    }
    return { text: src.slice(last).trim(), quotes };
  }

  function quoteNode(q) {
    const box = el('div', 'sent-quote');
    const prefix = q.number ? '#' + q.number + ' · ' : '';
    const preview = el('span', 'quote-preview', prefix + q.text);
    const src = el('span', 'quote-source', quoteSourceText(q));
    if (q.sourceId) {
      const jump = el('button', 'quote-node');
      jump.type = 'button';
      jump.dataset.quoteAction = 'jump';
      jump.setAttribute('aria-label', (q.number ? '引用 #' + q.number : '引用') + '，跳到原文：' + quotePreview(q.text));
      jump.appendChild(preview);
      if (q.comment) jump.appendChild(el('span', 'quote-sent-comment', q.comment));
      jump.appendChild(src);
      jump.onclick = () => { void jumpToSentMobileQuote(q, jump.closest('.msg.user')); };
      box.appendChild(jump);
    }
    // 老消息可能没有可跳转的来源；长引用也可直接在当前会话中展开查看。
    if (!q.sourceId || q.text.length > 70 || q.comment?.length > 60 || /\n/.test(q.text + (q.comment || ''))) {
      box.classList.add('has-quote-detail');
      const detail = el('details', q.sourceId ? 'quote-disclosure' : 'quote-node');
      const summary = el('summary', 'quote-head');
      if (q.sourceId) summary.textContent = '查看完整引用';
      else summary.append(el('span', 'quote-preview', prefix + quotePreview(q.text)), src);
      detail.append(summary, el('div', 'quote-full', q.text));
      if (q.comment) detail.appendChild(el('div', 'quote-full', '我的注释 · ' + q.comment));
      box.appendChild(detail);
    }
    return box;
  }

  function userTextInfo(text) {
    const parsed = parseQuoteBlocks(text);
    let t = parsed.text;
    let ref = false;
    let sources = [];
    let files = [];
    let fileRef = false;
    const digest = window.ClaudeRefDigest;
    if (digest && typeof digest.hasBlock === 'function' && digest.hasBlock(t)) {
      sources = typeof digest.refSources === 'function' ? digest.refSources(t) : [];
      t = digest.stripBlock(t);
      ref = true;
    } else {
      const re = /<gui-reference-context>[\s\S]*?<\/gui-reference-context>/;
      if (re.test(t)) {
        t = t.replace(re, '').trim();
        ref = true;
      }
    }
    if (digest && typeof digest.stripFileRefs === 'function') {
      const info = digest.stripFileRefs(t);
      t = info.text;
      files = info.files;
    } else {
      const marker = '[引用的文件/文件夹，请按需读取]';
      const idx = t.indexOf(marker);
      if (idx >= 0) {
        fileRef = true;
        t = t.slice(0, idx).trim();
      }
    }
    // 云解析附件只是显示成只读快照卡片，原文和上传通道保持原样
    let cloudLabel = '';
    if (digest && typeof digest.splitCloudLabel === 'function') {
      const cloud = digest.splitCloudLabel(t);
      t = cloud.text;
      cloudLabel = cloud.cloudLabel;
    }
    return { text: t, quotes: parsed.quotes, ref, sources, files, fileRef, cloudLabel };
  }

  function pathBaseName(p) {
    const s = String(p || '').replace(/[\\/]+$/, '');
    const m = s.match(/[^\\/]+$/);
    return m ? m[0] : s;
  }

  /** 已发送气泡里显示引用来源/文件，不再只给一个笼统标签 */
  function userChips(items) {
    const row = el('div', 'user-chips');
    for (const item of items) {
      const chip = el('span', 'user-chip' + (item.cls ? ' ' + item.cls : ''));
      chip.title = item.tip;
      chip.appendChild(el('span', 'user-chip-ic', item.icon));
      chip.appendChild(el('span', 'user-chip-name', item.label));
      if (item.tag) chip.appendChild(el('span', 'user-chip-tag', item.tag));
      row.appendChild(chip);
    }
    return row;
  }

  function compactDividerNode() {
    return el('div', 'compact-divider', '上下文对话已压缩');
  }

  /** 记下运行中途压缩的位置：按压缩时已输出的块数，重建实时区时把分隔条放回原处 */
  function recordLiveCompact(live, ev) {
    if (!live) return;
    const afterBlocks = typeof ev.afterBlocks === 'number' ? ev.afterBlocks : (live.blocks || []).length;
    const compacts = live.compacts || (live.compacts = []);
    if (!compacts.some(c => c.afterBlocks === afterBlocks)) compacts.push({ afterBlocks, post: ev.post || 0 });
  }

  // 长消息（例如一整段 App 日志）默认收起，和电脑端保持一致。
  const LONG_USER_TEXT_CHARS = 1200;
  const LONG_USER_TEXT_LINES = 16;

  function isLongUserText(text) {
    const s = String(text || '');
    return s.length > LONG_USER_TEXT_CHARS || s.split('\n').length > LONG_USER_TEXT_LINES;
  }

  function isCompactSummaryMessage(m) {
    if (!m) return false;
    const text = String(m.text || '');
    // 只有完整、独立成行的引用块才算引用；摘要正文里可能只是提到这个标签。
    const refBlock = /(?:^|\n)<gui-reference-context>[ \t]*\r?\n[\s\S]*?\r?\n<\/gui-reference-context>[ \t]*(?=\r?\n|$)/i;
    if (refBlock.test(text)) return false;
    if (m.compactSummary || m.isCompactSummary) return true;
    return /^\s*(?:This session is being continued|The summary below covers)/i.test(text);
  }

  function sameUserPayload(a, b) {
    if (!a || !b) return false;
    if (!!a.steer !== !!b.steer) return false;
    if (String(a.text || '') !== String(b.text || '')) return false;
    const ai = Array.isArray(a.images) ? a.images.length : 0;
    const bi = Array.isArray(b.images) ? b.images.length : 0;
    return ai === bi;
  }

  /** 发送成功后先本地画出自己的消息，不依赖 SSE 回显；回显到了再去重。 */
  function appendSentUser(msg) {
    if (!msg || !S.convId) return;
    clearChatEmpty();
    let pendingTurn = false;
    if (S.running && S.live) {
      if ((S.live.users || []).some(u => sameUserPayload(u, msg))) return;
      S.live.users.push({ ...msg, optimistic: true, afterBlocks: (S.live.blocks || []).length });
    } else {
      if (S.pendingEcho && sameUserPayload(S.pendingEcho, msg)) return;
      S.pendingEcho = { ...msg, optimistic: true };
      pendingTurn = true;
    }
    const box = $('#liveTurn');
    if (box) {
      if (pendingTurn) appendUserNodeWithTime(box, msg);
      else box.appendChild(userNode(msg));
      maybeScroll(true);
    } else {
      renderMessages();
    }
  }

  function userNode(m) {
    if (isCompactSummaryMessage(m)) {
      // 压缩摘要不在手机上调出整段总结，只留一条分隔线
      return compactDividerNode();
    }
    const d = el('div', 'msg user');
    d._chatMsg = m;
    d.dataset.chatTime = m.chatTime || '';
    const chatAt = parseChatTime(m.ts);
    if (chatAt) d.dataset.chatTs = String(chatAt.t);
    if (m.id) d.dataset.quoteRow = m.id;
    if (m.steer) d.appendChild(el('span', 'steer-tag', '插话'));

    const info = userTextInfo(m.text || '');
    if (info.sources.length) {
      d.appendChild(userChips(info.sources.map(s => ({
        icon: '❝',
        label: s.title || '未命名对话',
        tip: '引自「' + (s.title || '未命名对话') + '」' + (s.folder ? '\n' + s.folder : '') + '\n· 已按问题筛选相关片段'
      }))));
    } else if (info.ref) {
      d.appendChild(el('span', 'ref-tag', '引用对话 · 已按问题筛选'));
    }
    if (info.cloudLabel || info.files.length) {
      const chips = [];
      if (info.cloudLabel) {
        const tip = (window.ClaudeRefDigest?.CLOUD_LABEL_TIP ||
          '发送时上传到 DeepSeek 的文档快照，本地修改不会同步；需要更新请重新勾选云解析发送。云端默认保留 24 小时。') + '\n' + info.cloudLabel;
        chips.push({ icon: '📄', label: info.cloudLabel, tip, tag: '云解析快照', cls: 'cloud-file' });
      }
      for (const f of info.files) chips.push({
        icon: f.isDir ? '📁' : '📄',
        label: pathBaseName(f.path) || f.path,
        tip: f.path + (f.isDir ? '（文件夹）' : '')
      });
      d.appendChild(userChips(chips));
    } else if (info.fileRef) {
      d.appendChild(el('span', 'ref-tag', '引用文件'));
    }

    // 图片放在文字前面，多张时三列小预览；手机页内联只加载缩略图，点开才取原图
    const imgs = (m.images || []).filter(img => img && (img.data || img.url));
    if (imgs.length) {
      const grid = el('div', 'user-images' + (imgs.length === 1 ? ' one' : ''));
      const inline = imgs.map(img => img.url
        ? toolImageSrc(img.url)
        : `data:${img.media_type || 'image/png'};base64,${img.data}`);
      const full = imgs.map((img, idx) => img.full_url ? toolImageSrc(img.full_url) : inline[idx]);
      inline.forEach((src, idx) => {
        const wrap = el('div', 'user-image');
        const i = el('img');
        i.src = src;
        i.loading = 'lazy';
        i.decoding = 'async';
        // 缩略图缓存被清理时直接回退原图，避免出现破图
        let fellBack = false;
        i.onerror = () => {
          if (fellBack) return;
          fellBack = true;
          i.src = full[idx];
        };
        i.onclick = () => openImageViewer(full[idx], full, idx);
        wrap.appendChild(i);
        if (imgs.length > 1) {
          const num = el('span', 'img-num');
          num.appendChild(el('span', null, String(idx + 1)));
          wrap.appendChild(num);
        }
        grid.appendChild(wrap);
      });
      d.appendChild(grid);
    }
    (info.quotes || []).forEach((q, i) => {
      if (!q.linkId && m.id) q.linkId = QuoteLocator.linkKey(m.id, i);
      d.appendChild(quoteNode(q));
    });
    if (info.text) {
      const textEl = el('div', 'utext');
      tagMobileQuoteScope(textEl, null, m.id);
      // 用户自己写的 Markdown 图片语法只当文字，不加载本地/远程图片
      textEl.innerHTML = formatText(info.text, { images: false });
      enhanceCodeBlocks(textEl);
      d.appendChild(textEl);
      if (isLongUserText(info.text)) {
        textEl.classList.add('collapsed');
        const label = `展开全部 · ${info.text.length.toLocaleString()} 字`;
        const btn = el('button', 'utext-expand', label);
        btn.type = 'button';
        btn.onclick = () => {
          const collapsed = textEl.classList.toggle('collapsed');
          btn.textContent = collapsed ? label : '收起';
        };
        d.appendChild(btn);
      }
    }
    return d;
  }

  function steerInlineNode(s) {
    const wrap = el('div', 'steer-inline');
    wrap.appendChild(userNode({ role: 'user', id: s.id, steer: true, text: s.text || '', images: s.images }));
    return wrap;
  }

  function messageNode(m) {
    if (m.role === 'user') return userNode(m);
    const wrap = el('div', 'msg assistant');
    if (m.id) wrap.dataset.quoteRow = m.id;
    wrap.quoteRows = m.quoteRows || [m.id];
    const blocks = (m.blocks || []).filter(Boolean);
    const cut = Number.isInteger(m.cut) ? m.cut : groupCut(m);
    const processBlocks = cut >= 0 ? blocks.slice(0, cut + 1) : [];
    const steers = Array.isArray(m.steers) ? m.steers : [];
    const conclusions = Array.isArray(m.conclusions)
      ? m.conclusions.filter(c => c && c.block)
      : blocks.slice(cut + 1)
        .filter(b => b && b.type === 'text' && String(b.text || '').trim())
        .map(block => ({ block, meta: null }));
    const finalText = conclusions.length
      ? conclusions.map(c => String(c.block.text || '')).filter(t => t.trim()).join('\n')
      : '';

    // 过程条收起时插话显示在它上方；展开后收回原位置，和 PC 一致。
    const web = m.webActivities && markup?.buildWebActivity?.(m.webActivities);
    if (processBlocks.length || web) {
      const summaries = [];
      for (const s of steers) {
        const summary = steerInlineNode(s);
        summary.classList.add('steer-summary');
        wrap.appendChild(summary);
        summaries.push(summary);
      }
      const procEl = processNode(processBlocks, steers, m, web);
      wrap.appendChild(processRowNode(procEl, false));
      const sync = () => {
        for (const n of summaries) n.style.display = procEl.open ? 'none' : '';
      };
      sync();
      procEl.addEventListener('toggle', sync);
    } else if (steers.length) {
      for (const s of steers) wrap.appendChild(steerInlineNode(s));
    }
    let stoppedShown = false;
    for (const c of conclusions) {
      if (c.block && c.block.syntheticStop) {
        // CLI 中断占位「No response requested.」：有已停止记录时沿用底部的「■ 已停止」
        if (c.meta) {
          if (c.meta.stopped) stoppedShown = true;
          wrap.appendChild(turnMetaNode(c.meta, m.blocks));
        }
        if (!(m.meta?.stopped || m.userStopped)) wrap.appendChild(el('div', 'err-block', '■ 已停止（任务异常中断）'));
        continue;
      }
      const node = blockNode(c.block);
      if (!node) continue;
      wrap.appendChild(node);
      if (c.meta) {
        if (c.meta.stopped) stoppedShown = true;
        wrap.appendChild(turnMetaNode(c.meta, m.blocks));
      }
    }
    const errorText = (m.meta && m.meta.error) || m.userError || '';
    if (errorText && !(m.meta?.stopped || m.userStopped)) {
      wrap.appendChild(errorBlockNode(errorText));
    }
    const cwd = S.conv?.cwd || '';
    const fileText = markup?.prepare(finalText)?.text ?? finalText;
    const artifacts = extractArtifactPaths(fileText, cwd);
    if (artifacts.length) {
      // 锚点不占布局，原目录没有这个文件时，移到新目录后仍可再次核对。
      const anchor = document.createComment('artifacts');
      wrap.appendChild(anchor);
      let card = null;
      let revision = 0;
      const renderFiles = paths => {
        const seq = ++revision;
        verifyArtifactFiles(paths).then(files => {
          if (revision !== seq || !anchor.isConnected) return;
          const expanded = card?.querySelector('.artifact-row:nth-child(4):not([hidden])');
          card?.remove();
          card = files.length ? artifactNode(files) : null;
          if (card) {
            if (expanded) card.querySelector('.edit-more')?.click();
            anchor.after(card);
            // 文件核验可能晚于首帧贴底。沿用自动跟随，用户已上滑时保留阅读位置。
            maybeScroll();
          }
        });
      };
      renderFiles(artifacts);
      // 只有相对 Markdown 图片路径依赖会话目录，绝对路径按原样保留。
      if (fileText.includes('![')) wrap.onFolderChange = next => {
        const paths = extractArtifactPaths(fileText, next);
        if (paths.length === artifacts.length && paths.every((p, i) => p.path === artifacts[i].path)) return;
        artifacts.splice(0, artifacts.length, ...paths);
        renderFiles(paths);
      };
    }
    const editBlocks = Array.isArray(m.editBlocks) ? m.editBlocks : blocks;
    const edits = aggregateEdits(editBlocks);
    if (edits.length) wrap.appendChild(editCardNode(edits));
    // 没有分条统计时（例如旧消息没有 meta）才显示整轮合并统计。
    if (!conclusions.some(c => c.meta) && m.meta) {
      if (m.meta.stopped) stoppedShown = true;
      wrap.appendChild(turnMetaNode(m.meta, m.blocks));
    }
    // 停止提示和 PC 一样始终落在这一轮最下面；统计已分条显示时也要补上。
    const stopped = !!(m.meta?.stopped || m.userStopped);
    if (stopped && !stoppedShown) wrap.appendChild(turnMetaNode({ stopped: true }, null));
    return wrap;
  }

  function blockNode(b) {
    if (!b || b.type !== 'text') return null;
    const d = el('div', 'txt');
    tagMobileQuoteScope(d, b);
    d.innerHTML = formatText(b.text);
    enhanceConclusionImages(d);
    layoutMarkdownImages(d);
    enhanceCodeBlocks(d);
    return d;
  }

  function toolPathKey(p) {
    return /^(?:[a-z]:|\\\\|\/\/)/i.test(p) ? normPath(p) : p;
  }

  /** 按路径聚合本轮/本条消息里的编辑记录 */
  function aggregateEdits(blocks) {
    const map = new Map();
    const seen = new Set();
    for (const b of blocks || []) {
      if (!b || b.type !== 'tool_use') continue;
      if (b.isError) continue;
      const summary = b.editSummary;
      const info = summary || editToolInfo(b.name, b.input);
      if (!info) continue;
      const id = b.id || b.toolUseId;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const key = toolPathKey(info.path);
      let cur = map.get(key);
      if (!cur) {
        cur = { path: info.path, added: 0, removed: 0, edits: 0, records: [] };
        map.set(key, cur);
      }
      cur.added += info.added;
      cur.removed += info.removed;
      cur.edits += 1;
      if (summary) {
        if (summary.hasDetails && id) cur.records.push({ id });
      } else {
        // 老服务已随工具块发送截断的正文；仅在打开这一行时整理这些改动。
        cur.records.push({ legacy: b });
      }
    }
    return [...map.values()];
  }

  const editDetailCache = new Map();
  let activeDiff;

  async function readEditDetails(id, records, signal) {
    const changes = [];
    let remaining = 256 * 1024;
    let truncated = false;
    for (let i = 0; i < records.length && !truncated;) {
      let batch;
      if (records[i].legacy) {
        const block = records[i++].legacy;
        batch = editChanges(block.name, block.input);
      } else {
        const toolIds = [];
        while (i < records.length && records[i].id && toolIds.length < 128) toolIds.push(records[i++].id);
        const data = await api('/api/edit-diff', { method: 'POST', signal,
          body: JSON.stringify({ id, toolIds }) });
        if (!Array.isArray(data.changes)) throw new Error('服务未返回改动详情');
        truncated = !!data.truncated;
        batch = data.changes;
      }
      for (const c of batch) {
        if (typeof c?.oldText !== 'string' || typeof c?.newText !== 'string') continue;
        if (changes.length >= 200 || remaining <= 0) { truncated = true; break; }
        const oldText = c.oldText.slice(0, remaining);
        remaining -= oldText.length;
        const newText = c.newText.slice(0, remaining);
        remaining -= newText.length;
        changes.push({ oldText, newText });
        if (oldText.length < c.oldText.length || newText.length < c.newText.length) { truncated = true; break; }
      }
      if (i < records.length && (!remaining || changes.length >= 200)) truncated = true;
    }
    return { changes, truncated };
  }

  function renderEditDetails(body, { changes, truncated }) {
    body.replaceChildren();
    if (!changes.length) {
      body.innerHTML = '<div class="diff-empty">没有可展示的行级改动</div>';
    } else {
      let left = 1500;
      for (const [idx, c] of changes.entries()) {
        if (left <= 0) { truncated = true; break; }
        const head = el('div', 'diff-hunk', changes.length > 1 ? `第 ${idx + 1} 次修改` : '改动');
        body.appendChild(head);
        const { rows: shown, truncated: partial } = fileDiffRows(c.oldText, c.newText, left);
        if (partial) truncated = true;
        left -= shown.length;
        const html = shown.map(r => {
          const sign = r.type === 'add' ? '+' : r.type === 'del' ? '-' : ' ';
          return `<div class="diff-row ${r.type}">` +
            `<span class="diff-ln">${r.oldNo == null ? '' : r.oldNo}</span>` +
            `<span class="diff-ln">${r.newNo == null ? '' : r.newNo}</span>` +
            `<span class="diff-sign">${sign}</span>` +
            `<span class="diff-text">${escapeHtml(r.text)}</span></div>`;
        }).join('');
        body.insertAdjacentHTML('beforeend', html);
      }
    }
    if (truncated) body.appendChild(el('div', 'diff-more', '改动较长，当前显示部分内容'));
  }

  async function openDiffSheet(f, id) {
    if (!id || id !== S.convId || activeDiff?.file === f) return;
    activeDiff?.controller.abort();
    const controller = new AbortController();
    activeDiff = { controller, file: f };
    const parts = artifactSplit(f.path);
    $('#diffTitle').textContent = parts.name || '改动';
    $('#diffMeta').textContent = `${f.path} · ${f.edits} 次修改 · +${f.added} -${f.removed}`;
    const body = $('#diffBody');
    body.replaceChildren(el('div', 'diff-empty', '正在加载改动…'));
    $('#diffSheet').hidden = false;
    const cacheable = f.records.length && f.records.every(r => r.id);
    const cacheKey = cacheable && JSON.stringify([id, ...f.records.map(r => r.id)]);
    try {
      const data = (cacheKey && editDetailCache.get(cacheKey)) || await readEditDetails(id, f.records, controller.signal);
      if (controller.signal.aborted || S.convId !== id) return;
      if (cacheKey && data.changes.length) {
        editDetailCache.delete(cacheKey);
        editDetailCache.set(cacheKey, data);
        if (editDetailCache.size > 8) editDetailCache.delete(editDetailCache.keys().next().value);
      }
      renderEditDetails(body, data);
    } catch (e) {
      if (controller.signal.aborted || S.convId !== id) return;
      activeDiff = null;
      const retry = el('button', 'btn', '重试');
      retry.type = 'button';
      retry.onclick = () => openDiffSheet(f, id);
      body.replaceChildren(el('div', 'diff-empty', '读取改动失败：' + e.message), retry);
    }
  }

  function closeDiffSheet() {
    activeDiff?.controller.abort();
    activeDiff = null;
    $('#diffSheet').hidden = true;
    $('#diffBody').replaceChildren();
  }

  /** 生成的文件：手机端提供「打开」，直接读取本机原文件 */
  function artifactNode(files) {
    const card = el('div', 'artifact-card');
    const head = el('div', 'artifact-card-head');
    head.appendChild(el('span', null, '引用/生成的文件'));
    head.appendChild(el('span', 'artifact-count', String(files.length)));
    card.appendChild(head);

    const list = el('div', 'artifact-list');
    const SHOW = 3;
    const hiddenRows = [];
    files.forEach((f, i) => {
      const row = el('div', 'artifact-row');
      row.dataset.source = f.path;
      row.dataset.name = f.name;
      row.dataset.dir = f.dir || f.path;
      if (i >= SHOW) {
        row.hidden = true;
        hiddenRows.push(row);
      }
      const main = el('div', 'artifact-main');
      main.appendChild(el('div', 'artifact-name', f.name));
      const downloaded = downloadFor(f.path);
      main.appendChild(el('div', 'artifact-dir',
        downloaded ? downloadedDir(downloaded) : (f.dir || f.path)));
      if (canOpenLocal()) {
        main.style.cursor = 'pointer';
        main.onclick = () => {
          if (!openLocalFile(f)) startDownload(f, null);
        };
      }
      row.appendChild(main);
      const actions = el('div', 'artifact-actions');
      row.appendChild(actions);
      renderArtifactActions(actions, f);
      list.appendChild(row);
    });
    if (hiddenRows.length) {
      const more = el('button', 'edit-more', `再显示 ${hiddenRows.length} 个文件`);
      more.type = 'button';
      more.onclick = () => {
        const show = hiddenRows[0].hidden;
        for (const row of hiddenRows) row.hidden = !show;
        more.textContent = show ? '收起' : `再显示 ${hiddenRows.length} 个文件`;
      };
      list.appendChild(more);
    }
    card.appendChild(list);
    return card;
  }

  // ---------------------------------------------------------------- 手机下载

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function normPath(p) {
    const value = String(p || '');
    return value.startsWith('/') && !value.startsWith('//') ? value : value.replace(/\//g, '\\').toLowerCase();
  }

  function downloadFor(source) {
    const key = normPath(source);
    return (S.downloads || []).find(d => normPath(d.source) === key) || null;
  }

  function downloadedDir(d) {
    if (!d) return '';
    if (d.publicUri) return '手机 · 下载/Claude工作台/' + (d.name || '');
    return d.path ? '手机 · ' + d.path : '';
  }

  /** 只有手机端页面才直接打开本机文件；App 里的远程电脑端仍走原下载逻辑。 */
  function canOpenLocal() {
    return IS_PHONE_LOCAL && window.AndroidDownloads && AndroidDownloads.openLocal;
  }

  function openLocalFile(f) {
    if (!canOpenLocal()) return false;
    try {
      return !!AndroidDownloads.openLocal(f.path, f.name);
    } catch {
      return false;
    }
  }

  function openLocalLocation(f) {
    if (!canOpenLocal() || !AndroidDownloads.openLocalLocation) return false;
    try {
      return !!AndroidDownloads.openLocalLocation(f.dir || f.path);
    } catch {
      return false;
    }
  }

  function renderArtifactActions(actions, f) {
    actions.innerHTML = '';
    // 手机本机文件直接打开；失败则回退到下载（远程电脑端的 Windows 路径也走下载）。
    if (canOpenLocal()) {
      const open = el('button', 'file-btn primary', '打开');
      open.type = 'button';
      open.onclick = () => {
        if (!openLocalFile(f)) startDownload(f, open);
      };
      const loc = el('button', 'file-btn', '位置');
      loc.type = 'button';
      loc.title = '在手机文件管理器中打开所在文件夹';
      loc.onclick = () => {
        if (!openLocalLocation(f)) toast('没有找到文件管理器', 'err');
      };
      actions.append(open, loc);
      return;
    }
    const d = downloadFor(f.path);
    if (d) {
      const open = el('button', 'file-btn', '打开');
      open.type = 'button';
      open.onclick = () => openDownloaded(d);
      const del = el('button', 'file-btn danger', '删除');
      del.type = 'button';
      del.onclick = () => deleteDownloaded(d);
      actions.append(open, del);
    } else {
      const dl = el('button', 'file-btn primary', '下载');
      dl.type = 'button';
      dl.onclick = () => startDownload(f, dl);
      actions.appendChild(dl);
    }
  }

  function startDownload(f, btn) {
    if (!S.convId) return;
    const url = location.origin + '/api/download?id=' + encodeURIComponent(S.convId) +
      '&path=' + encodeURIComponent(f.path) + '&token=' + encodeURIComponent(TOKEN);
    if (window.AndroidDownloads) {
      if (btn) { btn.disabled = true; btn.textContent = '下载中…'; }
      try {
        window.AndroidDownloads.download(url, f.path, f.name || 'download');
      } catch (e) {
        if (btn) { btn.disabled = false; btn.textContent = '下载'; }
        toast('下载失败：' + e.message, 'err');
      }
    } else {
      const a = document.createElement('a');
      a.href = url;
      a.download = f.name || 'download';
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast('已交给浏览器下载');
    }
  }

  function updateArtifactActions() {
    document.querySelectorAll('#messages .artifact-row[data-source]').forEach(row => {
      const d = downloadFor(row.dataset.source);
      const dir = row.querySelector('.artifact-dir');
      if (dir) {
        dir.textContent = d
          ? downloadedDir(d)
          : (row.dataset.dir || row.dataset.source);
      }
      const actions = row.querySelector('.artifact-actions');
      if (!actions) return;
      renderArtifactActions(actions, {
        path: row.dataset.source,
        name: row.dataset.name
      });
    });
  }

  function refreshDownloads() {
    const bridge = window.AndroidDownloads;
    if (!bridge) {
      S.downloads = [];
      S.downloadsReadFailed = false;
      updateArtifactActions();
      return;
    }
    try {
      const raw = typeof bridge.listOrNull === 'function' ? bridge.listOrNull() : bridge.list();
      const entries = JSON.parse(raw);
      if (!Array.isArray(entries)) throw new Error('下载记录读取失败');
      S.downloads = entries;
      S.downloadsReadFailed = false;
    } catch {
      S.downloadsReadFailed = true;
    }
    updateArtifactActions();
    if (!$('#downloadsSheet').hidden) renderDownloads();
  }

  function openDownloaded(d) {
    if (!window.AndroidDownloads) return;
    let ok = false;
    try { ok = window.AndroidDownloads.open(d.path); } catch { ok = false; }
    if (!ok) toast('打开失败', 'err');
  }

  function deleteDownloaded(d) {
    if (!window.AndroidDownloads) return;
    if (!confirm('删除这个已下载的文件？')) return;
    let ok = false;
    try { ok = window.AndroidDownloads.delete(d.path); } catch { ok = false; }
    if (ok) S.downloads = S.downloads.filter(entry => entry.path !== d.path);
    else toast('删除失败', 'err');
    refreshDownloads();
  }

  function setDownloadSelecting(on) {
    S.downloadSelecting = !!on;
    S.downloadSel.clear();
    renderDownloads();
  }

  function toggleDownloadSel(path) {
    if (S.downloadSel.has(path)) S.downloadSel.delete(path);
    else S.downloadSel.add(path);
    renderDownloads();
  }

  function toggleSelectAllDownloads() {
    const list = S.downloads || [];
    const all = list.length > 0 && list.every(d => S.downloadSel.has(d.path));
    S.downloadSel.clear();
    if (!all) for (const d of list) S.downloadSel.add(d.path);
    renderDownloads();
  }

  function deleteSelectedDownloads() {
    const paths = [...S.downloadSel];
    if (!paths.length) return;
    if (!confirm(`删除所选 ${paths.length} 个文件？`)) return;
    const removed = new Set();
    for (const p of paths) {
      try {
        if (window.AndroidDownloads.delete(p)) removed.add(p);
      } catch { /* 保留未成功删除的记录。 */ }
    }
    S.downloads = S.downloads.filter(entry => !removed.has(entry.path));
    const failed = paths.length - removed.size;
    S.downloadSelecting = false;
    S.downloadSel.clear();
    refreshDownloads();
    toast(failed ? `有 ${failed} 个文件删除失败` : `已删除 ${paths.length} 个文件`, failed ? 'err' : '');
  }

  function renderDownloads() {
    const box = $('#downloadsList');
    box.innerHTML = '';
    $('#downloadsRetry').hidden = !S.downloadsReadFailed;
    if (!window.AndroidDownloads) {
      $('#downloadsNote').textContent = '浏览器版无法在这里管理下载文件，请在浏览器下载管理中查看。';
      $('#downloadsSelect').hidden = true;
      $('#downloadsActions').hidden = true;
      box.innerHTML = '<div class="empty">请使用 Claude 工作台 App 下载和管理文件</div>';
      return;
    }
    const list = S.downloads || [];
    if (!list.length) {
      S.downloadSelecting = false;
      S.downloadSel.clear();
    }
    const selectable = list.length > 0;
    $('#downloadsSelect').hidden = !selectable;
    $('#downloadsSelect').textContent = S.downloadSelecting ? '完成' : '多选';
    const note = $('#downloadsNote');
    if (S.downloadsReadFailed) {
      note.textContent = list.length ? '下载记录读取失败，显示上次读取的列表。' : '下载记录读取失败，请重试。';
    } else {
      note.textContent = S.downloadSelecting ? '点文件选择，或全选后删除' : '文件保存在手机 App 的下载目录';
    }
    $('#downloadsActions').hidden = !(S.downloadSelecting && selectable);
    if (!list.length) {
      if (!S.downloadsReadFailed) box.innerHTML = '<div class="empty">还没有下载文件</div>';
      return;
    }
    const paths = new Set(list.map(d => d.path));
    for (const p of [...S.downloadSel]) if (!paths.has(p)) S.downloadSel.delete(p);
    const allSel = list.every(d => S.downloadSel.has(d.path));
    $('#downloadsSelectAll').textContent = allSel ? '取消全选' : '全选';
    const selectedCount = S.downloadSel.size;
    $('#downloadsDeleteSelected').textContent = selectedCount
      ? `删除所选 (${selectedCount})`
      : '删除所选';
    $('#downloadsDeleteSelected').disabled = selectedCount === 0;

    for (const d of list) {
      const row = el('div', 'download-row');
      if (S.downloadSelecting) {
        const selected = S.downloadSel.has(d.path);
        row.classList.add('selecting');
        if (selected) row.classList.add('sel');
        row.appendChild(el('span', 'download-check', selected ? '✓' : ''));
        row.onclick = () => toggleDownloadSel(d.path);
      }
      const main = el('div', 'download-main');
      main.appendChild(el('div', 'download-name', d.name || '文件'));
      const date = d.mtime ? new Date(Number(d.mtime)).toLocaleString() : '';
      main.appendChild(el('div', 'download-meta',
        `${fmtBytes(d.size)}${date ? ' · ' + date : ''}`));
      row.appendChild(main);
      if (!S.downloadSelecting) {
        const actions = el('div', 'download-actions');
        const open = el('button', 'file-btn', '打开');
        open.type = 'button';
        open.onclick = () => openDownloaded(d);
        const del = el('button', 'file-btn danger', '删除');
        del.type = 'button';
        del.onclick = () => deleteDownloaded(d);
        actions.append(open, del);
        row.appendChild(actions);
      }
      box.appendChild(row);
    }
  }

  function openDownloadsSheet() {
    if (!window.AndroidDownloads) {
      toast('浏览器版请在浏览器下载管理中查看');
      return;
    }
    S.downloadSelecting = false;
    S.downloadSel.clear();
    refreshDownloads();
    renderDownloads();
    $('#downloadsSheet').hidden = false;
  }

  function closeDownloadsSheet() {
    S.downloadSelecting = false;
    S.downloadSel.clear();
    $('#downloadsSheet').hidden = true;
  }

  // ---------------------------------------------------------------- 工作台状态

  function statusConvId() {
    return S.convId || (S.boot && S.boot.lastConversation) || '';
  }

  const STATUS_GIT_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10M18 9c0 5-6 4-9 6"/></svg>';
  const STATUS_AGENT_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.2 6.3L20.5 12l-6.3 2.2L12 20.5l-2.2-6.3L3.5 12l6.3-2.2z"/></svg>';
  const STATUS_CLOCK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/></svg>';

  /** 工作台状态概览行：和 PC 客户端同一个结构（图标/头像 + 标题 + 说明 + 箭头） */
  function statusOverviewRowNode({ icon, title, sub, clickable, avatars, chevron, onClick }) {
    const row = document.createElement(clickable ? 'button' : 'div');
    if (clickable) row.type = 'button';
    row.className = 'status-ov-row' + (clickable ? ' clickable' : '');
    let left;
    if (avatars) {
      left = el('span', 'status-ov-avatars');
      for (const a of avatars) left.appendChild(makeAgentAvatarMobile(a, 'sm'));
    } else {
      left = el('span', 'status-ov-ico');
      left.innerHTML = icon || '';
    }
    const main = el('span', 'status-ov-main');
    main.append(el('span', 'status-ov-title', title || ''), el('span', 'status-ov-sub', sub || ''));
    row.append(left, main);
    if (chevron) row.appendChild(el('span', 'status-ov-chev', '›'));
    if (clickable && onClick) row.addEventListener('click', onClick);
    return row;
  }

  function renderMobileScheduledDetails(body, scheduled) {
    const convId = statusConvId();
    const onChange = async (action, task, fields) => {
      if (!convId || S.convId !== convId) throw new Error('请在任务所属的对话中操作');
      if (task?.manageInSession && !task.editable) {
        const command = window.ScheduledTaskUI.sessionCommand(action, task, fields);
        closeStatusSheet();
        const input = $('#input');
        input.focus();
        rememberDraftEdit(input, 'insertFromPaste');
        input.setRangeText((input.value ? '\n\n' : '') + command, input.value.length, input.value.length, 'end');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
      const reload = async () => {
        if (statusConvId() !== convId || !S.status.open) return;
        S.status.request = null;
        S.status.detailsLoaded = false;
        await refreshStatus();
      };
      try {
        const result = await api('/api/scheduled-task?conv=' + encodeURIComponent(convId), {
          method: { create: 'POST', edit: 'PATCH', delete: 'DELETE' }[action],
          body: JSON.stringify(task ? { id: task.id, revision: task.revision, ...fields } : fields)
        });
        if (result.activation === 'pending' && result.message) toast(result.message);
      } catch (err) {
        if (err.status === 409 || err.status === 404 || (action === 'create' && err.status === 503)) await reload();
        throw err;
      }
      await reload();
    };
    const createRequested = S.status.createRequested;
    S.status.createRequested = false;
    window.ScheduledTaskUI.render(body, scheduled, { onChange, createRequested });
  }

  function setStatusDetails(details, createRequested = false) {
    const body = $('#statusBody');
    body.classList.toggle('status-overview-return', S.status.details && !details && !!S.status.data);
    window.ScheduledTaskUI?.reset(body);
    S.status.details = details;
    S.status.createRequested = createRequested;
    S.status.detailsLoaded = false;
    const back = $('#statusSheet [data-status-back]');
    back.hidden = !details;
    $('#statusHeadingMobile').textContent = details ? '计划任务' : '工作台状态';
    body.scrollTop = 0;
    renderStatus(details ? null : S.status.data);
    (details ? back : $('#statusBody [data-status-tasks], #statusBody [data-status-create]'))?.focus({ preventScroll: true });
    refreshStatus();
  }

  function backFromStatusDetails() {
    if (!window.ScheduledTaskUI?.back($('#statusBody'))) setStatusDetails(false);
  }

  function renderStatus(data) {
    const body = $('#statusBody');
    if (!body) return;
    if (S.status.details && data) {
      renderMobileScheduledDetails(body, data.scheduled || {});
      return;
    }
    body.innerHTML = '';
    if (!data) {
      body.appendChild(el('div', 'status-empty', '读取中…'));
      return;
    }
    const section = title => body.appendChild(el('div', 'status-ov-section', title));

    const wt = data.worktrees || {};
    section('工作区');
    const wtBits = [];
    if (wt.isGitRepo) {
      wtBits.push(wt.dirty ? `${wt.dirty} 处改动` : '干净');
      if (wt.ahead) wtBits.push(`领先 ${wt.ahead}`);
      if (wt.behind) wtBits.push(`落后 ${wt.behind}`);
    }
    body.appendChild(statusOverviewRowNode({
      icon: STATUS_GIT_ICON,
      title: wt.isGitRepo ? (wt.branch || 'HEAD') : '非 Git 仓库',
      sub: wt.isGitRepo ? wtBits.join(' · ') : (wt.error || '')
    }));

    const { running, done } = statusSubagentGroupsMobile(data);
    section('子智能体');
    const total = running.length + done.length;
    const agentTitle = total
      ? (running.length ? `${running.length} 运行中` : `${done.length} 完成`)
      : '暂无子代理';
    const agentSub = total
      ? (running.length && done.length ? `${done.length} 完成 · 点击查看` : '点击查看详情')
      : '';
    body.appendChild(statusOverviewRowNode({
      avatars: total ? [...running, ...done].slice(0, 3) : null,
      icon: STATUS_AGENT_ICON,
      title: agentTitle,
      sub: agentSub,
      clickable: total > 0,
      chevron: total > 0,
      onClick: () => { closeStatusSheet(); openAgentSheet(); }
    }));

    const sched = data.scheduled || {};
    const tasks = Array.isArray(sched.tasks) ? sched.tasks : [];
    const wakeups = Array.isArray(sched.wakeups) ? sched.wakeups : [];
    const taskHeader = section('计划任务');
    if (sched.canCreate) {
      const add = el('button', 'icon-btn');
      add.type = 'button';
      add.dataset.statusCreate = '';
      add.title = '新增计划任务';
      add.setAttribute('aria-label', add.title);
      add.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>';
      add.onclick = () => setStatusDetails(true, true);
      taskHeader.classList.add('status-ov-actions');
      taskHeader.appendChild(add);
    }
    const taskCount = sched.taskCount ?? tasks.length;
    const historyCount = sched.historyCount || 0;
    const activeCount = taskCount - historyCount;
    const count = [activeCount && `${activeCount} 个定时任务`, historyCount && `${historyCount} 条创建记录`,
      wakeups.length && `${wakeups.length} 条唤醒记录`].filter(Boolean).join(' · ');
    const preview = tasks[0]?.prompt || wakeups[wakeups.length - 1]?.prompt || wakeups[wakeups.length - 1]?.reason;
    const taskRow = statusOverviewRowNode({
      icon: STATUS_CLOCK_ICON,
      title: count || '暂无计划任务',
      sub: count ? String(preview || '点击查看详情').slice(0, 60) : '',
      clickable: !!count, chevron: !!count, onClick: () => setStatusDetails(true)
    });
    if (count) taskRow.dataset.statusTasks = '';
    body.appendChild(taskRow);
  }

  async function refreshStatus() {
    if (!S.status.open) return;
    const convId = statusConvId();
    if (!convId) {
      renderStatus(null);
      const body = $('#statusBody');
      if (body) {
        body.innerHTML = '';
        body.appendChild(el('div', 'status-empty', '先打开一个对话再查看工作台状态'));
      }
      return;
    }
    const details = S.status.details;
    if (S.status.request?.convId === convId && S.status.request.details === details) return;
    const request = { convId, details };
    S.status.request = request;
    const current = () => S.status.open && S.status.request === request && statusConvId() === convId && S.status.details === details;
    try {
      const data = await api('/api/workbench-status?conv=' + encodeURIComponent(convId) + (details ? '&scheduleDetails=1' : ''));
      if (!current()) return;
      if (details && !window.ScheduledTaskUI) {
        await import('/scheduled-task-ui.js?v=20261204t');
        if (!current()) return;
      }
      const sameDetails = details && S.status.detailsLoaded &&
        (S.status.data?.generatedAt === data.generatedAt || JSON.stringify(S.status.data?.scheduled) === JSON.stringify(data.scheduled));
      S.status.data = data;
      S.status.convId = convId;
      S.status.detailsLoaded = details;
      if (!sameDetails) renderStatus(data);
    } catch (e) {
      if (!current() || (details ? S.status.detailsLoaded : S.status.data)) return;
      const body = $('#statusBody');
      if (body) {
        body.innerHTML = '';
        body.appendChild(el('div', 'status-empty', /会话不存在/.test(e.message)
          ? '先打开一个对话再查看工作台状态'
          : /404/.test(e.message)
            ? '状态接口还没生效，请重启一次工作台'
            : '读取状态失败：' + e.message));
      }
    } finally {
      if (S.status.request === request) S.status.request = null;
    }
  }

  function openStatusSheet() {
    const sheet = $('#statusSheet');
    if (!sheet || S.status.open) return;
    S.status.open = true;
    S.status.details = false;
    S.status.createRequested = false;
    S.status.detailsLoaded = false;
    if (S.status.convId !== statusConvId()) S.status.data = null;
    $('#statusSheet [data-status-back]').hidden = true;
    $('#statusHeadingMobile').textContent = '工作台状态';
    sheet.hidden = false;
    renderStatus(S.status.data);
    $('#statusBody').scrollTop = 0;
    refreshStatus();
    clearInterval(S.status.timer);
    S.status.timer = setInterval(refreshStatus, 5000);
  }

  function closeStatusSheet() {
    const sheet = $('#statusSheet');
    if (!sheet || sheet.hidden) return;
    $('#statusBody').classList.remove('status-overview-return');
    window.ScheduledTaskUI?.reset($('#statusBody'));
    sheet.hidden = true;
    S.status.open = false;
    S.status.request = null;
    clearInterval(S.status.timer);
    S.status.timer = 0;
  }

  // ---------------------------------------------------------------- 子智能体面板

  function agentPaneTitleMobile(agent, data) {
    const a = agent || {};
    const t = (data && data.agent) || {};
    const desc = String(t.description || a.description || '').trim();
    if (desc) return desc;
    const head = String((data && data.prompt) || a.promptHead || '').trim()
      .replace(/^[#>*`\s-]+/, '');
    const line = head.split(/\r?\n/)[0].trim();
    if (line) return line.length > 52 ? line.slice(0, 52) + '…' : line;
    return t.agentType || a.agentType || '子代理';
  }

  /** 详情页运行中的当前状态栏：只汇总当前动作，不展开工具结果 */
  function updateAgentLiveStatusMobile(a, t, data) {
    const box = $('#agentSheetLive');
    if (!box) return;
    if (!S.agentView) {
      box.hidden = true;
      return;
    }
    a = a || {};
    t = t || {};
    const finished = !!(a.finished || t.finished);
    if (finished) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    const steps = Array.isArray(data && data.steps) ? data.steps : [];
    const last = steps.length ? steps[steps.length - 1] : null;
    const now = Date.now();
    let text = '';
    let isErr = false;
    if (last && last.type === 'tool') {
      const name = String(last.name || '工具');
      const summary = oneLine(toolDetail(name, last.input), 72);
      if (last.result == null) {
        text = '正在执行 ' + name + (summary ? ' · ' + summary : '');
      } else if (last.isError) {
        text = '工具失败 ' + name + (summary ? ' · ' + summary : '');
        isErr = true;
      } else {
        text = '刚完成 ' + name + (summary ? ' · ' + summary : '') + '，等待下一步';
      }
    } else if (last && last.type === 'text') {
      text = '正在输出…';
    } else if (last && last.type === 'thinking') {
      text = '正在思考…';
    } else {
      const lastTool = String(a.lastToolName || t.lastToolName || '');
      text = lastTool ? '正在执行 ' + lastTool + '…' : '等待子代理输出…';
    }
    const updated = Number(a.updatedAt || t.updatedAt) || 0;
    const waiting = !last || (last.type === 'tool' && last.result != null);
    if (waiting && updated && now - updated > 15000) {
      text += ' · 最近活动 ' + fmtDuration(now - updated) + '前';
    }
    const start = Number(a.startedAt || t.startedAt) || 0;
    const meta = start ? '已运行 ' + fmtDuration(now - start) : '';
    box.hidden = false;
    box.className = 'agent-pane-live' + (isErr ? ' err' : '');
    box.textContent = '';
    const spin = el('span', 'spin');
    spin.setAttribute('aria-hidden', 'true');
    const txt = el('span', 'live-text', text);
    box.append(spin, txt);
    if (meta) box.appendChild(el('span', 'live-meta', meta));
  }

  function updateAgentSheetHeaderMobile() {
    const view = S.agentView;
    const back = $('#agentBackBtn');
    const title = $('#agentSheetTitle');
    const note = $('#agentSheetNote');
    const modelEl = $('#agentSheetModel');
    const statsEl = $('#agentSheetStats');
    if (back) back.hidden = !view;
    if (modelEl) modelEl.textContent = '';
    if (statsEl) {
      statsEl.textContent = '';
      statsEl.hidden = true;
    }
    if (!view) {
      if (title) title.textContent = '子智能体';
      if (note) note.textContent = '';
      updateAgentLiveStatusMobile({}, {}, null);
      return;
    }
    const data = view._timeline;
    const t = (data && data.agent) || {};
    // 实时摘要比时间线快照新：完成状态、工具数和用量优先用轮询数据
    const agent = S.subagentById.get(view._viewId) || {};
    if (title) title.textContent = agentPaneTitleMobile(agent, data);
    const finished = !!(agent.finished || t.finished);
    const tools = Number(agent.toolCount != null ? agent.toolCount : t.toolCount) || 0;
    if (note) {
      const bits = [finished ? '已完成' : '运行中'];
      if (!finished) {
        const lastTool = agent.lastToolName || t.lastToolName;
        if (lastTool) bits.push('最后 ' + lastTool);
      }
      note.textContent = bits.join(' · ');
    }
    const observed = [agent, t].filter(item => item && (item.model || item.effort))
      .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))[0];
    if (modelEl) modelEl.textContent = subagentModelLabelMobile(observed || {}, { compact: true });
    if (statsEl) {
      const stats = [];
      const start = Number(agent.startedAt || t.startedAt) || 0;
      const end = Math.max(Number(agent.updatedAt) || 0, Number(t.updatedAt) || 0);
      if (start && end && end > start) stats.push('用时 ' + fmtDuration(end - start));
      if (tools) stats.push(tools + ' 次工具');
      const usage = agent.usage || t.usage;
      if (usage) stats.push(fmtTok(usageTokenTotalMobile(usage)) + ' tokens');
      statsEl.textContent = stats.join(' · ');
      statsEl.hidden = !statsEl.textContent;
    }
    updateAgentLiveStatusMobile(agent, t, data);
  }

  function agentSheetRowMobile(a) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'status-agent-row' + (a.finished ? ' done' : ' run');
    const main = el('span', 'status-agent-main');
    main.append(
      el('span', 'status-agent-name', subagentDisplayNameMobile(a)),
      el('span', 'status-agent-sub', subagentStatusLineMobile(a))
    );
    row.append(makeAgentAvatarMobile(a, 'lg'), main);
    row.title = subagentStatusLineMobile(a);
    row.addEventListener('click', () => openAgentDetailSheetMobile(a.agentId));
    return row;
  }

  function renderAgentSheetListMobile() {
    const body = $('#agentSheetBody');
    if (!body) return;
    const top = body.scrollTop;
    const { running, done } = statusSubagentGroupsMobile(S.status.data || {});
    body.innerHTML = '';
    if (!running.length && !done.length) {
      body.appendChild(el('div', 'status-empty', '暂无子代理'));
    }
    const group = (label, items) => {
      if (!items.length) return;
      const key = (S.convId || '') + '|' + label;
      const foldable = items.length > 5;
      const collapsed = foldable && S.agentGroupCollapsed.has(key);
      const node = document.createElement(foldable ? 'button' : 'div');
      node.className = 'status-agent-group' + (foldable ? ' foldable' : '') + (collapsed ? ' collapsed' : '');
      if (foldable) {
        node.type = 'button';
        node.setAttribute('aria-expanded', String(!collapsed));
        node.addEventListener('click', () => {
          if (collapsed) S.agentGroupCollapsed.delete(key);
          else S.agentGroupCollapsed.add(key);
          renderAgentSheetListMobile();
        });
      }
      node.textContent = label + ' · ' + items.length;
      body.appendChild(node);
      if (collapsed) return;
      for (const a of items) body.appendChild(agentSheetRowMobile(a));
    };
    group('运行中', running);
    group('已完成', done);
    body.scrollTop = top;
  }

  function showAgentSheetListMobile() {
    if (S.agentView) {
      S.agentView._timelineSeq = (S.agentView._timelineSeq || 0) + 1;
      S.agentView = null;
    }
    const live = $('#agentSheetLive');
    if (live) live.hidden = true;
    updateAgentSheetHeaderMobile();
    renderAgentSheetListMobile();
  }

  function openAgentDetailSheetMobile(agentId) {
    if (!agentId) return;
    if (!S.agentSheetOpen) openAgentSheet();
    if (S.agentView) S.agentView._timelineSeq = (S.agentView._timelineSeq || 0) + 1;
    const view = {
      _open: true,
      _body: $('#agentSheetBody'),
      _btn: document.createElement('button'),
      _agentSheet: true,
      _summaryOnly: true,
      _viewId: null,
      _timeline: null,
      _timelineSeq: 0,
      _timelineLoading: false,
      _timelineAt: 0,
      _back: [],
      _startAtTop: true
    };
    S.agentView = view;
    $('#agentSheetBody').innerHTML = '';
    $('#agentSheetLive').hidden = true;
    loadSubagentTimelineMobile(view, agentId);
    updateAgentSheetHeaderMobile();
  }

  function openAgentSheet() {
    const sheet = $('#agentSheet');
    if (!sheet) return;
    // 每次打开子智能体页，分组默认展开
    S.agentGroupCollapsed = new Set();
    S.agentSheetOpen = true;
    sheet.hidden = false;
    showAgentSheetListMobile();
    refreshSubagentsMobile(true).catch(() => {});
    clearInterval(S.agentSheetTimer);
    if (!S.subagentSummaryApi && !S.subagentTimelineApi) return;
    S.agentSheetTimer = setInterval(() => {
      if (!S.agentSheetOpen) return;
      refreshSubagentsMobile(true).catch(() => {});
      refreshOpenSubagentTimelinesMobile().catch(() => {});
      if (S.agentView) updateAgentSheetHeaderMobile();
    }, 4000);
  }

  function closeAgentSheet() {
    const sheet = $('#agentSheet');
    if (!sheet || sheet.hidden) return;
    sheet.hidden = true;
    S.agentSheetOpen = false;
    clearInterval(S.agentSheetTimer);
    S.agentSheetTimer = 0;
    if (S.agentView) S.agentView._timelineSeq = (S.agentView._timelineSeq || 0) + 1;
    S.agentView = null;
    const live = $('#agentSheetLive');
    if (live) live.hidden = true;
  }

  window.__onDownloadComplete = (source, ok, error) => {
    refreshDownloads();
    if (ok) toast('下载完成');
    else toast('下载失败：' + (error || '未知错误'), 'err');
  };

  function editCardNode(files) {
    const convId = S.convId;
    let add = 0;
    let del = 0;
    for (const f of files) {
      add += f.added;
      del += f.removed;
    }
    const card = el('div', 'edit-card');
    const head = el('div', 'edit-card-head');
    head.appendChild(el('span', 'edit-title', `已编辑 ${files.length} 个文件`));
    const total = el('span', 'edit-total');
    total.innerHTML = `<span class="edit-add">+${add}</span> <span class="edit-del">-${del}</span>`;
    head.appendChild(total);
    card.appendChild(head);

    const list = el('div', 'edit-list');
    const hiddenRows = [];
    files.forEach((f, i) => {
      const row = el('button', 'edit-row');
      row.type = 'button';
      if (i >= 3) {
        row.hidden = true;
        hiddenRows.push(row);
      }
      const p = el('span', 'edit-path');
      const parts = artifactSplit(f.path);
      if (parts.dir) {
        const sep = /[\\/]$/.test(parts.dir) ? '' : '/';
        p.appendChild(el('span', 'ep-dir', parts.dir + sep));
      }
      p.appendChild(el('span', 'ep-name', parts.name));
      row.appendChild(p);
      const stat = el('span', 'edit-stat');
      stat.innerHTML = `<span class="edit-add">+${f.added}</span> <span class="edit-del">-${f.removed}</span>`;
      row.appendChild(stat);
      row.title = '查看改动：' + f.path;
      row.onclick = () => openDiffSheet(f, convId);
      list.appendChild(row);
    });

    if (hiddenRows.length) {
      const more = el('button', 'edit-more', `展开全部 ${files.length} 个文件`);
      more.type = 'button';
      let open = false;
      more.setAttribute('aria-expanded', String(open));
      more.onclick = () => {
        open = !open;
        more.setAttribute('aria-expanded', String(open));
        for (const row of hiddenRows) row.hidden = !open;
        more.textContent = open ? '收起' : `展开全部 ${files.length} 个文件`;
      };
      list.appendChild(more);
    }

    card.appendChild(list);
    return card;
  }

  function summarizeBlocks(blocks) {
    const out = {
      command: 0, search: 0, web: 0, agent: 0, todo: 0, other: 0, failed: 0, total: 0,
      edit: new Set(), read: new Set()
    };
    for (const b of blocks || []) {
      if (!b) continue;
      if (b.type === 'thinking') { out.total++; continue; }
      if (b.type !== 'tool_use') continue;
      out.total++;
      const kind = toolKindOf(b.name);
      const failed = !!(b.isError || b.denied || b.cancelled || b.status === 'failed');
      if (failed) out.failed++;
      if (kind === 'edit') {
        if (failed) continue;
        const path = editToolPath(b.name, b.input);
        if (path) out.edit.add(toolPathKey(path));
        else out.other++;
        continue;
      }
      if (kind === 'read') {
        if (!failed) {
          const p = b.input && (b.input.file_path || b.input.path);
          if (typeof p === 'string' && p) out.read.add(toolPathKey(p));
        }
        continue;
      }
      if (kind === 'command') out.command++;
      else if (kind === 'search') out.search++;
      else if (kind === 'web') out.web++;
      else if (kind === 'agent') out.agent++;
      else if (kind === 'todo') out.todo++;
      else out.other++;
    }
    return out;
  }

  function processMetaText(blocks, web = null) {
    if (!Array.isArray(blocks)) return `· ${blocks || 0} 步`;
    const s = summarizeBlocks(blocks);
    if (web && !s.total) return '';
    const parts = [];
    if (s.command) parts.push(`${s.command} 条命令`);
    if (s.edit.size) parts.push(`改了 ${s.edit.size} 个文件`);
    if (s.read.size) parts.push(`读了 ${s.read.size} 个文件`);
    if (s.search) parts.push(`${s.search} 次搜索`);
    if (s.web) parts.push(`${s.web} 次联网`);
    if (s.agent) parts.push(`${s.agent} 个子代理`);
    if (s.todo) parts.push('更新待办');
    if (s.other) parts.push(`${s.other} 个工具`);
    if (s.failed) parts.push(`${s.failed} 个失败`);
    return '· ' + (parts.length ? parts.join(' · ') : `${s.total} 步`);
  }

  // ---------------------------------------------------------------- 待办进度

  function normalizeTodos(input) {
    const list = Array.isArray(input && input.todos) ? input.todos : [];
    return list.map(t => ({
      content: String((t && (t.content || t.activeForm)) || '').trim(),
      status: String((t && t.status) || 'pending')
    })).filter(t => t.content);
  }

  function extractTodosFromBlocks(blocks) {
    for (let i = (blocks || []).length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b && b.type === 'tool_use' && b.name === 'TodoWrite') {
        const todos = normalizeTodos(b.input);
        if (todos.length) return todos;
      }
    }
    return null;
  }

  function extractTodosFromMessages(messages) {
    for (let i = (messages || []).length - 1; i >= 0; i--) {
      const todos = extractTodosFromBlocks(messages[i] && messages[i].blocks);
      if (todos) return todos;
    }
    return null;
  }

  function updateTodosFromTool(input) {
    if (!input || !Array.isArray(input.todos)) return;
    const todos = normalizeTodos(input);
    S.todos = todos.length ? todos : null;
    renderTodoBar();
  }

  function renderTodoBar() {
    const bar = $('#todoBar');
    if (!bar) return;
    const todos = S.todos || [];
    if (!todos.length) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const done = todos.filter(t => t.status === 'completed').length;
    const cur = todos.find(t => t.status === 'in_progress') ||
      todos.find(t => t.status !== 'completed');
    $('#todoCount').textContent = `${done}/${todos.length}`;
    $('#todoNow').textContent = done === todos.length
      ? '全部完成'
      : cur ? (cur.status === 'in_progress' ? '正在：' : '下一步：') + cur.content : '';
    $('#todoFill').style.width = Math.round(done / todos.length * 100) + '%';
    $('#todoToggle').setAttribute('aria-expanded', S.todoOpen ? 'true' : 'false');
    $('#todoChev').textContent = S.todoOpen ? '▴' : '▾';
    const list = $('#todoList');
    list.hidden = !S.todoOpen;
    if (S.todoOpen) {
      list.innerHTML = todos.map(t => {
        const cls = t.status === 'completed' ? ' done' : t.status === 'in_progress' ? ' doing' : '';
        const mark = t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '▸' : '○';
        return `<div class="todo-row${cls}"><span class="todo-mark">${mark}</span>` +
          `<span class="todo-text">${escapeHtml(t.content)}</span></div>`;
      }).join('');
    }
  }

  function toggleTodoBar() {
    S.todoOpen = !S.todoOpen;
    renderTodoBar();
  }

  // 与 PC 一致：DeepSeek 官方人民币价（元 / 百万 token），Flash 与 V4-Pro 分开计价
  const DS_PRICES_M = {
    flash: {
      offpeak: { hit: 0.02, miss: 1, out: 4 },
      peak: { hit: 0.04, miss: 2, out: 8 }
    },
    pro: {
      offpeak: { hit: 0.15, miss: 4.5, out: 13.5 },
      peak: { hit: 0.3, miss: 9, out: 27 }
    }
  };

  // 非官方 Key 的计费来源由服务端解析；取不到时只显示 tokens，不套用官方价。
  const relayPricingStateM = { active: false, key: '', loading: false, seq: 0, data: null };

  function officialPricingCtxMobile() {
    return { kind: 'official', symbol: '¥', multiplier: 1 };
  }

  function pricingCtxFromDescriptorMobile(p) {
    if (!p || !p.ok) return { kind: 'unknown', symbol: '¥', error: (p && p.error) || '未获取站点计价' };
    if (p.mode === 'official_multiplier') {
      const m = Number(p.multiplier);
      if (!Number.isFinite(m) || m <= 0) return { kind: 'unknown', symbol: '¥' };
      return { kind: 'multiplier', symbol: p.symbol || '¥', multiplier: m, label: p.label || '官方价折扣' };
    }
    const r = p.rates || {};
    const rates = {};
    for (const [key, field] of [['hit', 'cacheRead'], ['miss', 'input'], ['write', 'cacheWrite'], ['out', 'output']]) {
      const n = Number(r[field]);
      if (!Number.isFinite(n) || n < 0) return { kind: 'unknown', symbol: '¥' };
      rates[key] = n;
    }
    const fixed = {
      kind: 'fixed', symbol: p.symbol || '¥', rates,
      label: p.label || (p.mode === 'manual' ? '手动单价' : '站点价'),
      groupLabel: p.groupLabel || '', currency: p.currency || 'CNY', mode: p.mode || 'auto'
    };
    if (p.byModel && typeof p.byModel === 'object') fixed.byModel = p.byModel;
    return fixed;
  }

  function pricingCtxForModelMobile(ctx, model) {
    if (!ctx || !ctx.byModel || typeof ctx.byModel !== 'object') return ctx;
    const want = String(model || '').trim();
    const sub = want ? ctx.byModel[want] : null;
    if (!sub) return { kind: 'unknown', symbol: ctx.symbol || '¥', error: '站点价目表里没有模型「' + want + '」' };
    return pricingCtxFromDescriptorMobile(sub);
  }

  function mobileRelayActive() {
    const settings = (S.boot && S.boot.settings) || {};
    if (settings.cloudDocumentsAvailable === false) return true;
    if (IS_PHONE_LOCAL) {
      try {
        const info = phoneKeyInfo();
        if (info && info.configured && info.provider === 'relay') return true;
      } catch { /* ignore */ }
    }
    return false;
  }

  function activePricingCtxMobile() {
    if (!mobileRelayActive()) return officialPricingCtxMobile();
    if (relayPricingStateM.data) return pricingCtxFromDescriptorMobile(relayPricingStateM.data);
    return { kind: 'unknown', symbol: '¥', error: relayPricingStateM.loading ? '正在获取站点计价' : '未获取站点计价' };
  }

  function pricingCtxForMetaMobile(meta) {
    const billing = meta && meta.billing;
    if (billing && typeof billing === 'object') {
      if (billing.provider === 'relay') return pricingCtxFromDescriptorMobile(billing);
      if (billing.provider === 'official') return officialPricingCtxMobile();
    }
    return activePricingCtxMobile();
  }

  async function loadRelayPricingMobile(force = false) {
    const settings = (S.boot && S.boot.settings) || {};
    const relay = mobileRelayActive();
    if (!relay) {
      const had = relayPricingStateM.active || !!relayPricingStateM.data;
      relayPricingStateM.seq++;
      relayPricingStateM.active = false;
      relayPricingStateM.key = '';
      relayPricingStateM.loading = false;
      relayPricingStateM.data = null;
      if (had) refreshMobileTurnMetaEls();
      return;
    }
    const key = String(settings.relayPricingKey || 'relay');
    if (!force && relayPricingStateM.active && relayPricingStateM.key === key &&
        (relayPricingStateM.loading || relayPricingStateM.data)) return;
    relayPricingStateM.active = true;
    relayPricingStateM.key = key;
    relayPricingStateM.loading = true;
    relayPricingStateM.data = null;
    const seq = ++relayPricingStateM.seq;
    refreshMobileTurnMetaEls();
    try {
      const data = await api('/api/deepseek-relay/pricing');
      if (seq !== relayPricingStateM.seq) return;
      relayPricingStateM.loading = false;
      relayPricingStateM.data = data && data.ok && data.pricing
        ? data.pricing : { ok: false, error: (data && data.error) || '未获取站点计价' };
    } catch (e) {
      if (seq !== relayPricingStateM.seq) return;
      relayPricingStateM.loading = false;
      relayPricingStateM.data = { ok: false, error: (e && e.message) || '未获取站点计价' };
    }
    refreshMobileTurnMetaEls();
  }

  function syncRelayPricingMobile(force = false) {
    void loadRelayPricingMobile(force);
  }

  function isPeakTimeMobile(ts) {
    const d = ts ? new Date(ts) : new Date();
    if (isNaN(d.getTime())) return false;
    const day = d.getUTCDay();
    if (day === 0 || day === 6) return false;
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    return (mins >= 60 && mins < 240) || (mins >= 360 && mins < 600);
  }

  function priceTierMobile(model) {
    return /v4-pro/i.test(String(model || '')) ? 'pro' : 'flash';
  }

  function pricesForMobile(model, peak, ctx) {
    const base = DS_PRICES_M[priceTierMobile(model)][peak ? 'peak' : 'offpeak'];
    const m = ctx && ctx.kind === 'multiplier' ? ctx.multiplier : 1;
    return { hit: base.hit * m, miss: base.miss * m, out: base.out * m };
  }

  function estimateCnyMobile(usage, ts, model, peakOverride, ctx) {
    if (!usage) return null;
    const pctx = ctx || officialPricingCtxMobile();
    if (pctx.kind === 'unknown') return null;
    const hit = usage.cache_read_input_tokens || 0;
    const input = usage.input_tokens || 0;
    const write = usage.cache_creation_input_tokens || 0;
    const miss = input + write;
    const out = usage.output_tokens || 0;
    if (!hit && !miss && !out) return null;
    if (pctx.kind === 'fixed') {
      const mctx = pricingCtxForModelMobile(pctx, model);
      if (mctx.kind !== 'fixed') return null;
      const r = mctx.rates;
      const cny = (hit * r.hit + input * r.miss + write * r.write + out * r.out) / 1e6;
      return { cny, peak: false, tier: priceTierMobile(model), symbol: mctx.symbol, ctx: mctx, fixed: true };
    }
    const peak = typeof peakOverride === 'boolean' ? peakOverride : isPeakTimeMobile(ts);
    const p = pricesForMobile(model, peak, pctx);
    return { cny: (hit * p.hit + miss * p.miss + out * p.out) / 1e6, peak, tier: priceTierMobile(model), symbol: pctx.symbol, ctx: pctx };
  }

  /** 高峰/空闲桶分别计价；分桶没覆盖的旧数据按轮次结束时间兜底 */
  function usageSplitCnyMobile(usagePeak, usageOffpeak, totalUsage, ts, model, ctx) {
    if (!usagePeak && !usageOffpeak) return null;
    const pctx = ctx || officialPricingCtxMobile();
    if (pctx.kind === 'unknown') return null;
    if (pctx.kind === 'fixed') {
      const total = totalUsage || sumUsageMobile(usagePeak, usageOffpeak);
      const est = estimateCnyMobile(total, ts, model, false, pctx);
      return est ? { ...est, split: false, peak: false } : null;
    }
    let cny = 0;
    let covered = null;
    const peakEst = estimateCnyMobile(usagePeak, ts, model, true, pctx);
    const offpeakEst = estimateCnyMobile(usageOffpeak, ts, model, false, pctx);
    if (peakEst) { cny += peakEst.cny; covered = sumUsageMobile(covered, usagePeak); }
    if (offpeakEst) { cny += offpeakEst.cny; covered = sumUsageMobile(covered, usageOffpeak); }
    if (totalUsage && usageTokenTotalMobile(totalUsage) > usageTokenTotalMobile(covered) + 1) {
      const rest = estimateCnyMobile(subtractUsageMobile(totalUsage, covered), ts, model, undefined, pctx);
      if (rest) cny += rest.cny;
    }
    return { cny, tier: priceTierMobile(model), peak: isPeakTimeMobile(ts), symbol: pctx.symbol, ctx: pctx };
  }

  /** 这一轮实际使用的模型和推理档位；旧记录没按轮保存时回退到会话设置 */
  function turnModelIdMobile(meta) {
    const settings = (S.boot && S.boot.settings) || {};
    return (meta && meta.model) || (S.conv && S.conv.model) || settings.defaultModel || '';
  }

  function turnEffortIdMobile(meta) {
    const settings = (S.boot && S.boot.settings) || {};
    return (meta && meta.effort) || (S.conv && S.conv.effort) ||
      settings.defaultEffort || settings.envEffort || '';
  }

  function turnModelLabelMobile(meta) {
    const model = turnModelIdMobile(meta);
    return [
      model ? displayModelNameMobile(model, { compact: true }) : '默认模型',
      effortNameMobile(turnEffortIdMobile(meta))
    ].join(' ');
  }

  function turnMetaText(meta) {
    const u = meta.usage || {};
    const baseT = meta.totals || u;
    const hideTokensCost = !!meta.hideTokensCost;
    // subUsage：按 Agent 卡片关联；subagentUsage：服务端按轮次归属的 Skill/Workflow 子代理
    const sub = sumUsageMobile(meta.subUsage, meta.subagentUsage);
    const t = sumUsageMobile(baseT, sub) || {};
    const parts = [];
    const dur = fmtDuration(meta.duration);
    if (dur) parts.push(dur);
    const model = turnModelIdMobile(meta);
    parts.push(turnModelLabelMobile(meta));
    const totalTok = (t.input_tokens || 0) + (t.cache_creation_input_tokens || 0) +
      (t.cache_read_input_tokens || 0) + (t.output_tokens || 0);
    if (!hideTokensCost && totalTok) parts.push(`${fmtTok(totalTok)} tokens`);
    // 命中率只算主对话，和 PC 一致；压缩前那一块即使隐藏 tokens/费用也保留
    if (u) {
      const hitTok = u.cache_read_input_tokens || 0;
      const missTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      const totalIn = hitTok + missTok;
      if (totalIn > 0) {
        const pct = hitTok / totalIn * 100;
        const rate = pct >= 100 ? '100.0'
          : pct > 0 && pct < 0.05 ? '<0.1'
            : (Math.floor(pct * 10) / 10).toFixed(1);
        parts.push(`${rate}%`);
      }
    }
    const pricingCtx = pricingCtxForMetaMobile(meta);
    const mainEst = !hideTokensCost
      ? (usageSplitCnyMobile(meta.usagePeak, meta.usageOffpeak, baseT, meta.ts, model, pricingCtx) ||
        estimateCnyMobile(baseT, meta.ts, model, undefined, pricingCtx))
      : null;
    const subEst = !hideTokensCost && sub
      ? (typeof meta.subCostCny === 'number'
        ? { cny: meta.subCostCny, symbol: pricingCtx.symbol || '¥' }
        : estimateCnyMobile(sub, meta.ts, model, undefined, pricingCtx))
      : null;
    const cny = (mainEst?.cny || 0) + (subEst?.cny || 0);
    if (!hideTokensCost && cny > 0.0005) {
      const symbol = mainEst?.symbol || subEst?.symbol || pricingCtx.symbol || '¥';
      parts.push(`≈${symbol}${cny < 0.01 ? cny.toFixed(3) : cny.toFixed(2)}`);
    }
    return parts.join(' · ');
  }

  function turnMetaNode(meta, blocks) {
    const node = el('div', 'turn-meta');
    node.dataset.turnMeta = '1';
    node._turnCtx = { meta, blocks: blocks || null };
    applyTurnMetaNode(node);
    return node;
  }

  function applyTurnMetaNode(node) {
    const ctx = node && node._turnCtx;
    if (!ctx) return;
    const meta = withSubagentUsageMobile(ctx.meta || {}, ctx.blocks);
    node.textContent = '';
    // 和 PC 的 run-meta 一致：先显示停止标记，再用分隔符接上用时/用量。
    if (meta.stopped) {
      const tag = el('span', 'warn');
      tag.textContent = '■ 已停止';
      node.appendChild(tag);
    }
    const text = turnMetaText(meta);
    if (text) {
      if (meta.stopped) node.appendChild(document.createTextNode(' · '));
      node.appendChild(document.createTextNode(text));
    }
  }

  function refreshMobileTurnMetaEls() {
    for (const node of document.querySelectorAll('[data-turn-meta]')) applyTurnMetaNode(node);
  }

  let imgView = { list: [], index: 0, scale: 1, tx: 0, ty: 0 };
  let imgGesture = null;
  let imgTapTimer = 0;
  let imgLastTapAt = 0;
  let imgSuppressClickUntil = 0;
  let imgLongPressTimer = 0; // 单指长按弹出「保存图片」
  let imgSaveMenuOpen = false;
  let imgDragX = 0;          // 跟手横滑的偏移量
  let imgAnimating = false;  // 松手后的切换/回弹动画中
  let imgAnimationTimer = 0;
  let imgZoomTimer = 0;      // 双击缩放的过渡动画
  let composerSpace = null;

  function applyImgTransform(animate = false) {
    const img = $('#imgViewerImg');
    if (!img) return;
    if (animate) {
      clearTimeout(imgZoomTimer);
      img.style.transition = 'transform .22s cubic-bezier(.22, .61, .36, 1)';
      // 先让浏览器记住当前变换，过渡才会从当前画面开始
      void img.offsetWidth;
      imgZoomTimer = setTimeout(() => {
        imgZoomTimer = 0;
        img.style.transition = '';
      }, 240);
    } else {
      clearTimeout(imgZoomTimer);
      imgZoomTimer = 0;
      if (img.style.transition) img.style.transition = '';
    }
    img.style.transform = `translate3d(${imgView.tx}px, ${imgView.ty}px, 0) scale(${imgView.scale})`;
    $('#imgViewer').classList.toggle('zoomed', imgView.scale > 1.01);
  }

  function updateViewerChrome() {
    const n = imgView.list.length;
    const count = $('#imgViewerCount');
    count.hidden = n < 2;
    count.textContent = n > 1 ? `${imgView.index + 1} / ${n}` : '';
    $('#imgViewerPrev').hidden = n < 2 || imgView.index <= 0;
    $('#imgViewerNext').hidden = n < 2 || imgView.index >= n - 1;
  }

  function hideImageSaveMenu() {
    imgSaveMenuOpen = false;
    const menu = $('#imgViewerMenu');
    if (menu) menu.hidden = true;
  }

  function showImageSaveMenu() {
    const menu = $('#imgViewerMenu');
    if (!menu || imgSaveMenuOpen) return;
    if ($('#imgViewer').hidden || !imgView.list[imgView.index]) return;
    imgSaveMenuOpen = true;
    menu.hidden = false;
  }

  function cancelImageLongPress() {
    if (!imgLongPressTimer) return;
    clearTimeout(imgLongPressTimer);
    imgLongPressTimer = 0;
  }

  /** 长按停在当前图片上：弹出保存菜单，松手后不触发点按关闭或双击缩放。 */
  function openImageSaveMenuAfterLongPress(gesture) {
    cancelImageLongPress();
    if (imgGesture !== gesture || gesture.mode !== 'pan' || gesture.moved || gesture.dragging) return;
    if ($('#imgViewer').hidden || !imgView.list[imgView.index]) return;
    clearTimeout(imgTapTimer);
    imgTapTimer = 0;
    imgLastTapAt = 0;
    gesture.longPressed = true;
    imgSuppressClickUntil = Date.now() + 600;
    showImageSaveMenu();
  }

  function saveViewerImage() {
    const src = imgView.list[imgView.index];
    if (!src) return;
    const bridge = window.AndroidDownloads;
    if (bridge) {
      if (typeof bridge.saveImage !== 'function') {
        toast('请更新 APP 后使用保存图片', 'err');
        return;
      }
      // data URL 原样交给原生解码；接口/外链图片传绝对地址，由原生下载（限制大小和重定向）。
      let payload = src;
      if (!/^data:/i.test(src)) {
        try {
          payload = new URL(src, location.href).href;
        } catch {
          toast('保存失败：图片地址无效', 'err');
          return;
        }
      }
      try {
        bridge.saveImage(payload);
        toast('正在保存图片…');
      } catch (e) {
        toast('保存失败：' + (e.message || '未知错误'), 'err');
      }
      return;
    }
    downloadViewerImageInBrowser(src);
  }

  /** 浏览器里打开手机页时的兜底：读取图片后交给浏览器下载。 */
  async function downloadViewerImageInBrowser(src) {
    try {
      toast('正在保存图片…');
      const res = await fetch(src, { credentials: 'same-origin' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      const mime = String(blob.type || '').split(';')[0].trim().toLowerCase();
      const ext = {
        'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
        'image/webp': 'webp', 'image/bmp': 'bmp', 'image/svg+xml': 'svg'
      }[mime] || 'png';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '图片_' + Date.now() + '.' + ext;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      toast('已开始保存');
    } catch (e) {
      toast('保存失败：' + (e.message || '无法读取图片'), 'err');
    }
  }

  window.__onImageSaved = (ok, message) => {
    if (ok) toast(message || '已保存到相册');
    else toast('保存失败：' + (message || '未知错误'), 'err');
  };

  function imgStageWidth() {
    const stage = $('#imgViewerStage');
    return (stage && stage.clientWidth) || window.innerWidth || 0;
  }

  /** 滑轨三格：上一张 / 当前 / 下一张，基准位置让中间格居中 */
  function setImgTrack(dx, animate) {
    const track = $('#imgViewerTrack');
    if (!track) return;
    track.classList.toggle('animating', !!animate);
    track.style.transform = `translate3d(${-imgStageWidth() + dx}px, 0, 0)`;
  }

  function resetImgTrack() {
    const track = $('#imgViewerTrack');
    if (!track) {
      imgDragX = 0;
      return;
    }
    track.classList.remove('animating');
    track.style.transform = `translate3d(${-imgStageWidth()}px, 0, 0)`;
    void track.offsetWidth;
    imgDragX = 0;
  }

  function updateViewerImages() {
    const list = imgView.list;
    const i = imgView.index;
    const cur = $('#imgViewerImg');
    const prev = $('#imgViewerPrevImg');
    const next = $('#imgViewerNextImg');
    if (cur) cur.src = list[i] || '';
    if (prev) prev.src = i > 0 ? list[i - 1] : '';
    if (next) next.src = i < list.length - 1 ? list[i + 1] : '';
  }

  function openImageViewer(src, list, index) {
    const viewer = $('#imgViewer');
    if (viewer.hidden && !$('#chatScreen').hidden) {
      const composer = $('#composer');
      composerSpace = document.createElement('div');
      composerSpace.style.flex = '0 0 ' + composer.offsetHeight + 'px';
      composer.replaceWith(composerSpace);
      viewer.appendChild(composer);
      $('#chatScreen').inert = true;
    }
    clearTimeout(imgTapTimer);
    clearTimeout(imgAnimationTimer);
    cancelImageLongPress();
    hideImageSaveMenu();
    imgGesture = null;
    imgLastTapAt = 0;
    imgSuppressClickUntil = 0;
    const arr = (Array.isArray(list) && list.length ? list : [src]).filter(Boolean);
    let idx = Number.isFinite(index) ? index : arr.indexOf(src);
    if (idx < 0 || idx >= arr.length) idx = 0;
    imgView = { list: arr, index: idx, scale: 1, tx: 0, ty: 0 };
    imgAnimating = false;
    imgDragX = 0;
    viewer.hidden = false;
    viewer.focus({ preventScroll: true });
    updateViewerImages();
    resetImgTrack();
    updateViewerChrome();
    applyImgTransform();
  }

  function closeImageViewer() {
    const viewer = $('#imgViewer');
    if (!viewer || viewer.hidden) return;
    clearTimeout(imgTapTimer);
    clearTimeout(imgAnimationTimer);
    clearTimeout(imgZoomTimer);
    cancelImageLongPress();
    hideImageSaveMenu();
    imgZoomTimer = 0;
    imgGesture = null;
    imgTapTimer = 0;
    imgLastTapAt = 0;
    imgAnimating = false;
    imgDragX = 0;
    imgView = { list: [], index: 0, scale: 1, tx: 0, ty: 0 };
    if (composerSpace) {
      $('#chatScreen').inert = false;
      composerSpace.replaceWith($('#composer'));
      composerSpace = null;
      autoGrow();
    }
    viewer.hidden = true;
    ['#imgViewerImg', '#imgViewerPrevImg', '#imgViewerNextImg'].forEach(sel => {
      const img = $(sel);
      if (img) img.src = '';
    });
    $('#imgViewerImg').style.transition = '';
    $('#imgViewerImg').style.transform = '';
    $('#imgViewer').classList.remove('zoomed');
    resetImgTrack();
  }

  function commitImageViewerStep(delta) {
    imgView.index += delta;
    imgView.scale = 1;
    imgView.tx = 0;
    imgView.ty = 0;
    hideImageSaveMenu();
    updateViewerImages();
    resetImgTrack();
    updateViewerChrome();
    applyImgTransform();
    imgAnimating = false;
  }

  /** delta 为 0 时回弹。减少动态效果时，画面、页码和触控同时到位。 */
  function settleImageSlide(delta = 0) {
    if (imgAnimating) return;
    if (delta && (imgView.index + delta < 0 || imgView.index + delta >= imgView.list.length)) return;
    const finish = () => {
      if (delta) commitImageViewerStep(delta);
      else {
        resetImgTrack();
        imgAnimating = false;
      }
    };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      finish();
      return;
    }
    imgAnimating = true;
    setImgTrack(-delta * imgStageWidth(), true);
    imgAnimationTimer = setTimeout(finish, 230);
  }

  function viewTouchDistance(a, b) {
    const dx = a.clientX - b.clientX;
    const dy = a.clientY - b.clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  /** 图片拖动不能拖出可视区域：按当前缩放计算平移上限 */
  function clampImgPan() {
    const img = $('#imgViewerImg');
    const stage = $('#imgViewerStage');
    if (!img || !stage || !stage.clientWidth || !stage.clientHeight) return;
    const maxX = Math.max(0, (img.offsetWidth * imgView.scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (img.offsetHeight * imgView.scale - stage.clientHeight) / 2);
    imgView.tx = Math.max(-maxX, Math.min(maxX, imgView.tx));
    imgView.ty = Math.max(-maxY, Math.min(maxY, imgView.ty));
  }

  /** 图片点按：双击在原始大小和放大之间切换，放大时以手指位置为中心；放大状态下单击保持不关闭 */
  function handleImageViewerTap(closeOnSingle, clientX, clientY) {
    const now = Date.now();
    if (now - imgLastTapAt < 300) {
      clearTimeout(imgTapTimer);
      imgTapTimer = 0;
      imgLastTapAt = 0;
      if (imgView.scale > 1.01) {
        imgView.scale = 1;
        imgView.tx = 0;
        imgView.ty = 0;
      } else {
        // transform-origin 在图片中心：让手指下的点在缩放后仍停在原处
        const stage = $('#imgViewerStage');
        const rect = stage ? stage.getBoundingClientRect() : null;
        const dx = rect && Number.isFinite(clientX) ? clientX - (rect.left + rect.width / 2) : 0;
        const dy = rect && Number.isFinite(clientY) ? clientY - (rect.top + rect.height / 2) : 0;
        imgView.scale = 2.5;
        imgView.tx = dx * (1 - imgView.scale);
        imgView.ty = dy * (1 - imgView.scale);
      }
      clampImgPan();
      applyImgTransform(true);
      imgSuppressClickUntil = Date.now() + 350;
      return;
    }
    if (!closeOnSingle) {
      clearTimeout(imgTapTimer);
      imgTapTimer = 0;
      imgLastTapAt = now;
      return;
    }
    imgLastTapAt = now;
    imgTapTimer = setTimeout(() => {
      if (Date.now() - imgLastTapAt >= 280) closeImageViewer();
    }, 320);
  }

  function setupImageViewerGestures() {
    const stage = $('#imgViewerStage');
    if (!stage || stage.dataset.gesture) return;
    stage.dataset.gesture = '1';

    const img = $('#imgViewerImg');
    if (img) img.addEventListener('load', () => { clampImgPan(); applyImgTransform(); });

    function startPan(touch, fromPinch = false) {
      imgGesture = {
        mode: 'pan', fromPinch,
        startX: touch.clientX, startY: touch.clientY,
        startTx: imgView.tx, startTy: imgView.ty,
        moved: fromPinch, dragging: false
      };
    }

    stage.addEventListener('touchstart', e => {
      if (imgSaveMenuOpen) {
        // 菜单打开时下一次触摸只收起菜单，不触发关闭、切图或缩放
        hideImageSaveMenu();
        cancelImageLongPress();
        imgGesture = { mode: 'dismiss' };
        imgSuppressClickUntil = Date.now() + 350;
        e.preventDefault();
        return;
      }
      if (imgAnimating) return;
      if (e.touches.length === 2) {
        cancelImageLongPress();
        if (imgDragX) resetImgTrack();
        clearTimeout(imgTapTimer);
        imgTapTimer = 0;
        imgLastTapAt = 0;
        const rect = stage.getBoundingClientRect();
        imgGesture = {
          mode: 'pinch',
          startDist: Math.max(1, viewTouchDistance(e.touches[0], e.touches[1])),
          startScale: imgView.scale,
          startTx: imgView.tx,
          startTy: imgView.ty,
          startMidX: (e.touches[0].clientX + e.touches[1].clientX) / 2,
          startMidY: (e.touches[0].clientY + e.touches[1].clientY) / 2,
          cx: rect.left + rect.width / 2,
          cy: rect.top + rect.height / 2
        };
        e.preventDefault();
      } else if (e.touches.length === 1) {
        startPan(e.touches[0]);
        const gesture = imgGesture;
        // 长按当前图片（不是两侧的上一张/下一张）弹出「保存图片」
        if (gesture && e.target && e.target.id === 'imgViewerImg') {
          cancelImageLongPress();
          imgLongPressTimer = setTimeout(() => {
            imgLongPressTimer = 0;
            openImageSaveMenuAfterLongPress(gesture);
          }, 500);
        }
      }
    }, { passive: false });

    stage.addEventListener('touchmove', e => {
      const g = imgGesture;
      if (!g || g.mode === 'dismiss' || g.longPressed) return;
      if (imgLongPressTimer && e.touches.length === 1
          && (Math.abs(e.touches[0].clientX - g.startX) > 10
              || Math.abs(e.touches[0].clientY - g.startY) > 10)) {
        cancelImageLongPress();
      }
      if (g.mode === 'pinch' && e.touches.length === 2) {
        const dist = Math.max(1, viewTouchDistance(e.touches[0], e.touches[1]));
        const scale = Math.max(1, Math.min(8, g.startScale * dist / g.startDist));
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        // 以双指中心为锚点缩放：手指下的画面保持不动
        const ratio = scale / g.startScale;
        imgView.scale = scale;
        imgView.tx = midX - g.cx - (g.startMidX - g.cx - g.startTx) * ratio;
        imgView.ty = midY - g.cy - (g.startMidY - g.cy - g.startTy) * ratio;
        if (scale <= 1.01) { imgView.scale = 1; imgView.tx = 0; imgView.ty = 0; }
        clampImgPan();
        applyImgTransform();
        e.preventDefault();
        return;
      }
      if (g.mode === 'pan' && e.touches.length === 1) {
        const dx = e.touches[0].clientX - g.startX;
        const dy = e.touches[0].clientY - g.startY;
        if (Math.abs(dx) > 10 || Math.abs(dy) > 10) g.moved = true;
        if (imgView.scale > 1.01) {
          // 放大后单指拖动图片
          imgView.tx = g.startTx + dx;
          imgView.ty = g.startTy + dy;
          clampImgPan();
          applyImgTransform();
          e.preventDefault();
        } else if (!imgAnimating && !g.fromPinch) {
          // 未放大：横向滑动时整条滑轨跟着手指走
          if (!g.dragging && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.2) {
            g.dragging = true;
          }
          if (g.dragging) {
            let off = dx;
            const canPrev = imgView.index > 0;
            const canNext = imgView.index < imgView.list.length - 1;
            if ((off > 0 && !canPrev) || (off < 0 && !canNext)) off *= 0.25;
            imgDragX = off;
            setImgTrack(off, false);
            e.preventDefault();
          }
        }
      }
    }, { passive: false });

    stage.addEventListener('touchend', e => {
      cancelImageLongPress();
      const g = imgGesture;
      imgGesture = null;
      if (!g) {
        if (imgDragX) settleImageSlide();
        return;
      }
      if (g.mode === 'dismiss') {
        imgSuppressClickUntil = Date.now() + 350;
        return;
      }
      if (g.mode === 'pinch') {
        if (imgView.scale <= 1.01) { imgView.scale = 1; imgView.tx = 0; imgView.ty = 0; }
        clampImgPan();
        applyImgTransform();
        if (e.touches.length === 1) startPan(e.touches[0], true);
        imgSuppressClickUntil = Date.now() + 350;
        return;
      }
      if (g.mode !== 'pan') return;
      if (g.longPressed) {
        // 长按已弹出保存菜单：松手不当作点按/双击
        imgSuppressClickUntil = Date.now() + 500;
        return;
      }
      const touch = e.changedTouches[0];
      const tapX = touch ? touch.clientX : g.startX;
      const tapY = touch ? touch.clientY : g.startY;
      const dx = tapX - g.startX;
      const dy = tapY - g.startY;
      if (imgView.scale > 1.01) {
        clampImgPan();
        applyImgTransform();
        if (g.moved) imgSuppressClickUntil = Date.now() + 350;
        else handleImageViewerTap(false, tapX, tapY);
        return;
      }
      // 跟手横滑松手：过阈值就滑到上/下一张，否则弹回原位
      if (g.dragging || imgDragX) {
        imgSuppressClickUntil = Date.now() + 350;
        const threshold = Math.max(40, Math.min(90, imgStageWidth() * 0.22));
        const can = imgDragX < 0
          ? imgView.index < imgView.list.length - 1
          : imgView.index > 0;
        const delta = imgDragX < 0 ? 1 : -1;
        settleImageSlide(can && Math.abs(imgDragX) >= threshold ? delta : 0);
        return;
      }
      if (g.moved) {
        applyImgTransform();
        imgSuppressClickUntil = Date.now() + 350;
        return;
      }
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10) return;
      // 单击关闭，双击放大；第二次点按会取消关闭定时器
      handleImageViewerTap(true, tapX, tapY);
    });

    stage.addEventListener('touchcancel', () => {
      cancelImageLongPress();
      imgGesture = null;
      if (imgDragX) settleImageSlide();
      applyImgTransform();
    });

    // 阻止 WebView/浏览器的原生长按菜单；桌面端右键也走同一个保存菜单
    stage.addEventListener('contextmenu', e => {
      e.preventDefault();
      if (imgSaveMenuOpen || imgAnimating) return;
      const t = e.target;
      if (!t || t.id !== 'imgViewerImg' || $('#imgViewer').hidden || !imgView.list[imgView.index]) return;
      cancelImageLongPress();
      if (imgGesture && imgGesture.mode === 'pan') imgGesture.longPressed = true;
      clearTimeout(imgTapTimer);
      imgTapTimer = 0;
      imgLastTapAt = 0;
      imgSuppressClickUntil = Date.now() + 600;
      showImageSaveMenu();
    });

    stage.addEventListener('wheel', e => {
      e.preventDefault();
      imgView.scale = Math.max(1, Math.min(8, imgView.scale * (e.deltaY < 0 ? 1.18 : .85)));
      if (imgView.scale <= 1.01) { imgView.scale = 1; imgView.tx = 0; imgView.ty = 0; }
      clampImgPan();
      applyImgTransform();
    }, { passive: false });

    // 屏幕旋转/尺寸变化后重新对准滑轨基准位置
    window.addEventListener('resize', () => {
      const viewer = $('#imgViewer');
      if (viewer && !viewer.hidden) resetImgTrack();
    });
  }

  // 过程条前的星形头像：和客户端消息头像同一颗星，运行中单独做动画。
  const PROCESS_STAR_SVG = '<svg class="spark" viewBox="28 28 200 200"><g class="spark-spin"><g transform="rotate(5.0 128 128)"><g stroke="url(#sparkGrad)" stroke-linecap="round"><g class="spark-ray" style="--sray-dur:2.9156s;--sray-delay:-0.2221s;--sray-min:1.2080;--sray-ang:21.00deg"><line x1="128" y1="128" x2="188.43" y2="151.19" stroke-width="12.83"/></g><g class="spark-ray" style="--sray-dur:3.3325s;--sray-delay:-1.7115s;--sray-min:1.0780;--sray-ang:90.21deg;--sray-wide:1.0700"><line x1="128" y1="128" x2="127.72" y2="203.44" stroke-width="11.24"/></g><g class="spark-ray" style="--sray-dur:2.0014s;--sray-delay:-0.5206s;--sray-min:0.9090;--sray-ang:222.02deg;--sray-wide:1.0700"><line x1="128" y1="128" x2="69.54" y2="75.34" stroke-width="16.54"/></g></g><g class="spark-ray" style="--sray-dur:2.5461s;--sray-delay:-2.0861s;--sray-min:1.0260;--sray-ang:-74.22deg;--sray-wide:1.0700"><path d="M 138.78 131.05 L 154.43 62.80 Q 149.89 50.48 139.58 58.60 L 117.22 124.95 Z" fill="url(#sparkGrad)"/></g><g class="spark-ray" style="--sray-dur:3.4067s;--sray-delay:-2.2289s;--sray-min:0.8241;--sray-ang:-35.62deg"><path d="M 134.42 136.96 L 201.99 84.67 Q 203.80 73.69 192.82 71.88 L 121.58 119.04 Z" fill="url(#sparkGrad)"/></g><g class="spark-ray" style="--sray-dur:2.2174s;--sray-delay:-0.7170s;--sray-min:1.1000;--sray-ang:1.50deg;--sray-wide:1.0700"><path d="M 127.88 133.05 L 214.16 135.31 Q 222.24 130.47 214.41 125.21 L 128.12 122.95 Z" fill="url(#sparkGrad)"/></g><g class="spark-ray" style="--sray-dur:3.4198s;--sray-delay:-2.5302s;--sray-min:0.8310;--sray-ang:52.93deg"><path d="M 119.64 134.32 L 171.90 200.59 Q 184.12 202.29 185.83 190.06 L 136.36 121.68 Z" fill="url(#sparkGrad)"/></g><g class="spark-ray" style="--sray-dur:3.2329s;--sray-delay:-1.3367s;--sray-min:0.8960;--sray-ang:122.69deg;--sray-wide:1.0700"><path d="M 118.90 122.16 L 75.48 196.13 Q 75.71 209.48 87.94 204.13 L 137.10 133.84 Z" fill="url(#sparkGrad)"/></g><g class="spark-ray" style="--sray-dur:4.1229s;--sray-delay:-0.6627s;--sray-min:0.7895;--sray-ang:149.85deg"><path d="M 126.71 125.79 L 54.28 164.95 Q 50.24 173.15 59.37 173.72 L 129.29 130.21 Z" fill="url(#sparkGrad)"/></g><g class="spark-ray" style="--sray-dur:3.4158s;--sray-delay:-3.3684s;--sray-min:1.0780;--sray-ang:173.74deg;--sray-wide:1.0700"><path d="M 127.08 119.62 L 44.02 131.56 Q 38.65 137.80 45.25 142.73 L 128.92 136.38 Z" fill="url(#sparkGrad)"/></g><g class="spark-ray" style="--sray-dur:3.4158s;--sray-delay:-3.3684s;--sray-min:0.7660;--sray-ang:191.24deg;--sray-wide:1.1200"><path d="M 128.40 125.98 L 68.24 111.98 Q 61.85 114.84 66.66 119.93 L 127.60 130.02 Z" fill="url(#sparkGrad)"/></g><g class="spark-ray" style="--sray-dur:2.6686s;--sray-delay:-2.4796s;--sray-min:0.8000;--sray-ang:255.56deg;--sray-wide:1.0700"><path d="M 131.67 127.05 L 112.46 42.32 Q 103.98 34.73 100.24 45.46 L 124.33 128.95 Z" fill="url(#sparkGrad)"/></g></g></g></svg>';

  function processRowNode(details, live) {
    const row = el('div', 'process-row' + (live ? ' live' : ''));
    const avatar = el('span', 'process-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    avatar.innerHTML = PROCESS_STAR_SVG;
    row.append(avatar, details);
    return row;
  }

  // 实时轮询会重建过程行；把星形头像的动画进度接回去，避免每次刷新从头转/呼吸。
  function liveAvatarAnims(root) {
    const avatar = root && root.querySelector('.process-row.live .process-avatar');
    if (!avatar) return null;
    const time = el => {
      if (!el || typeof el.getAnimations !== 'function') return null;
      const a = el.getAnimations()[0];
      return a ? a.currentTime : null;
    };
    return {
      spin: time(avatar.querySelector('.spark-spin')),
      breath: time(avatar.querySelector('svg.spark')),
      rays: Array.from(avatar.querySelectorAll('.spark-ray')).map(time)
    };
  }

  function restoreLiveAvatarAnims(root, state) {
    if (!state) return;
    const avatar = root && root.querySelector('.process-row.live .process-avatar');
    if (!avatar) return;
    const set = (el, t) => {
      if (!el || t == null || typeof el.getAnimations !== 'function') return;
      const a = el.getAnimations()[0];
      if (a) a.currentTime = t;
    };
    set(avatar.querySelector('.spark-spin'), state.spin);
    set(avatar.querySelector('svg.spark'), state.breath);
    Array.from(avatar.querySelectorAll('.spark-ray')).forEach((el, i) => set(el, state.rays[i]));
  }

  // ---------------------------------------------------------------- 子代理时间线

  const SUBAGENT_TOOL_NAMES_M = new Set(['Agent', 'Task']);

  function isSubagentToolNameM(name) {
    return SUBAGENT_TOOL_NAMES_M.has(String(name || ''));
  }

  function promptKeyMobile(prompt) {
    const s = String(prompt || '');
    return s.length + '|' + s.slice(0, 200);
  }

  function ensureSubagentStylesMobile() {
    if (document.getElementById('subagentStyleMobile')) return;
    const style = document.createElement('style');
    style.id = 'subagentStyleMobile';
    style.textContent = `
.subagent-panel { margin: 1px 0 3px 24px; border-left: 2px solid var(--line); padding-left: 8px; }
.subagent-head { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 11px; color: var(--muted); }
.subagent-title { flex: 0 0 auto; color: var(--accent); font-weight: 600; }
.subagent-info { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.subagent-open { flex: 0 0 auto; border: 1px solid var(--line); background: var(--panel); color: var(--muted); border-radius: 6px; font-size: 10.5px; padding: 2px 7px; }
.subagent-body { margin-top: 6px; max-height: 42vh; overflow: auto; display: flex; flex-direction: column; gap: 6px; }
.sa-step { border-left: 2px solid var(--line); padding-left: 7px; font-size: 12px; line-height: 1.5; color: var(--text); overflow-wrap: anywhere; }
.sa-step.sa-thinking { color: var(--muted); }
.sa-step.sa-tool { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; }
.sa-tool-row { display: flex; gap: 6px; align-items: baseline; }
.sa-tool-name { color: var(--accent); flex: 0 0 auto; }
.sa-tool-arg { color: var(--muted); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.sa-tool-state { flex: 0 0 auto; color: var(--faint); font-size: 10.5px; }
.sa-tool-state.err { color: var(--red); }
.sa-note { color: var(--muted); font-size: 11.5px; }
.sa-sub { margin-top: 3px; }
.sa-sub button { border: 1px solid var(--line); background: var(--panel); color: var(--muted); border-radius: 6px; font-size: 10.5px; padding: 1px 7px; }
details.sa-fold { margin-top: 3px; }
details.sa-fold > summary { color: var(--muted); font-size: 11px; }
details.sa-fold pre { margin: 5px 0 0; padding: 7px 9px; background: rgba(0,0,0,.35); border: 1px solid var(--line); border-radius: 7px; font: 11px/1.5 ui-monospace, Consolas, monospace; color: var(--text); white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
details.sa-group { border: 1px solid var(--line); border-radius: 8px; background: var(--panel); overflow: hidden; }
details.sa-group > summary { cursor: pointer; list-style: none; padding: 6px 9px; font-size: 11px; color: var(--muted); }
details.sa-group > summary::-webkit-details-marker { display: none; }
details.sa-group > summary::before { content: '▸'; display: inline-block; width: 12px; color: var(--faint); transition: transform .15s; }
details.sa-group[open] > summary::before { transform: rotate(90deg); }
details.sa-group[open] > summary { border-bottom: 1px solid var(--line); }
.sa-group-body { display: flex; flex-direction: column; gap: 7px; padding: 8px 9px; }
.sa-empty { color: var(--faint); font-size: 11.5px; padding: 2px 0; }
.subagent-back { align-self: flex-start; border: 0; background: transparent; color: var(--accent); font-size: 11px; padding: 0; }`;
    document.head.appendChild(style);
  }

  function ingestSubagentDataMobile(data) {
    const agents = Array.isArray(data && data.agents)
      ? data.agents.filter(a => a && a.agentId)
      : [];
    S.subagents = agents;
    S.subagentUsageByTool = (data && data.usageByTool) || {};
    S.subagentByToolId = new Map();
    S.subagentById = new Map();
    S.subagentByPrompt = new Map();
    S.subagentByDesc = new Map();
    for (const a of agents) {
      S.subagentById.set(a.agentId, a);
      if (a.toolUseId) S.subagentByToolId.set(a.toolUseId, a);
      if (a.promptLength) {
        const key = a.promptLength + '|' + String(a.promptHead || '').slice(0, 200);
        if (!S.subagentByPrompt.has(key)) S.subagentByPrompt.set(key, []);
        S.subagentByPrompt.get(key).push(a);
      }
      if (a.description) {
        if (!S.subagentByDesc.has(a.description)) S.subagentByDesc.set(a.description, []);
        S.subagentByDesc.get(a.description).push(a);
      }
    }
    updateAllSubagentPanelsMobile();
    updateAllSubagentSummaryElsMobile();
    refreshMobileTurnMetaEls();
    syncLiveSubagentSummaryMobile();
    if (S.status.open && !S.status.details) {
      const body = $('#statusBody');
      const top = body ? body.scrollTop : 0;
      renderStatus(S.status.data || {});
      if (body) body.scrollTop = top;
    }
    if (S.agentSheetOpen) {
      if (S.agentView) updateAgentSheetHeaderMobile();
      else renderAgentSheetListMobile();
    }
    if (S.running || agents.some(subagentMaybeLiveMobile)) scheduleSubagentPollMobile();
  }

  function resetSubagentDataMobile() {
    if (S.subagentTimer) {
      clearTimeout(S.subagentTimer);
      S.subagentTimer = 0;
    }
    S.subagents = [];
    S.subagentByToolId = new Map();
    S.subagentById = new Map();
    S.subagentByPrompt = new Map();
    S.subagentByDesc = new Map();
    S.subagentUsageByTool = {};
    S.subagentClaimed = new Map();
    S.subagentEnabled = false;
    S.subagentFetching = false;
    S.subagentRefreshQueued = false;
    S.agentGroupCollapsed = new Set();
  }

  function claimAgentMobile(a, b) {
    if (!a || !b) return a;
    b.subagentAgentId = a.agentId;
    S.subagentClaimed.set(a.agentId, b.key || ('tool:' + (b.id || '')));
    return a;
  }

  function pickUnclaimedMobile(list, b) {
    if (!Array.isArray(list) || !list.length) return null;
    const key = b.key || ('tool:' + (b.id || ''));
    for (const a of list) {
      const owner = S.subagentClaimed.get(a.agentId);
      if (!owner || owner === key) return a;
    }
    return null;
  }

  function resolveAgentForBlockMobile(b) {
    if (!b || b.type !== 'tool_use') return null;
    const id = toolIdOfMobileBlock(b);
    const byTool = id && S.subagentByToolId.get(id);
    if (byTool) {
      const key = b.key || ('tool:' + (b.id || ''));
      if (b.subagentAgentId && b.subagentAgentId !== byTool.agentId &&
          S.subagentClaimed.get(b.subagentAgentId) === key) {
        S.subagentClaimed.delete(b.subagentAgentId);
      }
      return claimAgentMobile(byTool, b);
    }
    if (b.subagentAgentId) {
      const stored = S.subagentById.get(b.subagentAgentId);
      if (stored) return stored;
    }
    const input = b.input || (b.data && b.data.input) || {};
    let a = typeof input.description === 'string' && input.description
      ? pickUnclaimedMobile(S.subagentByDesc.get(input.description), b) : null;
    if (!a && typeof input.prompt === 'string' && input.prompt) {
      a = pickUnclaimedMobile(S.subagentByPrompt.get(promptKeyMobile(input.prompt)), b);
    }
    return a ? claimAgentMobile(a, b) : null;
  }

  function subagentPanelInfoMobile(agent) {
    const bits = [];
    if (!agent) {
      bits.push('等待子代理启动…');
    } else {
      bits.push(agent.finished ? '已完成' : '运行中');
      if (agent.agentType) bits.push(agent.agentType);
      if (agent.toolCount) bits.push(agent.toolCount + ' 次工具');
      if (!agent.finished && agent.lastToolName) bits.push('最后 ' + agent.lastToolName);
      if (agent.usage) bits.push(fmtTok(usageTokenTotalMobile(agent.usage)) + ' tokens');
    }
    return bits.join(' · ');
  }

  function appendSubagentPanel(parent, b) {
    if (!S.subagentEnabled) return;
    if (!parent || !b || b.type !== 'tool_use') return;
    const name = b.name || (b.data && b.data.name) || '';
    // 只挂给 Agent/Task 工具行；其他工具（Bash 也有 description）不参与 prompt 匹配
    if (!isSubagentToolNameM(name) && !b.subagentAgentId) return;
    if (isSubagentToolNameM(name)) resolveAgentForBlockMobile(b);
    if (b._mobilePanel && b._mobilePanel.isConnected) {
      updateSubagentPanelMobile(b._mobilePanel);
      return;
    }
    ensureSubagentStylesMobile();
    const panel = el('div', 'subagent-panel');
    const head = el('div', 'subagent-head');
    const title = el('span', 'subagent-title', '子代理');
    const info = el('span', 'subagent-info');
    const btn = el('button', 'subagent-open', '时间线');
    btn.type = 'button';
    head.append(title, info, btn);
    const body = el('div', 'subagent-body');
    body.hidden = true;
    panel.append(head, body);
    panel._toolBlock = b;
    panel._info = info;
    panel._btn = btn;
    panel._body = body;
    b._mobilePanel = panel;
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      toggleSubagentTimelineMobile(panel);
    });
    parent.appendChild(panel);
    updateSubagentPanelMobile(panel);
  }

  function updateSubagentPanelMobile(panel) {
    if (!panel || !panel._toolBlock) return;
    const b = panel._toolBlock;
    const agent = resolveAgentForBlockMobile(b);
    panel._info.textContent = subagentPanelInfoMobile(agent);
    panel._btn.textContent = panel._open ? '收起' : '时间线';
    panel._body.hidden = !panel._open;
    if (panel._open && !panel._viewId && agent) {
      panel._viewId = agent.agentId;
      loadSubagentTimelineMobile(panel, agent.agentId);
    }
  }

  function updateAllSubagentPanelsMobile() {
    for (const panel of document.querySelectorAll('.subagent-panel')) {
      if (panel._toolBlock) updateSubagentPanelMobile(panel);
    }
  }

  function toggleSubagentTimelineMobile(panel) {
    if (!panel) return;
    panel._open = !panel._open;
    panel._body.hidden = !panel._open;
    panel._btn.textContent = panel._open ? '收起' : '时间线';
    if (!panel._open) return;
    if (!panel._viewId) {
      const agent = resolveAgentForBlockMobile(panel._toolBlock);
      if (agent) panel._viewId = agent.agentId;
    }
    if (panel._viewId) loadSubagentTimelineMobile(panel, panel._viewId);
    else panel._body.textContent = '子代理还没有开始写入记录…';
  }

  async function loadSubagentTimelineMobile(panel, agentId) {
    if (!panel || !agentId || !S.convId) return;
    if (!S.subagentTimelineApi) {
      panel._body.textContent = '当前服务仅提供子代理摘要';
      return;
    }
    panel._viewId = agentId;
    const view = S.loadSeq;
    const seq = (panel._timelineSeq || 0) + 1;
    panel._timelineSeq = seq;
    panel._timelineLoading = true;
    panel._timelineAt = Date.now();
    try {
      const data = await api('/api/subagent-timeline?conv=' + encodeURIComponent(S.convId) +
        '&agent=' + encodeURIComponent(agentId));
      if (seq !== panel._timelineSeq || view !== S.loadSeq || !panel._open) return;
      if (!Array.isArray(data.steps) || (data.agentId && data.agentId !== agentId)) {
        throw new Error('子代理记录不完整');
      }
      panel._timeline = data;
      renderSubagentTimelineMobile(panel);
    } catch (e) {
      if (seq !== panel._timelineSeq || view !== S.loadSeq || !panel._open) return;
      if (e.status === 404 && e.message === '未知接口') S.subagentTimelineApi = false;
      if (S.subagentTimelineApi && panel._timeline && panel._renderedAgent === agentId) return;
      panel._renderedAgent = null;
      panel._body.textContent = S.subagentTimelineApi ? '读取子代理记录失败：' + e.message : '当前服务仅提供子代理摘要';
    } finally {
      if (seq === panel._timelineSeq) panel._timelineLoading = false;
    }
  }

  function appendSubagentFoldMobile(parent, label, text) {
    const det = el('details', 'sa-fold');
    det.appendChild(el('summary', '', label));
    const pre = el('pre', '', text);
    det.appendChild(pre);
    parent.appendChild(det);
  }

  function subagentStepNodeMobile(step, panel) {
    const d = el('div');
    if (step.type === 'text') {
      d.className = 'sa-step sa-text';
      const text = String(step.text || '');
      const chars = Number(step.chars) || text.length;
      if (chars > 800) appendSubagentFoldMobile(d, '输出 · ' + chars + ' 字', text);
      else d.textContent = text;
      return d;
    }
    if (step.type === 'thinking') {
      d.className = 'sa-step sa-thinking';
      const text = String(step.text || '');
      appendSubagentFoldMobile(d, '思考 · ' + (Number(step.chars) || text.length) + ' 字', text);
      return d;
    }
    if (step.type === 'note') {
      d.className = 'sa-note';
      d.textContent = '追加消息：' + String(step.text || '');
      return d;
    }
    if (step.type === 'image') {
      d.className = 'sa-image';
      d.appendChild(imageCardNode(step.images || []));
      return d;
    }
    d.className = 'sa-step sa-tool';
    const row = el('div', 'sa-tool-row');
    row.appendChild(el('span', 'sa-tool-name', step.name || '工具'));
    row.appendChild(el('span', 'sa-tool-arg', toolDetail(step.name, step.input)));
    const state = el('span', 'sa-tool-state' + (step.isError ? ' err' : ''),
      step.isError ? '失败' : (step.result != null ? '完成' : ''));
    row.appendChild(state);
    d.appendChild(row);
    const child = step.id && S.subagentByToolId.get(step.id);
    if (child) {
      const wrap = el('div', 'sa-sub');
      const btn = el('button', '', '子代理时间线：' +
        (child.description || child.agentType || child.agentId.slice(0, 8)));
      btn.type = 'button';
      btn.onclick = e => {
        e.preventDefault();
        e.stopPropagation();
        const cur = panel._timeline && panel._timeline.agent;
        panel._back = panel._back || [];
        panel._back.push({
          id: panel._viewId,
          title: (cur && (cur.description || cur.agentType)) || '上一级'
        });
        panel._timeline = null;
        panel._startAtTop = true;
        loadSubagentTimelineMobile(panel, child.agentId);
        panel._open = true;
        panel._body.hidden = false;
        panel._btn.textContent = '收起';
      };
      wrap.appendChild(btn);
      d.appendChild(wrap);
    }
    if (step.result != null) {
      appendSubagentFoldMobile(d, '结果 · ' + String(step.result).length + ' 字', String(step.result));
    }
    return d;
  }

  function renderSubagentTimelineMobile(panel) {
    if (!panel || !panel._open) return;
    // 子智能体面板不一定经过 Agent 卡片，确保折叠/分组样式已注入
    ensureSubagentStylesMobile();
    const body = panel._body;
    if (!panel._timeline) {
      body.textContent = '读取中…';
      return;
    }
    const data = panel._timeline;
    const agent = data.agent || S.subagentById.get(data.agentId);
    const title = agent ? subagentDisplayNameMobile(agent) : '';
    const steps = data.steps;
    const children = steps.filter(s => s.type === 'tool' && s.id).map(s => {
      const child = S.subagentByToolId.get(s.id);
      return child && [child.agentId, child.description, child.agentType];
    });
    const signature = JSON.stringify([title, data.prompt, data.dropped, steps, children]);
    const sameAgent = !panel._startAtTop && panel._renderedAgent === panel._viewId;
    if (sameAgent && signature === panel._renderedSignature) {
      if (panel._agentSheet) updateAgentSheetHeaderMobile();
      return;
    }
    const top = body.scrollTop;
    const nearBottom = body.scrollHeight - top - body.clientHeight < 48;
    const expanded = new Map();
    const standalone = new Set();
    if (sameAgent) {
      for (const det of body.querySelectorAll('details[open]')) {
        expanded.set(det._foldKey, det.querySelector(':scope > pre')?.scrollTop || 0);
        if (det.parentElement.classList.contains('sa-thinking') && !det.closest('.sa-group')) {
          standalone.add(det._foldKey);
        }
      }
    }
    // 工具按调用 ID 对齐，其它步骤用包含已截去前缀的序号。追加结果不会挤错后面的展开项。
    const stepKeys = new Map(steps.map((step, i) => [step,
      step.type === 'tool' && step.id ? 'tool:' + step.id :
        step.type + ':' + ((Number(data.dropped) || 0) + i) + ':' + (step.ts || '')]));
    const stepNode = step => {
      const node = subagentStepNodeMobile(step, panel);
      const fold = node.querySelector('details.sa-fold');
      if (fold) fold._foldKey = stepKeys.get(step);
      return node;
    };
    body.innerHTML = '';
    if (panel._back && panel._back.length) {
      const prev = panel._back[panel._back.length - 1];
      const back = el('button', 'subagent-back', '← 返回 ' + (prev.title || '上一级'));
      back.type = 'button';
      back.onclick = e => {
        e.preventDefault();
        e.stopPropagation();
        panel._back.pop();
        panel._timeline = null;
        panel._startAtTop = true;
        loadSubagentTimelineMobile(panel, prev.id);
      };
      body.appendChild(back);
    }
    if (title) body.appendChild(el('div', 'sa-note', title));
    if (data.prompt) {
      appendSubagentFoldMobile(body, '任务说明 · ' + String(data.prompt).length + ' 字', String(data.prompt));
      body.lastElementChild._foldKey = 'prompt';
    }
    if (data.dropped) {
      body.appendChild(el('div', 'sa-empty', panel._summaryOnly
        ? '记录过长，已省略更早的 ' + data.dropped + ' 步（含工具调用）'
        : '已省略更早的 ' + data.dropped + ' 步'));
    }
    if (!panel._summaryOnly) {
      if (!steps.length) body.appendChild(el('div', 'sa-empty', '还没有可显示的步骤（子代理可能刚开始运行）'));
      for (const step of steps) body.appendChild(stepNode(step));
    } else {
      // 详情页把工具合并成「运行了命令」；正文和思考保持可见
      const hasContent = steps.some(step => step && (step.type === 'text' || step.type === 'thinking' ||
        step.type === 'tool' || step.type === 'image'));
      if (!hasContent) body.appendChild(el('div', 'sa-empty', '暂无正文或思考内容'));
      let pending = [];
      let pendingTools = [];
      const flush = () => {
        if (pending.length) {
          if (pending.length === 1) {
            body.appendChild(stepNode(pending[0]));
          } else {
            const det = el('details', 'sa-group');
            const sm = el('summary');
            const chars = pending.reduce((n, s) => n + (Number(s.chars) || String(s.text || '').length), 0);
            sm.textContent = '思考过程 · ' + pending.length + ' 步 · ' + chars + ' 字';
            const box = el('div', 'sa-group-body');
            det._foldKey = 'group:' + stepKeys.get(pending[0]);
            // 已展开的单步思考随后变成一组，保持可见；用户手动关掉的组不会被重新打开。
            if (pending.some(s => standalone.has(stepKeys.get(s)))) det.open = true;
            for (const s of pending) box.appendChild(stepNode(s));
            det.append(sm, box);
            body.appendChild(det);
          }
        }
        if (pendingTools.length) {
          const toolTitle = mergedToolLinesMobile(pendingTools.map(s => String(s.name || '')))
            .join(' · ') || '运行了命令';
          const det = el('details', 'sa-group');
          const sm = el('summary');
          sm.textContent = toolTitle;
          const box = el('div', 'sa-group-body');
          det._foldKey = 'group:' + stepKeys.get(pendingTools[0]);
          for (const s of pendingTools) box.appendChild(stepNode(s));
          det.append(sm, box);
          body.appendChild(det);
        }
        pending = [];
        pendingTools = [];
      };
      for (const step of steps) {
        if (step.type === 'text' || step.type === 'image') {
          flush();
          body.appendChild(stepNode(step));
        } else if (step.type === 'thinking') {
          pending.push(step);
        } else if (step.type === 'tool') {
          pendingTools.push(step);
        }
      }
      flush();
    }
    for (const det of body.querySelectorAll('details')) {
      if (!expanded.has(det._foldKey)) continue;
      det.open = true;
      const pre = det.querySelector(':scope > pre');
      if (pre) pre.scrollTop = expanded.get(det._foldKey);
    }
    panel._renderedAgent = panel._viewId;
    panel._renderedSignature = signature;
    if (panel._startAtTop) {
      body.scrollTop = 0;
      panel._startAtTop = false;
    } else if (nearBottom) {
      body.scrollTop = body.scrollHeight;
    } else body.scrollTop = top;
    if (panel._agentSheet) updateAgentSheetHeaderMobile();
  }

  async function refreshOpenSubagentTimelinesMobile() {
    if (!S.subagentTimelineApi) return;
    const jobs = [];
    const now = Date.now();
    for (const panel of document.querySelectorAll('.subagent-panel')) {
      if (!panel._open || !panel._viewId) continue;
      const a = S.subagentById.get(panel._viewId);
      const loadedFinished = !!(panel._timeline && panel._timeline.agent && panel._timeline.agent.finished);
      if (a && a.finished && loadedFinished) continue;
      if (panel._timelineLoading) continue;
      if (now - (panel._timelineAt || 0) < 1500) continue;
      jobs.push(loadSubagentTimelineMobile(panel, panel._viewId));
    }
    const view = S.agentView;
    if (view && view._open && view._viewId && !view._timelineLoading &&
        now - (view._timelineAt || 0) >= 1500) {
      const a = S.subagentById.get(view._viewId);
      const loadedFinished = !!(view._timeline && view._timeline.agent && view._timeline.agent.finished);
      if (!(a && a.finished && loadedFinished)) {
        jobs.push(loadSubagentTimelineMobile(view, view._viewId));
      }
    }
    if (jobs.length) await Promise.allSettled(jobs);
  }

  async function refreshSubagentsMobile(force) {
    if (!S.convId || !S.subagentSummaryApi) return;
    if (S.subagentFetching) {
      if (force) S.subagentRefreshQueued = true;
      return;
    }
    const request = S.subagentFetching = {};
    const id = S.convId;
    const view = S.loadSeq;
    try {
      const data = await api('/api/subagents?conv=' + encodeURIComponent(id));
      if (S.convId !== id || S.loadSeq !== view || !Array.isArray(data.agents)) return;
      S.subagentEnabled = true;
      // 普通单智能体任务仍照常探测。新旧都为空时无需重写所有历史轮次的用量。
      if (!force && !S.agentSheetOpen && !S.status.open && !data.agents.length && !S.subagents.length &&
          !Object.keys(S.subagentUsageByTool).length && !Object.keys(data.usageByTool || {}).length &&
          !Object.keys(data.usageByAgent || {}).length) return;
      ingestSubagentDataMobile(data);
    } catch (e) {
      if (S.loadSeq === view && e.status === 404 && e.message === '未知接口') S.subagentSummaryApi = false;
    } finally {
      if (S.subagentFetching === request) {
        S.subagentFetching = false;
        if (S.subagentRefreshQueued) {
          S.subagentRefreshQueued = false;
          scheduleSubagentPollMobile(200);
        }
      }
    }
  }

  async function subagentPollTickMobile() {
    S.subagentTimer = 0;
    if (!S.convId) return;
    if (!S.running && !(S.subagents || []).some(subagentMaybeLiveMobile)) return;
    await refreshSubagentsMobile(false);
    await refreshOpenSubagentTimelinesMobile();
    if (S.convId && (S.running || (S.subagents || []).some(subagentMaybeLiveMobile))) {
      scheduleSubagentPollMobile(2400);
    }
  }

  function scheduleSubagentPollMobile(delay) {
    if (S.subagentTimer || !S.subagentSummaryApi) return;
    const wait = Number.isFinite(delay) ? Math.max(80, delay) : 2400;
    S.subagentTimer = setTimeout(subagentPollTickMobile, wait);
  }

  function blockTimeMobile(b) {
    return Date.parse((b && b.ts) || '') || 0;
  }

  /** 这一轮过程的起止时间，用来把子智能体开始/完成计数条落到过程里 */
  function processTurnWindowMobile(group, blocks) {
    let min = 0;
    let max = 0;
    for (const b of blocks || []) {
      const t = blockTimeMobile(b);
      if (!t) continue;
      if (!min || t < min) min = t;
      if (t > max) max = t;
    }
    if (!min && group) {
      const meta = group.meta || {};
      const end = Date.parse(meta.ts || group.ts || '') || 0;
      const dur = Number(meta.duration) || 0;
      if (end) {
        min = Math.max(0, end - dur);
        max = end;
      }
    }
    return min ? { start: min - 5000, end: max + 2000 } : { start: 0, end: 0 };
  }

  /** 历史消息里的「过程」：思考、工具、中间结论和插话按原顺序折叠，默认合上 */
  function processNode(blocks, steers = [], group = null, web = null) {
    const d = el('details', 'process');
    const sum = el('summary');
    const label = el('span', 'process-label', '过程');
    const meta = el('span', 'process-meta');
    sum.append(label, meta);

    const body = el('div', 'process-body');
    if (web) {
      // 折叠时保留来源的展开状态，真正展开时只在正确的位置显示。
      web.hidden = true;
      body.appendChild(web);
    }
    let built = false;
    // 历史里的过程默认合上：正文等用户真正展开时再建 DOM，
    // 避免翻历史时为每条旧命令都生成节点、解析 Markdown 和图片。
    const buildBody = () => {
      if (built) return;
      built = true;
      const win = processTurnWindowMobile(group, blocks);
      const startIds = win.start ? subagentStartIdsForTurnMobile(blocks, win.start, win.end) : new Set();
      const doneIds = win.start ? subagentDoneIdsForTurnMobile(win.start, win.end) : new Set();
      const startEl = startIds.size ? makeSubagentSummaryElMobile(startIds, 'start') : null;
      const doneEl = doneIds.size ? makeSubagentSummaryElMobile(doneIds, 'done') : null;
      const events = [];
      if (startEl) events.push({ el: startEl, time: minSubagentTimeMobile(startIds, 'startedAt') || Infinity });
      if (doneEl) events.push({ el: doneEl, time: minSubagentTimeMobile(doneIds, 'updatedAt') || Infinity });
      events.sort((a, b) => a.time - b.time);
      let ei = 0;

      let pendingThinking = [];
      let pendingTools = [];
      const flushPending = () => {
        if (pendingThinking.length) {
          if (pendingThinking.length === 1) {
            body.appendChild(thinkingRow(pendingThinking[0]));
          } else {
            const det = el('details', 'activity-group');
            const sm = el('summary');
            const chars = pendingThinking.reduce((n, b) => n + String(b.text || b.thinking || '').length, 0);
            sm.textContent = '思考过程 · ' + pendingThinking.length + ' 步 · ' + chars + ' 字';
            const box = el('div', 'activity-group-body');
            for (const b of pendingThinking) box.appendChild(thinkingRow(b));
            det.append(sm, box);
            body.appendChild(det);
          }
        }
        if (pendingTools.length) {
          const title = mergedToolLinesMobile(pendingTools.map(b => String(b.name || '')))
            .join(' · ') || '运行了命令';
          const det = el('details', 'activity-group');
          const sm = el('summary');
          sm.textContent = title;
          const box = el('div', 'activity-group-body');
          for (const b of pendingTools) {
            box.appendChild(toolNode(b));
            appendSubagentPanel(box, b);
          }
          det.append(sm, box);
          body.appendChild(det);
        }
        pendingThinking = [];
        pendingTools = [];
      };
      const appendEventsThrough = time => {
        while (ei < events.length && events[ei].time <= time) {
          flushPending();
          updateSubagentSummaryElMobile(events[ei].el);
          body.appendChild(events[ei].el);
          ei++;
        }
      };

      // 预挂载的联网记录用于恢复展开状态，构建过程时再移到最后一次查阅之后。
      const webAt = web ? Math.min(group?.webAt ?? blocks.length, blocks.length) : -1;
      let si = 0;
      for (let i = 0; i < blocks.length; i++) {
        if (i === webAt) {
          flushPending();
          body.appendChild(web);
        }
        while (si < steers.length && (steers[si].at || 0) <= i) {
          flushPending();
          body.appendChild(steerInlineNode(steers[si]));
          si++;
        }
        const b = blocks[i];
        appendEventsThrough(blockTimeMobile(b));
        if (b.type === 'text') {
          flushPending();
          const t = el('div', 'txt temp');
          tagMobileQuoteScope(t, b);
          t.innerHTML = formatText(b.text);
          enhanceCodeBlocks(t);
          body.appendChild(t);
          continue;
        }
        if (b.type === 'thinking') {
          pendingThinking.push(b);
          continue;
        }
        if (b.type === 'tool_use' && Array.isArray(b.images) && b.images.length) {
          // 有图片的工具：工具行收进分组，图片视图保持可见
          flushPending();
          const title = mergedToolLinesMobile([String(b.name || '')]).join(' · ') || '运行了命令';
          const det = el('details', 'activity-group');
          const sm = el('summary');
          sm.textContent = title;
          const box = el('div', 'activity-group-body');
          box.appendChild(toolNode(b));
          appendSubagentPanel(box, b);
          det.append(sm, box);
          body.appendChild(det);
          body.appendChild(imageCardNode(b.images));
          continue;
        }
        if (b.type === 'tool_use') {
          pendingTools.push(b);
          if (b.askResult) {
            flushPending();
            appendAskResult(body, b.askResult);
          }
        }
      }
      flushPending();
      if (webAt === blocks.length) body.appendChild(web);
      if (web) web.hidden = false;
      while (ei < events.length) {
        updateSubagentSummaryElMobile(events[ei].el);
        body.appendChild(events[ei].el);
        ei++;
      }
      while (si < steers.length) {
        body.appendChild(steerInlineNode(steers[si]));
        si++;
      }
      scheduleProcessCollapseUpdate();
    };

    // 查找历史引用时可先建立候选正文。只有最终选中的过程才需要打开。
    d.prepareQuoteBody = acceptText => {
      if (built || (acceptText && !blocks.some(b => b.type === 'text' && acceptText(b)))) return false;
      buildBody();
      return true;
    };
    d.append(sum, body);
    meta.textContent = processMetaText(blocks, web);
    d.addEventListener('toggle', () => {
      if (d.open) buildBody();
      scheduleProcessCollapseUpdate();
    });
    return d;
  }

  // ---------------------------------------------------------------- 浮动的「收起过程」

  let processCollapseTarget = null;
  let processCollapseRaf = 0;

  function ensureProcessCollapseButton() {
    let btn = document.getElementById('processCollapseBtn');
    if (btn) return btn;
    btn = el('button', 'process-collapse-btn');
    btn.id = 'processCollapseBtn';
    btn.type = 'button';
    btn.hidden = true;
    btn.title = '收起上方已经滑出视口的过程';
    btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg><span>收起</span>';
    btn.addEventListener('click', collapseProcessAbove);
    const host = document.getElementById('chatScreen') || document.body;
    host.appendChild(btn);
    return btn;
  }

  function findProcessToCollapse() {
    const box = document.getElementById('messages');
    if (!box) return null;
    const top = box.getBoundingClientRect().top;
    const acts = box.querySelectorAll('details.process[open]');
    let target = null;
    for (const el of acts) {
      const summary = el.querySelector(':scope > summary');
      if (!summary) continue;
      if (summary.getBoundingClientRect().bottom > top + 4) continue;
      // 过程框整体已经滑出上方就不再显示，只处理仍有一截在视口里的过程。
      if (el.getBoundingClientRect().bottom <= top + 4) continue;
      target = el;
    }
    return target;
  }

  function updateProcessCollapseButton() {
    const btn = ensureProcessCollapseButton();
    const box = document.getElementById('messages');
    if (!box) {
      btn.hidden = true;
      return;
    }
    const target = findProcessToCollapse();
    processCollapseTarget = target;
    btn.hidden = !target;
    if (!target) return;

    const br = box.getBoundingClientRect();
    const ar = target.getBoundingClientRect();
    const btnH = btn.offsetHeight || 30;
    const gap = 8;
    const visibleTop = Math.max(ar.top, br.top);
    const visibleBottom = Math.min(ar.bottom, br.bottom);
    // 过程框快划完、可视高度不够时直接隐藏，避免被挤到相邻消息上。
    if (visibleBottom - visibleTop < btnH + gap * 2) {
      btn.hidden = true;
      processCollapseTarget = null;
      return;
    }
    const minCenter = visibleTop + gap + btnH / 2;
    const maxCenter = visibleBottom - gap - btnH / 2;
    const center = Math.max(minCenter, Math.min(maxCenter, br.top + br.height * 0.7));
    // 放在过程框内部的右侧，避免像之前那样卡在边框上、里外不分。
    const btnW = btn.offsetWidth || 62;
    btn.style.left = Math.round(Math.max(br.left + 6, ar.right - btnW - 10)) + 'px';
    btn.style.top = Math.round(center - btnH / 2) + 'px';
  }

  function scheduleProcessCollapseUpdate() {
    if (processCollapseRaf) return;
    processCollapseRaf = requestAnimationFrame(() => {
      processCollapseRaf = 0;
      updateProcessCollapseButton();
    });
  }

  function collapseProcessAbove() {
    const target = processCollapseTarget;
    if (!target || !target.open || !target.isConnected) {
      scheduleProcessCollapseUpdate();
      return;
    }
    const box = document.getElementById('messages');
    if (!box) return;
    const top = box.getBoundingClientRect().top;
    const rect = target.getBoundingClientRect();
    const inside = rect.bottom > top + 4;
    const beforeScroll = box.scrollTop;
    const beforeHeight = box.scrollHeight;

    target.open = false;
    requestAnimationFrame(() => {
      if (inside) {
        // 正滑在过程正文里：收起后把过程标题带到视口顶部，避免停在空白处
        const summary = target.querySelector(':scope > summary');
        if (summary) {
          const delta = summary.getBoundingClientRect().top - top - 8;
          box.scrollTop = Math.max(0, box.scrollTop + delta);
        }
      } else {
        // 过程整体在上方：按被移除的高度补偿，保持当前位置
        const removed = Math.max(0, beforeHeight - box.scrollHeight);
        box.scrollTop = Math.max(0, beforeScroll - removed);
      }
      scheduleProcessCollapseUpdate();
    });
  }

  // ---------------------------------------------------------------- Markdown

  /** 结论里的本地图片：走本地接口，<img> 需要自己带令牌 */
  function localImageUrl(p, scope) {
    const params = new URLSearchParams();
    if (S.convId) params.set('conv', S.convId);
    params.set('path', p);
    const v = scope || mdImageScope;
    if (v) params.set('v', v);
    params.set('token', TOKEN);
    return '/api/local-image?' + params.toString();
  }

  function localImageSrc(p) {
    return localImageUrl(p).replace(/&/g, '&amp;');
  }

  const cleanImagePath = markup?.imagePathWithoutParams || (path => path.split(/[?#]/)[0]);
  const MARKDOWN_IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|svg|bmp)$/i;

  function markdownHttpImageSrc(p) {
    if (markup?.externalUrl) {
      const url = markup.externalUrl(p);
      return /^https?:\/\//i.test(url) ? url : '';
    }
    return /^https?:\/\/[^\s<>"']+$/i.test(p) ? p : '';
  }

  function markdownDataImageSrc(p) {
    const m = String(p || '').match(/^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml)((?:;[a-z0-9.+-]+=[a-z0-9.+-]+)*);base64,([A-Za-z0-9+/=\s]+)$/i);
    return m ? m[0] : '';
  }

  function markdownImageHtml(alt, rawPath) {
    const p = inlineDestination(rawPath);
    if (!p) return null;
    const safeAlt = String(alt || '').replace(/<[^>]*>/g, '').replace(/"/g, '&quot;');
    if (/^https?:/i.test(p)) {
      const src = markdownHttpImageSrc(p);
      if (!src) return null;
      return `<img class="md-image md-image-remote" src="${escapeHtml(src)}" alt="${safeAlt}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
    }
    if (/^data:/i.test(p)) {
      const src = markdownDataImageSrc(p);
      if (!src) return null;
      return `<img class="md-image md-image-data" src="${src}" alt="${safeAlt}" loading="lazy" decoding="async">`;
    }
    if (/^blob:/i.test(p)) return null;
    const clean = cleanImagePath(p.replace(/^file:\/\//i, ''));
    if (!MARKDOWN_IMAGE_EXT.test(clean)) return null;
    return `<img class="md-image" src="${localImageSrc(clean)}" alt="${safeAlt}" loading="lazy" decoding="async">`;
  }

  // ------------------------------------------------------------ 结论里的本地图片

  // 模型经常在结论里直接写图片路径（尤其是行内代码，如 `D:\a\route.png`），
  // 这里把这类路径自动补成预览图，直接显示在对应段落下面。
  /** 结论文字里的一段内容 → 本地图片路径；不是图片返回空串 */
  function autoImagePath(raw, allowRelative) {
    let p = String(raw || '').trim();
    if (!p || p.includes('\n')) return '';
    p = p.replace(/^[`'"“”‘’<]+/, '').replace(/[`'"“”‘’>]+$/, '').trim();
    if (!p || /^(?:https?:|data:|blob:)/i.test(p)) return '';
    if (/^file:\/\//i.test(p)) {
      p = p.replace(/^file:\/\//i, '');
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    }
    p = p.replace(/[。，；：、,;:!?)\]}>】》）]+$/, '').trim();
    const clean = cleanImagePath(p);
    if (!MARKDOWN_IMAGE_EXT.test(clean)) return '';
    if (/[<>{}|*"]/.test(clean)) return '';
    if (!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(clean) &&
      (!allowRelative || !/[\\/]/.test(clean))) return '';
    return clean;
  }

  function enhanceConclusionImages(root) {
    if (!root) return;
    // 大多数结论不含本地图片路径，先做一次廉价判断，避免每条结论都遍历 DOM。
    // 不能带 $ 或词尾 \b：路径后面直接接下一块文字时也会漏判。
    if (!/\.(?:png|jpe?g|webp|gif|svg|bmp)/i.test(root.textContent || '')) return;
    const imageScope = imageScopeFor(root.textContent || '');
    // 已经用 Markdown 语法渲染过的图片不再重复显示，也不占自动预览的 6 张上限
    const seen = new Set();
    for (const img of root.querySelectorAll('img.md-image')) {
      const src = img.getAttribute('src') || '';
      const q = src.indexOf('?');
      if (q < 0) continue;
      try {
        const p = new URLSearchParams(src.slice(q + 1)).get('path');
        if (p) seen.add(p.replace(/\//g, '\\').toLowerCase());
      } catch { /* ignore */ }
    }

    const AUTO_IMAGE_MAX = 6;
    const DISPLAY_RE = /预览|截图|渲染|效果图/;
    const SENT_END = /[。！？；\n]/;
    const lastHolder = new Map();
    const absInText = /(?:[A-Za-z]:[\\/]|\\\\|\/(?:sdcard|storage\/emulated|workspace|root|tmp|opt)\/)[^\s`'"“”‘’<>|*，。；：、（）【】《》]+/g;
    const isBareImage = s => !/[\\/]/.test(s) && MARKDOWN_IMAGE_EXT.test(s);
    const blockOf = node => {
      const el = node && node.nodeType === 3 ? node.parentElement : node;
      return el && el.closest ? el.closest('.md-p, .md-list, blockquote, table, .md-h') : null;
    };
    const isBlock = parent => parent && (
      parent.tagName === 'BLOCKQUOTE' || parent.tagName === 'TABLE' ||
      parent.classList.contains('md-p') || parent.classList.contains('md-list') ||
      parent.classList.contains('md-h')
    );
    const isHeadingEl = el => el.tagName === 'HR' || /^H[1-6]$/.test(el.tagName) ||
      !!(el.classList && el.classList.contains('md-h'));
    const listItemText = anchor => {
      const el = anchor && anchor.nodeType === 1 ? anchor : (anchor && anchor.parentElement);
      const li = el && el.closest ? el.closest('li, .md-li') : null;
      return li ? (li.textContent || '') : '';
    };
    const itemStartsWith = (text, name) =>
      !!text && text.replace(/^[\s•·\-–—`]+/, '').startsWith(name);
    const joinPath = (dir, name) => {
      const sep = /^[A-Za-z]:/.test(dir) || dir.includes('\\') ? '\\' : '/';
      return /[\\/]$/.test(dir) ? dir + name : dir + sep + name;
    };
    const imageRank = p => {
      const ext = (String(p).match(/\.([A-Za-z0-9]+)$/) || [])[1];
      // 展示意图从强到弱：动图 > 矢量展示图 > 截图/渲染 > 照片/导出 > 转码图 > 原始位图
      const rank = { gif: 0, svg: 1, png: 2, jpg: 3, jpeg: 4, webp: 5, bmp: 6 };
      return rank[String(ext || '').toLowerCase()] ?? 9;
    };

    // 段落文本：<br> 和 md-li 等块级子节点算换行，用来切句子和定位目录
    const blockTextCache = new WeakMap();
    const textMap = block => {
      if (!block) return { text: '', starts: new WeakMap() };
      const hit = blockTextCache.get(block);
      if (hit) return hit;
      let text = '';
      const starts = new WeakMap();
      const blockish = node => {
        if (!node || node.nodeType !== 1 || node === block) return false;
        if (/^(?:P|LI|DIV|TR|TD|TH|H[1-6])$/.test(node.tagName)) return true;
        const cls = node.classList;
        return !!(cls && (cls.contains('md-li') || cls.contains('md-p') || cls.contains('md-h')));
      };
      const walk = node => {
        if (node.nodeType === 3) {
          starts.set(node, text.length);
          text += node.nodeValue || '';
          return;
        }
        if (node.nodeType !== 1) return;
        if (node.tagName === 'BR') { text += '\n'; return; }
        if (node.tagName === 'IMG' || node.tagName === 'WB-MATH') return;
        const brk = blockish(node);
        if (brk) text += '\n';
        starts.set(node, text.length);
        for (const child of node.childNodes) walk(child);
        if (brk) text += '\n';
      };
      for (const child of block.childNodes) walk(child);
      const val = { text, starts };
      blockTextCache.set(block, val);
      return val;
    };
    const sentenceSegments = text => {
      const s = String(text || '');
      const out = [];
      let start = 0;
      for (let i = 0; i < s.length; i++) {
        if (SENT_END.test(s[i])) {
          out.push({ start, text: s.slice(start, i + 1) });
          start = i + 1;
        }
      }
      if (start < s.length) out.push({ start, text: s.slice(start) });
      return out;
    };
    const dirInText = text => {
      let last = '';
      for (const m of String(text || '').matchAll(absInText)) {
        const file = artifactPath(m[0]);
        const dir = file ? artifactSplit(file).dir : artifactDirPath(m[0]);
        if (dir) last = dir;
      }
      return last;
    };
    const dirInTextBackwards = text => {
      const segs = sentenceSegments(text);
      for (let i = segs.length - 1; i >= 0; i--) {
        const dir = dirInText(segs[i].text);
        if (dir) return dir;
      }
      return '';
    };
    const contextDir = (block, at) => {
      if (!block) return '';
      const map = textMap(block);
      const prefix = map.text.slice(0, Math.max(0, Math.min(at || 0, map.text.length)));
      let dir = dirInTextBackwards(prefix);
      if (dir) return dir;
      let node = block;
      while (node && node !== root) {
        let prev = node.previousElementSibling;
        while (prev) {
          dir = dirInTextBackwards(textMap(prev).text);
          if (dir) return dir;
          if (isHeadingEl(prev)) return '';
          prev = prev.previousElementSibling;
        }
        node = node.parentElement;
      }
      return '';
    };

    const cleanBlock = parent => {
      if (!isBlock(parent)) return;
      if (parent.textContent.trim() || parent.querySelector('img')) return;
      parent.remove();
    };
    const trimAround = (node, leading) => {
      if (!node || node.nodeType !== 3) return;
      node.nodeValue = leading
        ? node.nodeValue.replace(/^[、,，;；\s]+/, '')
        : node.nodeValue.replace(/[、,，;；\s]+$/, '');
      if (!node.nodeValue) node.remove();
    };
    const removeCode = el => {
      const parent = el.parentElement;
      trimAround(el.previousSibling, false);
      trimAround(el.nextSibling, true);
      el.remove();
      cleanBlock(parent);
    };
    const removeText = (node, value) => {
      const raw = node.nodeValue || '';
      const idx = raw.indexOf(value);
      if (idx < 0) return;
      const parent = node.parentElement;
      const before = raw.slice(0, idx).replace(/[、,，;；\s]+$/, '');
      const after = raw.slice(idx + value.length).replace(/^[、,，;；\s]+/, '');
      node.nodeValue = before + after;
      if (!node.nodeValue) node.remove();
      cleanBlock(parent);
    };
    const hideSources = sources => {
      for (const s of sources) {
        if (s.hide === false) continue;
        if (s.type === 'code' && s.el.isConnected) removeCode(s.el);
        else if (s.type === 'text' && s.node.isConnected) removeText(s.node, s.text);
      }
    };

    // 只有“预览图/截图：路径”这种短标签行才隐藏路径文字；
    // 保存/备份/输出等位置语义，或者一句话里还有其他说明，保留路径。
    const bareNameRe = /[A-Za-z0-9_\-][A-Za-z0-9_\-./\\]*\.[A-Za-z0-9]{1,10}/g;
    const lineText = anchor => {
      const block = blockOf(anchor);
      if (!block) return '';
      const brs = [...block.querySelectorAll('br')];
      let prev = null;
      let next = null;
      for (const br of brs) {
        const pos = br.compareDocumentPosition(anchor);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) prev = br;
        else if (pos & Node.DOCUMENT_POSITION_PRECEDING) { next = br; break; }
      }
      try {
        const range = document.createRange();
        range.selectNodeContents(block);
        if (prev) range.setStartAfter(prev); else range.setStart(block, 0);
        if (next) range.setEndBefore(next); else range.setEnd(block, block.childNodes.length);
        return range.toString();
      } catch { return block.textContent || ''; }
    };
    const shouldHide = anchor => {
      const line = lineText(anchor);
      if (!line) return false;
      const rest = line.replace(absInText, '').replace(bareNameRe, '').replace(/[`\s、,，;；]+/g, '');
      return /^[^。！？；\n]{0,24}[：:]$/.test(rest) &&
        !/(?:保存|备份|输出|写入|导出|存到|生成|位置|路径|文件|产物|附件|目录)/.test(rest);
    };

    const blockIds = new WeakMap();
    let nextBlockId = 0;
    const blockId = block => {
      if (!block) return 'root';
      let id = blockIds.get(block);
      if (!id) { id = ++nextBlockId; blockIds.set(block, id); }
      return id;
    };
    const sentenceAt = (text, at) => {
      const s = String(text || '');
      const pos = Math.max(0, Math.min(at || 0, s.length));
      let start = pos;
      while (start > 0 && !SENT_END.test(s[start - 1])) start--;
      let end = pos;
      while (end < s.length && !SENT_END.test(s[end])) end++;
      if (end < s.length) end++;
      return { start, text: s.slice(start, end) };
    };
    const candidates = new Map();
    let order = 0;
    const addCandidate = (p, anchor, source, block, at) => {
      if (!p) return;
      const key = p.replace(/\//g, '\\').toLowerCase();
      if (seen.has(key)) return;
      const sentence = sentenceAt(textMap(block).text, at);
      // 展示语义看整个条目/行，不只看当前这一句
      const display = DISPLAY_RE.test(listItemText(anchor) || lineText(anchor) || sentence.text);
      const old = candidates.get(key);
      if (old) {
        old.sources.push(source);
        old.display = old.display || display;
        return;
      }
      candidates.set(key, {
        path: p,
        anchor,
        block,
        sources: [source],
        display,
        ext: imageRank(p),
        order: order++,
        group: blockId(block) + ':' + sentence.start
      });
    };

    // 一次按文档顺序收集：行内代码和正文共用候选池，再统一按规则挑 6 张
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeType === 1) {
        if (node.tagName !== 'CODE' || node.closest('pre, a')) continue;
        const raw = String(node.textContent || '').trim();
        if (!raw) continue;
        const block = blockOf(node) || root;
        const at = textMap(block).starts.get(node) || 0;
        let p = autoImagePath(raw, true);
        if (!p) {
          if (!isBareImage(raw)) continue;
          const dir = contextDir(block, at);
          if (!dir) continue;
          p = autoImagePath(joinPath(dir, raw), true);
          if (!p) continue;
        }
        addCandidate(p, node, { type: 'code', el: node, hide: shouldHide(node) }, block, at);
        continue;
      }
      if (node.nodeType !== 3) continue;
      const host = node.parentElement;
      if (!host || host.closest('code, pre, a, wb-math')) continue;
      const text = node.nodeValue || '';
      if (!text || !/\.(?:png|jpe?g|webp|gif|svg|bmp)/i.test(text)) continue;
      const block = blockOf(node) || root;
      const map = textMap(block);
      const base = map.starts.get(node) || 0;
      const abs = [];
      for (const m of text.matchAll(absInText)) {
        abs.push({ start: m.index, end: m.index + m[0].length });
        const p = autoImagePath(m[0], true);
        if (p) addCandidate(p, host, { type: 'text', node, text: m[0], hide: shouldHide(node) }, block, base + m.index);
      }
      for (const m of text.matchAll(bareNameRe)) {
        const name = m[0];
        const start = m.index;
        const end = start + name.length;
        if (!MARKDOWN_IMAGE_EXT.test(name)) continue;
        if (abs.some(a => start < a.end && end > a.start)) continue;
        if (!isBareImage(name)) continue;
        if (!itemStartsWith(listItemText(host), name)) continue;
        const at = base + start;
        const dir = contextDir(block, at);
        if (!dir) continue;
        const p = autoImagePath(joinPath(dir, name), true);
        if (p) addCandidate(p, host, { type: 'text', node, text: name, hide: shouldHide(node) }, block, at);
      }
    }

    const show = c => {
      const p = c.path;
      const key = p.replace(/\//g, '\\').toLowerCase();
      if (seen.has(key)) return;
      const holder = el('div', 'md-p md-image-auto-p');
      const img = el('img', 'md-image md-image-auto');
      img.alt = artifactSplit(p).name || '图片';
      img.title = p;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('load', () => hideSources(c.sources), { once: true });
      img.onerror = () => {
        const grid = img.parentElement;
        img.remove();
        holder.remove();
        if (grid && grid.classList.contains('md-image-grid') && !grid.querySelector('img')) grid.remove();
      };
      holder.appendChild(img);
      img.src = localImageUrl(p, imageScope);

      const block = c.block;
      if (!block || block === root) {
        root.appendChild(holder);
      } else {
        // 同一段里有多张图时按原顺序排在段落后面
        const prev = lastHolder.get(block) || block;
        prev.parentNode.insertBefore(holder, prev.nextSibling);
        lastHolder.set(block, holder);
      }
    };

    const groups = new Map();
    const cmpKey = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
    for (const c of candidates.values()) {
      let g = groups.get(c.group);
      if (!g) { g = { items: [], best: null }; groups.set(c.group, g); }
      g.items.push(c);
      const key = [c.display ? 0 : 1, c.ext, c.order];
      if (!g.best || cmpKey(key, g.best) < 0) g.best = key;
    }
    const ordered = [...groups.values()].sort((a, b) => cmpKey(a.best, b.best));
    const selected = [];
    let used = 0;
    for (const g of ordered) {
      if (used >= AUTO_IMAGE_MAX) break;
      // 同一句话的图要么都显示，要么都不显示，不能卡在 6 张中间拆开一句
      if (g.items.length > AUTO_IMAGE_MAX - used) continue;
      g.items.sort((a, b) => a.order - b.order);
      for (const c of g.items) { selected.push(c); used += 1; }
    }
    selected.sort((a, b) => a.order - b.order);
    for (const c of selected) show(c);
  }

  let mdAllowImages = true;

  /** 本地图片缓存键：同一段文字里的图片稳定，不同消息换 URL，避免复用上一条消息的旧缓存 */
  function imageScopeFor(text) {
    let h = 2166136261;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  // 共享脚本加载失败时仍显示原始公式、行内代码及基本链接。
  function fallbackMarkdownTargets(value, cb, images = true) {
    return value.replace(/(!?)\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g,
      (whole, bang, label, dest, at) => !!bang === images && value[at - 1] !== '\\'
        ? cb(label, dest, whole, at) : whole);
  }

  const replaceCodeSpans = markup?.replaceCodeSpans ||
    ((value, render) => value.replace(/`([^`\n]+)`/g, (_, code) => render(code)));

  function slugifyHeading(text) {
    if (markup?.slugifyHeading) return markup.slugifyHeading(text);
    const plain = String(text || '').replace(/<[^>]*>/g, ' ').replace(/[`*_~]/g, '').trim().toLowerCase();
    return plain.replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '') || 'section';
  }

  /** 只在普通文本里处理强调，避免改写公式、代码和图片或链接的属性。输入是未转义的原始文本。 */
  function formatInline(raw, math) {
    const stash = [];
    const put = html => '\u0001' + (stash.push(html) - 1) + '\u0001';
    const restore = value => value.replace(/\u0001(\d+)\u0001/g, (_, i) => stash[i] || '');
    // 不让相邻数字间的乘号参与强调配对（如 1920*1080*3）。
    const emphasis = value => value.replace(/(\d)\*(?=\d)/g, '$1&#42;').replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w])__([^_\n]+)__(?!\w)/g, '$1<strong>$2</strong>')
      .replace(/~~([^~\n]+)~~/g, '<s>$1</s>')
      .replace(/(^|[^*])\*(?!\s)([^*\n]*[^\s*])\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_(?!\s)([^_\n]*[^\s_])_(?!\w)/g, '$1<em>$2</em>');
    let out = String(raw == null ? '' : raw).replace(/\u0001/g, '�');
    out = replaceCodeSpans(out, code => put(`<code>${escapeHtml(code)}</code>`));
    if (math) out = math.replace(out, put);
    if (markup?.replaceBackslashEscapes) out = markup.replaceBackslashEscapes(out, put);
    if (markup?.extractSafeHtml) {
      out = markup.extractSafeHtml(out, {
        put,
        image: attrs => mdAllowImages ? markdownImageHtml(escapeHtml(attrs.alt || ''), attrs.src) : null,
        iframe: attrs => {
          const target = markup.previewTarget?.(attrs.src);
          if (!target) return null;
          let height = parseInt(attrs.height, 10);
          if (!Number.isFinite(height) || height < 120) height = 0;
          if (height > 1200) height = 1200;
          return `<span class="md-iframe" data-iframe-src="${escapeHtml(target.path)}" data-iframe-suffix="${escapeHtml(target.suffix)}" data-iframe-height="${height || ''}" data-iframe-title="${escapeHtml(attrs.title || '')}"></span>`;
        }
      });
    }
    if (markup?.stripHtmlComments) out = markup.stripHtmlComments(out);
    if (markup?.decodeTextEntities) out = markup.decodeTextEntities(out);
    out = escapeHtml(out);
    out = replaceMarkdownTargets(out, (alt, p, whole) => {
      if (p.includes('\u0001')) return whole;
      const label = restore(alt).replace(/<[^>]*>/g, '');
      if (!mdAllowImages) return put(label ? `[图片：${label}]` : '[图片]');
      const html = markdownImageHtml(label, p);
      return put(html || (label ? `[图片：${label}]` : '[图片]'));
    });
    out = replaceMarkdownTargets(out, (label, dest, whole) => {
      if (dest.includes('\u0001')) return whole;
      const target = inlineDestination(dest);
      const external = markup?.externalUrl
        ? markup.externalUrl(target)
        : (/^https?:\/\/[^\s<>"'\u0001]+$/i.test(target) || /^mailto:[^\s<>"']+@[^\s<>"']+$/i.test(target) ? target : '');
      if (external) {
        return put(`<a href="${escapeHtml(external)}" target="_blank" rel="noopener noreferrer">${restore(emphasis(label))}</a>`);
      }
      if (/^#./.test(target)) {
        const slug = slugifyHeading(target.slice(1));
        if (slug) return put(`<button type="button" class="md-anchor-link" data-md-anchor="${escapeHtml(slug)}">${restore(emphasis(label))}</button>`);
      }
      return whole;
    }, false);
    if (markup?.linkifyEscaped) out = markup.linkifyEscaped(out, put);
    if (out.includes('_')) {
      out = out.replace(/(?:https?:\/\/|[A-Za-z]:[\\/]|\\\\|\/(?:sdcard|storage|workspace|root|tmp|opt)\/)[^\s`'"“”‘’<>|*，。；：、（）【】《》\u0001]+/gi, put);
    }
    return restore(emphasis(out));
  }

  function splitTableRow(line) {
    if (markup?.splitRow) return markup.splitRow(line);
    let s = String(line || '').trim();
    if (!s.includes('|')) return null;
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map(x => x.trim());
  }

  const TABLE_CHEV_LEFT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6l-6 6 6 6"/></svg>';
  const TABLE_CHEV_RIGHT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 6l6 6-6 6"/></svg>';
  const TABLE_SWAP_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16M4 12l3.2-3.2M4 12l3.2 3.2M20 12l-3.2-3.2M20 12l-3.2 3.2"/></svg>';

  function tableHeadClass(raw) {
    const plain = String(raw || '').replace(/<[^>]*>/g, '').replace(/[\[\]{}()\\$*_~`]/g, '').replace(/\s+/g, ' ').trim();
    // 短标题（如「E 的位置」「有效安排数」）保持单行，不拆词；只有很长的标题才允许换行，避免把整张表撑宽。
    return Array.from(plain).length > 10 ? ' class="th-wrap"' : ' class="th-nowrap"';
  }

  function tableHtml(head, rows, styles, inline) {
    const th = head.map((c, i) => `<th${tableHeadClass(c)}${styles[i] || ''}>${inline(c)}</th>`).join('');
    const tb = rows.map(r => '<tr>' + head.map((_, i) =>
      `<td${styles[i] || ''}>${inline(r[i] || '')}</td>`).join('') + '</tr>').join('');
    return `<div class="table-wrap">` +
      '<button type="button" class="table-expand" aria-label="横屏全屏查看表格" aria-haspopup="dialog" aria-controls="tableViewer" hidden>' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M4 15v5h5M20 15v5h-5"/></svg></button>' +
      `<div class="table-box">` +
        `<div class="table-scroll" tabindex="0" role="region" aria-label="表格">` +
          `<table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table>` +
        `</div>` +
        `<button type="button" class="table-nav prev" aria-label="向左滚动表格">${TABLE_CHEV_LEFT}</button>` +
        `<button type="button" class="table-nav next" aria-label="向右滚动表格">${TABLE_CHEV_RIGHT}</button>` +
      `</div>` +
      `<div class="table-ind" aria-hidden="true"><span></span></div>` +
      `<div class="table-tip" aria-hidden="true">${TABLE_SWAP_ICON}</div>` +
    `</div>`;
  }

  function codeBlockHtml(lang, code) {
    const safeLang = String(lang || '').toLowerCase();
    let body;
    if (safeLang === 'diff') {
      body = String(code || '').split('\n').map(line => {
        const cls = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del'
          : line.startsWith('@@') ? 'hunk' : '';
        return cls ? `<span class="diff-${cls}">${escapeHtml(line)}</span>` : escapeHtml(line);
      }).join('\n');
    } else {
      body = escapeHtml(code);
    }
    const label = safeLang || '代码';
    const langClass = /^[A-Za-z0-9_+#.-]+$/.test(safeLang) ? ` class="language-${safeLang}"` : '';
    return `<div class="code-wrap"><div class="code-head">` +
      `<span class="code-lang">${escapeHtml(label)}</span>` +
      `<span class="code-tools">` +
      `<button type="button" class="code-wrap-btn" title="自动换行">换行</button>` +
      `<button type="button" class="code-copy">复制</button>` +
      `</span></div>` +
      `<pre class="code${safeLang === 'diff' ? ' diff' : ''}" data-lang="${escapeHtml(safeLang)}"><code${langClass}>${body}</code></pre></div>`;
  }

  function openingFence(line) {
    const m = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (!m) return null;
    const info = line.slice(m[0].length);
    if (m[1][0] === '`' && info.includes('`')) return null;
    return { marker: m[1], lang: info.trim().split(/\s+/, 1)[0] };
  }

  function closesFence(line, marker) {
    const m = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
    return !!m && m[1].startsWith(marker);
  }

  /** 流式时只修饰最后一行普通文本，代码围栏内的半截链接和星号也必须原样保留。 */
  function finishStreamingLine(lines) {
    const last = lines.length - 1;
    const line = lines[last];
    const emptyMarker = last > 0 && /^(?:#{1,6}|>|\s*(?:[-*+]|\d{1,9}\.))\s*$/.test(line);
    if (!emptyMarker && !/`|\*\*|~~|\]\(/.test(line)) return;
    let fence;
    for (let n = 0; n < last; n++) {
      if (!fence) fence = openingFence(lines[n]);
      else if (closesFence(lines[n], fence.marker)) fence = null;
    }
    if (fence || openingFence(line)) return;
    if (emptyMarker) { lines[last] = ''; return; }
    const inline = line.split(/(`[^`\n]*`)/);
    let tail = inline.pop().replace(/!?\[[^\]\n]*\]\([^)\n]*$/, '');
    for (const marker of ['**', '~~', '`']) {
      if ((tail.split(marker).length - 1) % 2) tail += marker;
    }
    lines[last] = inline.join('') + tail;
  }

  const listItemRe = /^(\s*)([-*+]|\d{1,9}\.)\s+([\s\S]*)$/;
  const HR_RE = /^\s*([-*_])\s*\1\s*\1[\s-*_]*$/;

  function listRowHtml({ level, number, group, task, body }) {
    let marker = '<span class="md-bullet">•</span>';
    if (task) {
      marker = task[1].toLowerCase() === 'x'
        ? '<span class="md-check done">✓</span>'
        : '<span class="md-check"></span>';
    } else if (number !== null) {
      // 保留旧版圆点的文本偏移，兼容已发送引用；序号与正文分开，不混入选区。
      marker = `<span class="md-bullet" data-number="${number}." style="--digits:${String(group.last).length}ch"><span hidden>•</span></span>`;
    }
    return `<div class="md-li lv${level}">${marker}<span>${body}</span></div>`;
  }

  function markdownBlocks(text, streaming, opts = {}) {
    const src = String(text || '').replace(/\r\n?/g, '\n');
    const math = opts.math || markup?.prepare(src);
    mdAllowImages = opts.images !== false && !streaming;
    mdImageScope = mdAllowImages ? imageScopeFor(text) : '';
    // 递归解析 details 时沿用外层公式占位映射，但正文必须来自当前传入的已遮罩文本
    const lines = (opts.math ? src : (math?.text ?? src)).split('\n');
    if (streaming) finishStreamingLine(lines);
    // 每次识别的占位序号可能相同，缓存和块比较都要使用原始公式。
    const keyFor = value => math ? math.key(value) : value;
    const cache = streaming && opts.cache;
    const previous = cache?.inline;
    const next = cache ? (cache.inline = new Map()) : null;
    // 同一文本块只保留上一帧完整的表格 HTML。标记与公式内容共同参与比较。
    const prevTables = cache?.tables;
    if (cache) cache.tables = null;
    const inline = line => {
      const source = cache ? keyFor(line) : line;
      // 同一公式独占一行或置于列表里时，排版模式可能不同。
      const key = source === line ? line : line + '\0' + source;
      const html = previous?.get(key) ?? formatInline(line, math);
      next?.set(key, html);
      return html;
    };
    const blocks = [];
    const push = (html, key) => blocks.push({ html, key: keyFor(key) });
    const headingCounts = opts.headingCounts || new Map();
    const startsBlock = line => openingFence(line) || /^#{1,6}\s+/.test(line) || /^\s*>/.test(line) ||
      HR_RE.test(line) || listItemRe.test(line) || /^\s*<details\b/i.test(line);
    const tableHeadIn = (arr, n) => {
      if (n + 1 >= arr.length || !arr[n].includes('|')) return null;
      const sep = splitTableRow(arr[n + 1]);
      if (!sep?.length || !sep.every(c => /^:?-+:?$/.test(c))) return null;
      const head = splitTableRow(arr[n]);
      return head && { head, sep };
    };
    const tableHead = n => tableHeadIn(lines, n);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }

      const fence = openingFence(line);
      if (fence) {
        const { lang, marker } = fence;
        const body = [];
        i++;
        while (i < lines.length && !closesFence(lines[i], marker)) { body.push(lines[i]); i++; }
        if (i < lines.length) i++;
        const code = body.join('\n');
        push(codeBlockHtml(lang, code), 'code\0' + lang + '\0' + code);
        continue;
      }

      // 4 空格缩进代码块：独立段落才生效；列表、引用、表格仍按原规则处理
      if (/^(?: {4}|\t)/.test(line) && !listItemRe.test(line) && !/^\s*>\s?/.test(line) && !tableHead(i)) {
        const body = [];
        while (i < lines.length) {
          const cur = lines[i];
          if (/^(?: {4}|\t)/.test(cur)) {
            body.push(cur.replace(/^(?: {4}|\t)/, ''));
            i++;
          } else if (!cur.trim()) {
            let j = i;
            while (j < lines.length && !lines[j].trim()) j++;
            if (j < lines.length && /^(?: {4}|\t)/.test(lines[j])) {
              while (i < j) { body.push(''); i++; }
            } else break;
          } else break;
        }
        while (body.length && !body[body.length - 1].trim()) body.pop();
        const code = body.join('\n');
        push(codeBlockHtml('', code), 'code\0i\0' + code);
        continue;
      }

      const detailsOpen = /^\s*<details\b[^>]*>/i.exec(line);
      if (detailsOpen) {
        const openTag = detailsOpen[0];
        const open = /\bopen\b/i.test(openTag);
        const bodyLines = [];
        let depth = 1;
        let j = i;
        let closed = false;
        let closingEnd = 0;
        let trailing = '';
        const tagRe = /<(\/?)details\b[^>]*>/gi;
        while (j < lines.length) {
          const cursor = j === i ? detailsOpen[0].length : 0;
          const cur = lines[j];
          let cut = -1;
          let closeTag = '';
          tagRe.lastIndex = cursor;
          let tm;
          while ((tm = tagRe.exec(cur))) {
            if (tm[1]) depth--;
            else depth++;
            if (depth === 0) { cut = tm.index; closeTag = tm[0]; break; }
          }
          if (cut >= 0) {
            const before = cur.slice(cursor, cut);
            if (before || bodyLines.length) bodyLines.push(before);
            closingEnd = cut + closeTag.length;
            trailing = cur.slice(closingEnd);
            closed = true;
            break;
          }
          bodyLines.push(cur.slice(cursor));
          j++;
        }
        let bodyText = bodyLines.join('\n');
        let summaryRaw = '';
        const sum = bodyText.match(/^\s*<summary\b[^>]*>([\s\S]*?)<\/summary\s*>/i);
        if (sum) {
          summaryRaw = sum[1].trim();
          bodyText = bodyText.slice(sum[0].length).replace(/^\s*\n/, '');
        }
        const savedAllow = mdAllowImages, savedScope = mdImageScope;
        let inner = '';
        try {
          inner = markdownBlocks(bodyText, false, { math, headingCounts }).map(b => b.html).join('');
        } finally {
          mdAllowImages = savedAllow;
          mdImageScope = savedScope;
        }
        const keyLines = lines.slice(i, closed ? j + 1 : j);
        if (closed) keyLines[keyLines.length - 1] = keyLines[keyLines.length - 1].slice(0, closingEnd);
        push(`<details class="md-details"${open ? ' open' : ''}><summary class="md-summary">${inline(summaryRaw || '详情')}</summary><div class="md-details-body">${inner}</div></details>`,
          'details\0' + keyLines.join('\n'));
        if (closed && trailing.trim()) {
          lines[j] = trailing;
          i = j;
        } else {
          i = closed ? j + 1 : j;
        }
        continue;
      }

      const h = line.match(/^(#{1,6})\s+([\s\S]*)$/);
      if (h) {
        const base = slugifyHeading(h[2]);
        const count = (headingCounts.get(base) || 0) + 1;
        headingCounts.set(base, count);
        const slug = count > 1 ? base + '-' + count : base;
        push(`<div class="md-h md-h${h[1].length}" id="md-h-${escapeHtml(slug)}">${inline(h[2])}</div>`,
          'h' + h[1].length + '\0' + h[2]);
        i++;
        continue;
      }

      if (HR_RE.test(line)) { push('<hr>', 'hr'); i++; continue; }

      if (/^\s*>\s?/.test(line)) {
        const q = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          q.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        const qText = q.join('\n');
        const structured = q.some((l, idx) =>
          openingFence(l) || /^#{1,6}\s+/.test(l) || /^(?: {4}|\t)/.test(l) || listItemRe.test(l) ||
          /^\s*<details\b/i.test(l) || HR_RE.test(l) || /^\s*>\s?/.test(l) || !!tableHeadIn(q, idx));
        if (structured) {
          const savedAllow = mdAllowImages, savedScope = mdImageScope;
          let inner = '';
          try {
            inner = markdownBlocks(qText, streaming, { math, headingCounts }).map(b => b.html).join('');
          } finally {
            mdAllowImages = savedAllow;
            mdImageScope = savedScope;
          }
          push(`<blockquote>${inner}</blockquote>`, 'q\0' + qText);
        } else {
          push(`<blockquote>${q.map(inline).join('<br>')}</blockquote>`, 'q\0' + qText);
        }
        continue;
      }

      const table = tableHead(i);
      if (table) {
        const { head, sep } = table;
        const start = i;
        i += 2;
        while (i < lines.length && lines[i].includes('|') && !startsBlock(lines[i])) {
          // 只有转义或代码中的竖线不属于表格。
          if (!lines[i].trimStart().startsWith('|') && !splitTableRow(lines[i])) break;
          i++;
        }
        const raw = 'table\0' + lines.slice(start, i).join('\n');
        const expanded = keyFor(raw);
        const key = raw === expanded ? raw : raw + '\0' + expanded;
        let html = prevTables?.get(key);
        if (html == null) {
          const rows = lines.slice(start + 2, i).map(splitTableRow);
          html = tableHtml(head, rows, markup?.tableStyles?.(sep) || [], inline);
        }
        if (cache) (cache.tables = cache.tables || new Map()).set(key, html);
        blocks.push({ html, key });
        continue;
      }

      if (listItemRe.test(line)) {
        const parts = [[]], groups = [];
        while (i < lines.length) {
          // 跨空行继续同组编号，保留原本独立的列表块、间距和流式缓存。
          const gap = !lines[i].trim();
          if (gap) while (i < lines.length && !lines[i].trim()) i++;
          const m = lines[i]?.match(listItemRe);
          if (!m || (gap && tableHead(i))) break;
          if (gap) parts.push([]);
          const indent = m[1].replace(/\t/g, '  ').length;
          const level = Math.min(2, Math.floor(indent / 2));
          const ordered = m[2].endsWith('.');
          // 同一层从首项开始递增；返回上层继续计数，切换列表类型则重新起算。
          while (groups.length && groups[groups.length - 1].indent > indent) groups.pop();
          let group = groups[groups.length - 1];
          if (group?.indent !== indent || group.ordered !== ordered) {
            if (group?.indent === indent) groups.pop();
            group = { indent, ordered, last: ordered ? parseInt(m[2], 10) - 1 : 0 };
            groups.push(group);
          }
          const number = ordered ? ++group.last : null;
          const task = m[3].match(/^\[([ xX])\]\s+([\s\S]*)$/);
          parts[parts.length - 1].push({ level, number, group, task, body: inline(task ? task[2] : m[3]) });
          i++;
        }
        for (const part of parts) {
          const html = part.map(listRowHtml).join('');
          push(`<div class="md-list">${html}</div>`, 'list\0' + html);
        }
        continue;
      }

      const para = [];
      while (i < lines.length) {
        const l = lines[i];
        if (!l.trim()) break;
        if (startsBlock(l)) break;
        if (tableHead(i)) break;
        para.push(l);
        i++;
      }
      if (!para.length) { para.push(line); i++; }
      const paraHtml = para.map(inline).join('<br>');
      if (paraHtml) push(`<div class="md-p">${paraHtml}</div>`,
        'p\0' + para.join('\n'));
    }
    return blocks;
  }

  // ---------------------------------------------------------------- 表格横向滚动提示
  // 组合：左右渐隐(mask) + 圆形箭头 + 首次轻弹 + 滑动提示语 + 底部细指示条。
  // 只有确实横向溢出的表格才显示；其余表格保持原样。
  const TABLE_MOTION_REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const tableStates = new Set();
  let tableResizeObserver = null;
  let tableVisibleObserver = null;
  let activeTableHint = null;
  let tableHintPlayed = false;    // 每次打开页面只在第一张可见的溢出表格上轻弹一次
  let tableScrollLearned = false; // 用户滑过任意表格后，不再显示提示语

  function tableHasOverflow(scroller) {
    return scroller.scrollWidth - scroller.clientWidth > 1;
  }

  function markTableLearned(st) {
    if (tableScrollLearned) { st.hideTip(); return; }
    tableScrollLearned = true;
    tableStates.forEach(other => other.hideTip());
  }

  // 用实际可读文字判断列宽。尽量保留单词、日期、版本号和标识符，不改复制出来的正文。
  function prepareTableCells(table) {
    if (!table || table.dataset.wrapping) return;
    table.dataset.wrapping = '1';
    for (const cell of table.querySelectorAll('td, th')) {
      const text = cell.textContent.trim();
      // 短数据列按需占宽，说明列留出数个完整词的宽度，防止多列压成竖排。
      if (cell.tagName === 'TD') {
        const units = text.length + (text.match(/[^\x00-\x7f]/g) || []).length;
        if (units <= 20 && /^(?:✅|☑|✓|✔|❌|✗|✘|⚠|🟢|🟡|🔴|🟠)/u.test(text)) cell.classList.add('td-status');
        else if (units >= 30) cell.classList.add('td-detail');
        else if (units >= 15) cell.classList.add('td-phrase');
        else if (units >= 9 && units > text.length) cell.classList.add('td-short');
        else if (units <= 8 && text.length > 1) cell.classList.add('td-brief');
      }
      if (!/[a-z0-9]/i.test(text)) continue;
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.parentElement.closest('wb-math, .katex, math')) nodes.push(node);
      }
      for (const node of nodes) {
        const word = /[A-Za-z0-9][A-Za-z0-9_@#.:+%/=?&~\-]*/g;
        const str = node.data;
        let last = 0, part;
        for (const match of str.matchAll(word)) {
          const value = match[0];
          // 普通单词由浏览器自然断行；短复合词禁止在 - / . 等位置断开。
          if (value.length < 30 && !/[-./:_]/.test(value)) continue;
          if (!part) part = document.createDocumentFragment();
          if (match.index > last) part.append(str.slice(last, match.index));
          part.append(el('span', value.length >= 30 ? 'table-long-token' : 'table-token', value));
          last = match.index + value.length;
        }
        if (part) { part.append(str.slice(last)); node.replaceWith(part); }
      }
    }
  }

  // 预览用独立的表格节点，原会话可以继续接收流式消息和重绘。
  let activeTableView = null;
  function setViewerTable(view, wrap) {
    const table = wrap.querySelector('table');
    if (!table) return;
    const pan = $('#tablePan');
    const copy = table.cloneNode(true);
    for (const el of copy.querySelectorAll('[id]')) el.removeAttribute('id');
    const left = pan.scrollLeft, top = pan.scrollTop;
    pan.replaceChildren(copy);
    pan.scrollLeft = left;
    pan.scrollTop = top;
    $('#tableDimensions').textContent = (copy.tBodies[0]?.rows.length || 0) + ' 行 · ' +
      (copy.tHead?.rows[0]?.cells.length || 0) + ' 列';
    view.wrap = wrap;
  }

  // 结束或重连会重建整条回答。压缩历史可能去掉工具块，导致同一条消息的块序号变化。
  function reconnectTableViewer() {
    const view = activeTableView;
    if (!view?.root || view.conv !== S.convId || view.wrap.isConnected) return;
    const { quoteLive: key, quoteRow: row } = view.root.dataset;
    if (!key) return;
    const id = row || key.match(/^(.+):\d+$/)?.[1];
    const selector = '.txt[data-quote-live="' + CSS.escape(key) + '"]' +
      (id ? ',.txt[data-quote-row="' + CSS.escape(id) + '"]' : '');
    const prefix = view.wrap.querySelector('table').textContent;
    let match;
    for (const root of $('#messages').querySelectorAll(selector)) {
      const wrap = root.querySelectorAll('.table-wrap')[view.index];
      if (!wrap || !wrap.querySelector('table').textContent.startsWith(prefix)) continue;
      if (match) return;
      match = wrap;
    }
    if (match) {
      view.root = match.closest('.txt');
      setViewerTable(view, match);
    }
  }

  function openTableViewer(st) {
    const viewer = $('#tableViewer');
    if (!viewer || activeTableView || !st.wrap.isConnected) return;
    const box = $('#messages');
    const root = st.wrap.closest('.txt');
    const left = st.hinting ? 0 : st.scroller.scrollLeft;
    st.cancelHint();
    st.scroller.scrollLeft = left;
    const view = activeTableView = {
      conv: S.convId, root, index: root ? [...root.querySelectorAll('.table-wrap')].indexOf(st.wrap) : -1,
      offset: st.wrap.getBoundingClientRect().top - box.getBoundingClientRect().top,
      width: window.innerWidth, left, readingHistory, native: false, locked: false
    };
    $('#app').inert = true;
    document.documentElement.classList.add('wb-table-fullscreen');
    viewer.hidden = false;
    setViewerTable(view, st.wrap);
    $('#tableClose').focus({ preventScroll: true });
    try {
      if (window.AndroidDownloads?.setTableFullscreen) {
        window.AndroidDownloads.setTableFullscreen(true);
        view.native = true;
        return;
      }
    } catch { /* 受限 WebView 使用网页预览 */ }
    // 浏览器可能不支持锁定方向。此时仅旋转预览，不旋转聊天页。
    if (viewer.requestFullscreen && !document.fullscreenElement) {
      let request;
      try { request = viewer.requestFullscreen({ navigationUI: 'hide' }); }
      catch { return; }
      Promise.resolve(request).then(async () => {
        if (activeTableView !== view || document.fullscreenElement !== viewer) return;
        if (screen.orientation?.lock) {
          await screen.orientation.lock('landscape');
          if (activeTableView === view) view.locked = true;
          else if (!activeTableView) screen.orientation.unlock();
        }
      }).catch(() => {});
    }
  }

  function closeTableViewer() {
    const view = activeTableView;
    if (!view) return;
    activeTableView = null;
    const viewer = $('#tableViewer');
    document.documentElement.classList.remove('wb-table-fullscreen');
    if (view.native) {
      try { window.AndroidDownloads.setTableFullscreen(false); } catch { /* 已退出 WebView */ }
    }
    if (view.locked) { try { screen.orientation.unlock(); } catch { /* 系统已解锁 */ } }
    if (document.fullscreenElement === viewer) document.exitFullscreen().catch(() => {});
    viewer.hidden = true;
    $('#tablePan').replaceChildren();
    $('#app').inert = false;
    const box = $('#messages');
    // 恢复时窗口宽度和 ResizeObserver 可能不同步。先还原表格工具行高度，
    // 再定位锚点，避免浏览器为重新出现的全屏按钮额外滚动一行。
    let frame = 0;
    const stop = () => {
      window.removeEventListener('resize', schedule);
      box.removeEventListener('pointerdown', stop);
      box.removeEventListener('wheel', stop);
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
    const restore = () => {
      if (activeTableView || view.conv !== S.convId || !view.wrap.isConnected) return stop();
      if (Math.abs(window.innerWidth - view.width) > 20) return;
      view.wrap._tableState?.update(true);
      view.wrap.querySelector('.table-scroll').scrollLeft = view.left;
      view.wrap.querySelector('.table-expand')?.focus({ preventScroll: true });
      box.scrollTop += view.wrap.getBoundingClientRect().top - box.getBoundingClientRect().top - view.offset;
      readingHistory = view.readingHistory;
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        restore();
        frame = requestAnimationFrame(restore);
      });
    };
    const timer = setTimeout(stop, 1200);
    window.addEventListener('resize', schedule);
    box.addEventListener('pointerdown', stop);
    box.addEventListener('wheel', stop, { passive: true });
    schedule();
  }

  function setupTableViewer() {
    const viewer = $('#tableViewer');
    if (!viewer) return;
    $('#tableClose').onclick = closeTableViewer;
    window.addEventListener('wb-close-table', closeTableViewer);
    window.addEventListener('pagehide', closeTableViewer);
    document.addEventListener('fullscreenchange', () => {
      if (activeTableView && !activeTableView.native && !document.fullscreenElement) closeTableViewer();
      else if (!activeTableView && document.fullscreenElement === viewer) document.exitFullscreen().catch(() => {});
    });
  }

  function createTableState(wrap, scroller) {
    const tip = wrap.querySelector('.table-tip');
    const ind = wrap.querySelector('.table-ind');
    const thumb = ind ? ind.firstElementChild : null;
    const btnPrev = wrap.querySelector('.table-nav.prev');
    const btnNext = wrap.querySelector('.table-nav.next');
    const table = scroller.querySelector('table');
    const expand = wrap.querySelector('.table-expand');
    const previous = wrap.previousElementSibling;
    const title = previous?.matches('.md-h') || (previous?.matches('.md-p') &&
      previous.childElementCount === 1 && previous.firstElementChild.tagName === 'STRONG')
      ? previous : null;
    prepareTableCells(table);
    const st = {
      wrap, scroller,
      alive: true,
      hinting: false,
      hintPending: false,
      hintToken: 0,
      hintTimer: 0,
      hintRaf: 0,
      indTimer: 0
    };

    st.updateIndicator = () => {
      if (!thumb) return;
      const max = scroller.scrollWidth - scroller.clientWidth;
      const ratio = scroller.scrollWidth ? scroller.clientWidth / scroller.scrollWidth : 1;
      const w = Math.max(0.18, Math.min(1, ratio)) * 100;
      const left = max > 1 ? (scroller.scrollLeft / max) * (100 - w) : 0;
      thumb.style.width = w.toFixed(2) + '%';
      thumb.style.left = left.toFixed(2) + '%';
    };

    st.showIndicator = () => {
      if (!ind || !wrap.classList.contains('is-scrollable')) return;
      ind.classList.add('is-visible');
      clearTimeout(st.indTimer);
      st.indTimer = setTimeout(() => ind.classList.remove('is-visible'), 900);
    };

    // 长表头换行策略：优先空格断行（两行内）；否则尝试自然折行把屏幕占满；再不行才固定最小列宽并允许整表轻微横滑。
    let headerLayoutWidth = -1;
    st.fitHeaders = () => {
      const width = scroller.clientWidth;
      if (!width || width === headerLayoutWidth) return;
      headerLayoutWidth = width;
      const heads = wrap.querySelectorAll('th.th-wrap');
      if (!heads.length) {
        wrap.classList.remove('table-natural-heads', 'table-wide-heads');
        return;
      }
      const maxLines = () => {
        let peak = 1;
        for (const th of heads) {
          const cs = getComputedStyle(th);
          const lineHeight = parseFloat(cs.lineHeight);
          if (!lineHeight) continue;
          const contentHeight = th.getBoundingClientRect().height -
            parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) -
            parseFloat(cs.borderTopWidth) - parseFloat(cs.borderBottomWidth);
          peak = Math.max(peak, Math.round(contentHeight / lineHeight));
        }
        return peak;
      };
      const prevLeft = scroller.scrollLeft;
      wrap.classList.remove('table-natural-heads', 'table-wide-heads');
      if (maxLines() <= 2 && !tableHasOverflow(scroller)) {
        if (prevLeft) scroller.scrollLeft = prevLeft;
        return;
      }
      wrap.classList.add('table-natural-heads');
      if (maxLines() <= 2) { if (prevLeft) scroller.scrollLeft = prevLeft; return; }
      wrap.classList.remove('table-natural-heads');
      wrap.classList.add('table-wide-heads');
      if (prevLeft) scroller.scrollLeft = prevLeft;
    };

    // 标题始终用整行排版。仅在实际字形右边还有按钮宽度及 10px 间隔时同排。
    // 使用标题原有的行框，按钮仍属于表格，所以改变位置不会反过来改变标题换行。
    function placeExpand() {
      if (!title || !expand || expand.hidden || !wrap.isConnected) return;
      const edge = wrap.getBoundingClientRect();
      const target = expand.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(title);
      const lines = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
      const rightLimit = edge.right - target.width - 10;
      const last = lines[lines.length - 1];
      const fits = !!last && target.width > 0 && lines.every(r =>
        r.bottom <= last.top || r.top >= last.bottom || r.right <= rightLimit);
      expand.classList.toggle('on-title-line', fits);
    }

    st.update = (remeasure = false) => {
      if (!st.alive) return;
      st.fitHeaders();
      const max = scroller.scrollWidth - scroller.clientWidth;
      const scrollable = max > 1;
      const sl = scroller.scrollLeft;
      let state = '';
      if (scrollable) {
        const atL = sl <= 1;
        const atR = sl >= max - 1.5;
        state = atL && atR ? '' : atL ? 'right' : atR ? 'left' : 'both';
      }
      wrap.classList.toggle('is-scrollable', scrollable);
      // 几个像素的边界溢出只保留滑动；有明显隐藏内容才给全屏入口。
      if (expand) {
        const show = max >= Math.min(32, Math.max(16, scroller.clientWidth * .08));
        const changed = expand.hidden === show;
        if (changed) expand.hidden = !show;
        if (show && (changed || remeasure)) placeExpand();
      }
      if ((wrap.dataset.scroll || '') !== state) {
        if (state) wrap.dataset.scroll = state;
        else wrap.removeAttribute('data-scroll');
      }
      const label = scrollable ? '表格，可左右滑动查看完整内容' : '表格';
      if (scroller.getAttribute('aria-label') !== label) scroller.setAttribute('aria-label', label);
      if (scrollable) st.updateIndicator();
      else if (ind) ind.classList.remove('is-visible');
    };

    st.hideTip = () => { if (tip) tip.classList.add('is-hidden'); };

    st.cancelHint = () => {
      st.hintToken++;
      st.hinting = false;
      st.hintPending = false;
      clearTimeout(st.hintTimer);
      cancelAnimationFrame(st.hintRaf);
      if (activeTableHint === st) activeTableHint = null;
      wrap.classList.remove('is-hinting');
      if (btnNext) btnNext.classList.remove('is-hinting');
    };

    st.finishHint = () => {
      st.hinting = false;
      if (activeTableHint === st) activeTableHint = null;
      wrap.classList.remove('is-hinting');
      if (btnNext) btnNext.classList.remove('is-hinting');
      if (!st.alive || !wrap.isConnected) return;
      scroller.scrollLeft = 0;
      st.update();
    };

    st.startHint = () => {
      if (!st.alive || !wrap.isConnected) return;
      if (TABLE_MOTION_REDUCED || tableHintPlayed || tableScrollLearned || activeTableHint) return;
      if (!tableHasOverflow(scroller) || scroller.scrollLeft > 1) return;
      tableHintPlayed = true;
      activeTableHint = st;
      st.hinting = true;
      wrap.classList.add('is-hinting');
      if (btnNext) btnNext.classList.add('is-hinting');
      const token = ++st.hintToken;
      const DIST = 34;
      const DUR = 1150;
      const easeOut = t => 1 - Math.pow(1 - t, 3);
      const easeInOut = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      let t0 = 0;
      const frame = now => {
        if (!st.alive || token !== st.hintToken) return;
        if (!wrap.isConnected) { st.cancelHint(); return; }
        if (!t0) t0 = now;
        const t = Math.min(1, (now - t0) / DUR);
        const p = t < 0.42 ? easeOut(t / 0.42) : 1 - easeInOut((t - 0.42) / 0.58);
        scroller.scrollLeft = DIST * p;
        st.showIndicator();
        if (t < 1) st.hintRaf = requestAnimationFrame(frame);
        else st.finishHint();
      };
      st.hintRaf = requestAnimationFrame(frame);
    };

    st.scheduleHint = () => {
      clearTimeout(st.hintTimer);
      st.hintPending = true;
      st.hintTimer = setTimeout(() => {
        st.hintPending = false;
        st.startHint();
      }, 650);
    };

    st.destroy = () => {
      if (!st.alive) return;
      st.alive = false;
      st.cancelHint();
      clearTimeout(st.indTimer);
      if (tableResizeObserver) {
        tableResizeObserver.unobserve(scroller);
        if (table) tableResizeObserver.unobserve(table);
        if (title) tableResizeObserver.unobserve(title);
      }
      if (tableVisibleObserver) tableVisibleObserver.unobserve(wrap);
      tableStates.delete(st);
      wrap._tableState = null;
    };

    const cancelHintOnTouch = () => {
      if (st.hinting) st.cancelHint();
      else if (st.hintPending) {
        clearTimeout(st.hintTimer);
        st.hintPending = false;
      }
    };
    ['pointerdown', 'touchstart', 'wheel', 'keydown'].forEach(ev => {
      scroller.addEventListener(ev, cancelHintOnTouch, { passive: true });
    });

    scroller.addEventListener('scroll', () => {
      if (!st.alive) return;
      st.update();
      st.showIndicator();
      if (!st.hinting && scroller.scrollLeft > 6) markTableLearned(st);
    }, { passive: true });

    const step = dir => {
      if (st.hinting) st.cancelHint();
      markTableLearned(st);
      const amount = Math.max(150, Math.round(scroller.clientWidth * 0.62));
      scroller.scrollBy({ left: dir * amount, behavior: TABLE_MOTION_REDUCED ? 'auto' : 'smooth' });
    };
    if (expand) expand.addEventListener('click', () => openTableViewer(st));
    if (btnNext) {
      btnNext.addEventListener('pointerdown', cancelHintOnTouch);
      btnNext.addEventListener('click', () => step(1));
    }
    if (btnPrev) {
      btnPrev.addEventListener('pointerdown', cancelHintOnTouch);
      btnPrev.addEventListener('click', () => step(-1));
    }

    if (typeof ResizeObserver === 'function') {
      if (!tableResizeObserver) {
        tableResizeObserver = new ResizeObserver(entries => {
          const states = new Set();
          for (const { target } of entries) {
            const owner = target.closest('.table-wrap') || target.nextElementSibling;
            if (owner?._tableState?.alive) states.add(owner._tableState);
          }
          for (const state of states) state.update(true);
        });
      }
      tableResizeObserver.observe(scroller);
      if (table) tableResizeObserver.observe(table);
      if (title) tableResizeObserver.observe(title);
    }

    tableStates.add(st);
    wrap._tableState = st;
    if (tip && tableScrollLearned) tip.classList.add('is-hidden');
    st.update(true);

    // 历史消息会先在离屏节点里渲染再插入页面，此时宽度还是 0；
    // 所以先观察可见性，等真正可见、进入 startHint 时再判断是否溢出。
    if (!TABLE_MOTION_REDUCED && !tableHintPlayed && !tableScrollLearned) {
      if (typeof IntersectionObserver === 'function') {
        if (!tableVisibleObserver) {
          tableVisibleObserver = new IntersectionObserver(entries => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              const state = entry.target._tableState;
              tableVisibleObserver.unobserve(entry.target);
              if (state && state.alive) state.scheduleHint();
            }
          }, { threshold: 0.3 });
        }
        tableVisibleObserver.observe(wrap);
      } else {
        st.scheduleHint();
      }
    }
    return st;
  }

  function enhanceTables(root) {
    tableStates.forEach(st => {
      if (!st.wrap.isConnected) st.destroy();
    });
    if (!root || !root.querySelectorAll) return;
    const wraps = root.querySelectorAll('.table-wrap');
    if (!wraps.length) return;
    for (const wrap of wraps) {
      if (wrap._tableState) continue;
      const scroller = wrap.querySelector('.table-scroll');
      if (scroller) createTableState(wrap, scroller);
    }
    const view = activeTableView;
    if (view && view.root === root && !view.wrap.isConnected && wraps[view.index]) {
      setViewerTable(view, wraps[view.index]);
    }
  }

  const mobileVendorScripts = new Map();
  function loadMobileVendor(src, globalName) {
    if (window[globalName]) return Promise.resolve(window[globalName]);
    if (!mobileVendorScripts.has(src)) {
      mobileVendorScripts.set(src, new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.onload = () => resolve(window[globalName] || null);
        script.onerror = () => { mobileVendorScripts.delete(src); reject(new Error('加载资源失败')); };
        document.head.appendChild(script);
      }));
    }
    return mobileVendorScripts.get(src);
  }

  async function enhanceMobileCode(root) {
    const codes = [...root.querySelectorAll('.code-wrap pre.code:not(.diff) code:not([data-highlighted])')]
      .filter(code => {
        const pre = code.closest('pre.code');
        const lang = (pre?.dataset.lang || '').toLowerCase();
        return lang && lang !== 'mermaid' && lang !== 'text' && lang !== 'plaintext' && lang !== 'txt';
      });
    if (!codes.length) return;
    let hljs;
    try { hljs = await loadMobileVendor('/highlight.min.js?v=20261218a', 'hljs'); }
    catch { return; }
    if (!hljs?.highlightElement) return;
    for (const code of codes) {
      if (!code.isConnected || code.dataset.highlighted) continue;
      const lang = (code.closest('pre.code')?.dataset.lang || '').toLowerCase();
      if (!hljs.getLanguage?.(lang)) { code.dataset.highlighted = 'skip'; continue; }
      try { hljs.highlightElement(code); }
      catch { code.dataset.highlighted = 'skip'; }
    }
  }

  let mobileMermaidSeq = 0;
  async function renderMobileMermaid(wrap, mermaid) {
    const pre = wrap.querySelector(':scope > pre.code[data-lang="mermaid"]') || wrap.querySelector('pre.code');
    const source = pre?.querySelector('code')?.textContent ?? pre?.textContent ?? '';
    if (!pre || !source.trim()) return;
    const id = 'mmdm-' + Date.now().toString(36) + '-' + (++mobileMermaidSeq);
    const { svg } = await mermaid.render(id, source);
    try { document.getElementById(id)?.remove(); document.getElementById('d' + id)?.remove(); } catch { /* ignore */ }
    if (!wrap.isConnected) return;
    const diagram = document.createElement('div');
    diagram.className = 'mermaid-diagram';
    diagram.innerHTML = svg;
    const old = wrap.querySelector('.mermaid-diagram');
    if (old) { old.replaceWith(diagram); return; }
    const details = document.createElement('details');
    details.className = 'mermaid-source';
    const summary = document.createElement('summary');
    summary.textContent = '查看源码';
    pre.remove();
    details.append(summary, pre);
    wrap.append(diagram, details);
    wrap.classList.add('mermaid-wrap');
  }

  async function enhanceMobileMermaid(root) {
    const wraps = [...root.querySelectorAll('.code-wrap')].filter(wrap => {
      const pre = wrap.querySelector(':scope > pre.code, pre.code');
      return pre?.dataset.lang === 'mermaid' && !wrap.dataset.mermaidState;
    });
    if (!wraps.length) return;
    for (const wrap of wraps) wrap.dataset.mermaidState = 'loading';
    let mermaid;
    try { mermaid = await loadMobileVendor('/mermaid.min.js?v=20261218a', 'mermaid'); }
    catch {
      for (const wrap of wraps) { wrap.dataset.mermaidState = 'error'; wrap.title = '图表库加载失败'; }
      return;
    }
    if (!mermaid?.render) return;
    try {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: document.documentElement.dataset.theme === 'light' ? 'default' : 'dark',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif'
      });
    } catch {
      for (const wrap of wraps) wrap.dataset.mermaidState = 'error';
      return;
    }
    for (const wrap of wraps) {
      if (!wrap.isConnected) continue;
      try {
        await renderMobileMermaid(wrap, mermaid);
        wrap.dataset.mermaidState = 'done';
      } catch {
        if (wrap.isConnected) {
          wrap.dataset.mermaidState = 'error';
          wrap.title = 'Mermaid 渲染失败，已显示源码';
        }
      }
    }
  }

  async function enhanceMobileIframes(root) {
    const nodes = [...root.querySelectorAll('.md-iframe[data-iframe-src]')];
    for (const node of nodes) {
      if (node.dataset.iframeState) continue;
      node.dataset.iframeState = 'loading';
      const raw = node.dataset.iframeSrc || '';
      const suffix = node.dataset.iframeSuffix || '';
      const title = node.dataset.iframeTitle || '';
      const height = Number(node.dataset.iframeHeight) || 0;
      try {
        const info = await api('/api/html-preview', {
          method: 'POST', body: JSON.stringify({ conv: S.convId || '', path: raw })
        });
        if (!node.isConnected) continue;
        const card = el('div', 'md-html-embed');
        const bar = el('div', 'md-html-embed-head');
        const label = el('span', 'md-html-embed-name', info.name || title || raw);
        label.title = info.path || raw;
        const frame = document.createElement('iframe');
        frame.className = 'md-html-embed-frame';
        frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.setAttribute('title', info.name || title || '网页预览');
        if (height) frame.style.height = Math.min(800, Math.max(220, height)) + 'px';
        const previewUrl = info.url + suffix;
        frame.src = previewUrl;
        const actions = el('span', 'md-html-embed-actions');
        const expand = el('button', '', '放大');
        expand.type = 'button';
        expand.onclick = () => {
          const on = card.classList.toggle('expanded');
          expand.textContent = on ? '还原' : '放大';
        };
        const reload = el('button', '', '刷新');
        reload.type = 'button';
        reload.onclick = () => { frame.src = markup.refreshPreviewUrl(previewUrl); };
        actions.append(expand, reload);
        bar.append(label, actions);
        card.append(bar, frame);
        node.replaceWith(card);
      } catch (e) {
        if (!node.isConnected) continue;
        node.classList.add('md-iframe-failed');
        node.textContent = '网页预览不可用' + (raw ? '：' + raw : '');
        node.title = raw;
      }
    }
  }

  function enhanceRendered(root) {
    if (!root) return;
    enhanceTables(root);
    root.querySelectorAll('.code-wrap').forEach(wrap => {
      if (wrap.dataset.enhanced) return;
      wrap.dataset.enhanced = '1';
      const pre = wrap.querySelector('pre.code');
      const copy = wrap.querySelector('.code-copy');
      const wrapBtn = wrap.querySelector('.code-wrap-btn');
      if (copy && pre) {
        copy.onclick = async () => {
          const ok = await copyText(pre.textContent || '');
          if (markup?.copyFeedback) markup.copyFeedback(copy, ok);
          else toast(ok ? '已复制' : '复制失败', ok ? '' : 'err');
        };
      }
      if (wrapBtn && pre) {
        wrapBtn.onclick = () => {
          const on = pre.classList.toggle('wrap');
          wrapBtn.classList.toggle('on', on);
          wrapBtn.textContent = on ? '不换行' : '换行';
        };
      }
    });
    root.querySelectorAll('button.md-anchor-link').forEach(btn => {
      if (btn.dataset.enhanced) return;
      btn.dataset.enhanced = '1';
      btn.onclick = () => {
        const slug = btn.dataset.mdAnchor || '';
        const scope = btn.closest('.txt') || root;
        const target = scope.querySelector('#md-h-' + CSS.escape(slug)) || document.getElementById('md-h-' + slug);
        if (target) target.scrollIntoView({ behavior: TABLE_MOTION_REDUCED ? 'instant' : 'smooth', block: 'center' });
      };
    });
    root.querySelectorAll('img').forEach(img => {
      if (img.dataset.enhanced) return;
      img.dataset.enhanced = '1';
      img.onclick = () => {
        const imgs = [...root.querySelectorAll('img.md-image')];
        if (img.classList.contains('md-image') && imgs.length > 1) {
          openImageViewer(img.src, imgs.map(x => x.src), imgs.indexOf(img));
        } else {
          openImageViewer(img.src);
        }
      };
      if (img.classList.contains('md-image') && !img.classList.contains('md-image-auto')) {
        img.addEventListener('error', () => {
          if (!img.isConnected) return;
          const alt = img.getAttribute('alt') || '';
          const span = el('span', 'md-image-failed', alt ? `[图片加载失败：${alt}]` : '[图片加载失败]');
          if (img.classList.contains('md-image-remote')) span.title = img.src;
          img.replaceWith(span);
        }, { once: true });
      }
    });
    if (!root._mdStreaming) {
      enhanceMobileCode(root).catch(() => {});
      enhanceMobileMermaid(root).catch(() => {});
      enhanceMobileIframes(root).catch(() => {});
    }
  }

  function renderMarkdown(node, text, opts = {}) {
    if (!node) return;
    const streaming = !!opts.streaming;
    const blocks = markdownBlocks(text, streaming, opts);
    const keys = blocks.map(b => b.key);
    const prev = node._mdStreaming === streaming ? node._mdKeys : null;
    let keep = 0;
    if (prev) {
      while (keep < keys.length && keys[keep] === prev[keep]) keep++;
      if (keep === keys.length && keep === prev.length) return;
    }
    // 一次分片可能同时补完上一段并开始下一段。未变前缀的公式、选区及代码换行状态都保留。
    let enhance = true;
    if (streaming && keep && node.childElementCount === prev.length) {
      const tail = blocks.slice(keep).map(b => b.html).join('');
      // 普通尾段更新不扫描已绑定的长表、代码和图片，移除表格仍要释放观察器。
      enhance = /table-wrap|code-wrap|md-anchor-link|<img\b/.test(tail);
      while (node.childElementCount > keep) {
        const last = node.lastElementChild;
        if (!enhance && tableStates.size && (last.matches('.table-wrap') || last.querySelector('.table-wrap'))) enhance = true;
        last.remove();
      }
      if (tail) node.insertAdjacentHTML('beforeend', tail);
    } else {
      node.innerHTML = blocks.map(b => b.html).join('');
    }
    node._mdKeys = keys;
    node._mdStreaming = streaming;
    if (!streaming) {
      enhanceConclusionImages(node);
      layoutMarkdownImages(node);
    }
    if (enhance) enhanceRendered(node);
  }

  function formatText(text, opts = {}) {
    return markdownBlocks(text, false, opts).map(b => b.html).join('');
  }

  /** 多张结论图：连续纯图片段落合成两列/三列；模型自己写的图片不占自动预览上限 */
  function layoutMarkdownImages(root) {
    if (!root) return;
    if (!root.querySelector('img.md-image')) return;

    const isImageOnly = node =>
      node && node.classList && node.classList.contains('md-p') &&
      !!node.querySelector('img.md-image') && !node.textContent.trim();
    const children = [...root.children];
    let i = 0;
    while (i < children.length) {
      if (!isImageOnly(children[i])) { i++; continue; }
      const group = [];
      while (i < children.length && isImageOnly(children[i])) group.push(children[i++]);
      const imgs = group.flatMap(p => [...p.querySelectorAll('img.md-image')]);
      if (imgs.length < 2) continue;
      const grid = document.createElement('div');
      grid.className = 'md-image-grid ' + (imgs.length >= 5 ? 'n3' : 'n2');
      for (const img of imgs) grid.appendChild(img);
      root.insertBefore(grid, group[0]);
      for (const p of group) p.remove();
    }
  }

  function scheduleMarkdownRender(ref) {
    if (!ref || ref._mdTimer) return;
    // 前台按帧合并；重排成本高时给手势和滚动留出余量。
    const first = !ref.textEl.firstChild && !ref._mdStarted;
    if (first && !/\S/.test(ref.text)) return;
    const paint = () => {
      ref._mdTimer = 0;
      if (!ref.textEl || !ref.textEl.isConnected) return;
      ref._mdStarted = true;
      const started = performance.now();
      renderMarkdown(ref.textEl, ref.text, { streaming: true, cache: ref });
      ref._mdCost = performance.now() - started;
      maybeScroll();
    };
    const delay = document.hidden ? 60 : first ? 0 : Math.min(60, Math.ceil((ref._mdCost || 0) * 3));
    ref._mdTimer = delay > 16 ? setTimeout(paint, delay) : requestAnimationFrame(paint);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* 走下面的兜底 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function enhanceCodeBlocks(root) {
    enhanceRendered(root);
  }

  const TOOL_KINDS = {
    Bash: 'command', Read: 'read', Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit',
    Grep: 'search', Glob: 'search', WebSearch: 'web', WebFetch: 'web', Task: 'agent', Agent: 'agent',
    TodoWrite: 'todo', ExitPlanMode: 'plan', AskUserQuestion: 'ask'
  };
  const TOOL_VERBS = {
    command: '运行', read: '读取', edit: '编辑', search: '搜索', web: '联网',
    agent: '子代理', todo: '待办', plan: '计划', ask: '提问', other: '工具'
  };
  const TOOL_ICONS = {
    command: '<path d="M5 7l4 5-4 5M12 17h7"/>',
    read: '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v5h5M9 13h7M9 17h5"/>',
    edit: '<path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 5l3 3"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M16 16l4 4"/>',
    web: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c3 3 3 13 0 16M12 4c-3 3-3 13 0 16"/>',
    agent: '<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4M8 12h.01M16 12h.01M9 16h6"/>',
    todo: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6l1.2 1.2L7.5 4.8M4 12l1.2 1.2L7.5 10.8M4 18l1.2 1.2L7.5 16.8"/>',
    plan: '<path d="M5 4h14v16H5z"/><path d="M8 8h8M8 12h8M8 16h5"/>',
    ask: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/>',
    think: '<path d="M9 18h6M10 21h4M8 14a5 5 0 1 1 8 0c-.8.8-1 1.5-1 3H9c0-1.5-.2-2.2-1-3z"/>',
    other: '<path d="M5 5h14v14H5z"/><path d="M9 9h6v6H9z"/>'
  };

  function toolKindOf(name) {
    return TOOL_KINDS[name] || 'other';
  }

  /** MCP 工具名 mcp__server__tool → server；普通工具返回空 */
  function mcpServerNameMobile(name) {
    const n = String(name || '');
    if (!n.startsWith('mcp__')) return '';
    const rest = n.slice(5);
    const i = rest.indexOf('__');
    return i > 0 ? rest.slice(0, i) : rest;
  }

  /** 把一组工具名合并成“运行了命令 / 使用 xxx MCP 运行了命令” */
  function mergedToolLinesMobile(names) {
    let builtin = false;
    const servers = [];
    for (const raw of names || []) {
      const name = String(raw || '');
      if (!name) continue;
      const server = mcpServerNameMobile(name);
      if (server) {
        if (!servers.includes(server)) servers.push(server);
      } else {
        builtin = true;
      }
    }
    const lines = [];
    if (builtin) lines.push('运行了命令');
    if (servers.length) lines.push('使用 ' + servers.join('、') + ' MCP 运行了命令');
    return lines;
  }

  function toolIcon(kind) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${TOOL_ICONS[kind] || TOOL_ICONS.other}</svg>`;
  }

  function oneLine(s, max = 160) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
  }

  function toolDetail(name, input) {
    if (!input || typeof input !== 'object') return '';
    const kind = toolKindOf(name);
    if (kind === 'command') return oneLine(input.command || input.description || '');
    if (kind === 'edit') {
      const info = editToolInfo(name, input);
      return info ? info.path + (info.added || info.removed ? `  +${info.added} -${info.removed}` : '') : '';
    }
    if (kind === 'read') return oneLine(input.file_path || input.path || '');
    if (kind === 'search') {
      const where = input.path || input.glob || '';
      return oneLine((input.pattern || input.query || '') + (where ? ' · ' + where : ''));
    }
    if (kind === 'web') return oneLine(input.query || input.url || input.prompt || '');
    if (kind === 'agent') return oneLine(input.description || input.prompt || input.task || '');
    if (kind === 'todo') {
      const todos = Array.isArray(input.todos) ? input.todos : [];
      return todos.length ? `${todos.length} 项` : '';
    }
    if (kind === 'plan') return '计划待确认';
    if (kind === 'ask') {
      const qs = Array.isArray(input.questions) ? input.questions : [];
      return qs.length ? oneLine(qs[0].question || qs[0].header || '') : '';
    }
    const pick = input.command || input.file_path || input.path || input.pattern ||
      input.query || input.url || input.description || input.prompt || input.task || '';
    return typeof pick === 'string' ? oneLine(pick) : '';
  }

  function pretty(x) {
    if (typeof x === 'string') return x;
    try { return JSON.stringify(x, null, 2); } catch { return String(x); }
  }

  function thinkingSnippet(b, max = 50) {
    const t = String((b && (b.text || b.thinking)) || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    // 不足 max 就原样显示，不补内容；超过时截到 max，避免停在 “1.” 这类句点上
    const chars = Array.from(t);
    if (chars.length <= max) return t;
    let cut = chars.slice(0, max).join('').replace(/\s+$/, '');
    const space = cut.lastIndexOf(' ');
    if (space >= 30) cut = cut.slice(0, space);
    return cut + '…';
  }

  function thinkingRow(b) {
    const d = el('div', 'tool tool-thinking');
    tagMobileQuoteScope(d, b);
    const ico = el('span', 'tool-ico');
    ico.innerHTML = toolIcon('think');
    const name = el('span', 'tool-name', '思考');
    const arg = el('span', 'tool-arg', thinkingSnippet(b));
    d.append(ico, name, arg);
    d._textEl = arg;
    return d;
  }

  function toolNode(b) {
    const kind = toolKindOf(b.name);
    const d = el('div', 'tool tool-' + kind);
    tagMobileQuoteScope(d, b);
    const ico = el('span', 'tool-ico');
    ico.innerHTML = toolIcon(kind);
    const label = kind === 'other' ? (b.name || '工具') : (TOOL_VERBS[kind] || b.name || '工具');
    const name = el('span', 'tool-name', label);
    const arg = el('span', 'tool-arg', toolDetail(b.name, b.input));
    const state = el('span', 'tool-state');
    d.append(ico, name, arg, state);
    d._refs = { arg, state };
    updateToolNode(d, b);
    return d;
  }

  function updateToolNode(d, b) {
    if (!d || !d._refs) return;
    d._block = { ...(d._block || {}), ...b };
    const r = d._refs;
    const detail = toolDetail(d._block.name, d._block.input);
    r.arg.textContent = detail;
    r.arg.hidden = !detail;

    if (d._block.isError) {
      r.state.textContent = '失败';
      r.state.className = 'tool-state err';
    } else if (d._block.result != null || d._block.done) {
      r.state.textContent = '完成';
      r.state.className = 'tool-state ok';
    } else {
      r.state.textContent = '运行中…';
      r.state.className = 'tool-state run';
    }
  }

  const IMAGE_VIEW_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5L5 20"/></svg>';
  // 卡片里最多渲染几张缩略图；其余用「+N」表示，点开查看器仍能看全部
  const IMAGE_VIEW_THUMB_MAX = 4;

  function toolImageSrc(url) {
    if (!url) return '';
    return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN);
  }

  /** 运行中/过程里的「查看了 N 张图片」卡片，默认收起 */
  function imageCardNode(images) {
    const wrap = el('div', 'image-view');
    const head = el('button', 'image-view-head');
    head.type = 'button';
    const chev = el('span', 'image-view-chev', '›');
    const ico = el('span', 'image-view-ico');
    ico.innerHTML = IMAGE_VIEW_ICON;
    const title = el('span', 'image-view-title');
    head.append(chev, ico, title);

    const thumbs = el('div', 'image-view-thumbs');
    thumbs.hidden = true;
    const render = list => {
      thumbs.innerHTML = '';
      const items = (list || []).filter(im => im && im.url);
      const urls = items.map(im => toolImageSrc(im.url));
      // 卡片里只渲染前 4 张，后面的用「+N」占位；查看器仍然带全部图片
      const visible = Math.min(items.length, IMAGE_VIEW_THUMB_MAX);
      for (let i = 0; i < visible; i++) {
        const img = el('img', 'image-view-thumb');
        img.src = urls[i];
        img.alt = '工具查看的图片';
        img.loading = 'lazy';
        img.onclick = () => openImageViewer(urls[i], urls, i);
        thumbs.appendChild(img);
      }
      const hidden = items.length - visible;
      if (hidden > 0) {
        const more = el('button', 'image-view-thumb image-view-more', '+' + hidden);
        more.type = 'button';
        more.title = `还有 ${hidden} 张图片`;
        const at = Math.min(IMAGE_VIEW_THUMB_MAX, urls.length - 1);
        more.onclick = () => openImageViewer(urls[at], urls, at);
        thumbs.appendChild(more);
      }
      title.textContent = items.length === 1
        ? '查看了 1 张图片'
        : `查看了 ${items.length} 张图片`;
    };
    render(images);
    head.onclick = () => {
      wrap.classList.toggle('open');
      thumbs.hidden = !wrap.classList.contains('open');
    };
    wrap.append(head, thumbs);
    wrap._update = render;
    return wrap;
  }

  // 只保留最近两次任务的图片；更早的任务卡片保留标题，缩略图清掉
  function clearImageViewEl(card) {
    if (!card || card.dataset.cleared === '1') return;
    card.dataset.cleared = '1';
    const thumbs = card.querySelector('.image-view-thumbs');
    if (!thumbs) return;
    thumbs.innerHTML = '';
    thumbs.appendChild(el('div', 'image-view-cleared', '图片已清理'));
    thumbs.hidden = !card.classList.contains('open');
  }

  /** keepFromSeq：从这个任务序号起保留图片，更早的卡片清空 */
  function clearOldImageCards(root, keepFromSeq) {
    if (!root) return;
    for (const card of root.querySelectorAll('.image-view')) {
      const seq = Number(card.dataset.turnSeq || 0);
      if (seq && seq < keepFromSeq) clearImageViewEl(card);
    }
  }

  function upsertLiveImageCard(cardKey, images) {
    if (!images || !images.length) return;
    const key = 'imgview:' + cardKey;
    const ref = S.liveEls.get(key);
    if (ref && ref.imageCard && ref.imageCard.isConnected) {
      ref.imageCard._update(images);
      return;
    }
    const card = imageCardNode(images);
    const box = $('#liveTurn');
    if (!box) return;
    box.appendChild(card);
    S.liveEls.set(key, { imageCard: card });
    maybeScroll();
  }

  function appendAskResult(box, result) {
    const record = markup?.askResultNode?.(result);
    if (box && record) {
      record._askResult = result;
      box.appendChild(record);
    }
  }

  // 同一次提交的 HTTP 确认和 SSE 广播到达顺序不固定，按工具调用只记一次。
  function recordAskResult(live, ev, pending) {
    if (!live || ev.cancelled || !ev.answers) return;
    const prompt = pending?.requestId === ev.requestId ? pending : null;
    const id = ev.toolUseId || prompt?.toolUseId || prompt?.requestId;
    let block = id && live.blocks.find(b => b.key === 'tool:' + id || b.id === id);
    if (!block && !prompt) return;
    const questions = ev.questions || prompt?.questions || block?.input?.questions;
    if (!questions?.length || block?.askResult) return;
    if (!block) {
      // 非流式 CLI 可能只发出提问请求，没有对应的 block_start。
      const key = 'tool:' + id;
      block = { key, type: 'tool_use', name: 'AskUserQuestion', id, input: { questions }, done: true };
      live.blocks.push(block);
    }
    block.askResult = { questions, answers: ev.answers, auto: !!ev.auto };
    return block.askResult;
  }

  function showAskResult(ev) {
    const result = recordAskResult(S.live, ev, S.pendingAsk);
    if (!result || deferredBlocks) return;
    appendAskResult($('#liveTurn'), result);
    markLiveProcessBreak();
    maybeScroll();
  }

  // ---------------------------------------------------------------- 实时一轮

  function ensureLive() {
    if (!S.live) {
      S.live = { startedAt: Date.now(), users: [], blocks: [], permission: null, ask: null };
    }
    return S.live;
  }

  function resetLiveProcess() {
    S.liveProcessEl = null;
    S.liveProcessBody = null;
    S.liveProcessMeta = null;
    S.liveProcessState = null;
    S.liveProcessBlocks = [];
    S.liveGroupKind = '';
    S.liveGroupEl = null;
    S.liveGroupBody = null;
    S.liveSubagentStartEl = null;
    S.liveSubagentDoneEl = null;
  }

  /** 实时一轮的「过程」：默认合上，摘要里显示步数/文件数和当前步骤 */
  function ensureLiveProcess(box, before = null) {
    if (S.liveProcessEl) return S.liveProcessEl;
    const d = el('details', 'process');
    const sum = el('summary');
    const label = el('span', 'process-label', '过程');
    const meta = el('span', 'process-meta', '· 0 步');
    const state = el('span', 'process-state');
    sum.append(label, meta, state);

    const body = el('div', 'process-body');
    d.append(sum, body);
    d.addEventListener('toggle', scheduleProcessCollapseUpdate);
    box.insertBefore(processRowNode(d, S.running), before);

    S.liveProcessEl = d;
    S.liveProcessBody = body;
    S.liveProcessMeta = meta;
    S.liveProcessState = state;
    S.liveProcessBlocks = [];
    return d;
  }

  function setLiveProcessState(text) {
    if (S.liveProcessState) S.liveProcessState.textContent = text || '';
  }

  function insertLiveProcessNode(node) {
    if (!S.liveProcessBody) return;
    const anchor = (S.liveSubagentStartEl && S.liveSubagentStartEl.isConnected)
      ? S.liveSubagentStartEl
      : (S.liveSubagentDoneEl && S.liveSubagentDoneEl.isConnected ? S.liveSubagentDoneEl : null);
    if (anchor) S.liveProcessBody.insertBefore(node, anchor);
    else S.liveProcessBody.appendChild(node);
  }

  function ensureLiveProcessGroup(kind) {
    if (S.liveGroupKind === kind && S.liveGroupEl && S.liveGroupEl.isConnected) {
      return S.liveGroupEl;
    }
    const det = el('details', 'activity-group');
    const summary = el('summary');
    const body = el('div', 'activity-group-body');
    det.append(summary, body);
    det._groupSummary = summary;
    det._groupBody = body;
    det._steps = 0;
    det._chars = 0;
    det._names = [];
    insertLiveProcessNode(det);
    S.liveGroupKind = kind;
    S.liveGroupEl = det;
    S.liveGroupBody = body;
    return det;
  }

  function markLiveProcessBreak() {
    S.liveGroupKind = '';
    S.liveGroupEl = null;
    S.liveGroupBody = null;
  }

  function appendLiveThinkingToProcess(b) {
    const row = thinkingRow(b);
    const chars = String(b.text || b.thinking || '').length;
    const group = (S.liveGroupKind === 'thinking' && S.liveGroupEl && S.liveGroupEl.isConnected)
      ? S.liveGroupEl : null;
    if (!group) {
      // 第一步思考先直接显示一行，和 PC 一样；连续第二步再合并成组
      insertLiveProcessNode(row);
      row._thinkingSteps = 1;
      row._thinkingChars = chars;
      S.liveGroupKind = 'thinking';
      S.liveGroupEl = row;
      S.liveGroupBody = null;
      return row;
    }
    if (row && group._thinkingSteps) {
      // 原来那行是单步思考，升级成可折叠分组
      const det = el('details', 'activity-group');
      const summary = el('summary');
      const body = el('div', 'activity-group-body');
      det._groupSummary = summary;
      det._groupBody = body;
      det._names = [];
      det._steps = group._thinkingSteps;
      det._chars = group._thinkingChars;
      group.replaceWith(det);
      body.append(group, row);
      det._steps++;
      det._chars += chars;
      summary.textContent = '思考过程 · ' + det._steps + ' 步 · ' + det._chars + ' 字';
      det.append(summary, body);
      S.liveGroupEl = det;
      S.liveGroupBody = body;
      return row;
    }
    group._groupBody.appendChild(row);
    group._steps++;
    group._chars += chars;
    group._groupSummary.textContent = '思考过程 · ' + group._steps + ' 步 · ' + group._chars + ' 字';
    return row;
  }

  function appendLiveToolToProcess(b, node) {
    // 连续查阅可以合成一组，后面的普通工具必须留在联网汇总之后。
    const isWeb = name => name === 'WebSearch' || name === 'WebFetch';
    if (!isWeb(b.name) && S.liveGroupEl?._names?.some(isWeb)) markLiveProcessBreak();
    const group = ensureLiveProcessGroup('tool');
    group._groupBody.appendChild(node);
    const name = String(b.name || '');
    if (name && !group._names.includes(name)) group._names.push(name);
    group._groupSummary.textContent = mergedToolLinesMobile(group._names).join(' · ') || '运行了命令';
    appendSubagentPanel(group._groupBody, b);
  }

  function refreshLiveProcessMeta() {
    if (S.liveProcessMeta) {
      S.liveProcessMeta.textContent = processMetaText(S.liveProcessBlocks || []);
    }
  }

  function bumpLiveProcess(b, refreshMeta = true) {
    if (S.liveProcessBlocks) S.liveProcessBlocks.push(b);
    if (refreshMeta) refreshLiveProcessMeta();
    if (b.type === 'thinking') setLiveProcessState('思考中…');
    else if (b.type === 'tool_use') setLiveProcessState(toolRunningText(toolKindOf(b.name)));
  }

  function sameHistoryRows(rows, next, offset = 0) {
    return rows.length + offset === next.length && rows.every((m, i) => m === next[i + offset]);
  }

  // 只在静止的完整历史上接普通新输入。即便首条 ID 与总数没变，
  // 尾部也可能被快照替换，必须逐条核对渲染时的对象。
  function canReuseHistory(pending) {
    const box = $('#liveTurn');
    const rows = box?._historyRows;
    if (!rows || !box._wasAtBottom || !S.live.turnId || !pending?.id || pending.steer || pending.optimistic ||
        document.hidden || readingHistory || Date.now() < scrollHoldUntil ||
        finishingTail || S.needsHistoryRender || S.needsResumeSync || olderUiBusy() ||
        openingRequest || snapshotRequest || box._historyDay !== chatDayKey(new Date())) return false;
    return sameHistoryRows(rows, historyForRender());
  }

  function foldLiveRecords(box) {
    const web = S.live.webActivity && markup?.buildWebActivity?.([S.live.webActivity], box.querySelector('.wb-web'));
    const answers = new Map([...box.querySelectorAll(':scope > .ask-result')].map(n => [n._askResult, n]));
    if (!web && !answers.size) return;
    // 旧深搜或非流式提问可能只有记录和正文，没有工具块可用于创建过程。
    if (!S.liveProcessEl) {
      ensureLiveProcess(box, box.querySelector(':scope > .msg.assistant'));
      S.liveProcessMeta.textContent = '';
    }
    const webAt = web ? markup.webPosition([S.live]) : -1;
    let anchor = null;
    const place = node => {
      if (anchor) anchor.after(node);
      else S.liveProcessBody.prepend(node);
      anchor = node;
    };
    if (webAt === 0) place(web);
    S.live.blocks.forEach((b, i) => {
      const ref = S.liveEls.get(b.key);
      const row = ref?.tool || ref?.thinkingRow;
      if (row) anchor = row.closest('.activity-group') || row;
      const record = answers.get(b.askResult);
      if (record) place(record);
      if (i + 1 === webAt) place(web);
    });
  }

  function renderLiveWebActivity(box) {
    if (!box || !S.live?.webActivity || !S.running) return;
    // 在最后一次工具调用或插话之后定位结论，和历史页的 groupCut 一致。
    const blocks = S.live.blocks || [];
    const start = S.live.users?.[S.live.users.length - 1]?.afterBlocks || 0;
    let before = null;
    const waiting = S.live.webActivity.steps?.some(s => s.native && !s.done);
    for (let i = blocks.length - 1; !waiting && i >= start && blocks[i].type === 'text'; i--) {
      const row = S.liveEls.get(blocks[i].key)?.textEl?.closest('.msg.assistant');
      if (row?.parentNode === box) before = row;
    }
    markup?.renderWebActivity?.(box, [S.live.webActivity], true, before);
  }

  function renderLiveTurn() {
    const box = $('#liveTurn');
    if (!box || !S.live) return;
    box._historyRows = null;
    const avatarState = liveAvatarAnims(box);
    const restoreWeb = markup?.rememberWebActivity?.(box);
    box.innerHTML = '';
    S.liveEls.clear();
    resetLiveProcess();

    const users = S.live.users || [];
    const blocks = S.live.blocks || [];
    // 中途被压缩过的轮次：按压缩发生时已输出的块数，把分隔条还原进实时区
    const compacts = (Array.isArray(S.live.compacts) ? S.live.compacts : [])
      .map(c => c && c.afterBlocks)
      .filter(n => Number.isInteger(n) && n >= 0)
      .sort((a, b) => a - b);
    let compactIndex = 0;
    const flushCompacts = upto => {
      while (compactIndex < compacts.length && compacts[compactIndex] <= upto) {
        if (!box.lastElementChild || !box.lastElementChild.classList.contains('compact-divider')) {
          box.appendChild(compactDividerNode());
        }
        compactIndex += 1;
      }
    };
    const webAt = S.live.webActivity ? markup?.webPosition?.([S.live]) : -1;
    // 实时轮次接在历史后面：从历史最后一条用户输入开始算间隔。
    const prevActivity = lastRenderedLiveActivity(box);
    let lastTs = prevActivity.ts;
    let lastDay = prevActivity.day;
    const byPos = new Map();
    for (const u of users) {
      const pos = Math.max(0, Math.min(blocks.length, u.afterBlocks || 0));
      if (!byPos.has(pos)) byPos.set(pos, []);
      byPos.get(pos).push(u);
    }

    for (let i = 0; i <= blocks.length; i++) {
      flushCompacts(i);
      if (i === webAt) markLiveProcessBreak();
      for (const u of byPos.get(i) || []) {
        const at = parseChatTime(u.ts);
        const label = at && !u.steer ? chatTimeLabelAt(lastTs, lastDay, at) : '';
        if (at) {
          lastTs = at.t;
          lastDay = at.day;
        }
        if (label) box.appendChild(chatTimeDividerNode(label));
        box.appendChild(userNode(u));
      }
      if (i >= blocks.length) continue;
      const b = blocks[i];
      if (b.type === 'thinking') {
        ensureLiveProcess(box);
        const row = appendLiveThinkingToProcess(b);
        S.liveEls.set(b.key, { thinkingRow: row, textEl: row._textEl, text: b.text || '' });
        bumpLiveProcess(b, false);
        continue;
      }
      const built = liveBlockNode(b);
      if (!built) continue;
      if (b.type === 'tool_use') {
        ensureLiveProcess(box);
        appendLiveToolToProcess(b, built.node);
        bumpLiveProcess(b, false);
      } else {
        box.appendChild(built.node);
        markLiveProcessBreak();
      }
      S.liveEls.set(b.key, built.ref);
      if (b.askResult) {
        appendAskResult(box, b.askResult);
        markLiveProcessBreak();
      }
      const toolId = b.id || (b.key && b.key.startsWith('tool:') ? b.key.slice(5) : '');
      if (b.type === 'tool_use' && Array.isArray(b.images) && b.images.length) {
        const card = imageCardNode(b.images);
        box.appendChild(card);
        markLiveProcessBreak();
        if (toolId) S.liveEls.set('imgview:' + toolId, { imageCard: card });
      }
    }

    if (S.running) renderLiveWebActivity(box);
    refreshLiveProcessMeta();
    const last = blocks[blocks.length - 1];
    if (last && last.type === 'tool_use') {
      setLiveProcessState(last.result != null ? (last.isError ? '失败' : '完成') : '运行中…');
    }
    syncLiveSubagentSummaryMobile();
    syncLiveCursor(box);
    restoreLiveAvatarAnims(box, avatarState);
    reconnectTableViewer();
    if (!S.running) showFinishedLiveTurn();
    restoreWeb?.();
    // 过程框刚出现时也要贴底，否则只有等下一段白字总结才会被顶上来。
    maybeScroll();
  }

  /** 任务结束先用内存里的编辑摘要补出卡片，不等 700ms 后的历史刷新；
      刷新完成后由历史里的同位置卡片接替。 */
  function showFinishedLiveTurn() {
    const box = $('#liveTurn');
    if (!box || !S.live) return;
    if (S.liveProcessBody) {
      box.querySelectorAll(':scope > .image-view').forEach(card => S.liveProcessBody.appendChild(card));
    }
    foldLiveRecords(box);
    const files = aggregateEdits((S.live.blocks || []).filter(b => b.done || b.result != null));
    if (files.length) {
      box.querySelectorAll(':scope > .edit-card').forEach(n => n.remove());
      box.appendChild(editCardNode(files));
    }
    if (S.live.stopMeta && !box.querySelector(':scope > .turn-meta')) {
      box.appendChild(turnMetaNode(S.live.stopMeta, null));
    }
  }

  // 只在「最新一段白字阶段总结」末尾显示闪烁光标；后面接着工具/思考时也保留。
  // 新一轮文字出现时先清掉旧的，保证同一时间只有一个光标。
  function syncLiveCursor(box) {
    const root = box || $('#liveTurn');
    if (!root) return;
    root.querySelectorAll('.msg.assistant.streaming').forEach(n => n.classList.remove('streaming'));
    if (!S.running || !S.live) return;
    const blocks = S.live.blocks || [];
    let lastText = null;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i].type === 'text') { lastText = blocks[i]; break; }
    }
    if (!lastText) return;
    const ref = S.liveEls.get(lastText.key);
    const node = ref && ref.textEl ? ref.textEl.closest('.msg.assistant') : null;
    if (node) {
      node.classList.add('streaming');
    } else {
      const texts = root.querySelectorAll(':scope > .msg.assistant');
      const elLast = texts[texts.length - 1];
      if (elLast) elLast.classList.add('streaming');
    }
  }

  function liveBlockNode(b) {
    if (b.type === 'text') {
      const d = el('div', 'msg assistant');
      const t = el('div', 'txt');
      tagMobileQuoteScope(t, b);
      if (b.text) renderMarkdown(t, b.text, { streaming: true });
      d.appendChild(t);
      return { node: d, ref: { textEl: t, text: b.text || '', block: b } };
    }
    if (b.type === 'tool_use') {
      const d = toolNode(b);
      return { node: d, ref: { tool: d } };
    }
    return null;
  }

  function onBlockStart(ev) {
    const live = ensureLive();
    if (live.blocks.some(b => b.key === ev.key)) return;
    const b = { key: ev.key, ...(ev.block || {}) };
    if (b.type === 'text') b.text = b.text || '';
    if (b.type === 'thinking') b.text = b.text || b.thinking || '';
    live.blocks.push(b);
    if (b.type === 'tool_use' && b.name === 'TodoWrite') updateTodosFromTool(b.input);
    if (b.type === 'thinking') {
      const box = $('#liveTurn');
      if (!box) return;
      ensureLiveProcess(box);
      const row = appendLiveThinkingToProcess(b);
      S.liveEls.set(ev.key, { thinkingRow: row, textEl: row._textEl, text: b.text || '' });
      bumpLiveProcess(b);
      // 思考通常是第一个 block：这里不贴底，过程框就只会在屏幕下沿露一条边。
      maybeScroll();
      return;
    }

    const box = $('#liveTurn');
    if (!box) return;
    const built = liveBlockNode(b);
    if (!built) return;
    if (b.type === 'tool_use') {
      ensureLiveProcess(box);
      appendLiveToolToProcess(b, built.node);
      bumpLiveProcess(b);
      syncLiveSubagentSummaryMobile();
    } else {
      box.appendChild(built.node);
      markLiveProcessBreak();
    }
    S.liveEls.set(ev.key, built.ref);
    if (live.webActivity && (b.type === 'tool_use' || live.blocks[live.blocks.length - 2]?.type !== 'text')) renderLiveWebActivity(box);
    syncLiveCursor(box);
    maybeScroll();
  }

  function onBlockSet(ev) {
    const ref = S.liveEls.get(ev.key);
    if (!ref || !ref.tool) return;
    const next = ev.block || {};
    updateToolNode(ref.tool, next);
    if (next.name === 'TodoWrite') updateTodosFromTool(next.input);
    const liveBlock = (S.live.blocks || []).find(b => b.key === ev.key);
    if (liveBlock) Object.assign(liveBlock, next);
    refreshLiveProcessMeta();
    const kind = toolKindOf(ref.tool._block && ref.tool._block.name);
    setLiveProcessState(toolRunningText(kind));
  }

  function onToolResult(ev) {
    const ref = S.liveEls.get('tool:' + ev.toolUseId);
    if (!ref || !ref.tool) return;
    updateToolNode(ref.tool, { result: ev.content, isError: ev.isError, done: true });
    const liveBlock = (S.live && S.live.blocks || [])
      .find(b => b.key === 'tool:' + ev.toolUseId);
    if (liveBlock) {
      liveBlock.result = ev.content;
      liveBlock.isError = !!ev.isError;
      liveBlock.done = true;
    }
    if (Array.isArray(ev.images) && ev.images.length) {
      // 连续读图会合并到同一张卡（imageCardKey 可能是更早的工具调用）
      const cardKey = ev.imageCardKey || ev.toolUseId;
      const cardBlock = cardKey === ev.toolUseId ? liveBlock :
        S.live?.blocks?.find(b => b.key === 'tool:' + cardKey);
      if (cardBlock) cardBlock.images = ev.images;
      upsertLiveImageCard(cardKey, ev.images);
    }
    setLiveProcessState(ev.isError ? '失败' : '完成');
  }

  // ---------------------------------------------------------------- 运行状态行

  function progressForThinking(t) {
    return t ? '正在思考：' + t : '正在思考…';
  }

  function toolRunningText(kind) {
    if (kind === 'todo') return '更新中…';
    if (kind === 'plan') return '提交中…';
    if (kind === 'ask') return '等待回答…';
    return (TOOL_VERBS[kind] || '工具') + '中…';
  }

  function progressForTool(b) {
    const kind = toolKindOf((b && b.name) || '');
    const detail = toolDetail((b && b.name) || '', b && b.input);
    if (kind === 'todo') return '正在更新待办…';
    if (kind === 'plan') return '正在整理计划…';
    if (kind === 'ask') return '等待你的回答…';
    const verb = TOOL_VERBS[kind] || '执行';
    return '正在' + verb + (detail ? '：' + (detail.length > 80 ? detail.slice(0, 80) + '…' : detail) : '…');
  }

  function isCompactingMobile() {
    return !!(S.running && S.live && S.live.compacting);
  }

  function setRunProgress(text, kind) {
    const box = $('#runProgress');
    if (!box) return;
    // 压缩期间进度栏固定显示压缩提示，后续事件/轮询/重连快照都不能把它顶掉或清掉
    if (isCompactingMobile()) { text = '正在压缩上下文…'; kind = 'compact'; }
    if (box.hidden !== !text) box.hidden = !text;
    if (!text) return;
    const cls = 'run-progress' + (kind ? ' ' + kind : '');
    // 轮询会频繁刷新同一句进度；class 不变时不要重设，避免闪烁光标动画被重置
    if (box.className !== cls) box.className = cls;
    const txt = box.querySelector('.txt');
    if (txt.textContent !== text) txt.textContent = text;
  }

  function syncProgressFromLive() {
    if (!S.running) { setRunProgress('', ''); return; }
    if (isCompactingMobile()) { setRunProgress('正在压缩上下文…', 'compact'); return; }
    if (S.pendingAsk) { setRunProgress('等待你的回答…', 'wait'); return; }
    if (S.pendingPerm) {
      setRunProgress('等待你的确认：' + (S.pendingPerm.toolName || '操作') + '…', 'wait');
      return;
    }
    const blocks = (S.live && S.live.blocks) || [];
    const last = blocks[blocks.length - 1];
    if (last && last.type === 'tool_use') setRunProgress(progressForTool(last), 'tool');
    else if (last && last.type === 'thinking') setRunProgress(progressForThinking(thinkingSnippet(last)), 'thinking');
    else setRunProgress('正在思考…', 'thinking');
  }

  // ---------------------------------------------------------------- 事件

  function handleEvent(ev) {
    const t = ev.t;
    if (t === 'state_save_status') { showStateSaveWarning(ev.status); return; }

    // 全局事件（没有 convId）
    if (!ev.convId) {
      if (t === 'folder_order') {
        if (applyFolderOrder(ev.order)) renderList();
      } else if (t === 'conv_moved') {
        applyFolderChange(ev.id, ev.cwd);
        scheduleBootRefresh();
      } else if (t === 'conv_meta') {
        if (ev.id === S.convId && settingFields.some(field => ev[field] !== undefined)) {
          applyConversationMeta(ev);
        }
        if (typeof ev.pinned === 'boolean') {
          const request = pinRequests.get(ev.id);
          if (request) request.sawEvent = true;
          applyPinChange(ev.id, ev.pinned, ev.pinnedAt);
        }
        scheduleBootRefresh();
      } else if (t === 'conv_created' || t === 'conv_removed') {
        scheduleBootRefresh();
      }
      return;
    }

    // HTTP 已在显示新任务时，上一轮迟到的结束事件不能把新任务再次标为已结束。
    if (t === 'run_end' && ev.convId === S.convId && S.running &&
        Number.isFinite(ev.seq) && ev.seq <= S.live?.seq) return;
    // 任务状态是本机引擎的全局快照。即使前台切到另一对话，也要把结束原因交给通知栏。
    if ((t === 'run_start' || t === 'run_end') && ev.taskSnapshot) {
      notifyPageTask(t === 'run_start', ev.taskSnapshot);
    }
    if (t === 'run_start' || t === 'run_end' || (t === 'error' && listActivity.get(ev.convId) === 'running')) {
      const running = t === 'run_start';
      bootRequest?.runEvents.set(ev.convId, running);
      if (updateListActivity(ev.convId, running, !ev.stopped)) saveListActivity();
      for (const folder of S.boot?.folders || []) {
        const c = folder.conversations?.find(item => item.id === ev.convId);
        if (c) { c.running = running; if (!running) c.waiting = false; }
      }
      if (!S.convId) renderList();
    }
    // 列表页 / 其他对话：只刷新徽标
    if (!S.convId || ev.convId !== S.convId) {
      if (t === 'run_start' || t === 'run_end' || t === 'error' || t === 'permission' ||
          t === 'ask' || t === 'permission_resolved' || t === 'ask_resolved') {
        scheduleBootRefresh();
      }
      return;
    }

    // WebView 有时先交付 HTTP 快照，后交付其中已经包含的流式文字。
    if (Number.isFinite(ev.seq) && ev.seq <= S.live?.seq &&
        (t === 'delta' || t === 'web_activity' || (t === 'run_start' && ev.turnId && ev.turnId === S.live.turnId))) return;
    // 用户仍在读旧 DOM 时，增量只写进最新数据，回到底部时一起呈现。
    if (deferredBlocks && S.live && (t === 'delta' || t === 'web_activity' || t === 'block_start' || t === 'block_set' || t === 'tool_result')) {
      mergeLiveEvents(S, [ev], deferredBlocks);
      if (ev.block?.name === 'TodoWrite') updateTodosFromTool(ev.block.input);
      if (ev.block && isSubagentToolNameM(ev.block.name)) scheduleSubagentPollMobile(300);
      if (t !== 'delta' || ev.kind === 'thinking') syncProgressFromLive();
      else if (ev.kind === 'text') setRunProgress('', '');
      return;
    }

    switch (t) {
      case 'run_start': {
        separateFinishedTurn();
        S.running = true;
        if (S.todos && S.todos.every(t => t.status === 'completed')) {
          S.todos = null;
          renderTodoBar();
        }
        if (!ev.taskSnapshot) notifyPageTask(true);
        // 新消息的 user_echo 通常先到，先记下来，重建实时区时不能把它弄丢
        const pending = S.pendingEcho;
        S.pendingEcho = null;
        S.live = {
          turnId: ev.turnId,
          startedAt: ev.ts || Date.now(),
          users: pending ? [{ ...pending, afterBlocks: 0 }] : [],
          blocks: [], permission: null, ask: null
        };
        S.pendingPerm = null;
        S.pendingAsk = null;
        S.askSel = null;
        S.askOther = null;
        if (canReuseHistory(pending)) renderLiveTurn();
        else renderMessages();
        renderPanels();
        updateHeader();
        updateComposer();
        setRunProgress('正在思考…', 'thinking');
        startLivePolling();
        scheduleSubagentPollMobile(200);
        scheduleBootRefresh();
        break;
      }

      case 'user_echo': {
        const msg = ev.message || {};
        if (!msg.steer) separateFinishedTurn();
        let alreadyShown = false;
        if (S.running && S.live) {
          const users = S.live.users || (S.live.users = []);
          if (msg.id && users.some(u => u.id === msg.id)) break;
          const i = users.findIndex(u => u.optimistic && sameUserPayload(u, msg));
          if (i >= 0) {
            // 本地已经先画过这条消息，只把服务端的 id/时间补进去，不再插一个气泡
            users[i] = { ...msg, afterBlocks: users[i].afterBlocks || 0 };
            alreadyShown = true;
          } else {
            users.push({ ...msg, afterBlocks: (S.live.blocks || []).length });
          }
        } else if (S.pendingEcho && S.pendingEcho.optimistic && sameUserPayload(S.pendingEcho, msg)) {
          S.pendingEcho = msg;
          alreadyShown = true;
        } else {
          S.pendingEcho = msg;
        }
        if (!alreadyShown && !deferredBlocks) {
          const box = $('#liveTurn');
          if (box) {
            appendUserNodeWithTime(box, msg);
            maybeScroll();
          }
        }
        break;
      }

      case 'web_activity': {
        if (!S.live || (ev.turnId && S.live.turnId && ev.turnId !== S.live.turnId)) break;
        S.live.webActivity = ev.webActivity;
        const steps = ev.webActivity?.steps;
        if (!steps?.[steps.length - 1]?.native && ev.webActivity?.afterBlocks === S.live.blocks.length) {
          markLiveProcessBreak();
        }
        renderLiveWebActivity($('#liveTurn'));
        maybeScroll();
        break;
      }

      case 'block_start': {
        onBlockStart(ev);
        const b = ev.block || {};
        if (b.type === 'thinking') setRunProgress(progressForThinking(thinkingSnippet(b)), 'thinking');
        else if (b.type === 'tool_use') setRunProgress(progressForTool(b), 'tool');
        else if (b.type === 'text') setRunProgress('', '');
        break;
      }

      case 'block_set': {
        onBlockSet(ev);
        const ref = S.liveEls.get(ev.key);
        if (ref && ref.tool) setRunProgress(progressForTool(ref.tool._block), 'tool');
        if (ev.block && isSubagentToolNameM(ev.block.name)) scheduleSubagentPollMobile(300);
        break;
      }

      case 'delta': {
        const ref = S.liveEls.get(ev.key);
        if (!ref || !ref.textEl) break;
        if (ref.thinkingRow) {
          ref.text = (ref.text + (ev.text || '')).slice(0, 160);
          const preview = thinkingSnippet(ref);
          if (ref.textEl.textContent !== preview) ref.textEl.textContent = preview;
          setRunProgress(progressForThinking(preview), 'thinking');
          break;
        }
        if (ev.kind === 'text' && ref.text != null) {
          ref.text += ev.text || '';
          if (ref.block) ref.block.text = ref.text;
          scheduleMarkdownRender(ref);
        } else {
          ref.textEl.textContent += ev.text || '';
        }
        if (ev.kind === 'text') setRunProgress('', '');
        else if (ev.kind === 'thinking') {
          setRunProgress(progressForThinking(thinkingSnippet({ text: ref.textEl.textContent })), 'thinking');
        }
        maybeScroll();
        break;
      }

      case 'tool_result': {
        onToolResult(ev);
        const ref = S.liveEls.get('tool:' + ev.toolUseId);
        const name = (ref && ref.tool && ref.tool._block && ref.tool._block.name) || '工具';
        setRunProgress(
          (ev.isError ? '工具失败：' : '已完成 ') + name + '，等待下一步…',
          ev.isError ? 'wait' : 'thinking'
        );
        break;
      }

      case 'permission':
        S.pendingPerm = ev;
        renderPanels();
        setRunProgress('等待你的确认：' + (ev.toolName || '操作') + '…', 'wait');
        maybeScroll();
        break;

      case 'permission_resolved':
        if (S.pendingPerm?.requestId !== ev.requestId) break;
        finishPrompt(false);
        break;

      case 'ask': {
        const sameAsk = S.pendingAsk && S.pendingAsk.requestId === ev.requestId;
        S.pendingAsk = ev;
        if (!sameAsk) initAskState();
        else syncAskDeadline(ev);
        renderPanels();
        setRunProgress('等待你的回答…', 'wait');
        maybeScroll();
        break;
      }

      case 'ask_extend': {
        // 其他端（或本端请求成功后的广播）重置了倒计时
        if (!S.pendingAsk || S.pendingAsk.requestId !== ev.requestId) break;
        syncAskDeadline(ev);
        break;
      }

      case 'ask_resolved':
        showAskResult(ev);
        if (S.pendingAsk?.requestId !== ev.requestId) break;
        finishPrompt(true);
        if (ev.timeout) toast('长时间未回答，任务已停止');
        else if (ev.decide) toast('未选择，已交给模型判断');
        else if (ev.cancelled) toast('已跳过这个问题');
        else if (ev.auto) toast('已按推荐选项自动继续');
        break;

      case 'run_end': {
        const send = S.sends.get(ev.convId);
        if (send && send.posting) send.ended = true;
        const msgBox = $('#messages');
        const followLatest = msgBox && !readingHistory &&
          (msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight) < msgBox.clientHeight;
        S.running = false;
        S.pendingEcho = null;
        if (S.live) S.live.compacting = false;
        if (ev.stopped) {
          const meta = { stopped: true };
          if (Number.isFinite(ev.duration)) meta.duration = ev.duration;
          for (const k of ['usage', 'usagePeak', 'usageOffpeak', 'model', 'effort']) {
            if (ev[k]) meta[k] = ev[k];
          }
          ensureLive().stopMeta = meta;
        }
        showFinishedLiveTurn();
        if (!ev.taskSnapshot) notifyPageTask(false, null, ev.stopped ? 'stopped' :
          (ev.error || ev.isError ? 'failed' : ev.subtype === 'success' ? 'completed' : undefined));
        stopLivePolling();
        syncLiveCursor();
        closeStopConfirm();
        setRunProgress('', '');
        updateHeader();
        updateComposer();
        if (followLatest) maybeScroll();
        if (ev.stopped) toast('已停止');
        else if (ev.error) toast(ev.error, 'err');
        scheduleTailRefresh();
        refreshSubagentsMobile(true);
        scheduleSubagentPollMobile(200);
        scheduleBootRefresh();
        break;
      }

      case 'subagent_dirty':
        scheduleSubagentPollMobile(250);
        break;

      case 'error':
        if (S.live) S.live.compacting = false;
        setRunProgress('', '');
        toast(ev.message || '出错了', 'err');
        break;

      case 'compact_boundary': {
        recordLiveCompact(S.live, ev);
        if (S.live) S.live.compacting = false;
        const box = $('#liveTurn') || $('#messages');
        if (box) {
          const last = box.lastElementChild;
          if (!last || !last.classList.contains('compact-divider')) {
            box.appendChild(compactDividerNode());
          }
        }
        if (ev.post && S.conv) {
          S.conv.contextTokens = Number(ev.post) || S.conv.contextTokens;
          updateHeader();
        }
        setRunProgress('正在继续…', 'thinking');
        maybeScroll();
        break;
      }

      case 'status':
        if (ev.status === 'compacting') {
          const already = isCompactingMobile();
          if (S.live) S.live.compacting = true;
          if (!already) toast('正在压缩上下文…');
          setRunProgress('正在压缩上下文…', 'compact');
        } else {
          const wasCompacting = !!(S.live && S.live.compacting);
          if (S.live) S.live.compacting = false;
          if (wasCompacting || ev.compactResult) {
            if (ev.compactResult === 'failed') toast('自动压缩失败：' + String(ev.compactError || '上下文仍然超过模型上限').slice(0, 200), 'err');
            else if (ev.compactResult === 'success') toast('上下文已压缩');
            if (S.running) syncProgressFromLive();
            else setRunProgress('', '');
          }
        }
        break;

      default:
        break;
    }
  }

  /** 刷新只取尾部一页；如果用户已上滑加载更多，保留旧消息前缀，避免被截回 100 条。 */
  function mergeRefreshedConversation(data) {
    const old = S.conv;
    if (!old || !Array.isArray(old.messages) || !Array.isArray(data.messages)) return data;
    const oldStart = Number.isFinite(old.start) ? old.start : 0;
    const newStart = Number.isFinite(data.start) ? data.start : 0;
    if (newStart <= oldStart) return data;
    const keep = newStart - oldStart;
    if (keep <= 0 || keep > old.messages.length) return data;
    // 新旧窗口的边界必须对得上；否则说明转录被压缩/改写，直接整页替换更安全。
    if (keep < old.messages.length) {
      const prev = old.messages[keep];
      const next = data.messages[0];
      if (!prev || !next || messageKey(prev) !== messageKey(next)) return data;
    }
    data.messages = old.messages.slice(0, keep).concat(data.messages);
    data.start = oldStart;
    data.hasMore = oldStart > 0;
    return data;
  }

  let openingRequest = null;
  let snapshotRequest = null;
  let tailRefreshTimer = 0;
  let deferredRefresh = null;

  function scheduleTailRefresh() {
    const view = S.loadSeq;
    clearTimeout(tailRefreshTimer);
    tailRefreshTimer = setTimeout(() => {
      if (view !== S.loadSeq || !S.convId) return;
      // 已在途的快照可能早于本轮落盘，结束后必须再读一次。
      if (snapshotRequest?.view === view) snapshotRequest.refreshAfter = true;
      else refreshConversation();
    }, 700);
  }

  function beginSnapshot(resuming = false) {
    return { view: S.loadSeq, resuming, folder: currentFolderEvent, settings: { ...currentSettings }, events: [] };
  }

  function bufferSnapshotEvent(request, ev) {
    if (!request || request.view !== S.loadSeq || request.overflow) return;
    if (request.events.length >= 4096) { request.overflow = true; return; }
    request.events.push(ev);
  }

  // HTTP 历史和 SSE 并行到达。仅把快照之后的变化补进数据，避免重复派发通知或操作 DOM。
  function rebaseSnapshot(request, data) {
    if (data.id !== S.convId || !Array.isArray(data.messages)) throw new Error('对话数据不完整，请重试');
    rememberLiveSnapshot(data.live);
    if (request.folder !== currentFolderEvent && currentFolderEvent) data.cwd = currentFolderEvent.cwd;
    for (const field of settingFields) {
      const event = currentSettings[field];
      if (event && request.settings[field] !== event) data[field] = event.value;
    }
    if (!request.events.length) return;
    const live = data.live;
    const seq = live?.seq ?? data.streamSeq;
    const newer = request.events.filter(ev => !Number.isFinite(seq) || !Number.isFinite(ev.seq) || ev.seq > seq);
    if (!newer.length && !request.overflow) return;
    // 跨轮、旧版无序号或缓冲超限时沿用已收到的现场，再补读一次权威快照。
    if (request.overflow || !live || !Number.isFinite(seq) ||
        newer.some(ev => !Number.isFinite(ev.seq) || ev.t === 'run_start' || ev.t === 'run_end')) {
      if (!request.refreshAfter) scheduleTailRefresh();
      if (S.conv) return false;
      data.running = S.running;
      data.live = S.running ? S.live : null;
      if (data.live) { data.live.permission = S.pendingPerm; data.live.ask = S.pendingAsk; }
      return;
    }
    mergeLiveEvents(data, newer);
  }

  function mergeLiveEvents(data, events, byKey) {
    const live = data.live;
    const blocks = live.blocks || (live.blocks = []);
    if (!byKey) byKey = new Map(blocks.map(b => [b.key, b]));
    for (const ev of events) {
      const block = byKey.get(ev.key);
      if (ev.t === 'web_activity') {
        if (!ev.turnId || !live.turnId || ev.turnId === live.turnId) live.webActivity = ev.webActivity;
      } else if (ev.t === 'block_start' && !block) {
        const next = { key: ev.key, ...ev.block };
        blocks.push(next);
        byKey.set(ev.key, next);
      } else if (ev.t === 'delta' && block && (ev.kind === 'text' || ev.kind === 'thinking')) {
        const text = (block.text || block.thinking || '') + (ev.text || '');
        block.text = ev.kind === 'thinking' ? text.slice(0, 160) : text;
      } else if (ev.t === 'block_set' && block) {
        Object.assign(block, ev.block);
      } else if (ev.t === 'tool_result') {
        const tool = byKey.get('tool:' + ev.toolUseId);
        if (tool) Object.assign(tool, { result: ev.content, isError: !!ev.isError, done: true });
        const card = byKey.get('tool:' + (ev.imageCardKey || ev.toolUseId));
        if (card && ev.images?.length) card.images = ev.images;
      } else if (ev.t === 'user_echo') {
        (live.users = live.users || []).push({ ...ev.message, afterBlocks: blocks.length });
      } else if (ev.t === 'permission' || ev.t === 'permission_resolved') live.permission = S.pendingPerm;
      else if (ev.t === 'ask' || ev.t === 'ask_resolved') {
        if (ev.t === 'ask_resolved') recordAskResult(live, ev, live.ask);
        live.ask = S.pendingAsk;
      } else if (ev.t === 'status') {
        if (ev.status === 'compacting') live.compacting = true;
        else live.compacting = false;
      } else if (ev.t === 'compact_boundary') {
        recordLiveCompact(live, ev);
        live.compacting = false;
        if (ev.post) data.contextTokens = Number(ev.post);
      }
      live.seq = ev.seq;
    }
  }

  function refreshConversation(resuming = false) {
    if (!S.convId) return;
    // 补页结束后合并刷新，不让最新一页改动尚在使用的 before 游标。
    if (S.loadingOlder) {
      deferredRefresh = { view: S.loadSeq, resuming: resuming || deferredRefresh?.resuming };
      return;
    }
    const view = S.loadSeq;
    // 回前台会取更多历史，同一页面的普通刷新可以等这次结果。
    if (snapshotRequest?.view === view && (!resuming || snapshotRequest.resuming))
      return snapshotRequest.promise;
    const id = S.convId;
    const request = beginSnapshot(resuming);
    snapshotRequest = request;
    const wasRunning = S.running;
    const loaded = S.conv?.messages?.length ?? 30;
    const limit = Math.min(200, resuming ? Math.max(60, loaded + 40) : Math.max(30, loaded + 10));
    request.promise = api('/api/conversation?id=' + encodeURIComponent(id) +
      '&limit=' + limit + '&light=1' + MOBILE_COMPACT, { timeout: resuming ? 15000 : 30000 }).then(data => {
      if (snapshotRequest !== request || S.loadSeq !== view || id !== S.convId) return;
      if (S.loadingOlder) { refreshConversation(resuming); return; }
      if (rebaseSnapshot(request, data) === false) return;
      if (resuming && !data.running) {
        closeStopConfirm();
        if (wasRunning) notifyPageTask(false);
      }
      mergeRefreshedConversation(data);
      renderConversation(data, !!S.conv);
      if (resuming && !document.hidden) S.needsResumeSync = false;
    }).catch(() => { /* 下次事件再试 */ }).finally(() => {
      if (snapshotRequest !== request) return;
      snapshotRequest = null;
      if (request.refreshAfter && view === S.loadSeq) void refreshConversation();
    });
    return request.promise;
  }

  // 电脑端和手机端同时打开同一对话时，SSE 偶尔会静默丢事件。
  // 对话打开期间用很轻的 limit=1 轮询兜底：发现远端开始/结束或历史条数变化就整页对齐。
  let convSyncTimer = null;
  let statePollRequest = null;
  let currentFolderEvent = null;

  // 只有实际收到过的完整快照可用于条件轮询；SSE 局部合并不能充当一次完整读取。
  const liveSnapshotSequences = new WeakMap();
  function rememberLiveSnapshot(live, current = live) {
    if (typeof live?.turnId === 'string' && live.turnId && Number.isSafeInteger(live.seq) && live.seq >= 0 &&
        Array.isArray(live.users) && Array.isArray(live.blocks)) liveSnapshotSequences.set(current, live.seq);
  }

  async function readPolledState(stateOnly = false) {
    if (statePollRequest) return;
    const conversation = S.conv;
    const stream = S.es;
    const eventRevision = currentEventRevision;
    const live = S.live;
    const known = !stateOnly && S.running && !S.needsResumeSync && !snapshotRequest?.resuming &&
      conversation?.id === S.convId && live && liveSnapshotSequences.has(live) &&
      liveSnapshotSequences.get(live) === live.seq
      ? '&stableCompact=1&knownTurnId=' + encodeURIComponent(live.turnId) + '&knownSeq=' + live.seq : '';
    const request = api('/api/conversation?id=' + encodeURIComponent(S.convId) +
      '&limit=1&light=1' + MOBILE_COMPACT + (stateOnly ? '&stateOnly=1' : '&liveOnly=1' + known), { timeout: 8000 });
    statePollRequest = request;
    try {
      const data = await request;
      if (statePollRequest === request && S.conv === conversation && S.es === stream &&
          currentEventRevision === eventRevision && data.id === S.convId && typeof data.running === 'boolean') {
        return data;
      }
    } finally {
      if (statePollRequest === request) statePollRequest = null;
    }
  }

  function startConvSync() {
    if (convSyncTimer) return;
    convSyncTimer = setInterval(pollConversationState, 2000);
  }

  function stopConvSync() {
    if (convSyncTimer) clearInterval(convSyncTimer);
    convSyncTimer = null;
    statePollRequest = null;
  }

  async function pollConversationState() {
    if (!S.convId || !S.conv || document.hidden) return;
    if (S.loadingOlder || S.sending) return;
    // 运行中已有 1.8 秒的实时快照轮询兜底，这里不再用同样的接口重复请求。
    if (S.running && livePollTimer) return;
    // 本地正在跑且 SSE 有事件时，实时区已经够用，不额外拉历史。
    if (S.running && Date.now() - lastSseAt < 4000) return;
    try {
      const data = await readPolledState(!S.running);
      if (!data) return;
      if (data.cwd && data.cwd !== S.conv.cwd) {
        applyFolderChange(S.convId, data.cwd);
        scheduleBootRefresh();
      }
      const remoteRunning = !!data.running;
      const localRunning = !!S.running;
      const localTotal = Number(S.conv && S.conv.total) || 0;
      const remoteTotal = Number(data.total) || 0;
      const changed = remoteRunning !== localRunning ||
        (!remoteRunning && !localRunning && remoteTotal !== localTotal) ||
        (remoteRunning && localRunning && remoteTotal > localTotal &&
          Date.now() - lastSseAt > 4000);
      if (changed) await refreshConversation();
    } catch { /* 下次再试 */ }
  }

  // 回到前台/重新聚焦时强制对齐一次服务器状态。
  // 手机 WebView 在后台会暂停页面，run_end 可能整条丢掉；只靠 SSE/轮询恢复会让
  // S.running/S.live 停在旧任务上，之后发的新消息就被当成插话挂到已完成任务底部。
  function resumeSync(force = false) {
    if (!S.convId || document.hidden) return;
    if (snapshotRequest?.view === S.loadSeq && snapshotRequest.resuming) return snapshotRequest.promise;
    if (!force && Date.now() - (S.lastResumeSyncAt || 0) < 1200) return;
    S.lastResumeSyncAt = Date.now();
    return refreshConversation(true);
  }

  // SSE 在手机网络/内置 Tailscale 代理上偶尔会「连接还在、事件不到」，
  // 又不会触发 onerror。运行中额外轮询实时快照，保证阶段总结和状态能更新。
  let livePollTimer = null;
  let lastLiveSeq = -1;
  let lastLiveTurn = null;
  let lastSseAt = 0;
  let currentEventRevision = 0;

  function stopLivePolling() {
    if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; }
    statePollRequest = null;
    lastLiveSeq = -1;
    lastLiveTurn = null;
  }

  function startLivePolling() {
    if (livePollTimer) return;
    livePollTimer = setInterval(pollLiveSnapshot, 1800);
    pollLiveSnapshot();
  }

  async function pollLiveSnapshot() {
    if (!S.convId || !S.running || document.hidden) return;
    // SSE 还在正常推事件时不重复重建 DOM；超过 4 秒没事件才启用轮询兜底
    if (Date.now() - lastSseAt < 4000) return;
    try {
      const data = await readPolledState();
      if (!data) return;
      if (!data.running) {
        if (S.running) {
          S.running = false;
          notifyPageTask(false);
          stopLivePolling();
          syncLiveCursor();
          showFinishedLiveTurn();
          closeStopConfirm();
          setRunProgress('', '');
          updateHeader();
          updateComposer();
          refreshConversation();
        }
        return;
      }
      // 隐藏增量不会改变实时区。保留已核对的完整快照序号，仅在上下文用量变化时更新标题栏。
      if (data.unchanged && !data.live && S.conv && data.contextTokens > 0 &&
          data.contextTokens !== S.conv.contextTokens) {
        S.conv.contextTokens = data.contextTokens;
        updateHeader();
      }
      const live = data.live;
      if (!live) return;
      if (live.ask && live.ask.requestId === S.pendingAsk?.requestId) syncAskDeadline(live.ask);
      const seq = Number.isFinite(live.seq) ? live.seq : -1;
      if (seq >= 0 && seq === S.live?.seq && live.turnId === S.live.turnId) {
        // SSE 已合并到同一序号，首次用完整响应核对后才允许后续省略。
        rememberLiveSnapshot(live, S.live);
        return;
      }
      if (seq >= 0 && seq === lastLiveSeq && live.turnId === lastLiveTurn) return;
      lastLiveSeq = seq;
      lastLiveTurn = live.turnId;

      const oldPerm = S.pendingPerm;
      const oldAsk = S.pendingAsk;
      S.running = true;
      rememberLiveSnapshot(live);
      S.live = live;
      S.pendingPerm = live.permission || null;
      S.pendingAsk = live.ask || null;
      if (data.contextTokens > 0 && S.conv) S.conv.contextTokens = data.contextTokens;

      // 只按 requestId 判断有没有变化：SSE 事件和轮询快照的字段不完全一样，
      // 整对象比较会永远“不相等”，导致每秒重建弹窗、输入框失焦、输入法被收起。
      const oldPermId = oldPerm && oldPerm.requestId;
      const newPermId = S.pendingPerm && S.pendingPerm.requestId;
      const oldAskId = oldAsk && oldAsk.requestId;
      const newAskId = S.pendingAsk && S.pendingAsk.requestId;
      const askChanged = oldAskId !== newAskId;
      if (askChanged) {
        if (S.pendingAsk) initAskState();
        else { S.askSel = null; S.askOther = null; }
      }
      if (oldPermId !== newPermId || askChanged) renderPanels();
      if (readingHistory || S.needsHistoryRender) {
        deferHistoryRender();
      } else {
        const procOpen = S.liveProcessEl?.open;
        renderLiveTurn();
        if (procOpen && S.liveProcessEl) S.liveProcessEl.open = true;
      }
      updateHeader();
      updateComposer();
      syncProgressFromLive();
      maybeScroll();
    } catch { /* 下次再试，SSE 正常时不受影响 */ }
  }

  let olderRetryAt = 0;
  // 自动补页链还在继续：两页之间的 80ms 里按钮也要保持“正在加载”，否则会来回闪。
  let olderChainPending = false;
  const OLDER_PAGE_LIMIT = 30;

  function olderUiBusy() {
    return S.loadingOlder || olderChainPending;
  }

  /** 加载中统一禁用按钮；自动补页和手动点击都走这里，避免按钮被重建成可点状态。 */
  function setOlderButtonsLoading(loading) {
    const box = $('#messages');
    if (!box) return;
    for (const btn of box.querySelectorAll('.load-older')) {
      btn.disabled = !!loading;
      btn.textContent = loading ? '正在加载更早消息…' : '↑ 加载更早消息';
      btn.classList.toggle('loading', !!loading);
    }
  }

  /** 每次从 DOM 现取按钮：加载期间可能有实时事件重建了消息区，旧引用已经脱离文档。 */
  function resetOlderButton(box, hasMore) {
    const btn = box.querySelector('.load-older');
    if (!btn) return;
    const before = box.scrollHeight, top = box.scrollTop;
    btn.disabled = false;
    btn.classList.remove('loading');
    btn.textContent = '↑ 加载更早消息';
    if (!hasMore) btn.remove();
    const shrink = before - box.scrollHeight;
    // 移除按钮后浏览器可能已把 scrollTop 限制到新底部，用原位置避免重复扣减。
    if (shrink > 0) box.scrollTop = Math.max(0, top - shrink);
  }

  /** 上滑接近顶部时，按 before 游标补更早的一页；提前一屏开始取，快速滑动时不至于停在顶部等。 */
  async function loadOlderMessages(manual = false, limit = OLDER_PAGE_LIMIT) {
    if (!S.convId || !S.conv || !S.conv.hasMore || S.loadingOlder
        || (!manual && Date.now() < olderRetryAt)) return;
    if (manual) olderBoundaryHit = false;
    S.loadingOlder = true;
    const view = S.loadSeq;
    const convId = S.convId;
    const startAt = S.conv.start || 0;
    const box = $('#messages');
    const startH = box.scrollHeight;
    setOlderButtonsLoading(true);
    // 极窄屏/大字号下提示文字可能换行，按钮变高会把内容顶下去；先把滚动位置补回来。
    const grown = box.scrollHeight - startH;
    if (grown > 0) box.scrollTop += grown;
    try {
      const data = await api('/api/conversation?id=' + encodeURIComponent(convId) +
        '&limit=' + limit + '&before=' + encodeURIComponent(startAt) +
        '&light=1' + MOBILE_COMPACT, { timeout: 30000 });
      // 重新进入同一对话也会更换页面代次，旧历史页不能拼到新页面上。
      if (view !== S.loadSeq || !S.conv
          || (S.conv.start || 0) !== startAt) return;
      olderRetryAt = 0;
      const older = data.messages || [];
      if (!older.length) {
        // 服务端已经到底：把已经失效的按钮收掉，别让用户点一个永远没反应的按钮。
        S.conv.hasMore = false;
        olderChainPending = false;
        resetOlderButton(box, false);
        return;
      }
      // 这一页出现普通用户消息：积够 1.4 屏之前也先停在上一轮任务边界。
      olderBoundaryHit = older.some(m => m && m.role === 'user' && !m.steer);
      const oldMessages = S.conv.messages || [];
      // DOM 和消息数组对不上（后台同步只换了数组）时退回整段重建，避免增量插入后错位。
      const domReady = !S.needsHistoryRender && renderedBase === oldMessages.length
        && renderedFirstId === messageKey(oldMessages[0]);
      S.conv.messages = older.concat(oldMessages);
      S.conv.start = Number.isFinite(data.start)
        ? data.start
        : Math.max(0, startAt - older.length);
      S.conv.hasMore = !!data.hasMore;
      S.conv.total = Number.isFinite(data.total) ? data.total : S.conv.messages.length;
      // 先把按钮恢复成正常文案：锚点高度要和最终布局一致，避免多算按钮换行的高度。
      resetOlderButton(box, S.conv.hasMore);
      // 用“现在”的滚动位置做锚点，而不是请求发出时的位置：
      // 加载期间用户可能继续上滑，用旧位置会把页面往下拽一小段。
      const anchor = { h: box.scrollHeight, top: box.scrollTop };
      const following = !readingHistory && anchor.h - anchor.top - box.clientHeight <= 2;
      if (domReady && box.querySelector(':scope > .msg, :scope > .compact-divider')) {
        prependOlderMessages(box, older, anchor);
      } else {
        renderMessages(false, anchor);
      }
      // 补页请求期间可能已返回底部，不能重新锁定为阅读历史。
      if (following) readingHistory = false;
      // 仍然停在顶部就继续补下一页，直到可以正常往上滚。
      // 续页期间按钮保持“正在加载”，等整条补页链结束再恢复文案，避免两页之间闪一下。
      const willPump = S.conv.hasMore && !olderBoundaryHit
        && box.scrollTop <= olderPumpDistance(box);
      olderChainPending = willPump;
      // 续页时按钮保持“正在加载”；文案变化在极窄屏可能换行，按高度差补回滚动位置。
      const uiH = box.scrollHeight;
      setOlderButtonsLoading(willPump);
      const uiGrown = box.scrollHeight - uiH;
      if (uiGrown) {
        box.scrollTop = Math.max(0, box.scrollTop + uiGrown);
        lastScrollTop = box.scrollTop;
      }
      if (willPump) scheduleOlderPump(80);
    } catch (e) {
      if (view !== S.loadSeq) return;
      // 网络差时滚动会持续触发补页，失败后短暂退避，避免每帧都发请求。
      olderRetryAt = Date.now() + 2500;
      olderChainPending = false;
      toast('加载更早消息失败：' + e.message, 'err');
      resetOlderButton(box, !!S.conv.hasMore);
    } finally {
      if (view === S.loadSeq) {
        S.loadingOlder = false;
        if (deferredRefresh?.view === view) {
          const { resuming } = deferredRefresh;
          deferredRefresh = null;
          void refreshConversation(resuming);
        }
      }
    }
  }

  // ---------------------------------------------------------------- 面板

  // 同一条提问/权限被重复推送（实时快照、断线重连、回到前台）时不要重建面板：
  // 重建会移除正在输入的输入框，手机系统输入法随之收起，下一次点击很容易误触
  // 「跳过/提交」。只有 requestId 变了（新问题）才重新渲染。
  let panelsKey = '';

  function renderPanels() {
    const box = $('#panels');
    const perm = S.pendingPerm;
    const ask = S.pendingAsk;
    const key = (perm ? 'p:' + (perm.requestId || '') : '') + '|' +
      (ask ? 'a:' + (ask.requestId || '') : '');
    if ((perm || ask) && key === panelsKey && box.childElementCount) {
      updateHeader();
      return;
    }
    panelsKey = key;
    box.innerHTML = '';
    clearAskTimer();
    if (perm) box.appendChild(permPanel(perm));
    if (ask) box.appendChild(askPanel(ask));
    updateHeader();
  }

  function permPanel(ev) {
    const isPlan = ev.toolName === 'ExitPlanMode';
    const d = el('div', 'panel perm');
    const ttl = el('div', 'panel-ttl');
    ttl.innerHTML = isPlan
      ? '计划已就绪，开始执行？'
      : `Claude 请求使用 <b>${escapeHtml(ev.toolName || '工具')}</b>`;
    d.appendChild(ttl);

    const plan = ev.input && (ev.input.plan || ev.input.planText || ev.input.planMarkdown);
    const pre = el('pre');
    pre.textContent = isPlan && typeof plan === 'string' && plan ? plan : pretty(ev.input);
    d.appendChild(pre);

    const actions = el('div', 'panel-actions');
    const deny = el('button', 'btn danger', isPlan ? '继续修改' : '拒绝');
    const allow = el('button', 'btn primary', isPlan ? '开始执行' : '允许');
    deny.type = 'button';
    allow.type = 'button';
    deny.onclick = () => respondPermission(false, isPlan
      ? '用户希望先继续修改计划，请不要开始执行。'
      : '用户在手机上拒绝了该操作');
    allow.onclick = () => respondPermission(true, '');
    actions.append(deny, allow);
    d.appendChild(actions);
    return d;
  }

  // 用户操作提问面板（点击、输入、滑动）时，自动继续/自动暂停倒计时重置。
  // 倒计时实际由服务端计时，这里同时调用 /api/ask/extend 让服务端重新计时。
  let askClock = null;

  function noteAskActivity() {
    if (!S.pendingAsk || !S.convId || !askClock) return;
    const ev = S.pendingAsk;
    const clock = askClock;
    const id = S.convId;
    const now = Date.now();
    // 由服务端确认后重置倒计时；请求做节流，避免连续打字每个键都发一次。
    if (clock.extending || now - clock.extendAt < 1200) return;
    clock.extendAt = now;
    clock.extending = true;
    api('/api/ask/extend', {
      method: 'POST',
      body: JSON.stringify({ id, requestId: ev.requestId }),
      timeout: 6000
    }).then(data => {
      if (S.convId === id && S.pendingAsk?.requestId === ev.requestId && askClock === clock) syncAskDeadline(data);
    }).catch(() => { /* 下次操作再试 */ })
      .finally(() => { clock.extending = false; });
  }

  /** 重连/刷新拿到服务端快照时，只在服务端时间更晚时延长，避免把刚重置的倒计时改回去。 */
  function syncAskDeadline(data = S.pendingAsk) {
    const deadline = S.pendingAsk.major ? data.cancelAt : data.autoAt;
    if (askClock && deadline > askClock.deadline) askClock.deadline = deadline;
  }

  function initAskState() {
    askClock = { deadline: 0, extendAt: 0, extending: false };
    if (!S.pendingAsk) {
      S.askSel = null;
      S.askOther = null;
      return;
    }
    S.askSel = S.pendingAsk.questions.map(() => new Set());
    S.askOther = S.pendingAsk.questions.map(() => '');
  }

  function askPanel(ev) {
    const d = el('div', 'panel');
    d.appendChild(el('div', 'panel-ttl', 'Claude 想确认一下'));
    if (!S.askSel || S.askSel.length !== ev.questions.length) initAskState();

    const actions = el('div', 'panel-actions');
    const skip = el('button', 'btn', '跳过');
    const ok = el('button', 'btn primary', '提交');
    skip.type = 'button';
    ok.type = 'button';
    // 每个问题都要有选项或自定义答案，「提交」才可点；没选完保持灰色禁用。
    const syncAskSubmit = () => {
      ok.disabled = !ev.questions.every((q, i) => {
        const sel = S.askSel && S.askSel[i];
        const other = ((S.askOther && S.askOther[i]) || '').trim();
        return (sel && sel.size > 0) || !!other;
      });
    };

    ev.questions.forEach((q, qi) => {
      const qd = el('div', 'q');
      qd.appendChild(el('div', 'q-title', q.question || ''));
      if (q.multiSelect) qd.appendChild(el('div', 'q-hint', '可多选'));

      const opts = el('div', 'q-opts');
      opts.addEventListener('pointermove', e => {
        if (e.pointerType === 'mouse') noteAskActivity();
      }, { passive: true });
      const list = Array.isArray(q.options) ? q.options : [];
      list.forEach(opt => {
        const b = el('button', 'q-opt');
        b.type = 'button';
        b.innerHTML = `<div class="lbl">${escapeHtml(opt.label || '')}</div>` +
          (opt.description ? `<div class="desc">${escapeHtml(opt.description)}</div>` : '');
        if (S.askSel[qi].has(opt.label)) b.classList.add('sel');
        b.onclick = () => {
          if (q.multiSelect) {
            if (S.askSel[qi].has(opt.label)) S.askSel[qi].delete(opt.label);
            else S.askSel[qi].add(opt.label);
          } else if (S.askSel[qi].has(opt.label)) {
            // 再点一次已选项＝取消；这样才能清掉预设项后直接输入自己的答案
            S.askSel[qi].delete(opt.label);
          } else {
            S.askSel[qi] = new Set([opt.label]);
          }
          [...opts.children].forEach((child, ci) => {
            child.classList.toggle('sel', S.askSel[qi].has((list[ci] || {}).label));
          });
          syncAskSubmit();
        };
        opts.appendChild(b);
      });
      qd.appendChild(opts);

      const other = el('input', 'q-other');
      other.placeholder = '其他答案（可选，也可以直接输入）';
      other.value = (S.askOther && S.askOther[qi]) || '';
      other.oninput = () => {
        S.askOther[qi] = other.value;
        syncAskSubmit();
      };
      qd.appendChild(other);
      d.appendChild(qd);
    });

    const note = el('div', 'panel-note');
    note.id = 'askCountdown';
    d.appendChild(note);

    skip.onclick = () => submitAsk(true);
    ok.onclick = () => submitAsk(false);
    actions.append(skip, ok);
    d.appendChild(actions);
    syncAskSubmit();

    // 点击选项/按钮、输入文字、滑动问题面板都算正在操作，重置倒计时
    const onAct = () => noteAskActivity();
    d.addEventListener('pointerdown', onAct, { passive: true });
    d.addEventListener('input', onAct);
    d.addEventListener('keydown', onAct);

    startAskCountdown(ev, note);
    return d;
  }

  function clearAskTimer() {
    if (S.askTimer) {
      clearInterval(S.askTimer);
      S.askTimer = null;
    }
  }

  function startAskCountdown(ev, node) {
    clearAskTimer();
    syncAskDeadline(ev);
    const tick = () => {
      if (!askClock.deadline) return;
      const left = Math.max(0, Math.ceil((askClock.deadline - Date.now()) / 1000));
      node.innerHTML = ev.major
        ? `跳过后由模型判断。<b>${left}</b> 秒未回答，任务会停在这里`
        : ev.questions.some(q => q.multiSelect)
          ? `<b>${left}</b> 秒未回答将由模型判断`
          : `约 <b>${left}</b> 秒后自动按推荐选项继续`;
      // 问题解决时统一清理定时器，归零后仍可接收另一端迟到的续时。
    };
    tick();
    S.askTimer = setInterval(tick, 1000);
  }

  function finishPrompt(ask) {
    if (ask) {
      S.pendingAsk = null;
      S.askSel = null;
      S.askOther = null;
    } else {
      S.pendingPerm = null;
    }
    renderPanels();
    if (S.pendingAsk || S.pendingPerm) syncProgressFromLive();
    else setRunProgress('正在继续…', 'thinking');
  }

  function confirmPromptReply(reply) {
    if (reply?.ok === true) return;
    // 请求可能已在另一端处理；按服务端现场核对，不重发或丢掉尚未提交的答案。
    void refreshConversation();
    throw new Error('未收到有效确认，正在核对对话状态');
  }

  async function respondPermission(allow, message) {
    const ev = S.pendingPerm;
    const id = S.convId;
    if (!ev || !id) return;
    const isCurrent = () => S.convId === id && S.pendingPerm?.requestId === ev.requestId;
    const buttons = [...$('#panels').querySelectorAll('button')];
    buttons.forEach(b => { b.disabled = true; });
    try {
      const reply = await api('/api/permission', {
        method: 'POST',
        body: JSON.stringify({
          id, requestId: ev.requestId, allow, message
        })
      });
      if (!isCurrent()) return;
      confirmPromptReply(reply);
      finishPrompt(false);
    } catch (e) {
      if (!isCurrent()) return;
      buttons.forEach(b => { b.disabled = false; });
      toast(e.message, 'err');
    }
  }

  async function submitAsk(cancel) {
    const ev = S.pendingAsk;
    const id = S.convId;
    if (!ev || !id) return;
    const isCurrent = () => S.convId === id && S.pendingAsk?.requestId === ev.requestId;

    let answers = null;
    if (!cancel) {
      answers = Object.create(null);
      for (let i = 0; i < ev.questions.length; i++) {
        const q = ev.questions[i];
        const sel = [...((S.askSel && S.askSel[i]) || [])];
        const other = ((S.askOther && S.askOther[i]) || '').trim();
        let value = sel.join(', ');
        if (other) value = value ? `${value}, ${other}` : other;
        if (!value) {
          toast('每个问题都选一个选项，或直接输入答案', 'err');
          return;
        }
        answers[q.question] = value;
      }
    }

    const buttons = [...$('#panels').querySelectorAll('button')];
    buttons.forEach(b => { b.disabled = true; });
    try {
      const reply = await api('/api/ask', {
        method: 'POST',
        body: JSON.stringify({
          id, requestId: ev.requestId, answers, cancel: !!cancel
        })
      });
      if (!isCurrent()) return;
      confirmPromptReply(reply);
      if (!cancel) showAskResult({ ...ev, answers });
      finishPrompt(true);
      if (cancel) toast('已跳过这个问题');
    } catch (e) {
      if (!isCurrent()) return;
      buttons.forEach(b => { b.disabled = false; });
      toast(e.message, 'err');
    }
  }

  // ---------------------------------------------------------------- 图片

  const MAX_PENDING_IMAGES = 8;

  function renderPendingImages() {
    const box = $('#pendingImages');
    box.innerHTML = '';
    box.hidden = S.pendingImages.length === 0;
    S.pendingImages.forEach((img, i) => {
      const d = el('div', 'pending-img');
      const im = el('img');
      im.src = img.preview;
      im.alt = '';
      im.onclick = () => {
        // 只在输入框这一批待发图片里切换
        openImageViewer(img.preview, S.pendingImages.map(x => x.preview), i);
      };
      d.appendChild(im);
      if (S.pendingImages.length > 1) {
        const num = el('span', 'attach-num');
        num.appendChild(el('span', null, String(i + 1)));
        d.appendChild(num);
      }
      const b = el('button');
      b.innerHTML = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6m0-6L3 9"/></svg>';
      b.type = 'button';
      b.title = '';
      b.setAttribute('aria-label', '移除');
      b.onclick = () => {
        S.pendingImages.splice(i, 1);
        renderPendingImages();
        updateSendState();
        if (S.convId) { saveDraft(S.convId); persistDraftNow(S.convId, true); }
      };
      d.appendChild(b);
      box.appendChild(d);
    });
  }

  function renderPendingRefs() {
    const box = $('#pendingRefs');
    box.innerHTML = '';
    box.hidden = S.pendingRefs.length === 0;
    S.pendingRefs.forEach(ref => {
      const chip = el('span', 'ref-chip');
      const label = el('span', 'lbl', '引用：' + (ref.title || '未命名对话'));
      const x = el('button', null, '×');
      x.type = 'button';
      x.title = '';
      x.setAttribute('aria-label', '移除引用');
      x.onclick = () => {
        S.pendingRefs = S.pendingRefs.filter(r => r.id !== ref.id);
        S.refSel.delete(ref.id);
        renderPendingRefs();
        updateSendState();
      };
      chip.append(label, x);
      box.appendChild(chip);
    });
  }

  // APP 草稿桥在切换 LAN / Tailscale 后仍能找到同一位置。按链接首位分组，
  // 写入时只读写这一组，删除对话时可一并清理。网页端沿用同源存储。
  const mobilePositionFallback = new Map();
  function mobilePositionKey(owner, linkId) { return 'quote-links.' + owner + '.' + linkId[0]; }
  const mobileQuoteBuckets = '0123456789abcdefl'; // 十六进制链接 ID 和 legacy.* 链接
  function localMobileQuoteLinks(key) { return mobilePositionFallback.get(key) || draftRawRead(key) || {}; }
  function saveMobileQuoteLinks(key, links) {
    if (draftRawWrite(key, links)) mobilePositionFallback.delete(key);
    else mobilePositionFallback.set(key, links);
  }

  const mobileQuoteUpload = new Map(), scannedMobileQuoteOwners = new Set();
  let mobileQuoteScan, mobileQuoteUploadTimer, mobileQuoteUploading = false, mobileQuoteRetry = 2000;

  function queueMobileQuotePosition(record) {
    mobileQuoteUpload.set(record.owner + '/' + record.linkId, record);
    scheduleMobileQuoteUpload();
  }

  async function uploadMobileQuoteBatch(batch) {
    let accepted;
    try {
      const result = await api('/api/quote-positions', { method: 'POST',
        body: JSON.stringify({ records: batch.map(([, record]) => record) }) });
      if (!result.ok || !Array.isArray(result.accepted)) throw new Error('未收到引用位置的保存回执');
      accepted = result.accepted;
    } catch (error) {
      if (error.status !== 400) throw error;
      // 损坏的旧条目不能阻塞同批其它会话；旧记录仍保留在设备里。
      if (batch.length > 1) {
        const half = Math.floor(batch.length / 2);
        await uploadMobileQuoteBatch(batch.slice(0, half));
        await uploadMobileQuoteBatch(batch.slice(half));
        return;
      }
    }
    for (const [key, record] of batch) {
      if (mobileQuoteUpload.get(key) !== record) continue;
      mobileQuoteUpload.delete(key);
      if (record.replaceLoc && accepted?.includes(record.linkId)) {
        const bucket = mobilePositionKey(record.owner, record.linkId);
        const links = localMobileQuoteLinks(bucket);
        const item = links[record.linkId];
        if (item?.replaceLoc && JSON.stringify(item.loc) === JSON.stringify(record.loc)) {
          delete item.replaceLoc;
          saveMobileQuoteLinks(bucket, links);
        }
      }
    }
  }

  function scheduleMobileQuoteUpload(delay = 100) {
    if (!mobileQuoteUpload.size || mobileQuoteUploading || mobileQuoteUploadTimer) return;
    mobileQuoteUploadTimer = setTimeout(async () => {
      mobileQuoteUploadTimer = null;
      mobileQuoteUploading = true;
      try {
        while (mobileQuoteUpload.size) {
          await uploadMobileQuoteBatch([...mobileQuoteUpload.entries()].slice(0, 32));
          mobileQuoteRetry = 2000;
        }
      } catch {
        mobileQuoteRetry = Math.min(60000, mobileQuoteRetry * 2);
      } finally {
        mobileQuoteUploading = false;
        scheduleMobileQuoteUpload(mobileQuoteRetry);
      }
    }, delay);
  }

  function scanMobileQuotePositions(owners) {
    if (mobileQuoteScan) return;
    const pending = [...owners].filter(owner => !scannedMobileQuoteOwners.has(owner));
    if (!pending.length) return;
    mobileQuoteScan = (async () => {
      // 新 APK 一次列出已有的引用键。旧桥或目录读取失败时仍分片探测，不能漏掉旧引用。
      const native = nativeDraftStore();
      let existing;
      if (native && typeof AndroidDownloads.listQuoteBuckets === 'function') {
        try {
          const keys = JSON.parse(AndroidDownloads.listQuoteBuckets(JSON.stringify(pending)));
          if (Array.isArray(keys) && keys.every(key => typeof key === 'string')) existing = new Set(keys);
        } catch { /* 兼容暂时不可用的原生桥 */ }
      } else if (!native) {
        existing = new Set(Object.keys(localStorage).filter(k => k.startsWith(DRAFT_LS_PREFIX + 'quote-links.'))
          .map(k => k.slice(DRAFT_LS_PREFIX.length)));
      }
      for (const owner of pending) {
        const prefix = 'quote-links.' + owner + '.';
        let read = false;
        for (const bucket of mobileQuoteBuckets) {
          const key = prefix + bucket;
          if (existing && !existing.has(key) && !mobilePositionFallback.has(key)) continue;
          read = true;
          for (const [linkId, item] of Object.entries(localMobileQuoteLinks(key))) {
            if (owners.has(item?.sourceId) && (item.anchor || item.loc)) {
              queueMobileQuotePosition({ owner, sourceId: item.sourceId, linkId, anchor: item.anchor, loc: item.loc,
                ...(item.replaceLoc && { replaceLoc: true }) });
            }
          }
        }
        scannedMobileQuoteOwners.add(owner);
        if (native && read) await new Promise(resolve => setTimeout(resolve, 0));
      }
    })().catch(() => {}).finally(() => { mobileQuoteScan = null; });
  }

  function rememberMobileQuotePositions(owner, quotes) {
    for (const q of quotes) {
      if ((!q.anchor && !q.loc) || !q.linkId) continue;
      const key = mobilePositionKey(owner, q.linkId);
      const links = localMobileQuoteLinks(key);
      const item = { ...links[q.linkId], sourceId: q.sourceId };
      if (q.anchor) item.anchor = q.anchor;
      if (q.loc) item.loc = q.loc;
      if (q.replaceLoc) item.replaceLoc = true;
      links[q.linkId] = item;
      saveMobileQuoteLinks(key, links);
      queueMobileQuotePosition({ owner, linkId: q.linkId, ...item });
    }
  }

  async function readMobileQuotePosition(owner, sourceId, linkId) {
    const query = new URLSearchParams({ owner, sourceId, linkId, format: 'mobile-1' });
    const record = await api('/api/quote-positions?' + query, { timeout: 4000 }).catch(() => null);
    return record?.owner === owner && record.sourceId === sourceId && record.linkId === linkId ? record : null;
  }

  async function jumpToSentMobileQuote(q, sentRow) {
    const owner = S.convId, view = S.loadSeq, seq = ++mobileQuoteJumpSeq;
    const portableInMessage = !!q.loc;
    let loc = q.loc, anchor;
    if (q.linkId && owner) {
      const key = mobilePositionKey(owner, q.linkId);
      const record = localMobileQuoteLinks(key)[q.linkId];
      const pendingChoice = record?.sourceId === q.sourceId && record.replaceLoc;
      if (record?.sourceId === q.sourceId) { anchor = record.anchor; loc = record.loc || loc; }
      if (!portableInMessage && !pendingChoice) {
        const stored = await readMobileQuotePosition(owner, q.sourceId, q.linkId);
        if (seq !== mobileQuoteJumpSeq || owner !== S.convId || view !== S.loadSeq) return;
        loc = stored?.loc || loc;
        anchor = stored?.anchor || anchor;
      }
    }
    return jumpToMobileQuote({ ...q, anchor, loc, owner, portableInMessage, sentRow: q.sourceId === owner ? sentRow : null });
  }

  function quoteBlockText(q) {
    let excerpt = String(q.text || '').replace(/\r\n?/g, '\n');
    const escaped = /<\/?gui-quote/i.test(excerpt);
    if (escaped) excerpt = excerpt.replace(/&/g, '&amp;').replace(/<(\/?gui-quote)/gi, '&lt;$1');
    const comment = (q.comment || '').trim();
    const meta = JSON.stringify({
      source: q.source || '', conv: q.sourceId || '', role: q.role || '', number: q.number,
      ...(q.anchor && q.linkId ? { linkId: q.linkId } : {}),
      ...(q.loc ? { loc: q.loc } : {}),
      ...(comment ? { commentBy: 'user', comment } : {}),
      ...(escaped ? { escapedQuoteTags: true } : {})
    }).replace(/</g, '\\u003c');
    return '<gui-quote>\n' + meta + '\n' + excerpt + '\n</gui-quote>';
  }

  function withQuoteBlocks(text, quotes) {
    const blocks = (quotes || []).map(quoteBlockText).filter(Boolean).join('\n\n');
    const t = String(text || '').trim();
    return blocks ? (blocks + (t ? '\n\n' + t : '')) : t;
  }

  let mobileQuoteNote = null;
  const quoteActionPaths = {
    cross: 'M7 7l10 10M17 7L7 17',
    trash: 'M4.5 7h15M9 7V4.5h6V7M6.5 7l.8 12a1.5 1.5 0 001.5 1.4h6.4a1.5 1.5 0 001.5-1.4l.8-12M10 10.5v6M14 10.5v6',
    check: 'm5 12 4.5 4.5L19 7',
    jump: 'M7 17 17 7M8 7h9v9'
  };

  function mobileQuoteAction(action, label, icon) {
    const button = el('button', 'quote-note-action');
    button.type = 'button';
    button.dataset.quoteAction = action;
    button.setAttribute('aria-label', label);
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + quoteActionPaths[icon] + '"/></svg>';
    return button;
  }

  function activeMobileQuoteEditor(entry) {
    const note = mobileQuoteNote;
    return note?.mode === 'edit' && note.entry.owner === entry.owner && note.entry.q.id === entry.q.id;
  }

  function setupMobileQuoteNote() {
    const layer = el('div', 'sheet mobile-quote-layer');
    layer.id = 'mobileQuoteNote';
    layer.hidden = true;
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-labelledby', 'mobileQuoteTitle');
    layer.onclick = e => { if (e.target === layer) closeMobileQuoteNote(); };
    document.body.appendChild(layer);
  }

  function closeMobileQuoteNote() {
    const note = mobileQuoteNote;
    if (!note) return;
    if (note.mode === 'preview' && note.composing && currentMobileQuoteEntry(note.entry)) {
      setMobileQuoteComment(note.entry, note.area.value, { inline: true });
    }
    mobileQuoteNote = null;
    note.events.abort();
    note.layer.hidden = true;
    note.layer.replaceChildren();
    if (note.mode === 'edit') scheduleMobileQuoteMarkers();
  }

  function fitMobileQuoteArea(area) {
    const top = area.scrollTop;
    area.style.height = '0px';
    area.style.height = Math.max(24, area.scrollHeight) + 'px';
    if (area.scrollHeight > area.clientHeight) area.scrollTop = top;
  }

  function positionMobileQuoteEditor(note, top, bottom) {
    const box = $('#messages'), view = box.getBoundingClientRect();
    const mark = mobileQuoteMarks.get(note.entry.owner + '/' + note.entry.q.id);
    const range = mark?.range;
    const text = range?.getBoundingClientRect();
    const gap = (note.trigger.offsetHeight || 22) + 6;
    // Keep both the source and the editor in view by moving only the conversation scroller.
    // Each interval gives the reachable positions for the top of the highlighted text.
    function place(rect) {
      if (!rect?.height || !rect.width) return null;
      const h = note.card.offsetHeight;
      const low = Math.max(top + 4, view.top + 4, rect.top + box.scrollTop - (box.scrollHeight - box.clientHeight));
      const high = Math.min(bottom - 4 - rect.height, view.bottom - 4 - rect.height, rect.top + box.scrollTop);
      let best = null;
      for (const above of [true, false]) {
        const min = above ? Math.max(low, top + h + gap) : low;
        const max = above ? high : Math.min(high, bottom - h - gap - rect.height);
        if (min > max) continue;
        const target = Math.max(min, Math.min(max, rect.top));
        if (!best || Math.abs(target - rect.top) < Math.abs(best.target - rect.top)) best = { above, target };
      }
      if (!best) return null;
      const delta = rect.top - best.target;
      if (Math.abs(delta) >= 1) box.scrollTop += delta;
      return best.above ? best.target - gap - h : best.target + rect.height + gap;
    }
    note.excerpt.hidden = true;
    const y = place(text);
    if (y !== null) return y;
    // Oversized quotes can exceed the entire space above the IME. Keep their full
    // wording scrollable inside the editor and show the original first line when it fits.
    note.excerpt.hidden = false;
    const first = range && mobileRangeRects(range)[0];
    return place(first) ?? bottom - note.card.offsetHeight;
  }

  function positionMobileQuoteNote() {
    const note = mobileQuoteNote;
    if (!note) return;
    const { layer, card, trigger } = note;
    const bounds = layer.getBoundingClientRect(), pad = getComputedStyle(layer);
    const left = bounds.left + parseFloat(pad.paddingLeft), right = bounds.right - parseFloat(pad.paddingRight);
    const top = bounds.top + parseFloat(pad.paddingTop), bottom = bounds.bottom - parseFloat(pad.paddingBottom);
    card.style.maxHeight = Math.max(36, bottom - top) + 'px';
    const rect = trigger?.isConnected && trigger.getClientRects().length ? trigger.getBoundingClientRect() : null;
    const editY = note.mode === 'edit' ? positionMobileQuoteEditor(note, top, bottom) : null;
    const h = card.offsetHeight, w = card.offsetWidth;
    const x = rect ? (rect.left + rect.right - w) / 2 : (left + right - w) / 2;
    const above = rect ? rect.top - h - 6 : bottom - h;
    const y = editY ?? (above >= top || !rect || rect.bottom + 6 + h > bottom ? above : rect.bottom + 6);
    card.style.left = Math.max(left, Math.min(right - w, x)) - bounds.left + 'px';
    card.style.top = Math.max(top, Math.min(bottom - h, y)) - bounds.top + 'px';
  }

  function syncMobileQuoteNote() {
    const note = mobileQuoteNote;
    if (!note) return;
    const latest = currentMobileQuoteEntry(note.entry);
    if (!latest || S.convId !== note.view) { closeMobileQuoteNote(); return; }
    const { q } = latest;
    note.title.textContent = '引用 #' + q.number;
    if (!note.composing && (note.mode === 'preview' || note.area.value === note.saved)) {
      const value = q.comment || '';
      if (note.area.value !== value) note.area.value = value;
    }
    note.saved = q.comment || '';
    if (note.clear) note.clear.disabled = !note.area.value;
    if (note.mode === 'preview' && !note.trigger.isConnected) {
      const chip = $('#pendingQuotes').querySelector('[data-quote-id="' + CSS.escape(String(q.id)) + '"]');
      note.trigger = chip?.querySelector('[data-quote-action="preview"]') || note.trigger;
    }
    fitMobileQuoteArea(note.area);
    positionMobileQuoteNote();
  }

  function openMobileQuoteEditor(trigger, entry) {
    openMobileQuoteNote(trigger, entry, 'edit');
  }

  function openMobileQuoteNote(trigger, entry, mode) {
    entry = currentMobileQuoteEntry(entry);
    if (!entry) return;
    hideToast();
    closeMobileQuoteNote();
    const layer = $('#mobileQuoteNote');
    const card = el('div', 'mobile-quote-card');
    const title = el('strong', 'mobile-quote-title');
    title.id = 'mobileQuoteTitle';
    const area = el('textarea', 'mobile-quote-area');
    area.rows = 1;
    area.placeholder = '输入注释或提问';
    area.setAttribute('aria-label', mode === 'edit' ? '针对这段引用的问题或注释' : '我的注释');
    area.value = entry.q.comment || '';
    const events = new AbortController();
    const note = { layer, card, title, area, trigger, entry, mode, events, saved: area.value, view: S.convId };
    mobileQuoteNote = note;
    if (mode === 'edit') {
      const save = mobileQuoteAction('save', '保存注释', 'check');
      const remove = mobileQuoteAction('remove', '移除这条引用', 'trash');
      save.onclick = () => { if (setMobileQuoteComment(entry, area.value.trim())) closeMobileQuoteNote(); };
      remove.onclick = () => { if (removeMobileQuote(entry)) closeMobileQuoteNote(); };
      note.excerpt = el('blockquote', 'mobile-quote-excerpt', entry.q.text);
      note.excerpt.setAttribute('aria-label', '所选原文');
      note.excerpt.hidden = true;
      card.append(title, area, save, remove, note.excerpt);
      if (entry.ownerTitle && entry.owner !== S.convId) title.setAttribute('aria-label', '引用到「' + entry.ownerTitle + '」');
      scheduleMobileQuoteMarkers();
    } else {
      const text = el('div', 'mobile-quote-text', entry.q.text);
      const clear = mobileQuoteAction('clear', '清空注释，保留引用', 'trash');
      note.clear = clear;
      const label = el('div', 'mobile-quote-label mobile-quote-comment-label');
      label.append(el('span', '', '我的注释'), clear);
      clear.onclick = () => {
        area.value = '';
        note.composing = false;
        setMobileQuoteComment(entry, '', { inline: true });
        syncMobileQuoteNote();
        area.focus({ preventScroll: true });
      };
      const jump = mobileQuoteAction('jump', '跳到原文', 'jump');
      jump.appendChild(el('span', '', '跳到原文'));
      jump.onclick = () => {
        const q = currentMobileQuoteEntry(entry)?.q;
        // 先弹出注释弹层的浏览历史，再给来源会话入栈，保留手机返回到目标草稿的路径。
        const route = () => { if (q && S.convId === note.view) void jumpToMobileQuote(q); };
        const pop = !!history.state && history.state.sheet === layer.id;
        if (pop) window.addEventListener('popstate', route, { once: true });
        closeMobileQuoteNote();
        if (!pop) route();
      };
      const footer = el('div', 'mobile-quote-footer');
      footer.append(el('span', 'quote-source', quoteSourceText(entry.q)), jump);
      card.append(title, el('div', 'mobile-quote-label', '所选原文'), text, label, area, footer);
    }
    function input() {
      if (note.clear) note.clear.disabled = !area.value;
      if (mode === 'preview' && !note.composing) setMobileQuoteComment(entry, area.value, { inline: true });
      fitMobileQuoteArea(area);
      positionMobileQuoteNote();
    }
    area.addEventListener('compositionstart', () => { note.composing = true; });
    area.addEventListener('compositionend', () => { note.composing = false; if (mobileQuoteNote === note) input(); });
    area.addEventListener('input', input);
    card.addEventListener('keydown', e => {
      if (e.isComposing || note.composing || e.keyCode === 229) return;
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && mode === 'edit') {
        e.preventDefault();
        card.querySelector('[data-quote-action="save"]').click();
      }
    });
    window.addEventListener('resize', positionMobileQuoteNote, { signal: events.signal });
    window.visualViewport?.addEventListener('resize', positionMobileQuoteNote, { signal: events.signal });
    window.visualViewport?.addEventListener('scroll', positionMobileQuoteNote, { signal: events.signal });
    layer.dataset.mode = mode;
    layer.replaceChildren(card);
    layer.hidden = false;
    syncMobileQuoteNote();
    if (mode === 'edit') {
      area.focus({ preventScroll: true });
      area.setSelectionRange(area.value.length, area.value.length);
    }
  }

  function renderPendingQuotes() {
    const box = $('#pendingQuotes');
    if (!box) return;
    box.replaceChildren();
    box.hidden = S.pendingQuotes.length === 0;
    S.pendingQuotes.forEach(q => {
      const chip = el('span', 'ref-chip quote-chip');
      chip.dataset.quoteId = q.id;
      const entry = mobileEntryForPending(q);
      const open = el('button', 'quote-chip-open');
      open.type = 'button';
      open.dataset.quoteAction = 'preview';
      open.setAttribute('aria-haspopup', 'dialog');
      open.setAttribute('aria-label', '查看引用 #' + q.number + ' 和注释');
      open.append(el('span', 'quote-ic', '#' + q.number), el('span', 'lbl', quotePreview(q.text)));
      open.onclick = () => openMobileQuoteNote(open, entry, 'preview');
      const remove = mobileQuoteAction('remove', '移除引用 #' + q.number, 'cross');
      remove.onclick = () => removeMobileQuote(entry);
      chip.append(open, remove);
      box.appendChild(chip);
    });
    if (mobileQuoteNote) syncMobileQuoteNote();
  }

  function addPendingQuote(q) {
    const text = String(q?.text || '');
    if (!text.trim()) return false;
    if (S.pendingQuotes.some(x => x.sourceId === q.sourceId && x.text === text &&
        (!x.anchor || !q.anchor || sameMobileQuoteAnchor(x.anchor, q.anchor)))) {
      toast('这段已经引用过了');
      return false;
    }
    if (S.pendingQuotes.length >= 5) {
      toast('最多同时引用 5 段文字', 'err');
      return false;
    }
    const linkId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    S.pendingQuotes.push({
      id: 'q-' + linkId, linkId, number: S.pendingQuotes.length + 1, comment: '',
      text, anchor: q.anchor || null, loc: q.loc || null,
      source: String(q.source || '当前对话'),
      sourceId: String(q.sourceId || ''),
      role: String(q.role || '')
    });
    saveDraft(S.convId);
    persistDraftNow(S.convId);
    renderPendingQuotes();
    updateSendState();
    return true;
  }

  // ---------------------------------------------------------------- 选中文字

  let selBarInfo = null;
  let selWatchTimer = 0;

  // DOM rows may be grouped differently before and after a history page is prepended.
  // Bind the text block to its transcript message before grouping changes its position.
  const mobileQuoteBlockIds = new WeakMap();
  const mobileQuoteMarks = new Map();
  const mobileQuoteBody = '[data-quote-scope="txt"], [data-quote-scope="utext"]';
  const mobileGraphemes = globalThis.Intl?.Segmenter && new Intl.Segmenter();
  let mobileQuoteLayer, mobileQuoteFrame = 0, mobileQuoteRevision = 0, mobileQuoteEntriesDirty = true;
  let mobileMarkedSource = null, mobileQuoteJumpSeq = 0, mobileQuoteFlashTimer = 0, mobileFlashRange = null;

  function tagMobileQuoteScope(scope, block, row) {
    const saved = block && mobileQuoteBlockIds.get(block);
    scope.dataset.quoteScope = scope.classList[0];
    if (saved?.row || row) scope.dataset.quoteRow = saved?.row || row;
    if (saved) scope.dataset.quoteBlock = saved.block;
    if (block?.key) scope.dataset.quoteLive = block.key;
    else if (saved?.row) scope.dataset.quoteLive = saved.row + ':' + saved.block;
  }

  function mobileQuoteHash(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return text.length + '.' + (h >>> 0).toString(36);
  }

  function mobileQuoteTurn(scope) {
    const users = $('#messages').querySelectorAll(':scope > .msg.user, .live-turn > .msg.user');
    for (let i = users.length - 1; i >= 0; i--) {
      const row = users[i];
      if (row.querySelector(':scope > .steer-tag')) continue;
      if (row.contains(scope) || (row.compareDocumentPosition(scope) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        const text = row.querySelector('.utext')?.textContent || '';
        return { id: row.dataset.quoteRow || '', hash: mobileQuoteHash(text) };
      }
    }
    return null;
  }

  function mobileQuotePoint(node, offset) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    const scope = el.closest('[data-quote-scope], .msg');
    if (!scope) return null;
    const start = new Range();
    start.selectNodeContents(scope);
    start.setEnd(node, offset);
    const at = start.toString().length;
    const text = scope.textContent;
    return {
      kind: scope.dataset.quoteScope || 'msg', row: scope.dataset.quoteRow || '',
      block: scope.dataset.quoteBlock || '', live: scope.dataset.quoteLive || '',
      process: !!scope.closest('.process-body'), at,
      before: text.slice(Math.max(0, at - 32), at), after: text.slice(at, at + 32),
      ...(!scope.dataset.quoteRow && { turn: mobileQuoteTurn(scope) })
    };
  }

  function mobileSelectionQuote(info) {
    const r = info.range;
    const start = mobileQuotePoint(r.startContainer, r.startOffset), end = mobileQuotePoint(r.endContainer, r.endOffset);
    return {
      text: info.text, source: S.conv?.title || '当前对话', sourceId: S.convId, role: info.role,
      loc: captureMobileQuoteLocator(r),
      anchor: start && end ? { format: 'mobile-1', start, end, hash: mobileQuoteHash(r.toString()), pageStart: S.conv?.start || 0 } : null
    };
  }

  function sameMobileQuoteAnchor(a, b) {
    if (!a || !b || a.format !== b.format || a.hash !== b.hash) return false;
    const same = (p, q) => {
      if (!p || !q || p.kind !== q.kind || p.at !== q.at) return false;
      if (p.row && q.row) return p.row === q.row && p.block === q.block;
      if (p.live && q.live) return p.live === q.live;
      const x = resolveMobileQuotePoint(p, false), y = resolveMobileQuotePoint(q, false);
      return !!x && !!y && x[0] === y[0] && x[1] === y[1];
    };
    return same(a.start, b.start) && same(a.end, b.end);
  }

  function mobileTextPoint(scope, at, end) {
    const it = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let node, last;
    while ((node = it.nextNode())) {
      if (at < node.length || (end && at === node.length)) return [node, at];
      at -= node.length;
      last = node;
    }
    return last && at === 0 ? [last, last.length] : null;
  }

  function resolveMobileQuotePoint(point, end) {
    if (!point || !Number.isSafeInteger(point.at) || typeof point.before !== 'string' || typeof point.after !== 'string') return null;
    const box = $('#messages');
    const kind = point.kind === 'msg' ? '.msg' : '[data-quote-scope="' + CSS.escape(point.kind) + '"]';
    let candidates;
    if (point.row) {
      candidates = [...box.querySelectorAll(kind + '[data-quote-row="' + CSS.escape(point.row) + '"]')];
      candidates = candidates.filter(el => (el.dataset.quoteBlock || '') === point.block);
      if (candidates.length > 1) {
        // A steer is shown either above the collapsed process or inside its expanded body.
        const summary = candidates.find(el => el.closest('.steer-summary'));
        const inProcess = summary?.closest('.msg.assistant')?.querySelector('details.process')?.open ?? point.process;
        candidates = candidates.filter(el => !!el.closest('.process-body') === inProcess);
      }
    } else {
      candidates = point.live ? [...box.querySelectorAll(kind + '[data-quote-live="' + CSS.escape(point.live) + '"]')] : [];
      if (!candidates.length) candidates = [...box.querySelectorAll(kind)].filter(el => {
        const turn = mobileQuoteTurn(el);
        return point.turn?.id ? point.turn.id === turn?.id : !!point.turn && point.turn.hash === turn?.hash;
      });
    }
    let found;
    for (const scope of candidates) {
      const v = scope.textContent;
      let at = point.at;
      if (v.slice(Math.max(0, at - point.before.length), at) !== point.before ||
          v.slice(at, at + point.after.length) !== point.after) {
        const context = point.before + point.after;
        const pos = context ? v.indexOf(context) : -1;
        if (pos < 0) continue;
        if (v.indexOf(context, pos + 1) !== -1) return null;
        at = pos + point.before.length;
      }
      const p = mobileTextPoint(scope, at, end);
      if (p && found) return null;
      if (p) found = p;
    }
    return found;
  }

  function captureMobileQuoteLocator(range) {
    return QuoteLocator.capture(range, node => (node.nodeType === 1 ? node : node.parentElement)?.closest(mobileQuoteBody),
      scope => scope.dataset.quoteRow || '');
  }

  function mobileQuoteScopes(q, root, prepareHidden) {
    const sentRow = q.sentRow, sentId = sentRow?.dataset.quoteRow;
    // 插话收起时会移到过程上方。优先用转录顺序，只在实时消息尚无 ID 时看 DOM 顺序。
    const order = sentId ? new Map(S.conv.messages.map((m, i) => [m.id, i])) : null;
    const sentAt = order?.get(sentId);
    const boundary = sentRow?.isConnected ? sentRow : sentId &&
      $('#messages').querySelector('.msg.user[data-quote-row="' + CSS.escape(sentId) + '"]');
    function beforeQuote(element, id) {
      if (!sentRow) return true;
      if (id && sentAt !== undefined && order.has(id)) return order.get(id) < sentAt;
      return boundary && !boundary.contains(element) && (element.compareDocumentPosition(boundary) & Node.DOCUMENT_POSITION_FOLLOWING);
    }
    if (prepareHidden && q.role !== 'user') {
      const ids = q.loc?.s?.row && q.loc?.e?.row ? QuoteLocator.rowIds(q.loc) : [];
      // 源 Markdown 可能在引文中间插入加粗等语法，取首个字母/数字作保守预筛。
      const hint = !q.loc && q.text?.match(/[\p{L}\p{N}]/u)?.[0];
      for (const process of root.querySelectorAll('details.process')) {
        process.prepareQuoteBody?.(b => {
          const id = mobileQuoteBlockIds.get(b)?.row;
          return beforeQuote(process, id) && (!ids.length || ids.includes(id)) && (!hint || b.text?.includes(hint));
        });
      }
    }
    return [...root.querySelectorAll(mobileQuoteBody)].filter(scope => {
      const role = scope.closest('.msg')?.classList.contains('user') ? 'user' : 'assistant';
      if ((q.role === 'user' || q.role === 'assistant') && role !== q.role) return false;
      // 折叠和展开的插话是同一条，只使用当前显示的那份。
      const steer = scope.closest('.steer-inline');
      const process = steer?.closest('.msg.assistant')?.querySelector('details.process');
      if (process && steer.classList.contains('steer-summary') === process.open) return false;
      return beforeQuote(scope, scope.dataset.quoteRow);
    });
  }

  function resolveMobileQuote(q, prepareHidden = false) {
    const a = q.anchor;
    const box = $('#messages');
    if (q.loc && 'owner' in q) {
      if (S.conv?.hasMore && (!q.loc.s?.row || !q.loc.e?.row)) return null;
      const range = QuoteLocator.resolve(q.loc, mobileQuoteScopes(q, box, prepareHidden), (scope, id) => scope.dataset.quoteRow === id);
      if (range || !a) return range;
    }
    if (a?.format === 'mobile-1') {
      const start = resolveMobileQuotePoint(a.start, false), end = resolveMobileQuotePoint(a.end, true);
      if (start && end) {
        const range = new Range();
        range.setStart(...start);
        range.setEnd(...end);
        if (!range.collapsed && mobileQuoteHash(range.toString()) === a.hash) return range;
      }
    }
    if (q.loc && !('owner' in q)) {
      if (S.conv?.hasMore && (!q.loc.s?.row || !q.loc.e?.row)) return null;
      return QuoteLocator.resolve(q.loc, mobileQuoteScopes(q, box, prepareHidden), (scope, id) => scope.dataset.quoteRow === id);
    }
    if (a) {
      if (S.conv?.hasMore && (!a.start?.row || !a.end?.row)) return null;
      return QuoteLocator.resolveLegacy(a, mobileQuoteScopes(q, box, prepareHidden), scope => scope.dataset.quoteRow || '');
    }
    // 草稿标记也会调用这里；只在用户点了旧引用之后才弹出选择。
    if (S.conv?.hasMore || 'owner' in q) return null;
    const matches = QuoteLocator.findMatches(q.text, mobileQuoteScopes(q, box, prepareHidden));
    return matches.length === 1 ? matches[0] : null;
  }

  function scheduleMobileQuoteLayout() {
    if (mobileQuoteLayer && !mobileQuoteFrame) mobileQuoteFrame = requestAnimationFrame(layoutMobileQuoteMarks);
  }

  function scheduleMobileQuoteMarkers() {
    mobileQuoteEntriesDirty = true;
    scheduleMobileQuoteLayout();
  }

  function mobileRangeRects(range) {
    return [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
  }

  function mobileQuoteHighlight(key, range) {
    if (globalThis.CSS?.highlights && globalThis.Highlight) {
      if (range) CSS.highlights.set(key, new Highlight(range));
      else CSS.highlights.delete(key);
      return;
    }
    // Old WebViews: render text-rects without replacing the native selection or touching Markdown.
    let layer = mobileQuoteLayer.querySelector('.' + key);
    if (!range) { layer?.remove(); return; }
    if (!layer) { layer = el('div', key); mobileQuoteLayer.prepend(layer); }
    layer.replaceChildren();
    const view = $('#messages').getBoundingClientRect(), bounds = mobileQuoteLayer.getBoundingClientRect();
    for (const r of mobileRangeRects(range)) {
      const top = Math.max(r.top, view.top), bottom = Math.min(r.bottom, view.bottom);
      if (bottom <= top) continue;
      const rect = el('i', 'quote-highlight-rect');
      Object.assign(rect.style, { left: (r.left - bounds.left) + 'px', top: (top - bounds.top) + 'px',
        width: r.width + 'px', height: (bottom - top) + 'px' });
      layer.appendChild(rect);
    }
  }

  // Cache nearby text geometry relative to the selected line so scrolling does not remeasure its paragraph.
  function mobileQuotePosition(mark, line, right, view, size, placed) {
    const top = line.top;
    const ideal = Math.min(view.right - size - 2, Math.max(view.left + 2, Math.round(right - size / 2)));
    if (mark.obstacles?.revision !== mobileQuoteRevision || mark.obstacles.right !== right ||
        mark.obstacles.width !== view.width) {
      const rects = [], reach = 2 * size + 6;
      const range = new Range();
      const add = r => {
        if (r.width && r.height && r.bottom > top - reach && r.top < line.bottom + reach) {
          rects.push({ x: r.left, right: r.right, y: r.top - top, bottom: r.bottom - top });
        }
      };
      function visit(el) {
        const r = el.getBoundingClientRect();
        if (!r.height || r.bottom < top - reach || r.top > line.bottom + reach) return;
        if (el.matches('button, img, svg, canvas, input, summary')) { add(r); return; }
        for (const node of el.childNodes) {
          if (node.nodeType === 1) visit(node);
          else if (node.nodeType === 3 && node.length) {
            range.selectNodeContents(node);
            for (const rect of range.getClientRects()) add(rect);
          }
        }
      }
      const row = mark.start.parentElement.closest('#messages > *');
      visit(row);
      for (let s = row.previousElementSibling; s && s.getBoundingClientRect().bottom > top - reach; s = s.previousElementSibling) visit(s);
      for (let s = row.nextElementSibling; s && s.getBoundingClientRect().top < line.bottom + reach; s = s.nextElementSibling) visit(s);
      mark.obstacles = { revision: mobileQuoteRevision, right, width: view.width, rects };
    }
    // The badge keeps its height above the line even as the transcript scrolls past the header.
    const relativeY = -size - 2, y = top + relativeY;
    const overlap = mark.obstacles.rects.filter(r => r.bottom + 1 > relativeY && r.y < relativeY + size + 1)
      .concat(placed.filter(p => p.y + size + 1 > y && p.y < y + size + 1)
        .map(p => ({ x: p.x, right: p.x + size })));
    const positions = [ideal, ...overlap.flatMap(r => [Math.floor(r.x - size - 2), Math.ceil(r.right + 2)])];
    let best, distance = Infinity;
    for (const x of positions) {
      const d = Math.abs(x - ideal);
      if (d >= distance || x < view.left + 1 || x + size > view.right - 1 ||
          overlap.some(r => r.right + 1 > x && r.x < x + size + 1)) continue;
      best = { x, y, nearCorner: d <= size / 2 };
      distance = d;
    }
    return best;
  }

  // An empty inline box after the first glyph raises just its line's ascent.
  // Splitting a Text node preserves live selection ranges and their character offsets.
  function addMobileQuoteSpace(mark, rise) {
    const range = mark.range, probe = new Range();
    const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
    walker.currentNode = range.startContainer;
    for (let node = walker.currentNode; node; node = walker.nextNode()) {
      if (node.nodeType !== Node.TEXT_NODE || !range.intersectsNode(node)) continue;
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.length;
      const segments = mobileGraphemes?.segment(node.data);
      for (let at = start; at < end;) {
        const glyph = segments?.containing(at);
        // Older WebViews may lack Intl.Segmenter. Keep combining marks and joined emoji together.
        const next = glyph ? glyph.index + glyph.segment.length : at +
          node.data.slice(at).match(/^(?:\p{Regional_Indicator}{2}|[\s\S])(?:\p{Mark}|\p{Emoji_Modifier}|\u200d[\s\S])*/u)[0].length;
        probe.setStart(node, at);
        probe.setEnd(node, Math.min(end, next));
        at = next;
        const rect = probe.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        const after = at < node.length ? node.splitText(at) : node.nextSibling;
        const space = el('span', 'mobile-quote-line-space');
        space.setAttribute('aria-hidden', 'true');
        space.style.verticalAlign = rise + 'px';
        node.parentNode.insertBefore(space, after);
        mark.space = space;
        return true;
      }
      if (node === range.endContainer) break;
    }
    return false;
  }

  function clearMobileQuoteSpace(mark) {
    const parent = mark.space?.parentNode;
    if (!parent) return;
    const splitText = mark.space.previousSibling?.nodeType === Node.TEXT_NODE && mark.space.nextSibling?.nodeType === Node.TEXT_NODE;
    mark.space.remove();
    mark.space = null;
    if (splitText) parent.normalize();
    mobileQuoteRevision++;
  }

  function layoutMobileQuoteMarks() {
    mobileQuoteFrame = 0;
    const box = $('#messages'), id = S.conv?.id;
    if (mobileMarkedSource !== id || mobileQuoteEntriesDirty) {
      mobileMarkedSource = id;
      mobileQuoteEntriesDirty = false;
      const seen = new Set();
      for (const entry of id ? mobileQuotesForSource(id) : []) {
        const key = entry.owner + '/' + entry.q.id;
        seen.add(key);
        let mark = mobileQuoteMarks.get(key);
        if (!mark) {
          const button = el('button', 'quote-source-marker');
          button.type = 'button';
          button.dataset.quoteId = entry.q.id;
          mark = { button };
          button.onclick = () => openMobileQuoteEditor(button, mark.entry);
          mobileQuoteMarks.set(key, mark);
          mobileQuoteLayer.appendChild(button);
        }
        mark.entry = entry;
        mark.button.textContent = String(entry.q.number);
        mark.button.setAttribute('aria-label', '编辑引用 #' + entry.q.number + (entry.ownerTitle ? ' · ' + entry.ownerTitle : ''));
      }
      for (const [key, mark] of mobileQuoteMarks) if (!seen.has(key)) {
        clearMobileQuoteSpace(mark);
        mark.button.remove();
        mobileQuoteMarks.delete(key);
      }
    }
    const view = box.getBoundingClientRect(), placed = [], needsSpace = new Map();
    const layer = mobileQuoteLayer.getBoundingClientRect();
    mobileQuoteLayer.style.clipPath = `inset(${view.top - layer.top}px ${layer.right - view.right}px ${layer.bottom - view.bottom}px ${view.left - layer.left}px)`;
    let editRange = null, viewportAnchor;
    for (const mark of mobileQuoteMarks.values()) {
      if (mark.revision !== mobileQuoteRevision && (!mark.range || !mark.start?.isConnected || !mark.end?.isConnected)) {
        mark.range = resolveMobileQuote(mark.entry.q);
        if (!mark.range) clearMobileQuoteSpace(mark);
      }
      mark.start = mark.range?.startContainer;
      mark.end = mark.range?.endContainer;
      mark.revision = mobileQuoteRevision;
      const range = mark.range, btn = mark.button;
      if (range && activeMobileQuoteEditor(mark.entry)) editRange = range;
      const block = range && mark.start.parentElement?.closest('.md-p, .md-h, .md-li, blockquote, td, th, pre.code, .tool, .utext');
      const rects = range ? mobileRangeRects(range) : [];
      const line = rects[0];
      const clip = mark.start?.parentElement?.closest('.utext.collapsed')?.getBoundingClientRect();
      const onScreen = line && line.top > view.top && line.top < view.bottom + (mark.size || 0) + 2 &&
        (!clip || line.bottom <= clip.bottom);
      btn.hidden = !onScreen;
      if (!onScreen) continue;
      let right = line.right;
      for (const r of rects) {
        if (Math.abs(r.top - line.top) > 2) break;
        right = Math.max(right, r.right);
      }
      const size = mark.size = btn.offsetHeight;
      const pos = mobileQuotePosition(mark, line, right, view, size, placed);
      if (block && !pos?.nearCorner && !mark.space?.isConnected) {
        needsSpace.set(mark, Math.ceil(line.height + size + 2));
        if (!viewportAnchor) viewportAnchor = { range, top: line.top };
      }
      if (!pos) { btn.hidden = true; continue; }
      btn.hidden = pos.y + size <= view.top || pos.y >= view.bottom;
      btn.style.transform = 'translate(' + (pos.x - layer.left) + 'px,' + (pos.y - layer.top) + 'px)';
      placed.push(pos);
    }
    let addedSpace = false;
    for (const [mark, rise] of needsSpace) {
      if (addMobileQuoteSpace(mark, rise)) addedSpace = true;
    }
    if (addedSpace) {
      const moved = mobileRangeRects(viewportAnchor.range)[0];
      if (moved) box.scrollTop += moved.top - viewportAnchor.top;
      mobileQuoteRevision++;
      scheduleMobileQuoteLayout();
    }
    mobileQuoteHighlight('quote-source-edit', editRange);
    if (mobileFlashRange && !globalThis.CSS?.highlights) mobileQuoteHighlight('quote-source-flash', mobileFlashRange);
    if (mobileQuoteNote?.mode === 'edit') positionMobileQuoteNote();
  }

  async function jumpToMobileQuote(q) {
    const seq = ++mobileQuoteJumpSeq, id = q.sourceId;
    clearTimeout(mobileQuoteFlashTimer);
    mobileFlashRange = null;
    mobileQuoteHighlight('quote-source-flash', null);
    if (!id) { toast('这条引用缺少来源对话'); return; }
    const switching = S.convId !== id ? openConv(id) : null;
    const view = S.loadSeq;
    if (switching) await switching;
    const active = () => seq === mobileQuoteJumpSeq && S.conv?.id === id && S.loadSeq === view;
    if (!active()) return;
    const a = q.anchor;
    const from = !q.owner && Number.isSafeInteger(a?.pageStart) ? a.pageStart : 0;
    const ids = [a?.start, a?.end].flatMap(p => [p?.row, typeof p?.live === 'string' && p.live.replace(/:\d+$/, '')])
      .concat(QuoteLocator.rowIds(q.loc)).filter(Boolean);
    function findRange() {
      const range = resolveMobileQuote(q, true);
      if (range || !ids.length) return range;
      // 过程主体按需渲染，原本可见的流式文本在结束后也可能被收进这里。
      let prepared = false;
      for (const row of $('#messages').children) {
        if (row.quoteRows?.some(id => ids.includes(id)) && row.querySelector('details.process')?.prepareQuoteBody?.()) prepared = true;
      }
      return prepared ? resolveMobileQuote(q, true) : null;
    }
    let range = findRange();
    while (!range && S.conv.hasMore && S.conv.start > from) {
      const before = S.conv.start;
      if (S.loadingOlder) {
        while (active() && S.loadingOlder) await new Promise(resolve => setTimeout(resolve, 32));
      } else await loadOlderMessages(true, Math.min(100, Math.max(OLDER_PAGE_LIMIT, before - from)));
      if (!active()) return;
      range = findRange();
      if (S.conv.start >= before) break;
    }
    let chosen = false;
    if (!range && q.owner && !S.conv.hasMore && q.portableInMessage && q.linkId) {
      // 新消息自带的坐标失效时，也要使用其他设备后来确认的位置。
      const record = await readMobileQuotePosition(q.owner, id, q.linkId);
      if (!active()) return;
      if (record?.loc || record?.anchor) {
        range = resolveMobileQuote({ ...q, loc: record.loc, anchor: record.anchor }, true);
      }
    }
    if (!range && q.owner && !S.conv.hasMore) {
      const scopes = mobileQuoteScopes({ ...q, loc: null }, $('#messages'), true);
      const matches = QuoteLocator.findMatches(q.text, scopes);
      // 坐标本身已经失效时，即使只剩一处相同文字也由用户确认。
      if (matches.length > 1 || (q.loc && matches.length)) {
        range = await QuoteLocator.chooseLegacy(matches, { title: q.source, active });
        if (!range || !active()) return;
        chosen = true;
      } else range = matches[0];
    }
    if (!range) { toast('无法确定这段引用的原文位置'); return; }
    if (q.owner && q.linkId && (!q.loc || chosen)) {
      const loc = captureMobileQuoteLocator(range);
      if (loc) rememberMobileQuotePositions(q.owner, [{ ...q, loc, replaceLoc: chosen }]);
    }
    for (const node of [range.startContainer, range.endContainer]) {
      const el = node.parentElement;
      for (let d = el?.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
      const collapsed = el?.closest('.utext.collapsed');
      if (collapsed) collapsed.parentElement.querySelector('.utext-expand')?.click();
    }
    // Opening a chat or opening <details> can queue a forced bottom scroll. Let that frame settle first.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (!active()) return;
    const box = $('#messages'), r = mobileRangeRects(range)[0];
    if (!r) { toast('这段引用的原文当前不可见'); return; }
    const bounds = box.getBoundingClientRect();
    readingHistory = true;
    holdAutoScroll();
    box.scrollTop += r.top - bounds.top - bounds.height * .32;
    lastScrollTop = box.scrollTop;
    mobileFlashRange = range;
    mobileQuoteHighlight('quote-source-flash', range);
    mobileQuoteFlashTimer = setTimeout(() => { mobileFlashRange = null; mobileQuoteHighlight('quote-source-flash', null); }, 1150);
    scheduleMobileQuoteLayout();
  }

  function initMobileQuoteAnchors() {
    const box = $('#messages');
    mobileQuoteLayer = el('div', 'mobile-quote-markers');
    $('#chatScreen').appendChild(mobileQuoteLayer);
    new MutationObserver(changes => {
      mobileQuoteRevision++;
      for (const mark of mobileQuoteMarks.values()) {
        if (mark.range && changes.some(c => c.type === 'characterData' && mark.range.intersectsNode(c.target))) mark.range = null;
      }
      scheduleMobileQuoteLayout();
    }).observe(box, { subtree: true, characterData: true, childList: true });
    const changed = () => { mobileQuoteRevision++; scheduleMobileQuoteLayout(); };
    if (globalThis.ResizeObserver) new ResizeObserver(changed).observe(box);
    box.addEventListener('scroll', scheduleMobileQuoteLayout, { passive: true, capture: true });
    box.addEventListener('toggle', e => {
      if (e.target.matches('details.process')) {
        for (const mark of mobileQuoteMarks.values()) {
          if ([mark.start, mark.end].some(node => node?.parentElement?.closest('.steer-inline'))) mark.range = null;
        }
      }
      changed();
    }, true);
    box.addEventListener('load', () => { changed(); if (readingAnchor) settleReadingAnchor(); }, true);
    document.addEventListener('wb-math-layout', () => { changed(); settleReadingAnchor(); maybeScroll(); });
    window.addEventListener('resize', changed);
    scheduleMobileQuoteMarkers();
  }

  function selectionMessageInfo() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const text = sel.toString();
    if (!text.trim()) return null;
    const range = sel.getRangeAt(0);
    const role = node => {
      const el = node.nodeType === 1 ? node : node.parentElement;
      const msg = el?.closest('#messages .msg, #messages .process-body');
      return msg && (msg.classList.contains('user') ? 'user' : 'assistant');
    };
    const a = role(range.startContainer), b = role(range.endContainer);
    if (!a || !b) return null;
    return { text, range, role: a === b ? a : '', sourceId: S.convId };
  }

  function hideSelToolbar() {
    const bar = $('#selToolbar');
    if (bar) {
      bar.hidden = true;
      bar.classList.remove('below');
    }
    selBarInfo = null;
    if (selWatchTimer) {
      clearInterval(selWatchTimer);
      selWatchTimer = 0;
    }
  }

  // 消息区刷新/流式重绘可能把选区弄丢，但不会触发 selectionchange；工具条显示期间轻量校验
  function watchSelToolbar() {
    if (selWatchTimer) return;
    selWatchTimer = setInterval(() => {
      if (!selBarInfo) return;
      const info = selectionMessageInfo();
      if (!info) hideSelToolbar();
      else placeSelToolbar(info);
    }, 300);
  }

  function placeSelToolbar(info) {
    const bar = $('#selToolbar');
    if (!bar || !info) return;
    // App 的系统选择菜单已经带了引用项，页面工具条不再叠在系统 UI 上
    if (window.__nativeSelectionMenu) {
      hideSelToolbar();
      return;
    }
    selBarInfo = info;
    const rect = info.range.getBoundingClientRect();
    const messages = $('#messages').getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const right = left + (viewport?.width || window.innerWidth);
    const bottom = top + (viewport?.height || window.innerHeight);
    const firstY = Math.max(rect.top, messages.top, top);
    if (firstY >= Math.min(rect.bottom, messages.bottom, bottom) || rect.right <= left || rect.left >= right) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const bw = bar.offsetWidth || 200;
    const bh = bar.offsetHeight || 38;
    const cx = Math.min(right - bw / 2 - 8, Math.max(left + bw / 2 + 8, rect.left + rect.width / 2));
    // 优先借用标题栏的空间贴在选区上方；只有上方确实放不下才绕过原生拖柄。
    const above = firstY - 8, belowTop = rect.bottom + 36;
    const below = above - bh < top + 4 && belowTop + bh <= bottom - 4;
    bar.classList.toggle('below', below);
    bar.style.left = cx + 'px';
    bar.style.top = (below ? belowTop : Math.max(top + 4 + bh, above)) + 'px';
    watchSelToolbar();
  }

  function consumeMessageSelection(act, info) {
    if (!info || info.sourceId !== S.convId || !$('#messages').contains(info.range.startContainer)) return false;
    const q = act === 'quote' || act === 'quoteOther' ? mobileSelectionQuote(info) : null;
    window.getSelection()?.removeAllRanges();
    hideSelToolbar();
    if (act === 'quote') {
      if (addPendingQuote(q)) toast('已加入引用');
    } else if (act === 'quoteOther') {
      openQuoteTarget(q);
    }
    return true;
  }

  async function handleSelAction(act) {
    const info = selBarInfo;
    if (!consumeMessageSelection(act, info) || act !== 'copy') return;
    const ok = await copyText(info.text);
    toast(ok ? '已复制选中文字' : '复制失败', ok ? '' : 'err');
  }

  function setupSelectionToolbar() {
    initMobileQuoteAnchors();
    const bar = $('#selToolbar');
    if (!bar) return;
    // 点工具条时不要清掉选区，否则 click 还没触发系统就收起了选择
    let selTouchHandledAt = 0;
    bar.addEventListener('mousedown', e => e.preventDefault());
    bar.addEventListener('touchstart', e => e.preventDefault(), { passive: false });
    // Android WebView 里 touchstart 阻止默认行为后 click 可能不触发，触摸结束直接执行
    bar.addEventListener('touchend', e => {
      const btn = e.target.closest('[data-sel]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      selTouchHandledAt = Date.now();
      handleSelAction(btn.dataset.sel);
    }, { passive: false });
    bar.addEventListener('click', e => {
      if (Date.now() - selTouchHandledAt < 800) return; // 触摸已处理，避免重复
      const btn = e.target.closest('[data-sel]');
      if (!btn) return;
      e.preventDefault();
      handleSelAction(btn.dataset.sel);
    });
    let placementFrame = 0;
    function schedulePlacement() {
      if (placementFrame) return;
      placementFrame = requestAnimationFrame(() => {
        placementFrame = 0;
        const info = selectionMessageInfo();
        if (info) {
          placeSelToolbar(info);
        } else {
          window.__nativeSelectionMenu = false;
          hideSelToolbar();
        }
      });
    }
    document.addEventListener('selectionchange', schedulePlacement);
    const followSelection = () => { if (selBarInfo) schedulePlacement(); };
    $('#messages').addEventListener('scroll', followSelection, { passive: true, capture: true });
    window.visualViewport?.addEventListener('resize', followSelection);
    window.visualViewport?.addEventListener('scroll', followSelection);

    // App 的系统选择菜单点「引用 / 引用到其他对话」后由网页接管
    window.__nativeSelectionAction = act => consumeMessageSelection(act, selectionMessageInfo());

    // App 输入框菜单里的「粘贴」：把剪贴板文字插到当前光标处
    window.__nativePasteText = text => {
      const el = document.activeElement;
      if (!el) return false;
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'textarea' || tag === 'input') {
        const start = el.selectionStart == null ? el.value.length : el.selectionStart;
        const end = el.selectionEnd == null ? start : el.selectionEnd;
        if (el === $('#input')) rememberDraftEdit(el, 'insertFromPaste');
        try {
          el.setRangeText(text, start, end, 'end');
        } catch (e) {
          el.value = el.value.slice(0, start) + text + el.value.slice(end);
          try { el.selectionStart = el.selectionEnd = start + text.length; } catch (e2) { /* ignore */ }
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      try {
        return document.execCommand('insertText', false, text);
      } catch (e) {
        return false;
      }
    };
    window.__nativeToast = msg => toast(msg, 'err');
  }

  function openQuoteTarget(q) {
    hideToast();
    S.quoteTarget = q;
    $('#quoteTargetSearch').value = '';
    renderQuoteTarget();
    $('#quoteTargetSheet').hidden = false;
    // 不在打开时自动聚焦搜索框，避免手机输入法直接弹出来挡住列表
  }

  function closeQuoteTarget() {
    $('#quoteTargetSheet').hidden = true;
    S.quoteTarget = null;
  }

  function renderQuoteTarget() {
    const box = $('#quoteTargetList');
    if (!box) return;
    box.innerHTML = '';
    const q = ($('#quoteTargetSearch').value || '').trim().toLowerCase();
    if (S.conv?.cwd) {
      const create = el('button', 'ref-item quote-target-row');
      create.type = 'button';
      create.append(el('span', 'quote-target-ic', '＋'), el('span', 'main', '引用至新对话'));
      create.onclick = () => quoteToConversation(null);
      box.appendChild(create);
    }
    const convs = allConversations()
      .filter(c => c.id !== S.convId)
      .filter(c => !q || `${c.title || ''} ${c.preview || ''} ${c.folder || ''}`.toLowerCase().includes(q))
      .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    if (!convs.length) {
      if (!box.firstChild) box.appendChild(el('div', 'empty', '没有可引用的对话'));
      return;
    }
    for (const c of convs) {
      const row = el('button', 'ref-item quote-target-row');
      row.type = 'button';
      const folderName = String(c.folder || '').split(/[\\/]/).filter(Boolean).pop() || '';
      row.innerHTML =
        `<span class="quote-target-ic">❝</span>` +
        `<span class="main"><span class="t">${escapeHtml(c.title || '未命名对话')}</span>` +
        `<span class="d">${escapeHtml(c.preview || '（没有预览）')}</span>` +
        `<span class="m">${escapeHtml(folderName)} · ${escapeHtml(convTime(c.updatedAt))}</span></span>`;
      row.onclick = () => quoteToConversation(c.id);
      box.appendChild(row);
    }
  }

  async function quoteToConversation(id) {
    const q = S.quoteTarget;
    if (!q) return;
    const view = S.loadSeq;
    await dismissSheetBeforeNavigation('quoteTargetSheet', closeQuoteTarget);
    if (S.loadSeq !== view) return;
    if (!id) {
      const cwd = S.conv?.cwd;
      if (!cwd) { toast('当前对话缺少工作文件夹', 'err'); return; }
      try {
        id = await createConversationId(cwd);
        if (S.loadSeq !== view) return;
      } catch (error) {
        if (S.loadSeq === view) toast(error.message || '新建对话失败', 'err');
        return;
      }
    }
    if (S.convId !== id) {
      await openConv(id, true);
      if (S.convId !== id || !S.conv) return;
    }
    if (addPendingQuote(q)) toast('已加入引用');
  }

  const MAX_PENDING_FILES = 10;
  const pendingFileUploads = new WeakMap();
  const fileCount = files => files.reduce((n, f) => n + (f.missing ? 0 : 1), 0);

  function reselectAttachment(missing) {
    const owner = S.convId;
    const picker = document.createElement('input');
    picker.type = 'file';
    if (missing.missing === 'image') picker.accept = 'image/*';
    picker.onchange = () => {
      if (!picker.files.length || S.convId !== owner || !S.pendingFiles.includes(missing)) return;
      if (missing.missing === 'image') addImageFiles(picker.files, missing);
      else addPhoneFiles(picker.files, missing);
    };
    picker.click();
  }

  let documentSuggestions;
  function renderPendingFiles() {
    const box = $('#pendingFiles');
    box.innerHTML = '';
    box.hidden = S.pendingFiles.length === 0;
    S.pendingFiles.forEach(f => {
      const chip = el('span', 'ref-chip file-chip');
      chip.title = f.path || f.name || '';
      if (f.missing) {
        chip.classList.add('missing-file');
        chip.onclick = e => {
          if (!e.target.closest('button')) reselectAttachment(f);
        };
      }
      chip.appendChild(el('span', 'file-ic', f.missing === 'image' ? '🖼' : '📄'));
      const label = el('span', 'lbl', f.name || '文件');
      if (f.missing) {
        label.tabIndex = 0;
        label.setAttribute('role', 'button');
        label.setAttribute('aria-label', '重新选择 ' + f.name);
        label.onkeydown = e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); reselectAttachment(f); }
        };
      }
      chip.appendChild(label);
      if (f.status) chip.appendChild(el('span', 'file-status', f.status));
      if (!f.missing && window.ClaudeRefDigest?.canParseCloudFile?.(f)) {
        const toggle = el('button', 'cloud-file-toggle', f.cloud ? '✓ 云解析' : '云解析');
        toggle.type = 'button';
        toggle.title = f.cloud ? '取消云解析，保留路径引用' : '发送时上传到 DeepSeek 解析';
        toggle.setAttribute('aria-pressed', String(!!f.cloud));
        documentSuggestions?.describe(toggle, f);
        toggle.onclick = () => {
          if (S.sending || toggle.getAttribute('aria-disabled') === 'true') return;
          f.cloudManual = true;
          f.cloud = !f.cloud;
          renderPendingFiles();
          if (S.convId) saveDraft(S.convId);
        };
        chip.appendChild(toggle);
      }
      const x = el('button', null, '×');
      x.type = 'button';
      x.title = '';
      x.setAttribute('aria-label', '移除');
      x.onclick = () => {
        pendingFileUploads.get(f)?.abort();
        S.pendingFiles = S.pendingFiles.filter(xf => xf.id !== f.id);
        saveDraft(S.convId);
        renderPendingFiles();
        updateSendState();
      };
      chip.appendChild(x);
      box.appendChild(chip);
    });
  }

  function phoneFileDraft(file) {
    return {
      id: 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: file.name || '文件', size: file.size || 0, file, source: 'phone', status: '', smartCandidate: true
    };
  }

  function addPhoneFiles(files, replace) {
    const list = [...(files || [])].filter(Boolean);
    let room = MAX_PENDING_FILES - fileCount(S.pendingFiles);
    let skipped = false;
    for (const file of list) {
      if (!room) { skipped = true; break; }
      const index = replace ? S.pendingFiles.indexOf(replace)
        : S.pendingFiles.findIndex(f => f.missing === 'file' && f.name === file.name && f.size === file.size);
      if (index >= 0) S.pendingFiles[index] = phoneFileDraft(file);
      else S.pendingFiles.push(phoneFileDraft(file));
      room--;
    }
    if (S.convId) saveDraft(S.convId);
    renderPendingFiles();
    updateSendState();
    if (skipped) toast(`最多 ${MAX_PENDING_FILES} 个文件，多余的已忽略`, 'err');
  }

  function addPcFiles(files) {
    let added = 0;
    for (const f of files) {
      if (fileCount(S.pendingFiles) >= MAX_PENDING_FILES) {
        toast(`最多 ${MAX_PENDING_FILES} 个文件`, 'err');
        break;
      }
      if (S.pendingFiles.some(x => x.source === 'pc' && normPath(x.path) === normPath(f.path))) continue;
      S.pendingFiles.push({
        id: 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        name: f.name || '文件',
        size: f.size || 0,
        path: f.path,
        source: 'pc', smartCandidate: true,
        status: ''
      });
      added++;
    }
    renderPendingFiles();
    updateSendState();
    if (added) {
      saveDraft(S.convId);
      toast(`已引用 ${added} 个电脑文件`);
    }
  }

  function uploadPendingFile(f, convId) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.onloadend = () => {
        if (pendingFileUploads.get(f) === xhr) pendingFileUploads.delete(f);
      };
      xhr.open('POST', '/api/upload?id=' + encodeURIComponent(convId));
      xhr.timeout = 120000;
      xhr.ontimeout = () => reject(new Error('上传超时，网络太慢'));
      xhr.setRequestHeader('x-gui-token', TOKEN);
      xhr.setRequestHeader('x-file-name', encodeURIComponent(f.name || 'upload'));
      xhr.upload.onprogress = e => {
        if (!e.lengthComputable) return;
        f.status = '上传 ' + Math.round(e.loaded / e.total * 100) + '%';
        if (S.convId === convId && S.pendingFiles.includes(f)) renderPendingFiles();
      };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300 && data && data.ok) resolve(data);
        else reject(new Error((data && data.error) || ('HTTP ' + xhr.status)));
      };
      xhr.onerror = () => reject(new Error('上传失败，请检查网络'));
      xhr.onabort = () => reject(new Error('附件已移除，消息未发送，请核对草稿后重新发送'));
      xhr.send(f.file);
      pendingFileUploads.set(f, xhr);
    });
  }

  /** 从文件头读真实宽高：手机 WebView 可能把超大图解码成较小尺寸，naturalWidth 不可靠 */
  function readImageDimensions(file) {
    return new Promise(resolve => {
      const r = new FileReader();
      r.onload = () => {
        try {
          const b = new Uint8Array(r.result);
          if (b.length < 12) { resolve(null); return; }
          let w = 0, h = 0;
          if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
            w = (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19];
            h = (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23];
          } else if (b[0] === 0xff && b[1] === 0xd8) {
            let i = 2;
            while (i + 9 < b.length) {
              if (b[i] !== 0xff) { i++; continue; }
              const m = b[i + 1];
              if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
                h = (b[i + 5] << 8) | b[i + 6];
                w = (b[i + 7] << 8) | b[i + 8];
                break;
              }
              const len = (b[i + 2] << 8) | b[i + 3];
              if (len < 2) break;
              i += 2 + len;
            }
          } else if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
                     b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
            const t = String.fromCharCode(b[12], b[13], b[14], b[15]);
            if (t === 'VP8X') {
              w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
              h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
            } else if (t === 'VP8 ') {
              w = (b[26] | (b[27] << 8)) & 0x3fff;
              h = (b[28] | (b[29] << 8)) & 0x3fff;
            } else if (t === 'VP8L') {
              const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
              w = (bits & 0x3fff) + 1;
              h = ((bits >> 14) & 0x3fff) + 1;
            }
          } else if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
            w = b[6] | (b[7] << 8);
            h = b[8] | (b[9] << 8);
          }
          resolve(w > 0 && h > 0 ? { w, h } : null);
        } catch { resolve(null); }
      };
      r.onerror = () => resolve(null);
      r.readAsArrayBuffer(file.slice(0, Math.min(file.size, 256 * 1024)));
    });
  }

  /** 相册图片通常很大，先缩到 1600px 再转 JPEG；保留较小的 PNG 透明背景 */
  function readImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const maxDim = 1600;
          const iw = img.naturalWidth || img.width;
          const ih = img.naturalHeight || img.height;
          const scale = Math.min(1, maxDim / Math.max(iw, ih));
          let w = Math.max(1, Math.round(iw * scale));
          let h = Math.max(1, Math.round(ih * scale));

          const canvas = document.createElement('canvas');
          let type = (file.type === 'image/png' && file.size <= 2.5 * 1024 * 1024)
            ? 'image/png' : 'image/jpeg';
          const draw = () => {
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (type !== 'image/png') {
              ctx.fillStyle = '#fff';
              ctx.fillRect(0, 0, w, h);
            }
            ctx.drawImage(img, 0, 0, w, h);
          };
          draw();

          let dataUrl = canvas.toDataURL(type, 0.85);
          if (dataUrl.length > 4.5 * 1024 * 1024) {
            type = 'image/jpeg';
            w = Math.max(1, Math.round(w * 0.72));
            h = Math.max(1, Math.round(h * 0.72));
            draw();
            dataUrl = canvas.toDataURL('image/jpeg', 0.7);
          }

          URL.revokeObjectURL(url);
          const comma = dataUrl.indexOf(',');
          resolve({
            media_type: dataUrl.slice(5, dataUrl.indexOf(';')),
            data: dataUrl.slice(comma + 1),
            preview: dataUrl,
            name: file.name || '图片'
          });
        } catch (e) {
          URL.revokeObjectURL(url);
          reject(e);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('无法解码这张图片'));
      };
      img.src = url;
    });
  }

  // 同一对话可以连续选图；发送只等待点击前已开始的批次。
  const imageBatches = new Map();
  async function addImageFiles(files, replace) {
    const convId = S.convId;
    const list = [...(files || [])].filter(f => f && /^image\//.test(f.type));
    if (!convId || !list.length) return;
    const batches = imageBatches.get(convId) || new Set();
    imageBatches.set(convId, batches);
    const batch = { items: [], failed: false };
    batches.add(batch);
    try {
      batch.done = prepareImageBatch(convId, list, batch, replace);
      await batch.done;
    } finally {
      batches.delete(batch);
      if (!batches.size) imageBatches.delete(convId);
    }
  }

  async function prepareImageBatch(convId, list, batch, replace) {
    let skipped = 0;
    for (const file of list) {
      try {
        // 太长的截图不在手机 WebView 里切图（容易解码成白图/丢内容）；
        // 直接走文件通道原样上传，模型用 Read 读原图。
        const dims = await readImageDimensions(file);
        const long = dims && dims.w > 0 && dims.h > 3000 && dims.h / dims.w > 3;
        if (!long && S.convId === convId && S.pendingImages.length >= MAX_PENDING_IMAGES) {
          skipped++;
          continue;
        }
        const item = long ? phoneFileDraft(file) : await readImageFile(file);
        const visible = S.convId === convId;
        const draft = visible ? composerDraft() : (S.drafts.get(convId) ||
          { text: '', images: [], refs: [], files: [], quotes: [] });
        const target = long ? draft.files : draft.images;
        if (long ? fileCount(target) >= MAX_PENDING_FILES : target.length >= MAX_PENDING_IMAGES) {
          batch.failed = true;
          if (long && visible) toast(`最多 ${MAX_PENDING_FILES} 个文件`, 'err');
          if (!long) skipped++;
          continue;
        }
        const missing = replace ? draft.files.indexOf(replace) : draft.files.findIndex(f => f.name === item.name &&
          (long ? f.missing === 'file' && f.size === item.size : f.missing === 'image'));
        if (replace && missing < 0) continue;
        if (missing >= 0) draft.files.splice(missing, 1);
        target.push(item);
        batch.items.push(item);
        storeDraft(convId, draft);
        if (visible) {
          if (long) {
            S.pendingFiles = draft.files;
            renderPendingFiles();
            toast(`长截图 ${dims.w}×${dims.h}：已按文件发送，模型会直接读取原图`);
          } else {
            if (missing >= 0) {
              S.pendingFiles = draft.files;
              renderPendingFiles();
            }
            S.pendingImages = draft.images;
            renderPendingImages();
          }
          updateSendState();
        }
      } catch (e) {
        batch.failed = true;
        if (S.convId === convId) toast('图片读取失败：' + (file.name || '未知文件'), 'err');
      }
    }
    if (skipped) batch.failed = true;
    if (skipped && S.convId === convId) toast(`最多 ${MAX_PENDING_IMAGES} 张图片，多余的已忽略`, 'err');
    if (S.convId === convId) storeDraft(convId, composerDraft());
    persistDraftNow(convId, true);
  }

  // ---------------------------------------------------------------- 发送

  async function composeWithRefs(text, refs) {
    // handoff=1 只取最近一次压缩摘要 + 最近几十条，避免把整份长转录拉过来；多个引用并行拉取。
    const packs = await Promise.all(refs.map(async r => {
      const c = await api('/api/conversation?id=' + encodeURIComponent(r.id) + '&handoff=1&handoffOnly=1', { timeout: 30000 });
      return {
        id: r.id,
        title: c.title || r.title,
        cwd: c.cwd || r.cwd,
        updatedAt: r.updatedAt,
        messages: c.messages || []
      };
    }));
    const digest = window.ClaudeRefDigest;
    if (!digest || typeof digest.buildBlock !== 'function') {
      throw new Error('引用摘要模块未加载');
    }
    const block = digest.buildBlock(packs, text, {
      maxChars: refs.length > 1 ? 15000 : 12000
    });
    return block ? (text ? text + '\n\n' : '') + block : text;
  }

  // Android 输入法可能先报 compositionend，再提交最后一次 input。
  let composerComposition = null;
  function endComposerComposition() {
    const active = composerComposition;
    if (!active) return;
    setTimeout(() => {
      if (composerComposition === active) composerComposition = null;
      active.finish();
    }, 0);
  }

  function rememberDraftEdit(input, kind) {
    const send = S.sends.get(S.convId);
    if (!send || !send.prefixIntact) return;
    send.edit = input.value === send.observedText
      ? { kind, start: input.selectionStart, end: input.selectionEnd } : null;
  }

  function observeDraftEdit(input) {
    const send = S.sends.get(S.convId);
    if (!send || !send.prefixIntact) return;
    const edit = send.edit;
    send.edit = null;
    // 全选重输、撤销和未知输入即使结果与旧前缀相同，也要保留整份新稿。
    let start = edit && edit.start;
    if (edit && edit.start === edit.end && /Backward$/.test(edit.kind)) {
      start -= Math.max(0, send.observedText.length - input.value.length);
    }
    send.prefixIntact = !!edit && start >= send.prefix.length && input.value.startsWith(send.prefix) &&
      /^(insert(Text|CompositionText|FromComposition|LineBreak|FromPaste)|delete(Content|Word)(Backward|Forward)|deleteByCut)$/.test(edit.kind);
    send.observedText = input.value;
  }

  function consumeSentDraft(id, sent, send) {
    const visible = S.convId === id;
    const original = visible ? composerDraft() : S.drafts.get(id);
    if (!original) return;
    const draft = { ...original };
    if (send.prefixIntact && draft.text === send.observedText && draft.text.startsWith(sent.text)) {
      draft.text = draft.text.slice(sent.text.length);
    }
    for (const key of ['images', 'refs', 'files']) {
      draft[key] = draft[key].filter(item => !sent[key].includes(item));
    }
    // 请求在途时用户可以编辑或添加引用，下一条草稿保留这些新内容。
    draft.quotes = numberMobileQuotes(draft.quotes.filter(q =>
      !sent.quotes.some(posted => posted.id === q.id && posted.comment === q.comment)));
    storeDraft(id, draft);
    persistDraftNow(id, true);
    if (!visible) return;
    const input = $('#input');
    if (input.value !== draft.text) {
      const start = Math.max(0, input.selectionStart - sent.text.length);
      const end = Math.max(0, input.selectionEnd - sent.text.length);
      const direction = input.selectionDirection;
      input.value = draft.text;
      input.setSelectionRange(start, end, direction);
    }
    S.pendingImages = draft.images;
    S.pendingRefs = draft.refs;
    S.pendingFiles = draft.files;
    S.pendingQuotes = draft.quotes;
    for (const ref of sent.refs) {
      if (S.refSel.get(ref.id) === ref) S.refSel.delete(ref.id);
    }
    renderPendingImages();
    renderPendingRefs();
    renderPendingQuotes();
    renderPendingFiles();
    autoGrow();
  }

  function assertSendSelectionIntact(sent, batchItems = []) {
    const removed = sent.images.some(image => !S.pendingImages.includes(image)) ||
      sent.refs.some(ref => !S.pendingRefs.some(item => item.id === ref.id)) ||
      sent.files.some(file => !S.pendingFiles.includes(file)) ||
      batchItems.some(item => !S.pendingImages.includes(item) && !S.pendingFiles.includes(item));
    if (removed) {
      saveDraft(S.convId);
      persistDraftNow(S.convId, true);
      throw new Error('待发送内容已变化，消息未发送，请核对草稿后重新发送');
    }
  }

  async function sendMessage() {
    const sentAt = performance.now();
    const sendConvId = S.convId;
    if (!sendConvId || S.sending) return;
    if (S.pendingFiles.some(f => f.missing)) {
      toast('草稿里有附件需要重新选择，请点附件重选或移除后再发送', 'err');
      return;
    }
    const sent = composerDraft();
    const batches = [...(imageBatches.get(sendConvId) || [])];
    const { refs, quotes } = sent;
    let files = sent.files;
    const text = sent.text.trim();
    if (!text && !sent.images.length && !refs.length && !files.length && !quotes.length && !batches.length) return;
    const seq = S.loadSeq;
    const sameView = () => S.convId === sendConvId && S.loadSeq === seq;
    const sentPreview = composerSpace ? imgView : null;
    const sentPreviewIndex = sentPreview?.index;
    const send = {
      prefix: sent.text, observedText: sent.text, prefixIntact: true, edit: null,
      posting: false, ended: false
    };
    let accepted = false;
    S.sends.set(sendConvId, send);
    updateSendState();
    try {
      if (batches.length) {
        await Promise.all(batches.map(batch => batch.done));
        if (!sameView()) return;
        if (batches.some(batch => batch.failed)) throw new Error('有图片未能加入，消息未发送，请核对附件');
        const batchItems = batches.flatMap(batch => batch.items);
        assertSendSelectionIntact(sent, batchItems);
        // 长截图走文件通道。按引用匹配，既不重复首张，也不带上等待期间新选的内容。
        const selected = new Set([...sent.images, ...files, ...batchItems]);
        sent.images = S.pendingImages.filter(item => selected.has(item));
        files = sent.files = S.pendingFiles.filter(item => selected.has(item));
      }
      const images = sent.images.map(x => ({ media_type: x.media_type, data: x.data }));
      if (S.needsResumeSync) await resumeSync(true);
      if (!sameView()) return;
      if (S.needsHistoryRender) renderMessages(true);
      let sentSteer = S.running;
      let finalText = text;
      if (refs.length) {
        toast('正在整理引用…');
        finalText = await composeWithRefs(text, refs);
        if (!sameView()) return;
      }

      assertSendSelectionIntact(sent);
      const forCloud = files.filter(f => documentSuggestions?.useCloud(f, text) ?? (f.cloud && !f.cloudAdvice));
      const cloud = forCloud.length ? window.ClaudeRefDigest.cloudFileSelection(forCloud, files) : null;
      if (cloud) {
        if (text.startsWith('/')) throw new Error('斜杠命令不能附带云解析文档。');
        if (!await confirmCloudUpload(cloud)) return;
        finalText = [finalText, cloud.label].filter(Boolean).join('\n\n');
      }
      const filePaths = [];
      const needsUpload = files.some(f => !f.path);
      if (needsUpload) toast('正在上传文件…');
      for (const f of files) {
        if (f.path) {
          if (!forCloud.includes(f)) filePaths.push(f.path);
          continue;
        }
        if (!f.file) continue;
        f.status = '准备上传…';
        renderPendingFiles();
        const data = await uploadPendingFile(f, sendConvId);
        // 保存到原会话的附件对象，切走后不继续发送，也不让用户回来时重复上传。
        f.path = data.path;
        f.name = data.name || f.name;
        f.status = '已上传';
        if (S.convId === sendConvId) storeDraft(sendConvId, composerDraft());
        persistDraftNow(sendConvId, true);
        if (S.convId === sendConvId) renderPendingFiles();
        if (!sameView()) return;
        assertSendSelectionIntact(sent);
        if (!forCloud.includes(f)) filePaths.push(data.path);
      }

      if (filePaths.length) {
        const block = '[引用的文件/文件夹，请按需读取]\n' +
          filePaths.map(p => '- [文件] ' + p).join('\n');
        finalText = finalText ? finalText + '\n\n' + block : block;
      }

      const settingsSave = settingsWrites.get(sendConvId);
      if (settingsSave) {
        await settingsSave;
        if (!sameView()) return;
        assertSendSelectionIntact(sent);
      }
      const selected = new Set(quotes.map(q => q.id));
      sent.quotes = numberMobileQuotes(S.pendingQuotes.filter(q => selected.has(q.id)));
      if (!finalText && !images.length && !sent.quotes.length) return;
      rememberMobileQuotePositions(sendConvId, sent.quotes);
      if (sent.quotes.length) finalText = withQuoteBlocks(finalText, sent.quotes);
      const payload = { id: sendConvId, text: finalText };
      if (cloud) {
        if (cloud.selected.some(f => !f.path)) throw new Error('附件已变化，请确认后重新发送。');
        payload.cloudConsent = true;
        payload.cloudFiles = cloud.selected.map(f => f.path);
        toast('正在发送云解析文档，请稍候…');
      }
      if (images.length) payload.images = images;
      const body = JSON.stringify(payload);
      send.posting = true;
      const post = async route => {
        const headers = route === '/api/chat' ? { 'x-client-prep-ms': String(Math.round(performance.now() - sentAt)) } : undefined;
        const reply = await api(route, { method: 'POST', body, headers, timeout: 120000 + (cloud?.selected.length || 0) * 300000 });
        if (reply?.ok !== true) {
          // 代理可能返回 HTML 或截断的 200。保留草稿并核对状态，不能自动重发。
          if (sameView()) void refreshConversation(true);
          throw new Error('发送结果未确认，草稿已保留，请先核对对话再重发');
        }
      };
      // 只有服务端明确拒绝本次提交，才按另一种状态重试；同一消息最多 chat → steer → chat。
      if (!sentSteer) {
        try {
          await post('/api/chat');
        } catch (e) {
          if (e.status !== 409 || !/还在处理中/.test(e.message)) throw e;
          if (!sameView()) return;
          assertSendSelectionIntact(sent);
          send.ended = false;
          sentSteer = true;
        }
      }
      if (sentSteer) {
        try {
          await post('/api/steer');
        } catch (e) {
          if (e.status !== 409 || !(e.notRunning || /刚刚结束/.test(e.message))) throw e;
          if (!sameView()) return;
          await resumeSync(true);
          if (!sameView()) return;
          assertSendSelectionIntact(sent);
          S.running = false;
          S.needsResumeSync = false;
          renderMessages(true);
          send.ended = false;
          await post('/api/chat');
          sentSteer = false;
        }
      }
      accepted = true;
      if (!sameView() || send.ended) return;
      if (!sentSteer) separateFinishedTurn();
      S.running = true;
      updateComposer();
      notifyPageTask(true);
      forceScrollBottom();
      startLivePolling();
      // SSE 可能正在重连；发送成功后先在本地画出这条消息，回显到了会去重
      appendSentUser({
        id: 'local' + Date.now(),
        role: 'user',
        text: finalText,
        images: images.length ? images : undefined,
        steer: sentSteer,
        ts: new Date().toISOString()
      });
      forceScrollBottom();
      // 输入框高度、键盘和运行状态栏可能稍后才变，补两次贴底
      const adjustScroll = () => { if (sameView()) maybeScroll(); };
      setTimeout(adjustScroll, 120);
      setTimeout(adjustScroll, 400);
      // 悬浮窗插话时 App 会先暂停手机操作；消息发出后通知 App 继续。
      try {
        if (window.AndroidDownloads && AndroidDownloads.phoneSent) AndroidDownloads.phoneSent();
      } catch { /* 非 App 环境 */ }
    } catch (e) {
      // 让未上传成功的文件回到可重试状态
      for (const f of files) {
        if (!f.path) f.status = '';
      }
      if (S.convId === sendConvId) {
        renderPendingFiles();
        toast(e.message || '发送失败', 'err');
      }
    } finally {
      // 状态和回显可立即更新，修改文字要等原会话正在组的词提交完成。
      if (accepted) {
        while (composerComposition && composerComposition.id === sendConvId) {
          await composerComposition.done;
        }
        consumeSentDraft(sendConvId, sent, send);
        if (sameView() && imgView === sentPreview && imgView.index === sentPreviewIndex && !imgAnimating) {
          closeImageViewer();
        }
      }
      S.sends.delete(sendConvId);
      if (S.convId === sendConvId) {
        if (S.pendingFiles.length) documentSuggestions?.refresh();
        updateSendState();
      }
    }
  }

  function closeStopConfirm() {
    $('#confirmStop').hidden = true;
  }

  function stopRun() {
    if (!S.convId || !S.running) return;
    $('#confirmStop').hidden = false;
  }

  async function doStop() {
    closeStopConfirm();
    if (!S.convId) return;
    try {
      await api('/api/stop', { method: 'POST', body: JSON.stringify({ id: S.convId }) });
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  function autoGrow() {
    const ta = $('#input');
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 132) + 'px';
  }

  function syncViewportHeight() {
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    if (h > 0) {
      document.documentElement.style.setProperty('--app-h', Math.round(h) + 'px');
      document.documentElement.style.setProperty('--viewer-top', (vv?.offsetTop || 0) + 'px');
    }
  }

  function isNearBottom(box) {
    const m = box || $('#messages');
    return m.scrollHeight - m.scrollTop - m.clientHeight < NEAR_BOTTOM_PX;
  }

  /** 预取和自动补页的目标距离统一按 1.4 屏算。 */
  function olderFastDistance(m) {
    return Math.max(900, Math.round(m.clientHeight * 1.4));
  }

  /** 快速甩动时提前 1.4 屏预取，慢速阅读时只接近顶部再补。 */
  function olderPrefetchDistance(m) {
    if (scrollVelocity > 0.8) return olderFastDistance(m);
    return Math.max(120, Math.round(m.clientHeight * 0.2));
  }

  /** 自动补页补到 1.4 屏缓冲；途中先遇到上一轮用户消息就提前停。 */
  function olderPumpDistance(m) {
    return olderFastDistance(m);
  }

  let olderPumpTimer = 0;
  // 刚加载的页里出现普通用户消息：已经接到上一轮任务，自动续拉停在这里。
  let olderBoundaryHit = false;

  /** 停在顶部附近时连续补页，直到积够 1.4 屏或遇到上一轮用户消息。 */
  function pumpOlderMessages() {
    // 新一页已经在加载：保持当前状态，等这次加载自己收尾。
    if (S.loadingOlder) return;
    const box = $('#messages');
    const canPump = S.convId && S.conv && S.conv.hasMore && !document.hidden
      && Date.now() >= olderRetryAt && !olderBoundaryHit
      && box && box.scrollTop <= olderPumpDistance(box);
    if (canPump) {
      loadOlderMessages();
      return;
    }
    // 补页链结束：恢复按钮文案，别一直停在“正在加载”。
    if (olderChainPending) {
      olderChainPending = false;
      if (box) setOlderButtonsLoading(false);
    }
  }

  function scheduleOlderPump(delay = 100) {
    if (olderPumpTimer) return;
    olderPumpTimer = setTimeout(() => {
      olderPumpTimer = 0;
      pumpOlderMessages();
    }, delay);
  }

  /** 手指/滚轮明确往上滑但列表已到顶、不再产生 scroll 事件时，也能主动补一页。 */
  function maybeAutoLoadOlder() {
    if (!S.conv || !S.conv.hasMore || S.loadingOlder || Date.now() < olderRetryAt) return;
    const box = $('#messages');
    if (box && box.scrollTop <= olderPrefetchDistance(box)) {
      olderBoundaryHit = false;
      loadOlderMessages();
    }
  }

  let scrollFrame = 0;
  let scrollHoldUntil = 0;
  let lastScrollTop = 0;
  let lastScrollEventAt = 0;
  let scrollVelocity = 0; // 向上滚动的 px/ms，用来区分快速甩动和慢读
  // 用户主动上滑看历史后，状态更新不要把人拽回底部
  let readingHistory = false;
  // 只有手指真正滑动/滚轮时才判断“在看历史”，避免流式内容重排的滚动被误判
  let lastUserScrollAt = 0;

  /** 用户手指刚碰过消息区，短时间内不要自动回到底部，避免和滑动抢 */
  function holdAutoScroll() {
    scrollHoldUntil = Date.now() + 1200;
  }

  function markUserScroll() {
    readingAnchor = null;
    // 手势比已排队的贴底优先，包括刚发送时补的布局帧。
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
    lastUserScrollAt = Date.now();
  }

  function maybeScroll(force) {
    if (!force) {
      if (readingHistory) return;
      if (Date.now() < scrollHoldUntil) return;
      // 不再检查“是否接近底部”：过程块可能一次撑高很多，
      // 只要用户没在翻历史，就应该继续跟随到底
    } else {
      readingAnchor = null;
      readingHistory = false;
    }
    if (scrollFrame && !force) return;
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (mobileQuoteNote?.mode === 'edit') return;
      // 排队这一帧里用户可能刚开始看历史；不重新检查会把人拽回底部。
      if (!force && (readingHistory || Date.now() < scrollHoldUntil)) return;
      const m = $('#messages');
      m.scrollTop = m.scrollHeight;
      lastScrollTop = m.scrollTop;
    });
  }

  /** 发送后强制贴底：清掉“看历史”状态，并等输入框/键盘布局稳定 */
  function forceScrollBottom() {
    readingHistory = false;
    scrollHoldUntil = 0;
    maybeScroll(true);
  }

  // ---------------------------------------------------------------- 新对话

  let pendingCreation = null;

  function openSheet() {
    pendingCreation = null;
    const box = $('#folderList');
    box.innerHTML = '';
    const seen = new Set();
    for (const f of (S.boot && S.boot.folders) || []) {
      if (!f || !f.path || seen.has(f.path)) continue;
      seen.add(f.path);
      const b = el('button', 'folder-pick');
      b.type = 'button';
      b.innerHTML = `<div class="n">${escapeHtml(f.name)}</div><div class="p">${escapeHtml(f.path)}</div>`;
      b.onclick = () => newConversation(f.path);
      box.appendChild(b);
    }
    if (!box.children.length) {
      box.innerHTML = '<div class="empty">还没有文件夹，点下方按钮选择文件夹</div>';
    }
    $('#sheet').hidden = false;
  }

  function closeSheet() {
    $('#sheet').hidden = true;
  }

  /** 目录选择器里「上一级」的目标：盘符根目录再往上就是磁盘列表（空路径）。 */
  function folderPickerParent() {
    if (S.pickParent) return S.pickParent;
    if (S.pickPath && /^[A-Za-z]:[\\/]?$/.test(S.pickPath)) return '';
    return null;
  }

  function folderKey(p) {
    if (typeof p !== 'string') return '';
    return /^(?:[a-z]:|\\\\)/i.test(p)
      ? p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : p.replace(/\/+$/, '') || '/';
  }

  function sameFolder(a, b) {
    return typeof a === 'string' && typeof b === 'string' && folderKey(a) === folderKey(b);
  }

  function applyFolderChange(id, cwd) {
    if (!cwd || S.convId !== id) return;
    currentFolderEvent = { cwd };
    if (!S.conv || S.conv.cwd === cwd) return;
    S.conv.cwd = cwd;
    updateHeader();
    const label = $('#messages .chat-empty-folder code');
    if (label) label.textContent = cwd;
    const messages = $('#messages');
    for (const turn of messages.querySelectorAll('.msg.assistant')) turn.onFolderChange?.(cwd);
    // 图片 URL 里原本只有会话 id 和相对路径；换目录后让 WebView 重新取图。
    for (const img of messages.querySelectorAll('img.md-image[src^="/api/local-image?"]')) {
      const url = new URL(img.src);
      const path = url.searchParams.get('path') || '';
      if (path && !/^(?:[a-z]:|[\\/]|file:)/i.test(path)) {
        url.searchParams.set('cwd', cwd);
        img.src = url.pathname + url.search;
      }
    }
  }

  let moveTarget = null;
  let folderReadSeq = 0;
  let creatingFolder = null;

  function chooseMoveFolder(id, cwd, running) {
    if (!id) return;
    if (running) { toast('对话正在运行，等这一轮结束后再移动', 'err'); return; }
    openFolderPicker({ id, cwd, saving: false });
  }

  function openFolderPicker(target = null) {
    moveTarget = target;
    S.pickQuick = [];
    $('#folderUse').textContent = target ? '选择此文件夹' : '在此新建对话';
    $('#folderDrives').textContent = IS_PHONE_LOCAL ? '位置' : '磁盘';
    $('#folderSheet').hidden = false;
    const start = target?.cwd || S.conv?.cwd || '';
    loadFolderPickerDir(start).catch(async e => {
      if (!start) return toast('读取目录失败：' + e.message, 'err');
      try {
        if (await loadFolderPickerDir('')) toast('原文件夹不可用，已切到位置列表', 'err');
      } catch (err) {
        toast('读取目录失败：' + err.message, 'err');
      }
    });
  }

  function closeFolderPicker() {
    moveTarget = null;
    folderReadSeq++;
    $('#folderSheet').hidden = true;
    closeNewFolderDialog();
  }

  function openNewFolderDialog() {
    if (!S.pickPath) {
      toast('请先进入一个磁盘或文件夹', 'err');
      return;
    }
    $('#newFolderParent').textContent = S.pickPath;
    $('#newFolderName').value = '';
    $('#newFolderCreate').disabled = true;
    $('#newFolderSheet').hidden = false;
    setTimeout(() => $('#newFolderName').focus(), 60);
  }

  function closeNewFolderDialog() {
    creatingFolder = null;
    $('#newFolderSheet').hidden = true;
  }

  function updateNewFolderButton() {
    $('#newFolderCreate').disabled = !!creatingFolder || !$('#newFolderName').value.trim();
  }

  async function createNewFolder() {
    if (!S.pickPath) {
      toast('请先进入一个磁盘或文件夹', 'err');
      return;
    }
    const name = $('#newFolderName').value.trim();
    if (!name) {
      toast('请输入文件夹名称', 'err');
      return;
    }
    const btn = $('#newFolderCreate');
    if (btn.disabled) return;
    const request = creatingFolder = {};
    const view = folderReadSeq;
    btn.disabled = true;
    let data;
    try {
      data = await api('/api/fs/mkdir', {
        method: 'POST',
        body: JSON.stringify({ path: S.pickPath, name })
      });
      if (!data.ok || !data.path) throw new Error('未确认新建的文件夹');
    } catch (e) {
      if (request !== creatingFolder) return;
      creatingFolder = null;
      updateNewFolderButton();
      toast(e.message, 'err');
      return;
    }
    if (request !== creatingFolder || view !== folderReadSeq || $('#newFolderSheet').hidden) return;
    closeNewFolderDialog();
    loadFolderPickerDir(data.path).then(ok => { if (ok) toast('文件夹已创建'); })
      .catch(e => toast('读取失败：' + e.message, 'err'));
  }

  async function loadFolderPickerDir(p) {
    const seq = ++folderReadSeq;
    const current = () => seq === folderReadSeq && !$('#folderSheet').hidden;
    // 请求一发出就撤掉上个目录的操作，只有本次读取成功才能新建或移动。
    S.pickPath = '';
    S.pickParent = null;
    S.pickEntries = [];
    $('#folderPath').textContent = p || '读取中…';
    $('#folderUp').disabled = $('#folderNew').disabled = $('#folderUse').disabled = true;
    $('#folderBrowser').innerHTML = '<div class="pc-empty">读取中…</div>';
    try {
      const data = await api('/api/fs?path=' + encodeURIComponent(p || ''));
      if (!current()) return false;
      if (data.error || typeof data.path !== 'string' || !Array.isArray(data.entries)
          || (p && !sameFolder(p, data.path))) throw new Error(data.error || '未确认目标目录');
      S.pickEntries = data.entries.filter(e => e?.isDir && e.path && !e.hidden);
      S.pickQuick = Array.isArray(data.quick) ? data.quick : [];
      S.pickParent = data.parent || null;
      S.pickPath = data.path;
    } catch (e) {
      if (!current()) return false;
      renderFolderPicker(p);
      throw e;
    }
    renderFolderPicker();
    return true;
  }

  function renderFolderPicker(failedPath = null) {
    $('#folderPath').textContent = failedPath || S.pickPath || (IS_PHONE_LOCAL ? '手机存储位置' : '此电脑（选择磁盘）');
    $('#folderUp').disabled = folderPickerParent() === null;
    $('#folderNew').disabled = !S.pickPath;
    $('#folderUse').disabled = !S.pickPath;

    const box = $('#folderBrowser');
    box.innerHTML = '';
    if (failedPath !== null) {
      const retry = el('button', 'pc-row', '读取失败，点此重试');
      retry.type = 'button';
      retry.onclick = () => loadFolderPickerDir(failedPath).catch(e => toast('读取失败：' + e.message, 'err'));
      box.appendChild(retry);
    }

    if (moveTarget) {
      const folders = (S.boot?.folders || []).filter(f => f?.path && f.exists !== false);
      if (folders.length) box.appendChild(el('div', 'pc-group', '工作台文件夹'));
      for (const f of folders) {
        const row = el('button', 'folder-pick');
        row.type = 'button';
        row.append(el('div', 'n', f.name || f.path), el('div', 'p', f.path));
        row.onclick = () => submitFolderChoice(f.path);
        box.appendChild(row);
      }
    }

    const quick = (S.pickQuick || []).filter(q => q && q.path && q.path !== S.pickPath);
    if (quick.length) {
      box.appendChild(el('div', 'pc-group', '常用位置'));
      for (const q of quick) {
        const row = el('button', 'pc-row');
        row.type = 'button';
        row.appendChild(el('span', 'pc-ic', '★'));
        row.appendChild(el('span', 'pc-name', q.name));
        row.appendChild(el('span', 'pc-arrow', '›'));
        row.onclick = () => loadFolderPickerDir(q.path)
          .catch(err => toast('读取失败：' + err.message, 'err'));
        box.appendChild(row);
      }
    }

    if (failedPath !== null) return;
    if (S.pickPath) box.appendChild(el('div', 'pc-group', '文件夹'));
    if (!S.pickEntries.length) {
      box.appendChild(el('div', 'pc-empty', '这个文件夹里没有子文件夹'));
    }
    for (const e of S.pickEntries) {
      const row = el('button', 'pc-row');
      row.type = 'button';
      row.appendChild(el('span', 'pc-ic', '📁'));
      row.appendChild(el('span', 'pc-name', e.name));
      row.appendChild(el('span', 'pc-arrow', '›'));
      row.onclick = () => loadFolderPickerDir(e.path)
        .catch(err => toast('读取失败：' + err.message, 'err'));
      if (S.pickPath) bindLongPressDelete(row, e.path, e.name, !!e.created);
      box.appendChild(row);
    }
  }

  function bindLongPressDelete(row, targetPath, name, created) {
    let timer = 0;
    let sx = 0;
    let sy = 0;
    let longPressed = false;
    const cancelPress = () => {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
    };
    row.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      sx = e.clientX;
      sy = e.clientY;
      longPressed = false;
      cancelPress();
      timer = setTimeout(() => {
        timer = 0;
        if (!row.isConnected || $('#folderSheet').hidden) return;
        longPressed = true;
        askDeleteFolder(targetPath, name, created);
      }, 650);
    });
    row.addEventListener('pointermove', e => {
      if (!timer) return;
      if (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10) cancelPress();
    });
    row.addEventListener('pointerup', cancelPress);
    row.addEventListener('pointercancel', cancelPress);
    row.addEventListener('pointerleave', cancelPress);
    row.addEventListener('contextmenu', e => e.preventDefault());

    const navigate = row.onclick;
    row.onclick = e => {
      if (longPressed) {
        longPressed = false;
        e.preventDefault();
        return;
      }
      if (navigate) navigate.call(row, e);
    };
  }

  async function askDeleteFolder(targetPath, name, created) {
    if (!created) {
      toast('只能删除通过 APP 新建的文件夹', 'err');
      return;
    }
    const label = name ? `${name}\n${targetPath}` : targetPath;
    if (!window.confirm(`删除文件夹？\n\n${label}\n\n里面的文件、子文件夹和相关对话会一起删除，无法恢复。`)) return;
    const view = folderReadSeq;
    try {
      const data = await api('/api/fs/delete', {
        method: 'POST',
        body: JSON.stringify({ path: targetPath })
      });
      if (view !== folderReadSeq) return;
      if (!data.ok) throw new Error('未确认文件夹删除结果');
      const n = Number(data && data.removedConversations) || 0;
      toast(n ? `文件夹和 ${n} 个对话已删除` : '文件夹已删除');
      await loadFolderPickerDir(S.pickPath);
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  async function submitFolderChoice(cwd) {
    if (!cwd) {
      toast('请先选择磁盘和文件夹', 'err');
      return;
    }
    const target = moveTarget;
    if (!target) {
      return newConversation(cwd);
    }
    if (target.saving) return;
    if (sameFolder(cwd, target.cwd)) { closeFolderPicker(); return; }
    target.saving = true;
    const folderAtRequest = currentFolderEvent;
    try {
      const data = await api('/api/conversation?id=' + encodeURIComponent(target.id), {
        method: 'PATCH', body: JSON.stringify({ cwd })
      });
      const saved = data.conversation?.cwd;
      if (!sameFolder(saved, cwd)) throw new Error('当前服务未确认移动，请检查是否已更新工作台');
      if (folderAtRequest === currentFolderEvent || sameFolder(currentFolderEvent?.cwd, saved)) {
        applyFolderChange(target.id, saved);
      }
      scheduleBootRefresh();
      if (target === moveTarget) closeFolderPicker();
      toast('已移至所选文件夹');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      target.saving = false;
    }
  }

  async function createConversationId(cwd) {
    const data = await api('/api/conversation', { method: 'POST', body: JSON.stringify({ cwd }) });
    // 直接打开已确认的会话，列表与 conv_created 共用后台刷新，不让慢列表阻塞新对话。
    scheduleBootRefresh();
    if (typeof data.id !== 'string' || !data.id.trim() || data.ok === false) {
      throw new Error('新建结果未确认，请先核对对话列表');
    }
    return data.id;
  }

  function dismissSheetBeforeNavigation(id, close) {
    // 弹层关闭会自动 history.back()。先等它退栈，以免把刚打开的对话退掉。
    const done = history.state?.sheet === id
      ? new Promise(resolve => window.addEventListener('popstate', resolve, { once: true })) : null;
    close();
    return done;
  }

  async function newConversation(cwd) {
    if (pendingCreation || $('#sheet').hidden) return;
    cwd = String(cwd || '').trim();
    if (!cwd) {
      toast('请选择一个工作文件夹', 'err');
      return;
    }
    const request = pendingCreation = {};
    const view = S.loadSeq;
    const picker = !$('#folderSheet').hidden;
    const folder = folderReadSeq;
    const current = () => pendingCreation === request && view === S.loadSeq;
    try {
      const id = await createConversationId(cwd);
      if (!current() || $('#sheet').hidden || folderReadSeq !== folder) return;
      if (picker) await dismissSheetBeforeNavigation('folderSheet', closeFolderPicker);
      if (!current() || $('#sheet').hidden) return;
      await dismissSheetBeforeNavigation('sheet', closeSheet);
      if (current()) void openConv(id);
    } catch (e) {
      if (current() && !$('#sheet').hidden) toast(e.message, 'err');
    } finally {
      if (pendingCreation === request) pendingCreation = null;
    }
  }

  // ---------------------------------------------------------------- 附件与引用

  function openAttachSheet() { $('#attachSheet').hidden = false; }
  function closeAttachSheet() { $('#attachSheet').hidden = true; }

  function allConversations() {
    const out = [];
    for (const f of (S.boot && S.boot.folders) || []) {
      for (const c of f.conversations || []) out.push({ ...c, folder: f.path });
    }
    return out;
  }

  function openRefPicker() {
    S.refSel = new Map((S.pendingRefs || []).map(r => [r.id, r]));
    $('#refSearch').value = '';
    renderRefList();
    $('#refSheet').hidden = false;
  }

  function closeRefSheet() { $('#refSheet').hidden = true; }

  function updateRefCount() {
    const n = S.refSel.size;
    $('#refCount').textContent = n ? `已选 ${n} / 3` : '未选择（最多 3 个）';
  }

  function renderRefList() {
    const box = $('#refList');
    box.innerHTML = '';
    updateRefCount();
    const q = ($('#refSearch').value || '').trim().toLowerCase();
    const convs = allConversations()
      .filter(c => !S.convId || c.id !== S.convId)
      .filter(c => {
        if (!q) return true;
        return `${c.title || ''} ${c.preview || ''} ${c.folder || ''}`.toLowerCase().includes(q);
      })
      .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));

    if (!convs.length) {
      box.innerHTML = '<div class="empty">没有可引用的对话</div>';
      return;
    }

    for (const c of convs) {
      const empty = !!c.placeholder || !c.turns;
      const sel = S.refSel.has(c.id);
      const row = el('button', 'ref-item' + (sel ? ' sel' : '') + (empty ? ' off' : ''));
      row.type = 'button';
      row.disabled = empty;
      const folderName = String(c.folder || '').split(/[\\/]/).filter(Boolean).pop() || '';
      row.innerHTML =
        `<span class="check">${sel ? '✓' : ''}</span>` +
        `<span class="main"><span class="t">${escapeHtml(c.title || '未命名对话')}</span>` +
        `<span class="d">${escapeHtml(c.preview || '（没有预览）')}</span>` +
        `<span class="m">${escapeHtml(folderName)} · ${escapeHtml(convTime(c.updatedAt))} · ${Number(c.turns) || 0} 轮</span></span>`;
      row.onclick = () => {
        if (empty) return;
        if (S.refSel.has(c.id)) {
          S.refSel.delete(c.id);
        } else {
          if (S.refSel.size >= 3) {
            toast('最多同时引用 3 个对话', 'err');
            return;
          }
          S.refSel.set(c.id, {
            id: c.id,
            title: c.title || '未命名对话',
            cwd: c.folder || c.cwd,
            updatedAt: c.updatedAt,
            turns: c.turns
          });
        }
        renderRefList();
      };
      box.appendChild(row);
    }
  }

  function confirmRefs() {
    S.pendingRefs = [...S.refSel.values()];
    renderPendingRefs();
    closeRefSheet();
    updateSendState();
    if (S.pendingRefs.length) toast(`已引用 ${S.pendingRefs.length} 个对话`);
  }

  // ---------------------------------------------------------------- 电脑文件浏览

  function openPcFileBrowser() {
    S.pcSel = new Map();
    const start = (S.conv && S.conv.cwd) || '';
    $('#pcFileSheet').hidden = false;
    loadPcDir(start).catch(e => toast('读取电脑目录失败：' + e.message, 'err'));
  }

  function closePcFileSheet() {
    $('#pcFileSheet').hidden = true;
  }

  async function loadPcDir(p) {
    const data = await api('/api/fs?files=1&path=' + encodeURIComponent(p || ''));
    S.pcPath = data.path || '';
    S.pcParent = data.parent || null;
    S.pcEntries = (data.entries || []).filter(e => e.isDir || !e.hidden);
    renderPcList();
  }

  function renderPcList() {
    $('#pcPath').textContent = S.pcPath || '此电脑（选择磁盘）';
    $('#pcUp').disabled = !S.pcParent;
    const box = $('#pcList');
    box.innerHTML = '';
    if (!S.pcEntries.length) {
      box.innerHTML = '<div class="pc-empty">这个文件夹是空的</div>';
    }
    for (const e of S.pcEntries) {
      const sel = !e.isDir && S.pcSel.has(e.path);
      const row = el('button', 'pc-row' + (sel ? ' sel' : ''));
      row.type = 'button';
      row.appendChild(el('span', 'pc-ic', e.isDir ? '📁' : '📄'));
      row.appendChild(el('span', 'pc-name', e.name));
      if (!e.isDir && e.size) row.appendChild(el('span', 'pc-size', fmtBytes(e.size)));
      row.onclick = () => {
        if (e.isDir) {
          loadPcDir(e.path).catch(err => toast('读取失败：' + err.message, 'err'));
          return;
        }
        if (S.pcSel.has(e.path)) S.pcSel.delete(e.path);
        else S.pcSel.set(e.path, e);
        renderPcList();
      };
      box.appendChild(row);
    }
    $('#pcConfirm').textContent = S.pcSel.size ? `引用 (${S.pcSel.size})` : '引用';
    $('#pcConfirm').disabled = S.pcSel.size === 0;
  }

  function pcGoUp() {
    if (!S.pcParent) return;
    loadPcDir(S.pcParent).catch(e => toast('读取失败：' + e.message, 'err'));
  }

  function confirmPcFiles() {
    const files = [...S.pcSel.values()];
    if (!files.length) return;
    addPcFiles(files);
    closePcFileSheet();
  }

  // ---------------------------------------------------------------- 对话设置

  const MODE_LABELS = {
    bypassPermissions: '全部放行',
    auto: '自动判断',
    acceptEdits: '自动接受编辑',
    plan: '只读规划'
  };
  const EFFORT_LABELS = {
    '': 'Auto', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max'
  };
  let optionOnPick = null;

  function effortLevels() {
    return (S.boot && S.boot.settings && S.boot.settings.effortLevels) ||
      ['low', 'medium', 'high', 'xhigh', 'max'];
  }

  // 已有对话未指定模型时跟随 CLI。旧版没有 envModel，沿用桌面端的角色回退。
  function conversationModelMobile() {
    const settings = S.boot?.settings || {};
    if (S.conv?.model) return S.conv.model;
    if (settings.envModel != null) return settings.envModel;
    return settings.availableModels?.find(m => m.roles?.includes('默认'))?.id ||
      (!settings.defaultModelChoice && settings.defaultModel) || '';
  }

  function currentEffortValue() {
    const settings = S.boot?.settings || {};
    return (S.conv ? S.conv.effort : settings.defaultEffort) || settings.envEffort || '';
  }

  function optionPickerOptions(sel) {
    return [...(sel ? sel.options : [])].map(o => ({ value: o.value, label: o.textContent }));
  }

  function updateModeTone() {
    const sel = $('#setMode');
    const btn = $('#setModeBtn');
    const dot = $('#setModeDot');
    const text = $('#setModeText');
    if (!sel || !btn) return;
    const label = MODE_LABELS[sel.value] || sel.value || '权限模式';
    if (dot) dot.dataset.mode = sel.value;
    if (text) text.textContent = label;
    btn.title = label;
  }

  /** 设置页只显示 PC 端同款的紧凑模型名（如 DS-Flash） */
  function updateModelDisplay() {
    const sel = $('#setModel');
    const text = $('#setModelText');
    if (!sel || !text) return;
    const id = sel.value;
    text.textContent = id ? displayModelNameMobile(id, { compact: true }) : '默认模型';
    $('#setModelBtn')?.setAttribute('title', id || '默认模型');
  }

  function syncTitleView() {
    const text = $('#setTitleText');
    const input = $('#setTitle');
    if (!text || !input) return;
    const value = String(input.value || '').trim();
    text.textContent = value || '未命名对话';
    text.classList.toggle('is-empty', !value);
  }

  function setTitleEditing(on) {
    const view = $('#setTitleText');
    const edit = $('#setTitleEdit');
    const input = $('#setTitle');
    if (!view || !edit || !input) return;
    if (on) {
      input.value = S.conv?.title || '';
      view.hidden = true;
      edit.hidden = true;
      input.hidden = false;
      input.focus();
      input.select();
    } else {
      input.hidden = true;
      view.hidden = false;
      edit.hidden = false;
      syncTitleView();
    }
  }

  function openOptionPicker(title, options, value, onPick) {
    optionOnPick = onPick;
    const t = $('#optionTitle');
    if (t) t.textContent = title;
    const list = $('#optionList');
    if (!list) return;
    list.innerHTML = '';
    (options || []).forEach(opt => {
      const b = el('button', 'option-item' + (String(opt.value) === String(value) ? ' sel' : ''));
      b.type = 'button';
      b.innerHTML = `<span class="opt-main"><span class="opt-label">${escapeHtml(opt.label)}</span>` +
        (opt.desc ? `<span class="opt-desc">${escapeHtml(opt.desc)}</span>` : '') +
        `</span><span class="opt-radio" aria-hidden="true"></span>`;
      b.onclick = () => {
        const fn = optionOnPick;
        closeOptionPicker();
        if (fn) fn(opt.value);
      };
      list.appendChild(b);
    });
    const sheet = $('#optionSheet');
    if (sheet) sheet.hidden = false;
  }

  function closeOptionPicker() {
    optionOnPick = null;
    const sheet = $('#optionSheet');
    if (sheet) sheet.hidden = true;
  }

  function pickSelectOption(id, title, onPick) {
    const sel = $('#' + id);
    if (!sel) return;
    openOptionPicker(title, optionPickerOptions(sel), sel.value, v => {
      sel.value = v;
      if (onPick) onPick(v);
    });
  }

  function fillSelect(sel, items) {
    sel.innerHTML = '';
    for (const it of items) {
      const o = document.createElement('option');
      o.value = it.value;
      o.textContent = it.label;
      sel.appendChild(o);
    }
  }

  let chatSettingsSeq = 0;
  let chatSettingsBase = null;
  function readChatSettingFields() {
    return {
      title: $('#setTitle').value.trim(),
      model: $('#setModel').value,
      permissionMode: $('#setMode').value
    };
  }

  // 只更新未编辑的控件，输入标题、挑选模型和拖动档位互不打断。
  function syncChatSettingFields() {
    if (!chatSettingsBase || !S.conv || $('#chatSettings').hidden) return;
    const settings = S.boot?.settings || {};
    const values = readChatSettingFields();
    const title = $('#setTitle');
    if (title.hidden && values.title === chatSettingsBase.title) {
      chatSettingsBase.title = title.value = S.conv.title || '';
      syncTitleView();
    }
    const model = $('#setModel');
    if (values.model === chatSettingsBase.model) {
      const id = conversationModelMobile();
      if (id && ![...model.options].some(o => o.value === id)) model.add(new Option(id, id));
      chatSettingsBase.model = model.value = id;
      updateModelDisplay();
    }
    const mode = $('#setMode');
    if (values.permissionMode === chatSettingsBase.permissionMode) {
      mode.value = S.conv.permissionMode || settings.defaultPermissionMode || mode.options[0]?.value || '';
      chatSettingsBase.permissionMode = mode.value;
      updateModeTone();
    }
  }

  function openChatSettings() {
    if (!S.conv) return;
    chatSettingsSeq++;
    effortPreview = null;
    const settings = (S.boot && S.boot.settings) || {};
    const app = (S.boot && S.boot.app) || {};

    $('#setTitle').value = S.conv.title || '';
    setTitleEditing(false);

    const modes = app.permissionModes || Object.keys(MODE_LABELS);
    fillSelect($('#setMode'), modes.map(m => ({ value: m, label: MODE_LABELS[m] || m })));
    const modeVal = S.conv.permissionMode || settings.defaultPermissionMode || modes[0] || '';
    $('#setMode').value = modeVal;
    updateModeTone();

    const models = (settings.availableModels || []).map(m => ({
      value: m.id,
      label: m.id
    }));
    const modelVal = conversationModelMobile();
    if (modelVal && !models.some(m => m.value === modelVal)) {
      models.unshift({ value: modelVal, label: modelVal });
    }
    fillSelect($('#setModel'), models);
    $('#setModel').value = modelVal;
    updateModelDisplay();

    updateQuickEffort();

    chatSettingsBase = readChatSettingFields();
    $('#chatSettings').hidden = false;
  }

  function closeChatSettings() {
    chatSettingsSeq++;
    effortPreview = null;
    chatSettingsBase = null;
    $('#chatSettings').hidden = true;
    closeOptionPicker();
  }

  async function saveChatSettings() {
    if (!S.convId || !S.conv) return;
    const id = S.convId;
    const view = S.loadSeq;
    const seq = ++chatSettingsSeq;
    const current = () => seq === chatSettingsSeq && view === S.loadSeq &&
      S.convId === id && S.conv && !$('#chatSettings').hidden;
    const body = readChatSettingFields();
    for (const key of Object.keys(body)) {
      if (body[key] === chatSettingsBase?.[key]) delete body[key];
    }
    if (!Object.keys(body).length) {
      closeChatSettings();
      toast('已保存，下一条消息生效');
      return;
    }
    const before = { ...currentSettings };
    try {
      const data = await patchConversationSettings(id, body);
      if (!current()) return;
      applyConversationMeta({ ...body, ...data.conversation }, before);
      closeChatSettings();
      updateHeader();
      toast('已保存，下一条消息生效');
      loadBoot().catch(() => {});
    } catch (e) {
      if (current()) toast(e.message, 'err');
    }
  }

  function askDeleteConv(id) {
    const target = id || S.convId;
    if (!target) return;
    S.deleteId = target;
    $('#confirmDelete').hidden = false;
  }

  function closeDeleteConfirm() {
    $('#confirmDelete').hidden = true;
  }

  async function deleteConversation() {
    const id = S.deleteId || S.convId;
    if (!id) return;
    closeDeleteConfirm();
    try {
      const reply = await api('/api/conversation?id=' + encodeURIComponent(id), { method: 'DELETE' });
      if (reply?.ok !== true) {
        scheduleBootRefresh();
        throw new Error('删除结果未确认，已保留草稿，请先核对对话列表');
      }
      const wasCurrent = S.convId === id;
      if (S.deleteId === id) S.deleteId = null;
      if (wasCurrent) {
        closeChatSettings();
        closeChat(false);
      }
      S.drafts.delete(id);
      indexMobileQuotes(id, []);
      persistDraftNow(id);
      for (const [key, item] of mobileQuoteUpload) {
        if (item.owner === id || item.sourceId === id) mobileQuoteUpload.delete(key);
      }
      for (const prefix of mobileQuoteBuckets) {
        const key = mobilePositionKey(id, prefix);
        mobilePositionFallback.delete(key);
        draftRawClear(key);
      }
      toast('对话已删除');
      loadBoot().catch(() => {});
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  // ---------------------------------------------------------------- SSE

  let reconnectTimer = null;
  let awaitingReconnect = false;

  function syncRestoredView(fresh = false) {
    if (fresh) {
      // 连接中断前的响应，或订阅建立前的兜底响应，可能缺少离线期间的事件。
      bootRequest = null;
      snapshotRequest = null;
      statePollRequest = null;
    }
    loadBoot(true).catch(() => {});
    if (document.hidden) return refreshConversation();
    return resumeSync(true);
  }

  /** 网络切换/EventSource 卡死时，手动重建连接；不重载页面 */
  function hardReconnect() {
    if (!S.conn && !awaitingReconnect) connect(true);
  }

  function retryReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(hardReconnect, 8000);
  }

  function connect(reconnecting = false) {
    clearTimeout(reconnectTimer);
    try { if (S.es) S.es.close(); } catch { /* ignore */ }
    const es = new EventSource('/api/stream?token=' + encodeURIComponent(TOKEN) + MOBILE_COMPACT);
    S.es = es;
    awaitingReconnect = reconnecting;
    if (reconnecting) {
      S.wasDown = true;
      // 正常先订阅再补历史；握手迟迟未完成时，先用 HTTP 恢复页面。
      reconnectTimer = setTimeout(() => {
        awaitingReconnect = false;
        syncRestoredView(true);
        retryReconnect();
      }, 1200);
    } else retryReconnect();
    es.onopen = () => {
      if (S.es !== es) return;
      clearTimeout(reconnectTimer);
      awaitingReconnect = false;
      lastSseAt = Date.now();
      netFailStreak = 0;
      const wasDown = S.wasDown;
      S.wasDown = false;
      setConn(true);
      if (wasDown) syncRestoredView(true);
    };
    es.onerror = () => {
      if (S.es !== es) return;
      if (awaitingReconnect) syncRestoredView(true);
      awaitingReconnect = false;
      S.wasDown = true;
      setConn(false);
      retryReconnect();
    };
    es.onmessage = e => {
      if (S.es !== es) return;
      try {
        const ev = JSON.parse(e.data);
        if (S.convId && (ev.convId === S.convId || ev.id === S.convId)) {
          lastSseAt = Date.now();
          currentEventRevision++;
        }
        if (ev.convId && ev.convId === S.convId) {
          bufferSnapshotEvent(openingRequest, ev);
          bufferSnapshotEvent(snapshotRequest, ev);
        }
        handleEvent(ev);
      } catch { /* 忽略坏事件 */ }
    };
  }

  // ---------------------------------------------------------------- 网络健康

  let netFailStreak = 0;
  let netWatchTimer = null;
  let netWatchBusy = false;
  let lastAutoReconnectAt = 0;

  /** 远程电脑页连续多次探活失败才重建；手机本机页是 127.0.0.1，不需要。 */
  function autoReconnectPc() {
    if (IS_PHONE_LOCAL) return;
    if (Date.now() - lastAutoReconnectAt < 60000) return;
    lastAutoReconnectAt = Date.now();
    try {
      if (window.AndroidDownloads && AndroidDownloads.reconnectPc
          && AndroidDownloads.reconnectPc()) return;
    } catch { /* 非 App 环境 */ }
    location.reload();
  }

  function startNetWatch() {
    if (netWatchTimer || IS_PHONE_LOCAL) return;
    netWatchTimer = setInterval(async () => {
      if (document.hidden || netWatchBusy) return;
      if (S.sending || S.loadingOlder) return;
      // 上传中不抢网络，也不把上传失败误判成线路故障。
      if ((S.pendingFiles || []).some(f => f && f.status && /^上传/.test(f.status))) return;
      netWatchBusy = true;
      try {
        const pong = await api('/api/ping', { timeout: 5000 });
        // 公共 Wi-Fi 认证页也可能返回 200/HTML，必须确认真正的服务标识。
        if (pong && pong.app === 'claude-gui') {
          netFailStreak = 0;
        } else {
          netFailStreak += 1;
        }
      } catch {
        netFailStreak += 1;
      }
      if (netFailStreak >= 3) {
        netFailStreak = 0;
        autoReconnectPc();
      }
      netWatchBusy = false;
    }, 20000);
  }

  // ---------------------------------------------------------------- 初始化

  function bind() {
    bindFolderSorting($('#convList'));
    $('#newBtn').onclick = openSheet;
    $('#sheetClose').onclick = closeSheet;
    $('#sheet').addEventListener('click', e => {
      if (e.target === $('#sheet')) closeSheet();
    });
    $('#pickFolderBtn').onclick = () => openFolderPicker();
    if (IS_PHONE_LOCAL) $('#pickFolderBtn').hidden = true;
    // 手机本机页的 phone-folder-picker.js 仍通过这两个节点提交所选目录
    $('#pathGo').onclick = () => newConversation($('#pathInput').value);
    $('#pathInput').addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        newConversation($('#pathInput').value);
      }
    });
    $('#folderSheetClose').onclick = closeFolderPicker;
    $('#folderCancel').onclick = closeFolderPicker;
    $('#folderSheet').addEventListener('click', e => {
      if (e.target === $('#folderSheet')) closeFolderPicker();
    });
    $('#folderDrives').onclick = () => loadFolderPickerDir('')
      .catch(e => toast('读取磁盘列表失败：' + e.message, 'err'));
    $('#folderNew').onclick = openNewFolderDialog;
    $('#newFolderCancel').onclick = closeNewFolderDialog;
    $('#newFolderCreate').onclick = createNewFolder;
    $('#newFolderName').addEventListener('input', updateNewFolderButton);
    $('#newFolderName').addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        createNewFolder();
      }
    });
    $('#newFolderSheet').addEventListener('click', e => {
      if (e.target === $('#newFolderSheet')) closeNewFolderDialog();
    });
    $('#folderUp').onclick = () => {
      const parent = folderPickerParent();
      if (parent === null) return;
      loadFolderPickerDir(parent)
        .catch(e => toast('读取失败：' + e.message, 'err'));
    };
    $('#folderUse').onclick = () => submitFolderChoice(S.pickPath);
    const actions = $('#convActions');
    // 长按松手时 WebView 可能把合成的 click 派给新出现的遮罩。
    // 只有真正从遮罩开始的一次点按才应关闭菜单。
    actions.onpointerdown = e => { pressedBackdrop = e.target === actions; };
    actions.onclick = e => {
      if (pressedBackdrop && e.target === actions) actions.hidden = true;
      pressedBackdrop = false;
    };
    $('#convPin').onclick = toggleConvPin;
    $('#convMove').onclick = () => {
      actions.hidden = true;
      if (actionConversation) chooseMoveFolder(actionConversation.id, actionConversation.cwd, actionConversation.running);
    };
    $('#convActionDelete').onclick = () => {
      actions.hidden = true;
      if (actionConversation) askDeleteConv(actionConversation.id);
    };
    const reposition = () => positionConvActions();
    window.addEventListener('resize', reposition);
    window.visualViewport?.addEventListener('resize', reposition);
    window.visualViewport?.addEventListener('scroll', reposition);
    $('#searchInput').addEventListener('input', renderList);
    bindListFilters();
    const todoToggle = $('#todoToggle');
    if (todoToggle) todoToggle.onclick = toggleTodoBar;
    $('#backBtn').onclick = () => closeChat();
    $('#stopBtn').onclick = stopRun;
    $('#cancelStop').onclick = closeStopConfirm;
    $('#confirmStopBtn').onclick = doStop;
    $('#confirmStop').addEventListener('click', e => {
      if (e.target === $('#confirmStop')) closeStopConfirm();
    });
    const cancelKeySwitch = $('#cancelKeySwitch');
    if (cancelKeySwitch) cancelKeySwitch.onclick = () => resolveKeySwitchConfirm(false);
    const confirmKeySwitchBtn = $('#confirmKeySwitchBtn');
    if (confirmKeySwitchBtn) confirmKeySwitchBtn.onclick = () => resolveKeySwitchConfirm(true);
    const confirmKeySwitchSheet = $('#confirmKeySwitch');
    if (confirmKeySwitchSheet) confirmKeySwitchSheet.addEventListener('click', e => {
      if (e.target === confirmKeySwitchSheet) resolveKeySwitchConfirm(false);
    });
    const cancelKeyDelete = $('#cancelKeyDelete');
    if (cancelKeyDelete) cancelKeyDelete.onclick = () => resolveKeyDeleteConfirm(false);
    const confirmKeyDeleteBtn = $('#confirmKeyDeleteBtn');
    if (confirmKeyDeleteBtn) confirmKeyDeleteBtn.onclick = () => resolveKeyDeleteConfirm(true);
    const confirmKeyDeleteSheet = $('#confirmKeyDelete');
    if (confirmKeyDeleteSheet) confirmKeyDeleteSheet.addEventListener('click', e => {
      if (e.target === confirmKeyDeleteSheet) resolveKeyDeleteConfirm(false);
    });
    const cancelCloudUpload = $('#cancelCloudUpload');
    if (cancelCloudUpload) cancelCloudUpload.onclick = () => resolveCloudUploadConfirm(false);
    const confirmCloudUploadBtn = $('#confirmCloudUploadBtn');
    if (confirmCloudUploadBtn) confirmCloudUploadBtn.onclick = () => resolveCloudUploadConfirm(true);
    const confirmCloudUploadSheet = $('#confirmCloudUpload');
    if (confirmCloudUploadSheet) confirmCloudUploadSheet.addEventListener('click', e => {
      if (e.target === confirmCloudUploadSheet) resolveCloudUploadConfirm(false);
    });
    [['setMode', '权限模式'], ['setModel', '模型']].forEach(([id, title]) => {
      const btn = $('#' + id + 'Btn');
      if (btn) btn.onclick = () => pickSelectOption(id, title, () => {
        if (id === 'setMode') updateModeTone();
        else updateModelDisplay();
      });
    });
    const titleEdit = $('#setTitleEdit');
    if (titleEdit) titleEdit.onclick = () => setTitleEditing(true);
    const titleInput = $('#setTitle');
    if (titleInput) {
      titleInput.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          setTitleEditing(false);
        }
      });
      titleInput.addEventListener('blur', () => {
        if (!titleInput.hidden) setTitleEditing(false);
      });
    }
    const effortRange = $('#setEffortRange');
    if (effortRange) {
      effortRange.addEventListener('input', () => {
        const sel = $('#setEffort');
        const levels = [...sel.options].map(o => o.value);
        sel.value = levels[effortRange.valueAsNumber] || '';
        effortPreview = sel.value;
        paintEffortSlider();
      });
      effortRange.addEventListener('change', () => changeQuickEffort($('#setEffort').value));
    }
    const optionClose = $('#optionClose');
    if (optionClose) optionClose.onclick = closeOptionPicker;
    const optionSheet = $('#optionSheet');
    if (optionSheet) optionSheet.addEventListener('click', e => {
      if (e.target === optionSheet) closeOptionPicker();
    });
    $('#chatMenuBtn').onclick = openChatSettings;
    $('#settingsClose').onclick = closeChatSettings;
    $('#settingsSave').onclick = saveChatSettings;
    $('#convDelete').onclick = () => askDeleteConv(S.convId);
    $('#cancelDelete').onclick = closeDeleteConfirm;
    $('#confirmDeleteBtn').onclick = deleteConversation;
    $('#chatSettings').addEventListener('click', e => {
      if (e.target === $('#chatSettings')) closeChatSettings();
    });
    $('#confirmDelete').addEventListener('click', e => {
      if (e.target === $('#confirmDelete')) closeDeleteConfirm();
    });

    $('#composer').addEventListener('submit', e => {
      e.preventDefault();
      sendMessage();
    });
    $('#input').addEventListener('keydown', e => {
      // WebView 提交候选词时，Enter 的 isComposing 有时已变回 false。
      if (e.isComposing || e.keyCode === 229 || composerComposition?.id === S.convId) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    $('#input').addEventListener('compositionstart', () => {
      endComposerComposition();
      const active = { id: S.convId };
      active.done = new Promise(resolve => { active.finish = resolve; });
      composerComposition = active;
    });
    $('#input').addEventListener('compositionend', endComposerComposition);
    $('#input').addEventListener('beforeinput', e => rememberDraftEdit(e.currentTarget, e.inputType));
    $('#input').addEventListener('input', e => {
      observeDraftEdit(e.currentTarget);
      autoGrow();
      updateSendState();
      if (S.convId) saveDraft(S.convId);
    });
    $('#attachBtn').onclick = openAttachSheet;
    $('#attachClose').onclick = closeAttachSheet;
    $('#attachSheet').addEventListener('click', e => {
      if (e.target === $('#attachSheet')) closeAttachSheet();
    });
    $('#pickImage').onclick = () => {
      closeAttachSheet();
      $('#fileInput').click();
    };
    const pickCamera = $('#pickCamera');
    if (pickCamera) pickCamera.onclick = () => {
      closeAttachSheet();
      const input = $('#cameraInput');
      if (input) input.click();
    };
    $('#pickRef').onclick = () => {
      closeAttachSheet();
      openRefPicker();
    };
    $('#pickFile').onclick = () => {
      closeAttachSheet();
      $('#fileAnyInput').click();
    };
    $('#pickPcFile').onclick = () => {
      closeAttachSheet();
      openPcFileBrowser();
    };
    $('#fileAnyInput').addEventListener('change', e => {
      addPhoneFiles(e.target.files);
      e.target.value = '';
    });
    $('#pcFileClose').onclick = closePcFileSheet;
    $('#pcCancel').onclick = closePcFileSheet;
    $('#pcConfirm').onclick = confirmPcFiles;
    $('#pcDrives').onclick = () => {
      loadPcDir('').catch(e => toast('读取磁盘列表失败：' + e.message, 'err'));
    };
    $('#pcUp').onclick = pcGoUp;
    $('#pcFileSheet').addEventListener('click', e => {
      if (e.target === $('#pcFileSheet')) closePcFileSheet();
    });
    $('#refClose').onclick = closeRefSheet;
    $('#refCancel').onclick = closeRefSheet;
    $('#refConfirm').onclick = confirmRefs;
    $('#refSearch').addEventListener('input', renderRefList);
    $('#refSheet').addEventListener('click', e => {
      if (e.target === $('#refSheet')) closeRefSheet();
    });
    const quoteTargetClose = $('#quoteTargetClose');
    if (quoteTargetClose) quoteTargetClose.onclick = closeQuoteTarget;
    const quoteTargetSearch = $('#quoteTargetSearch');
    if (quoteTargetSearch) quoteTargetSearch.addEventListener('input', renderQuoteTarget);
    const quoteTargetSheet = $('#quoteTargetSheet');
    if (quoteTargetSheet) quoteTargetSheet.addEventListener('click', e => {
      if (e.target === quoteTargetSheet) closeQuoteTarget();
    });
    const diffClose = $('#diffClose');
    if (diffClose) diffClose.onclick = closeDiffSheet;
    const diffSheet = $('#diffSheet');
    if (diffSheet) diffSheet.addEventListener('click', e => {
      if (e.target === diffSheet) closeDiffSheet();
    });
    $('#balanceBtn').onclick = toggleBalancePopover;
    const balancePop = $('#balancePopover');
    if (balancePop) {
      // 点遮罩关闭；和对话操作菜单一样只认真正从遮罩开始的一次点按
      let balanceBackdropPressed = false;
      balancePop.onpointerdown = e => { balanceBackdropPressed = e.target === balancePop; };
      balancePop.onclick = e => {
        if (balanceBackdropPressed && e.target === balancePop) closeBalancePopover();
        balanceBackdropPressed = false;
      };
      const repositionBalance = () => positionBalancePopover();
      window.addEventListener('resize', repositionBalance);
      window.visualViewport?.addEventListener('resize', repositionBalance);
    }
    const balanceRefresh = $('#balanceRefresh');
    if (balanceRefresh) balanceRefresh.onclick = () => { void loadBalance(true); };
    const balanceRecharge = $('#balanceRecharge');
    if (balanceRecharge) balanceRecharge.onclick = () => closeBalancePopover();
    const balanceFillKey = $('#balanceFillKey');
    if (balanceFillKey) balanceFillKey.onclick = () => {
      closeBalancePopover();
      openApiKeyEntry({ onSaved: () => openBalancePopover() });
    };
    const balanceHelp = $('#balanceHelp');
    if (balanceHelp) {
      balanceHelp.onclick = e => {
        e.stopPropagation();
        updateBalancePeriodTip();
        const title = balanceHelp.parentElement;
        const open = !(title && title.classList.contains('open'));
        setBalanceHelpTip(open);
        if (!open) { try { balanceHelp.blur(); } catch { /* ignore */ } }
      };
    }
    const balanceCard = balancePop && balancePop.querySelector('.balance-card');
    if (balanceCard) {
      balanceCard.addEventListener('click', e => {
        const target = e.target;
        if (target instanceof Element && target.closest('#balanceHelp')) return;
        setBalanceHelpTip(false);
      });
    }
    const balanceKeyBtn = $('#balanceKeyBtn');
    if (balanceKeyBtn) balanceKeyBtn.onclick = toggleBalanceKeyMenu;
    const apiKeySheetEl = $('#apiKeySheet');
    if (apiKeySheetEl) {
      let apiKeyBackdropPressed = false;
      apiKeySheetEl.onpointerdown = e => { apiKeyBackdropPressed = e.target === apiKeySheetEl; };
      apiKeySheetEl.onclick = e => {
        if (apiKeyBackdropPressed && e.target === apiKeySheetEl && !apiKeySheetState.saving) closeApiKeySheet();
        apiKeyBackdropPressed = false;
      };
      const apiKeySheetClose = $('#apiKeySheetClose');
      if (apiKeySheetClose) apiKeySheetClose.onclick = closeApiKeySheet;
      const apiKeySheetCancel = $('#apiKeySheetCancel');
      if (apiKeySheetCancel) apiKeySheetCancel.onclick = closeApiKeySheet;
      const apiKeySheetSave = $('#apiKeySheetSave');
      if (apiKeySheetSave) apiKeySheetSave.onclick = () => { void submitApiKeySheet(); };
      const apiKeySheetKindOfficial = $('#apiKeySheetKindOfficial');
      if (apiKeySheetKindOfficial) apiKeySheetKindOfficial.onclick = () => {
        if (apiKeySheetState.kind !== 'official') setApiKeySheetKind('official', { user: true });
      };
      const apiKeySheetKindRelay = $('#apiKeySheetKindRelay');
      if (apiKeySheetKindRelay) apiKeySheetKindRelay.onclick = () => {
        if (apiKeySheetState.kind !== 'relay') setApiKeySheetKind('relay', { user: true });
      };
      const apiKeySheetFetchModels = $('#apiKeySheetFetchModels');
      if (apiKeySheetFetchModels) apiKeySheetFetchModels.onclick = () => { void fetchApiKeySheetModels(); };
      const apiKeySheetModelsAll = $('#apiKeySheetModelsAll');
      if (apiKeySheetModelsAll) apiKeySheetModelsAll.onclick = () => setApiKeySheetModelChecksAll(true);
      const apiKeySheetModelsNone = $('#apiKeySheetModelsNone');
      if (apiKeySheetModelsNone) apiKeySheetModelsNone.onclick = () => setApiKeySheetModelChecksAll(false);
      const apiKeySheetBaseUrlInput = $('#apiKeySheetBaseUrl');
      if (apiKeySheetBaseUrlInput) apiKeySheetBaseUrlInput.addEventListener('input', syncApiKeySheetModelChecksFromBase);
      const apiKeySheetModelSync = $('#apiKeySheetModel');
      if (apiKeySheetModelSync) apiKeySheetModelSync.addEventListener('change', () => {
        const mode = ($('#apiKeySheetBillingMode') && $('#apiKeySheetBillingMode').value) || 'auto';
        if (apiKeySheetState.kind === 'relay' && !apiKeySheetState.saving &&
            mode === 'auto' && apiKeySheetModelSync.value.trim()) {
          void detectApiKeySheetPricing();
        }
      });
      const apiKeySheetModelTrigger = $('#apiKeySheetModelTrigger');
      if (apiKeySheetModelTrigger) {
        apiKeySheetModelTrigger.addEventListener('click', toggleApiKeySheetModelMenu);
        apiKeySheetModelTrigger.addEventListener('keydown', e => {
          if (e.key === 'ArrowDown' && !e.currentTarget.disabled) {
            e.preventDefault();
            openApiKeySheetModelMenu();
          } else if (e.key === 'Escape') {
            e.stopPropagation();
            closeApiKeySheetModelMenu();
          }
        });
      }
      const apiKeySheetModelMenu = $('#apiKeySheetModelMenu');
      if (apiKeySheetModelMenu) apiKeySheetModelMenu.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeApiKeySheetModelMenu();
          try { $('#apiKeySheetModelTrigger').focus(); } catch { /* ignore */ }
        }
      });
      for (const cfg of API_KEY_SHEET_CUSTOM_SELECTS) bindApiKeySheetCustomSelect(cfg);
      document.addEventListener('click', e => {
        const inEl = sel => !!(e.target && e.target.closest && e.target.closest(sel));
        if (!inEl('#apiKeySheetModelSelect')) closeApiKeySheetModelMenu();
        for (const cfg of API_KEY_SHEET_CUSTOM_SELECTS) {
          if (!inEl(cfg.wrapper)) closeApiKeySheetCustomMenu(cfg);
        }
      });
      const apiKeySheetBillingMode = $('#apiKeySheetBillingMode');
      if (apiKeySheetBillingMode) apiKeySheetBillingMode.addEventListener('change', syncApiKeySheetBillingBlocks);
      const apiKeySheetDetectPricing = $('#apiKeySheetDetectPricing');
      if (apiKeySheetDetectPricing) apiKeySheetDetectPricing.onclick = () => { void detectApiKeySheetPricing(); };
      const apiKeySheetPricingGroup = $('#apiKeySheetPricingGroup');
      if (apiKeySheetPricingGroup) apiKeySheetPricingGroup.addEventListener('change', () => {
        if (apiKeySheetState.kind === 'relay' && $('#apiKeySheetBillingMode')?.value === 'auto' && apiKeySheetState.billingDetected) {
          void detectApiKeySheetPricing();
        }
      });
      const apiKeySheetBaseUrl = $('#apiKeySheetBaseUrl');
      if (apiKeySheetBaseUrl) apiKeySheetBaseUrl.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          const modelInput = $('#apiKeySheetModel');
          if (modelInput) { try { modelInput.focus(); } catch { /* ignore */ } }
        }
      });
      const apiKeySheetShow = $('#apiKeySheetShow');
      if (apiKeySheetShow) apiKeySheetShow.onclick = () => {
        const apiKeyInput = $('#apiKeySheetInput');
        if (!apiKeyInput) return;
        const show = apiKeyInput.type === 'password';
        apiKeyInput.type = show ? 'text' : 'password';
        apiKeySheetShow.setAttribute('aria-pressed', String(show));
        apiKeySheetShow.textContent = show ? '隐藏' : '显示';
      };
      const apiKeyInput = $('#apiKeySheetInput');
      if (apiKeyInput) apiKeyInput.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void submitApiKeySheet(); }
      });
    }
    // 旧缓存页面可能还带列表刷新按钮；存在时才绑定，避免整页初始化被中断
    const refreshBtn = $('#refreshBtn');
    if (refreshBtn) refreshBtn.onclick = () => { loadBoot().catch(e => toast(e.message, 'err')); };
    $('#reconnectBtn').onclick = () => location.reload();
    $('#reconnectBtn2').onclick = () => location.reload();
    window.addEventListener('online', hardReconnect);
    window.addEventListener('pageshow', e => {
      if (!S.conn && (S.wasDown || e.persisted)) hardReconnect();
      else if (S.conn && S.convId) void resumeSync(true);
    });
    window.addEventListener('pagehide', () => {
      if (S.convId) { saveDraft(S.convId); persistDraftNow(S.convId, true); }
      S.needsResumeSync = true;
    });
    window.addEventListener('focus', () => {
      if (S.convId && S.conn && !document.hidden) void resumeSync();
    });
    $('#downloadsBtn').onclick = openDownloadsSheet;
    $('#downloadsRetry').onclick = refreshDownloads;
    $('#downloadsClose').onclick = closeDownloadsSheet;
    $('#downloadsSelect').onclick = () => setDownloadSelecting(!S.downloadSelecting);
    $('#downloadsSelectAll').onclick = toggleSelectAllDownloads;
    $('#downloadsDeleteSelected').onclick = deleteSelectedDownloads;
    $('#downloadsSheet').addEventListener('click', e => {
      if (e.target === $('#downloadsSheet')) closeDownloadsSheet();
    });
    const chatStatusBtn = $('#chatStatusBtn');
    if (chatStatusBtn) chatStatusBtn.onclick = openStatusSheet;
    const statusClose = $('#statusClose');
    if (statusClose) statusClose.onclick = closeStatusSheet;
    $('#statusSheet [data-status-back]').onclick = backFromStatusDetails;
    const statusSheet = $('#statusSheet');
    if (statusSheet) statusSheet.addEventListener('click', e => {
      if (e.target === statusSheet) closeStatusSheet();
    });
    const agentCloseBtn = $('#agentCloseBtn');
    if (agentCloseBtn) agentCloseBtn.onclick = closeAgentSheet;
    const agentBackBtn = $('#agentBackBtn');
    if (agentBackBtn) agentBackBtn.onclick = () => {
      if (S.agentView) showAgentSheetListMobile();
      else closeAgentSheet();
    };
    const agentSheet = $('#agentSheet');
    if (agentSheet) agentSheet.addEventListener('click', e => {
      if (e.target === agentSheet) closeAgentSheet();
    });
    $('#fileInput').addEventListener('change', e => {
      addImageFiles(e.target.files);
      e.target.value = '';
    });
    const cameraInput = $('#cameraInput');
    if (cameraInput) cameraInput.addEventListener('change', e => {
      addImageFiles(e.target.files);
      e.target.value = '';
    });
    $('#input').addEventListener('paste', e => {
      const files = [...((e.clipboardData && e.clipboardData.items) || [])]
        .filter(it => it.kind === 'file' && /^image\//.test(it.type))
        .map(it => it.getAsFile())
        .filter(Boolean);
      if (files.length) {
        e.preventDefault();
        addImageFiles(files);
      }
    });

    const scrollDown = $('#scrollDown');
    const messages = $('#messages');
    function updateScrollDown(gap = messages.scrollHeight - messages.scrollTop - messages.clientHeight) {
      const hide = !S.conv || messages.clientHeight < 54 || gap <= 2;
      if (scrollDown.hidden !== hide) scrollDown.hidden = hide;
    }
    // 保留输入框焦点，避免键盘收起后再次改变消息区高度。
    scrollDown.addEventListener('mousedown', e => e.preventDefault());
    scrollDown.addEventListener('click', () => {
      if (!S.conv || mobileQuoteNote?.mode === 'edit') return;
      scrollDown.hidden = true;
      lastUserScrollAt = 0;
      scrollVelocity = 0;
      scrollHoldUntil = 0;
      if (S.needsHistoryRender) renderMessages(true);
      else forceScrollBottom();
    });
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => updateScrollDown()).observe(messages);
    }

    $('#messages').addEventListener('touchstart', () => {
      holdAutoScroll();
      markUserScroll();
    }, { passive: true });
    $('#messages').addEventListener('touchmove', () => {
      holdAutoScroll();
      markUserScroll();
      // 到顶后继续上滑不会再有 scroll 事件，这里直接触发补页。
      maybeAutoLoadOlder();
    }, { passive: true });
    $('#messages').addEventListener('touchend', () => {
      maybeAutoLoadOlder();
    }, { passive: true });
    $('#messages').addEventListener('wheel', e => {
      holdAutoScroll();
      markUserScroll();
      if (e.deltaY < 0) maybeAutoLoadOlder();
    }, { passive: true });
    $('#messages').addEventListener('scroll', () => {
      scheduleProcessCollapseUpdate();
      const m = $('#messages');
      const top = m.scrollTop;
      const recentUserScroll = Date.now() - lastUserScrollAt < 1200;
      const movedUp = top < lastScrollTop;
      // 小幅上滑也表示用户在看过程；只有真正滑回底部才恢复跟随。
      const bottomGap = m.scrollHeight - top - m.clientHeight;
      const atBottom = bottomGap <= 2;
      updateScrollDown(bottomGap);
      if (recentUserScroll && movedUp && !atBottom) readingHistory = true;
      if (atBottom) {
        readingHistory = false;
        if (top > lastScrollTop) scrollHoldUntil = 0;
      }
      const now = Date.now();
      const gap = now - (lastScrollEventAt || now);
      const dt = Math.max(8, gap);
      const dy = lastScrollTop - top;
      lastScrollEventAt = now;
      if (gap > 200) scrollVelocity = 0;
      if (dy > 0) {
        const v = dy / dt;
        scrollVelocity = scrollVelocity ? scrollVelocity * 0.6 + v * 0.4 : v;
      } else if (dy < -2) {
        scrollVelocity = 0;
      }
      lastScrollTop = top;
      if (S.needsHistoryRender && atBottom) {
        renderMessages(true);
        return;
      }
      // 只由真实上滑触发自动补页，打开对话/程序化滚动不会把历史一次拉很多。
      if (movedUp && (readingHistory || recentUserScroll) && S.conv && S.conv.hasMore
          && !S.loadingOlder && top <= olderPrefetchDistance(m)) {
        olderBoundaryHit = false;
        loadOlderMessages();
      }
    }, { passive: true });

    window.addEventListener('resize', syncViewportHeight);
    window.addEventListener('resize', scheduleProcessCollapseUpdate);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncViewportHeight);
      window.visualViewport.addEventListener('scroll', syncViewportHeight);
    }
    syncViewportHeight();
    setupMobileQuoteNote();
    setupTableViewer();
    setupSheetBackHandling();
    setupSelectionToolbar();

    const imgViewerClose = $('#imgViewerClose');
    if (imgViewerClose) imgViewerClose.onclick = closeImageViewer;
    const imgViewerSave = $('#imgViewerSave');
    if (imgViewerSave) imgViewerSave.onclick = () => {
      hideImageSaveMenu();
      saveViewerImage();
    };
    const imgViewerMenu = $('#imgViewerMenu');
    if (imgViewerMenu) imgViewerMenu.addEventListener('contextmenu', e => e.preventDefault());
    const imgViewerPrev = $('#imgViewerPrev');
    if (imgViewerPrev) imgViewerPrev.onclick = () => settleImageSlide(-1);
    const imgViewerNext = $('#imgViewerNext');
    if (imgViewerNext) imgViewerNext.onclick = () => settleImageSlide(1);
    // 点图片外的空白关闭；图片本身用单指点按关闭、双击放大、左右滑切图。
    const imgViewerStage = $('#imgViewerStage');
    if (imgViewerStage) {
      imgViewerStage.addEventListener('click', e => {
        if (Date.now() < imgSuppressClickUntil) return;
        if (imgSaveMenuOpen) { hideImageSaveMenu(); return; }
        const t = e.target;
        if (t === imgViewerStage || t.id === 'imgViewerTrack'
            || (t.classList && t.classList.contains('img-viewer-cell'))) {
          closeImageViewer();
        }
      });
      setupImageViewerGestures();
    }
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (activeTableView) { e.preventDefault(); closeTableViewer(); return; }
        if (mobileQuoteNote) {
          if (!e.isComposing && !mobileQuoteNote.composing && e.keyCode !== 229) closeMobileQuoteNote();
          return;
        }
        if (!$('#imgViewer').hidden) {
          if (imgSaveMenuOpen) { e.preventDefault(); hideImageSaveMenu(); return; }
          if (e.isComposing || e.keyCode === 229 || composerComposition) return;
          if (!closeTopSheetFromHistory()) closeImageViewer();
          return;
        }
        if (!actions.hidden) { actions.hidden = true; return; }
        if (!$('#newFolderSheet').hidden) { closeNewFolderDialog(); return; }
        if (!$('#folderSheet').hidden) { closeFolderPicker(); return; }
        if (S.status.open && S.status.details) { backFromStatusDetails(); return; }
        closeStopConfirm();
        closeChatSettings();
        closeDeleteConfirm();
        closeAttachSheet();
        closeRefSheet();
        closeDownloadsSheet();
        closeBalancePopover();
        closeStatusSheet();
        closeAgentSheet();
        closePcFileSheet();
        closeQuoteTarget();
        closeDiffSheet();
        closeOptionPicker();
      }
    });

    window.addEventListener('popstate', e => {
      if (sheetHistoryCleanup) {
        sheetHistoryCleanup = false;
        if (pendingSheetPush) {
          const id = pendingSheetPush;
          pendingSheetPush = null;
          if (sheetStack.some(el => el.id === id)) {
            try {
              history.pushState({ ...(history.state || {}), sheet: id }, '');
            } catch { /* ignore */ }
          }
        }
        return;
      }
      if (S.status.open && S.status.details && sheetStack[sheetStack.length - 1]?.id === 'statusSheet') {
        // 浏览器已经退掉弹层历史项，返回概览时把这一项补回。
        try { history.pushState({ ...(history.state || {}), sheet: 'statusSheet' }, ''); } catch { /* ignore */ }
        backFromStatusDetails();
        return;
      }
      if (closeTopSheetFromHistory()) return;
      if (e.state && e.state.sheet) return;
      const st = e.state;
      if (st && st.conv) openConv(st.conv, false);
      else closeChat(false);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (S.convId) { saveDraft(S.convId); persistDraftNow(S.convId, true); }
        S.needsResumeSync = true;
        return;
      }
      if (!S.conn) hardReconnect();
      else syncRestoredView();
    });
    startNetWatch();
  }

  /** 只把手机本机页的任务状态报给 App，用于通知栏和悬浮窗；远程电脑页不参与。 */
  function notifyPageTask(running, snapshot, outcome) {
    try {
      if (!IS_PHONE_LOCAL) return;
      if (window.AndroidDownloads && AndroidDownloads.taskState) {
        AndroidDownloads.taskState(JSON.stringify({
          running: !!running,
          title: (S.conv && S.conv.title) || '',
          id: S.convId || '',
          snapshot, outcome
        }));
      }
    } catch { /* 非 App 环境 */ }
  }

  const MODE_ICON_PC = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M9 20h6M12 16.5V20"/></svg>';
  const MODE_ICON_PHONE = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M10.5 18.5h3"/></svg>';

  /** 远程电脑页显示电脑图标，手机本机页显示手机图标；列表标题和会话标题前都标上。 */
  function ensureModeBadge() {
    // 手机本机页的 m.html 由 APK 构建脚本注入 workbench-phone；远程电脑页没有这个标记。
    // 不能按 127.0.0.1 判断：App 的内置 Tailscale 代理也是 127.0.0.1:4720。
    const local = IS_PHONE_LOCAL;
    const label = local ? '手机端' : '电脑端';
    const fill = badge => {
      badge.className = 'mode-badge' + (local ? '' : ' pc');
      badge.innerHTML = local ? MODE_ICON_PHONE : MODE_ICON_PC;
      badge.title = label;
      badge.setAttribute('aria-label', label);
    };
    const listHead = document.querySelector('#listScreen .hd-left');
    if (listHead && !document.getElementById('phoneModeBadge') && !document.getElementById('pcModeBadge')) {
      const badge = document.createElement('span');
      fill(badge);
      badge.id = local ? 'phoneModeBadge' : 'pcModeBadge';
      const h = listHead.querySelector('h1');
      if (h) h.appendChild(badge);
    }
    const chatTitle = document.getElementById('chatTitle');
    if (chatTitle) {
      let chatBadge = document.getElementById('chatModeBadge');
      if (!chatBadge) {
        chatBadge = document.createElement('span');
        chatBadge.id = 'chatModeBadge';
        chatTitle.insertAdjacentElement('beforebegin', chatBadge);
      }
      fill(chatBadge);
      chatBadge.hidden = false;
    }
  }

  function ensureSparkGradient() {
    if (document.getElementById('sparkGrad')) return;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.position = 'absolute';
    svg.style.width = '0';
    svg.style.height = '0';
    const defs = document.createElementNS(ns, 'defs');
    const grad = document.createElementNS(ns, 'radialGradient');
    grad.setAttribute('id', 'sparkGrad');
    grad.setAttribute('gradientUnits', 'userSpaceOnUse');
    grad.setAttribute('cx', '128');
    grad.setAttribute('cy', '128');
    grad.setAttribute('r', '108');
    [['0', '#ea9876'], ['.46', '#dd7f5f'], ['1', '#cf6d4b']].forEach(([offset, color]) => {
      const stop = document.createElementNS(ns, 'stop');
      stop.setAttribute('offset', offset);
      stop.setAttribute('stop-color', color);
      grad.appendChild(stop);
    });
    defs.appendChild(grad);
    svg.appendChild(defs);
    document.body.appendChild(svg);
  }

  async function init() {
    ensureSparkGradient();
    if (!TOKEN) {
      document.body.innerHTML = '<div style="padding:40px;color:#e8e6e3;font:15px system-ui">缺少访问令牌，请重新用带 token 的地址打开。</div>';
      return;
    }
    bind();
    documentSuggestions = window.WorkbenchSuggestions?.create({
      files: () => S.pendingFiles, settings: () => S.boot?.settings,
      model: conversationModelMobile, input: $('#input'), notify: message => toast(message),
      sending: () => !!S.sending,
      request: (route, body) => api('/api' + route, { method: 'POST', body: JSON.stringify(body) }),
      patch: (file, changes) => {
        Object.assign(file, changes);
        renderPendingFiles();
        if (S.convId) saveDraft(S.convId);
      }
    });
    // 问题很长时用户会滑动面板看选项；滑动也算在操作，重置自动继续倒计时
    const panelsBox = $('#panels');
    if (panelsBox) panelsBox.addEventListener('scroll', () => noteAskActivity(), { passive: true });
    ensureModeBadge();
    loadFolderCollapsed();
    connect();

    // 只在首次读取较慢时显示提示，正常连接不闪烁，成功渲染会替换整个列表。
    const loadingHint = setTimeout(() => {
      if (!S.boot && $('#pageLoadError')?.hidden) $('#listLoading').hidden = false;
    }, 1200);
    try {
      await loadBoot();
    } catch (e) {
      toast('读取对话列表失败：' + e.message, 'err');
    } finally {
      clearTimeout(loadingHint);
    }
    loadBalance(false);
    refreshDownloads();
    syncPcUrlsToApp();

    const m = location.hash.match(/^#c=(.+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      history.replaceState(null, '', location.pathname + location.search);
      openConv(id);
    } else {
      showChat(false);
    }

    const tip = $('#installTip');
    const standalone = window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches ||
      window.navigator.standalone;
    tip.hidden = !!standalone || IS_APP;
    if (location.protocol === 'http:' && !IS_APP) $('#httpsTip').hidden = false;

    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  // 从悬浮窗/外部打开指定对话。
  window.addEventListener('hashchange', () => {
    const m = location.hash.match(/^#c=(.+)$/);
    if (!m) return;
    let id;
    try { id = decodeURIComponent(m[1]); } catch { id = m[1]; }
    if (id && id !== S.convId) openConv(id);
  });

  // App 切到后台/回到前台时同步聊天页可见状态。
  document.addEventListener('visibilitychange', () => {
    try {
      if (!window.AndroidDownloads) return;
      if (document.hidden) {
        if (AndroidDownloads.phoneChatHidden) AndroidDownloads.phoneChatHidden();
        return;
      }
      const c = document.getElementById('chatScreen');
      if (c && !c.hidden) {
        if (AndroidDownloads.phoneChatVisible) {
          AndroidDownloads.phoneChatVisible(S.convId || '');
        }
        if (AndroidDownloads.phoneChatEntered) {
          AndroidDownloads.phoneChatEntered(S.convId || '');
        }
      }
      syncPcUrlsToApp();
    } catch { /* 非 App 环境 */ }
  });

  // 把电脑端当前检测到的连接地址（局域网优先）同步回 App；App 在局域网内可直接连接，
  // 避免只保存过 Tailscale 地址时在家也反复启动内置 Tailscale。
  let lastPcUrlSyncAt = 0;
  async function syncPcUrlsToApp() {
    if (IS_PHONE_LOCAL) return;
    if (typeof window.AndroidDownloads?.rememberPcUrls !== 'function') return;
    if (Date.now() - lastPcUrlSyncAt < 30000) return;
    lastPcUrlSyncAt = Date.now();
    try {
      const data = await api('/api/remote', { timeout: 8000 });
      const urls = (Array.isArray(data?.urls) ? data.urls : [])
        .map(item => String(item?.url || '').trim()).filter(Boolean);
      if (!data?.enabled || !urls.length) return;
      window.AndroidDownloads.rememberPcUrls(urls.join('\n'));
    } catch { /* 非关键同步，下次回到前台再试 */ }
  }

  /** App 原生返回键统一入口：先关最上面的弹层，再退对话，最后才退页面。 */
  window.__workbenchBack = () => {
    if (imgSaveMenuOpen) { hideImageSaveMenu(); return 'handled'; }
    if (activeTableView) { closeTableViewer(); return 'handled'; }
    if (S.status.open && S.status.details && sheetStack[sheetStack.length - 1]?.id === 'statusSheet') {
      backFromStatusDetails();
      return 'handled';
    }
    // 电脑端目录选择器：返回先回上一级文件夹，到磁盘列表再关面板。
    const folderSheet = document.getElementById('folderSheet');
    if (folderSheet && !folderSheet.hidden
        && sheetStack[sheetStack.length - 1] === folderSheet) {
      const parent = folderPickerParent();
      if (parent !== null) {
        loadFolderPickerDir(parent).catch(err => toast('读取失败：' + err.message, 'err'));
        return 'handled';
      }
    }
    if (sheetStack.length) {
      closeTopSheetFromHistory();
      return 'handled';
    }
    const open = [...document.querySelectorAll('.sheet')].filter(e => !e.hidden);
    if (open.length) {
      const el = open[open.length - 1];
      if (el.id === 'imgViewer') closeImageViewer();
      else if (el.id === 'diffSheet') closeDiffSheet();
      else if (el.id === 'newFolderSheet') closeNewFolderDialog();
      else if (el.id === 'folderSheet') closeFolderPicker();
      else if (el.id === 'agentSheet') closeAgentSheet();
      else if (el.id === 'statusSheet') closeStatusSheet();
      else if (el.id === 'mobileQuoteNote') closeMobileQuoteNote();
      else if (el.id === 'balancePopover') closeBalancePopover();
      else if (el.id === 'confirmKeySwitch') resolveKeySwitchConfirm(false);
      else if (el.id === 'confirmKeyDelete') resolveKeyDeleteConfirm(false);
      else if (el.id === 'confirmCloudUpload') resolveCloudUploadConfirm(false);
      else el.hidden = true;
      return 'handled';
    }
    const viewer = document.getElementById('imgViewer');
    if (viewer && !viewer.hidden) {
      closeImageViewer();
      return 'handled';
    }
    const chat = document.getElementById('chatScreen');
    const back = document.getElementById('backBtn');
    if (chat && !chat.hidden && back) {
      back.click();
      return 'handled';
    }
    return '';
  };

  // 调试入口：控制台里可以看状态；不影响正常使用
  window.__m = S;

  init();
})();
