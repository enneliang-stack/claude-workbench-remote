'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const noHardLinks = new Set(['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EINVAL']);
const transientName = /(?:^\.workbench-pin-tmp-|(?:^|\.)(?:lock|tmp)(?:$|[-.]))/i;
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i;

function safeName(name) {
  if (!name || name === '.' || name === '..' || /[\\/:\x00]/.test(name) ||
      (process.platform === 'win32' && (deviceName.test(name) || /[. ]$/.test(name)))) {
    throw new Error('置顶会话的记录路径无效');
  }
  return name;
}

function safeId(id) {
  if (typeof id !== 'string' || !/^[\w-]{1,255}$/.test(id)) throw new Error('置顶会话标识无效');
  return safeName(id);
}

async function inspect(file) {
  let stat;
  try { stat = await fs.lstat(file, { bigint: true }); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
    throw new Error('置顶记录不能经过符号链接或特殊文件：' + file);
  }
  return stat;
}

// Validate each component without following user-created junctions or symlinks.
async function directoryExists(dir, create = false) {
  const parent = path.dirname(dir);
  if (parent !== dir && !await directoryExists(parent, create)) return false;
  let st = await inspect(dir);
  if (!st && create) {
    try { await fs.mkdir(dir, { mode: 0o700 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    st = await inspect(dir);
  }
  if (st && !st.isDirectory()) throw new Error('置顶记录的目录被文件占用：' + dir);
  return !!st;
}

const sameIdentity = (a, b) => a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
const version = st => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/');

function createPinnedHistory({ directory, projectsDir }) {
  directory = path.resolve(directory);
  projectsDir = path.resolve(projectsDir);
  for (const [a, b] of [[directory, projectsDir], [projectsDir, directory]]) {
    const rel = path.relative(a, b);
    if (!rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))) {
      throw new Error('置顶保护区和 Claude 项目目录必须分开');
    }
  }
  // Only copied files need bookkeeping. Hard links follow appends and in-place edits directly.
  const copies = new Map();

  async function mirrorFile(from, to, source, target, restoring) {
    if (target) {
      if (sameIdentity(source, target)) return;
      if (copies.get(to) === version(source) + ':' + version(target)) return;
    }
    const stage = path.join(path.dirname(to), '.workbench-pin-tmp-' + randomUUID());
    try {
      // Replacing a stale backup is allowed. Installing a restore must never replace a
      // transcript that another Claude process has just created at the same path.
      let linked = false;
      try { await fs.link(from, restoring ? to : stage); linked = true; }
      catch (e) {
        if (restoring && e.code === 'EEXIST' && (await inspect(to))?.isFile()) return;
        if (!noHardLinks.has(e.code)) throw e;
      }
      if (linked) {
        if (!restoring) {
          if (!(await inspect(stage))?.isFile()) throw new Error('置顶记录在建立保护期间发生变更');
          await fs.rename(stage, to);
        }
        copies.delete(to);
        return;
      }

      // On different volumes or filesystems without links, publish only a complete
      // snapshot of a stable source. Retry if Claude appended during copying.
      let stamp;
      for (let attempt = 0; attempt < 3; attempt++) {
        const before = await inspect(from);
        if (!before?.isFile()) throw new Error('置顶记录在复制期间发生变更');
        await fs.copyFile(from, stage, constants.COPYFILE_EXCL);
        const after = await inspect(from);
        if (after && version(before) === version(after) && (await inspect(stage)).size === before.size) {
          stamp = before;
          break;
        }
        await fs.unlink(stage);
      }
      if (!stamp) throw new Error('置顶记录正在写入，请稍后再试');
      await fs.utimes(stage, Number(stamp.atimeNs) / 1e9, Number(stamp.mtimeNs) / 1e9);
      if (restoring) {
        try { await fs.link(stage, to); }
        catch (e) {
          if (e.code === 'EEXIST' && (await inspect(to))?.isFile()) return;
          if (!noHardLinks.has(e.code)) throw e;
          try { await fs.copyFile(stage, to, constants.COPYFILE_EXCL); }
          catch (copyError) {
            if (copyError.code === 'EEXIST' && (await inspect(to))?.isFile()) return;
            throw copyError;
          }
          await fs.utimes(to, Number(stamp.atimeNs) / 1e9, Number(stamp.mtimeNs) / 1e9);
        }
      } else {
        await fs.rename(stage, to);
        copies.set(to, version(stamp) + ':' + version(await inspect(to)));
      }
    } finally {
      await fs.unlink(stage).catch(e => { if (e.code !== 'ENOENT') throw e; });
    }
  }

  async function syncEntry(live, saved, isDirectory) {
    const [original, backup] = await Promise.all([inspect(live), inspect(saved)]);
    if (!original && !backup) return false;
    const dir = isDirectory ?? (original || backup).isDirectory();
    if ([original, backup].some(st => st && st.isDirectory() !== dir)) {
      throw new Error('置顶记录的文件类型不一致：' + live);
    }
    if (dir) {
      if (!original) await directoryExists(live, true);
      if (!backup) await directoryExists(saved, true);
      const [a, b] = await Promise.all([fs.readdir(live), fs.readdir(saved)]);
      for (const name of new Set([...a, ...b])) {
        if (transientName.test(name)) continue;
        safeName(name);
        await syncEntry(path.join(live, name), path.join(saved, name));
      }
    } else if (original) {
      await mirrorFile(live, saved, original, backup, false);
    } else {
      await mirrorFile(saved, live, backup, null, true);
    }
    return true;
  }

  function checkProject(projectDir) {
    projectDir = path.resolve(projectDir);
    safeName(path.basename(projectDir));
    if (path.relative(projectsDir, path.dirname(projectDir)) !== '') throw new Error('置顶记录不在 Claude 项目目录中');
    return projectDir;
  }

  async function sync(id, projectDir) {
    safeId(id);
    projectDir = checkProject(projectDir);
    const vault = path.join(directory, id);
    const [hasProject, hasVault] = await Promise.all([directoryExists(projectDir), directoryExists(vault)]);
    const transcript = id + '.jsonl';
    const artifacts = [transcript, id + '.precompact.json', id + '.ccr-tip.json', id];
    if (!hasVault) {
      if (!hasProject || !(await Promise.all(artifacts.map(name => inspect(path.join(projectDir, name))))).some(Boolean)) return false;
      await directoryExists(vault, true);
    }
    if (!hasProject) await directoryExists(projectDir, true);
    let hasTranscript = false;
    for (const name of artifacts) {
      const present = await syncEntry(path.join(projectDir, name), path.join(vault, name), name === id);
      if (name === transcript) hasTranscript = present;
    }
    return hasTranscript;
  }

  async function remove(id) {
    const vault = path.join(directory, safeId(id));
    if (await directoryExists(vault)) await fs.rm(vault, { recursive: true, force: true });
    for (const file of copies.keys()) if (file.startsWith(vault + path.sep)) copies.delete(file);
  }

  async function removeSideFiles(id, projectDir) {
    safeId(id);
    projectDir = checkProject(projectDir);
    if (!await directoryExists(projectDir)) return;
    for (const suffix of ['.precompact.json', '.ccr-tip.json']) {
      await fs.rm(path.join(projectDir, id + suffix), { force: true });
    }
    await fs.rm(path.join(projectDir, id), { recursive: true, force: true });
  }

  return { sync, remove, removeSideFiles };
}

module.exports = { createPinnedHistory };
