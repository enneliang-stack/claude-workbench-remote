'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const maxBytes = 8 * 1024 * 1024;
const maxRecords = 24000;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = v => Number.isSafeInteger(v) && v >= 0 && v <= 0x7fffffff;
const token = v => typeof v === 'string' && /^[\w.:-]{0,160}$/.test(v);
const conversationId = v => token(v) && v.length > 0;
const link = v => typeof v === 'string' && /^(?:[\da-f]{32}|legacy\.[\w:-]{1,128}\.\d{1,6})$/.test(v);
const hash = v => typeof v === 'string' && /^[0-9a-z]{1,9}\.[0-9a-z]{1,7}$/.test(v);
const context = v => typeof v === 'string' && v.length <= 32;

function check(test) {
  if (!test) throw Object.assign(new Error('引用位置参数无效'), { status: 400 });
}

function tuple(record) {
  check(isObject(record) && conversationId(record.owner) && conversationId(record.sourceId) && link(record.linkId));
  return { owner: record.owner, sourceId: record.sourceId, linkId: record.linkId };
}

function portablePoint(p) {
  check(isObject(p) && token(p.row) && integer(p.at) && integer(p.n) && p.n >= p.at &&
    p.n - p.at <= 24 && hash(p.sig));
  return { row: p.row, at: p.at, n: p.n, sig: p.sig };
}

function portable(loc) {
  check(isObject(loc) && loc.v === 1 && typeof loc.same === 'boolean' && hash(loc.sig));
  return { v: 1, same: loc.same, s: portablePoint(loc.s), e: portablePoint(loc.e), sig: loc.sig };
}

function nativePoint(p, mobile) {
  check(isObject(p) && token(p.row) && token(p.kind) && typeof p.process === 'boolean' && integer(p.at) &&
    context(p.before) && context(p.after));
  const point = { row: p.row, kind: p.kind, process: p.process, at: p.at, before: p.before, after: p.after };
  if (mobile) {
    check(token(p.block) && token(p.live));
    Object.assign(point, { block: p.block, live: p.live });
    if (p.turn != null) {
      check(isObject(p.turn) && token(p.turn.id) && hash(p.turn.hash));
      point.turn = { id: p.turn.id, hash: p.turn.hash };
    }
  } else {
    check(token(p.prev) && integer(p.step) && integer(p.block) && ['user', 'assistant'].includes(p.role));
    Object.assign(point, { prev: p.prev, step: p.step, block: p.block, role: p.role });
    if (p.live != null) {
      const l = p.live;
      check(isObject(l) && token(l.id) && (l.user === '' || hash(l.user)) &&
        ['assistant', 'user', 'steer'].includes(l.type) && integer(l.ordinal));
      point.live = { id: l.id, user: l.user, type: l.type, ordinal: l.ordinal };
    }
  }
  return point;
}

function position(record) {
  const value = tuple(record);
  check(record.anchor || record.loc);
  check(record.replaceLoc === undefined || (typeof record.replaceLoc === 'boolean' && (!record.replaceLoc || record.loc)));
  if (record.loc != null) value.loc = portable(record.loc);
  if (record.anchor != null) {
    const a = record.anchor;
    check(isObject(a) && [undefined, 'desktop-1', 'mobile-1'].includes(a.format) && hash(a.hash));
    const mobile = a.format === 'mobile-1';
    const anchor = { start: nativePoint(a.start, mobile), end: nativePoint(a.end, mobile), hash: a.hash };
    if (a.pageStart != null) { check(integer(a.pageStart)); anchor.pageStart = a.pageStart; }
    if (a.format) anchor.format = a.format;
    value[mobile ? 'mobile' : 'desktop'] = anchor;
  }
  return value;
}

const key = r => [r.owner, r.sourceId, r.linkId].join('|');

function createQuotePositions(directory, exists) {
  const file = path.join(directory, 'quote-positions.json');
  let cache;
  function entries() {
    if (cache) return cache;
    try {
      if (fs.statSync(file).size > maxBytes) throw new Error('引用位置文件超出容量限制');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(data) || data.length > maxRecords) throw new Error('引用位置文件损坏');
      cache = new Map(data.map(r => [key(tuple(r)), r]));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      cache = new Map();
    }
    return cache;
  }

  // The server owns this data directory. A synchronous transaction cannot interleave with
  // another request or deletion. Publish the cache only after the file has been replaced.
  function commit(next) {
    const data = JSON.stringify([...next.values()]);
    if (next.size > maxRecords || Buffer.byteLength(data) > maxBytes) {
      throw Object.assign(new Error('引用位置存储已满'), { status: 507 });
    }
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    cache = next;
  }

  function save(records) {
    check(Array.isArray(records) && records.length > 0 && records.length <= 32);
    const values = records.map(record => ({ value: position(record), replaceLoc: record.replaceLoc === true }));
    const next = new Map(entries());
    const accepted = [];
    let changed = false;
    for (const { value: r, replaceLoc } of values) {
      if (!exists(r.owner) || !exists(r.sourceId)) continue;
      const id = key(r);
      const old = next.get(id);
      // One device can contribute a missing native format or the portable position.
      // Automatic migration only fills gaps. A user-confirmed correction may replace the portable position.
      if (!old || replaceLoc || ['mobile', 'desktop', 'loc'].some(prop => r[prop] && !old[prop])) {
        next.set(id, { ...r, ...old, ...(replaceLoc && { loc: r.loc }) });
        changed = true;
      }
      accepted.push(r.linkId);
    }
    if (changed) commit(next);
    return { ok: true, saved: accepted.length, accepted };
  }

  function get(query) {
    const id = tuple(query);
    check(!query.format || ['desktop-1', 'mobile-1'].includes(query.format));
    if (!exists(id.owner) || !exists(id.sourceId)) return null;
    const r = entries().get(key(id));
    if (!r) return null;
    const anchor = query.format === 'mobile-1' ? r.mobile || r.desktop : r.desktop || r.mobile;
    return { ...id, ...(anchor && { anchor }), ...(r.loc && { loc: r.loc }) };
  }

  function remove(id) {
    const old = entries();
    const next = new Map([...old].filter(([, r]) => r.owner !== id && r.sourceId !== id));
    if (next.size !== old.size) commit(next);
  }
  return { save, get, remove };
}

module.exports = { createQuotePositions };
