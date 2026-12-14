'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const limit = 3000;
const recordMap = () => Object.create(null);

/** 高峰时段：北京时间周一至周五 9:00-12:00、14:00-18:00（= UTC 01-04、06-10） */
function isPeakTime(ts) {
  const d = ts ? new Date(ts) : new Date();
  if (isNaN(d.getTime())) return false;
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  return (mins >= 60 && mins < 240) || (mins >= 360 && mins < 600);
}
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function trim(records) {
  const keys = Object.keys(records);
  for (let i = 0; i < keys.length - limit; i++) delete records[keys[i]];
}

function removeConversation(records, convId) {
  let changed = false;
  for (const [key, record] of Object.entries(records)) {
    if (record?.convId !== convId) continue;
    delete records[key];
    changed = true;
  }
  return changed;
}

function readObject(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  const value = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isMap(value)) throw new Error(path.basename(file) + ' 数据结构无效');
  return value;
}

function replaceJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(value), 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function createTurnMeta(file) {
  const journal = file + '.pending';
  let history;
  let updates = recordMap();
  let removed = new Set();
  let journalLoaded = false;
  let journalExists = false;
  let journalCurrent = false;
  let dirty = false;
  let timer;
  let failures = 0;
  let nextRead = 0;

  function load() {
    if (!journalLoaded) {
      const saved = readObject(journal);
      if (saved) {
        if (saved.version !== 1 || !isMap(saved.updates) ||
            !Array.isArray(saved.removed) || !saved.removed.every(id => typeof id === 'string')) {
          throw new Error('轮次统计待恢复文件的数据结构无效');
        }
        const earlier = Object.assign(recordMap(), saved.updates);
        for (const id of removed) removeConversation(earlier, id);
        updates = Object.assign(earlier, updates);
        trim(updates);
        removed = new Set([...saved.removed, ...removed]);
        while (removed.size > limit) removed.delete(removed.values().next().value);
        journalExists = true;
        journalCurrent = !dirty;
        dirty = true;
      }
      journalLoaded = true;
    }
    if (!history) {
      const original = Object.assign(recordMap(), readObject(file));
      for (const id of removed) removeConversation(original, id);
      history = Object.assign(original, updates);
      if (dirty) trim(history);
    }
  }

  function schedule(delay) {
    if (!timer) {
      timer = setTimeout(flush, delay);
      timer.unref?.();
    }
  }

  function failed(err, retry = true) {
    if (!failures) console.error('[turn-meta] 暂未保存或读取完整统计：', err.message);
    const delay = [1000, 5000, 30000][failures++];
    nextRead = Date.now() + (delay || 30000);
    if (retry && delay) schedule(delay);
  }

  function read() {
    if (!history && Date.now() >= nextRead) {
      try {
        load();
        if (dirty) schedule(200);
      } catch (err) { failed(err); }
    }
    return history || updates;
  }

  function flush(retry = true) {
    clearTimeout(timer);
    timer = null;
    if (!dirty && !failures) return;
    try {
      load();
      if (dirty) {
        replaceJson(file, history);
        if (journalExists) fs.rmSync(journal, { force: true });
        updates = recordMap();
        removed.clear();
        journalExists = journalCurrent = dirty = false;
      }
      failures = nextRead = 0;
    } catch (err) {
      // Snapshot only the pending changes. The unreadable original stays in place.
      if (dirty && journalLoaded && !journalCurrent) {
        try {
          replaceJson(journal, { version: 1, removed: [...removed], updates });
          journalExists = journalCurrent = true;
        } catch (writeError) { console.error('[turn-meta] 待恢复统计暂未写入：', writeError.message); }
      }
      failed(err, retry);
    }
  }

  function record(convId, rec) {
    const key = rec?.assistantId || ((rec?.stopped || rec?.error) && rec.userId && 'user:' + rec.userId);
    if (!convId || !key) return;
    const records = read();
    records[key] = updates[key] = { convId, ...rec };
    trim(records);
    if (records !== updates) trim(updates);
    dirty = true;
    journalCurrent = false;
    if (rec.stopped || rec.error || !history) flush();
    else schedule(200);
  }

  function remove(convId) {
    const records = read();
    const changed = removeConversation(records, convId);
    if (!changed && history) return;
    if (records !== updates) removeConversation(updates, convId);
    // Keep cleanup hints bounded during long storage outages. Beyond the
    // retention limit, stale stats belong only to conversations already removed.
    removed.delete(convId);
    removed.add(convId);
    if (removed.size > limit) removed.delete(removed.values().next().value);
    dirty = true;
    journalCurrent = false;
    if (history) schedule(200);
    else flush();
  }

  return { read, record, remove, close: () => flush(false) };
}

// 单轮诊断只保留时间和计数，不写转录、turn-meta 或日志。流式延迟从写入 CLI 后开始算。
// 工具耗时统计从收到完整调用到返回结果的等待，并行等待只计一次，含可能的权限确认。
function createTurnTiming(clientMs, now = () => performance.now()) {
  const start = now();
  const stats = { clientPrepMs: Number.isSafeInteger(clientMs) && clientMs >= 0 ? clientMs : null,
    firstThinkingMs: null, firstTextMs: null, messages: 0, tools: 0, toolWaitMs: 0 };
  let sent, toolStart = 0, toolWait = 0;
  const pending = new Set();
  return {
    ready(reused) {
      stats.cliPrepMs = Math.round(now() - start);
      stats.reused = reused;
    },
    observe(ev) {
      if (ev.t === 'user_echo' || ev.t === 'run_start') {
        // 写入后先回显用户的原图，再广播 run_start。后续插话不重置首段计时。
        sent ??= now();
      } else if (ev.t === 'msg_start') {
        stats.messages++;
      } else if (ev.t === 'delta') {
        if (ev.kind === 'text' && stats.firstTextMs === null && /\S/.test(ev.text || ''))
          stats.firstTextMs = Math.round(now() - sent);
        if (ev.kind === 'thinking' && stats.firstThinkingMs === null && /\S/.test(ev.text || ''))
          stats.firstThinkingMs = Math.round(now() - sent);
      } else if (ev.t === 'block_set' && ev.block?.type === 'tool_use' && ev.block.id && !pending.has(ev.block.id)) {
        if (!pending.size) toolStart = now();
        pending.add(ev.block.id);
        stats.tools++;
      } else if (ev.t === 'tool_result' && pending.delete(ev.toolUseId) && !pending.size) {
        toolWait += now() - toolStart;
      } else if (ev.t === 'run_end' || ev.t === 'error') {
        const end = now();
        stats.toolWaitMs = Math.round(toolWait + (pending.size ? end - toolStart : 0));
        stats.totalMs = Math.round(end - start);
        stats.outcome = ev.stopped ? 'stopped' : (ev.t === 'error' || ev.isError || ev.error ? 'failed' : 'completed');
        return stats;
      }
    }
  };
}

module.exports = { createTurnMeta, isPeakTime, createTurnTiming };
