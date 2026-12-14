'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

// Read a stable byte range. Append-only writers may keep writing beyond end.
async function readRange(handle, start, end, visit) {
  if (start >= end) return;
  const buffer = Buffer.allocUnsafe(Math.min(512 * 1024, end - start));
  while (start < end) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - start), start);
    if (!bytesRead) throw new Error('对话记录正在被替换，请稍后重试');
    visit(buffer.subarray(0, bytesRead));
    start += bytesRead;
  }
}

const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev && a.birthtimeMs === b.birthtimeMs;
const sameVersion = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

// 侧栏索引和正文可能同时验证相同前缀。只共享同一文件版本正在进行的读取；
// 每个调用随后复制独立的 SHA 状态，分别验证自己的历史摘要并继续解析。
const prefixReads = new Map();

async function hashPrefix(file, handle, stat, end) {
  let job = prefixReads.get(file);
  if (!job || job.end !== end || !sameVersion(job.stat, stat)) {
    const hash = createHash('sha256');
    job = { stat, end, hash };
    job.promise = readRange(handle, 0, end, bytes => hash.update(bytes)).finally(() => {
      if (prefixReads.get(file) === job) prefixReads.delete(file);
    });
    prefixReads.set(file, job);
  }
  await job.promise;
  return job.hash.copy();
}

async function loadTranscript(file, cached, createParser) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    let hash;
    let parser;
    let offset = 0;
    if (cached?.terminated && sameFile(stat, cached.stat) && stat.size > cached.stat.size) {
      // A rewrite followed by growth can look like an append. Verify the prefix
      // without decoding JSON or reconstructing tool results and image cards.
      hash = await hashPrefix(file, handle, stat, cached.stat.size);
      if (hash.copy().digest('hex') === cached.digest) {
        parser = cached.parser;
        offset = cached.stat.size;
      }
    }
    if (!parser) {
      hash = createHash('sha256');
      parser = createParser();
    }
    const decoder = new StringDecoder('utf8');
    const partial = [];
    let terminated = false;
    await readRange(handle, offset, stat.size, bytes => {
      hash.update(bytes);
      terminated = bytes[bytes.length - 1] === 10;
      const text = decoder.write(bytes);
      let start = 0;
      for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
        const line = text.slice(start, end);
        parser.line(partial.length ? partial.join('') + line : line);
        partial.length = 0;
        start = end + 1;
      }
      if (start < text.length) partial.push(text.slice(start));
    });
    if (!terminated) parser.line(partial.join('') + decoder.end());
    const after = await handle.stat();
    if (after.size < stat.size || (after.size === stat.size && !sameVersion(stat, after))) {
      throw new Error('对话记录正在被替换，请稍后重试');
    }
    // Both the in-memory transcript and the persisted sidebar index use this identity.
    const { dev, ino, birthtimeMs, ctimeMs, mtimeMs, size } = stat;
    return { parser, stat: { dev, ino, birthtimeMs, ctimeMs, mtimeMs, size }, terminated, digest: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

function createTranscriptCache(createParser, capacity = 4) {
  const entries = new Map();
  const pending = new Map();
  async function read(file) {
    const stat = await fs.stat(file);
    const job = pending.get(file);
    if (job) {
      if (sameVersion(job.stat, stat)) return job.promise;
      await job.promise.catch(() => {});
      return read(file);
    }
    const cached = entries.get(file);
    entries.delete(file);
    if (cached && sameVersion(stat, cached.stat)) {
      entries.set(file, cached);
      return cached.parser.snapshot();
    }
    const next = { stat };
    next.promise = loadTranscript(file, cached, () => createParser(file)).then(entry => {
      if (pending.get(file) === next) {
        entries.set(file, entry);
        while (entries.size > capacity) entries.delete(entries.keys().next().value);
      }
      return entry.parser.snapshot();
    }).finally(() => {
      if (pending.get(file) === next) pending.delete(file);
    });
    pending.set(file, next);
    return next.promise;
  }
  return { read, delete(file) { entries.delete(file); pending.delete(file); } };
}

module.exports = { createTranscriptCache, loadTranscript, sameVersion };
