'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const stat = p => fs.lstatSync(p, { throwIfNoEntry: false });

// Known hashes from the pre-manifest version. Never assume ownership of an unknown file.
const previous = {
  'deepseek-tools/SKILL.md': ['544420c13628e8afe95b8ad1565e9c8b5c9ecf8f5550f7f241377bddda08ffdc', '1602300eb548302b62738b0e92e39d4d1665d4fff6fcb2a3832a0594f4b8b987'],
  'deepseek-tools/scripts/ds-common.js': 'c2911f6d1267b85b1c6f1fb6730578981151acb250ef417ae0ac70f13edf68a3',
  'deepseek-tools/scripts/ds-fetch.js': '410c15bda8d17d983e0d0e5d3526bdf118af6405880f10012c5120de3ccc6ec5',
  'deepseek-tools/scripts/ds-ocr.js': ['c63909996510dc29530f0587d2dd0f413b3d5dd30afad9ead24a1342735a41bf', 'b3a02963c9878ce7193dfe82f7c70a1bd0e5ecef51f73a2a387f46daff4ecfe4'],
  'deepseek-tools/scripts/ds-search.js': 'b7b1f105c12af34e2838754867b1f49f862d5471ccb4e6b30cc2f6e5abf8089d'
};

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
      if (entry.isDirectory()) { walk(key); continue; }
      if (!entry.isFile()) continue;
      const file = path.join(dest, entry.name);
      const current = stat(file);
      if (current && !current.isFile()) { result.preserved.push(key); continue; }
      const bytes = fs.readFileSync(path.join(src, entry.name));
      const shipped = digest(bytes);
      const local = current ? digest(fs.readFileSync(file)) : null;
      if (local !== shipped) {
        if (local !== null && ![old[key] || previous[key]].flat().includes(local)) {
          result.preserved.push(key);
          continue;
        }
        if (!writeAtomically(file, bytes, local)) { result.preserved.push(key); continue; }
        result.installed.push(key);
      }
      next[key] = shipped;
    }
  }
  if (stat(target)?.isSymbolicLink()) return { installed: [], preserved: names.slice() };
  for (const name of names) {
    try {
      const dir = path.join(source, name);
      if (stat(dir)?.isDirectory() && stat(path.join(dir, 'SKILL.md'))?.isFile()) walk(name);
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
