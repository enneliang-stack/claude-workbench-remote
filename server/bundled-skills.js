'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const stat = p => fs.lstatSync(p, { throwIfNoEntry: false });

// Known releases also cover installations that predate or have lost the manifest.
const previous = {
  'deepseek-tools/SKILL.md': [
    '544420c13628e8afe95b8ad1565e9c8b5c9ecf8f5550f7f241377bddda08ffdc',
    '1602300eb548302b62738b0e92e39d4d1665d4fff6fcb2a3832a0594f4b8b987',
    'ffc422019b5289e4374e4bf313e06b704c606aa34f5d930fb57a3c8e651179ee'
  ],
  'deepseek-tools/scripts/ds-common.js': [
    'c2911f6d1267b85b1c6f1fb6730578981151acb250ef417ae0ac70f13edf68a3',
    'b1a844df705e4bf947d7538cc69a0d8776f9ec4893d0d60f025bd055636c6976',
    'bb1f6189ad8abc6cbed989ec8a8a71c7eae93e3d8067bf06a85c6a57c40aff67'
  ],
  'deepseek-tools/scripts/ds-ocr.js': ['c63909996510dc29530f0587d2dd0f413b3d5dd30afad9ead24a1342735a41bf', 'b3a02963c9878ce7193dfe82f7c70a1bd0e5ecef51f73a2a387f46daff4ecfe4']
};

// Fixed paths and exact shipped bytes only. The writable sync manifest cannot authorize deletion.
const retired = new Map([
  ['deepseek-tools/scripts/ds-search.js', [
    'b7b1f105c12af34e2838754867b1f49f862d5471ccb4e6b30cc2f6e5abf8089d',
    '83abbe83a6114832867c118c6668bcb9b2852fa069d2de37553d1ce9fde75cee'
  ]],
  ['deepseek-tools/scripts/ds-fetch.js', [
    '410c15bda8d17d983e0d0e5d3526bdf118af6405880f10012c5120de3ccc6ec5',
    'c1bb2af373b83d6e3f8dbc91a500789ad8bc6569b6c8ea46e31a4fefcd35451b'
  ]]
]);

function plainDirectories(dir) {
  const parent = path.dirname(dir);
  if (parent !== dir && !plainDirectories(parent)) return false;
  const info = stat(dir);
  return !info || (info.isDirectory() && !info.isSymbolicLink());
}

function retireScript(file, hashes) {
  const dir = path.dirname(file);
  if (!plainDirectories(dir)) return false;
  const before = stat(file);
  if (!before) return true;
  if (!before.isFile() || before.nlink !== 1 || before.size > 8192) return false;
  if (!hashes.includes(digest(fs.readFileSync(file))) || !plainDirectories(dir)) return false;
  const after = stat(file);
  if (!after?.isFile() || after.nlink !== 1 || before.dev !== after.dev ||
      before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || before.size !== after.size) return false;
  fs.unlinkSync(file);
  return true;
}

function writeAtomically(file, bytes, expected) {
  const tmp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
    if (expected === null) {
      fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL);
    } else {
      if (expected && (!stat(file)?.isFile() || digest(fs.readFileSync(file)) !== expected)) return false;
      fs.renameSync(tmp, file);
    }
    return true;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed, or never created */ }
  }
}

/**
 * Track each bundled file independently. Update only known, untouched copies.
 * Never remove a skill directory or follow a symlink into a custom installation.
 */
function syncBundledSkills({ source, target, dataDir, names, warn = console.warn }) {
  const manifest = path.join(dataDir, 'bundled-skills-v1.json');
  let old = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) old = parsed;
  } catch (err) {
    if (err.code !== 'ENOENT') warn('[skills] 无法读取版本记录，将保留无法确认来源的本地文件。');
  }
  const next = Object.assign(Object.create(null), old);
  const result = { installed: [], preserved: [] };
  function walk(rel) {
    const src = path.join(source, rel);
    const dest = path.join(target, rel);
    const there = stat(dest);
    if (there && !there.isDirectory()) { result.preserved.push(rel); return; }
    if (!there) fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const key = rel + '/' + entry.name;
      // An incremental installer may leave a removed script in the source tree.
      if (retired.has(key)) continue;
      if (entry.isDirectory()) { walk(key); continue; }
      if (!entry.isFile()) continue;
      const file = path.join(dest, entry.name);
      const current = stat(file);
      if (current && !current.isFile()) { result.preserved.push(key); continue; }
      const bytes = fs.readFileSync(path.join(src, entry.name));
      const shipped = digest(bytes);
      const local = current ? digest(fs.readFileSync(file)) : null;
      if (local !== shipped) {
        if (local !== null && ![old[key], previous[key]].flat().includes(local)) {
          result.preserved.push(key);
          continue;
        }
        if (!writeAtomically(file, bytes, local)) { result.preserved.push(key); continue; }
        result.installed.push(key);
      }
      next[key] = shipped;
    }
  }
  target = path.resolve(target);
  let safe = false;
  try { safe = plainDirectories(target); }
  catch (err) { warn('[skills] 无法检查技能目录，已跳过同步：' + err.message); }
  if (!safe) return { installed: [], preserved: names.slice() };
  for (const name of names) {
    try {
      const dir = path.join(source, name);
      if (!stat(dir)?.isDirectory() || !stat(path.join(dir, 'SKILL.md'))?.isFile()) continue;
      walk(name);
      if (name === 'deepseek-tools') {
        for (const [key, hashes] of retired) {
          delete next[key];
          if (!retireScript(path.join(target, key), hashes)) result.preserved.push(key);
        }
      }
    } catch (err) { warn('[skills] 同步 ' + name + ' 失败：' + err.message); }
  }
  if (JSON.stringify(old) !== JSON.stringify(next)) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      writeAtomically(manifest, JSON.stringify(next, null, 2) + '\n');
    } catch (err) { warn('[skills] 保存版本记录失败：' + err.message); }
  }
  return result;
}

module.exports = { syncBundledSkills };
