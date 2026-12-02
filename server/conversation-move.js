'use strict';

const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const conflict = message => Object.assign(new Error(message), { status: 409 });

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

async function identity(file) {
  const stat = await fs.lstat(file, { bigint: true });
  // NTFS can restore an earlier birth time when the same entry name is recreated.
  return [stat.dev, stat.ino].join('/');
}

// Only EXDEV needs a copy. Include the contents of nested files: an append to
// a subagent transcript need not change any timestamp on its parent directory.
async function fingerprint(root) {
  const hash = createHash('sha256');
  async function visit(file, relative) {
    const stat = await fs.lstat(file, { bigint: true });
    if (stat.isDirectory()) {
      hash.update(JSON.stringify(['dir', relative]) + '\n');
      for (const name of (await fs.readdir(file)).sort()) {
        await visit(path.join(file, name), relative + '/' + name);
      }
    } else if (stat.isFile()) {
      const content = createHash('sha256');
      for await (const chunk of createReadStream(file)) content.update(chunk);
      hash.update(JSON.stringify(['file', relative, content.digest('hex')]) + '\n');
    } else if (stat.isSymbolicLink()) {
      hash.update(JSON.stringify(['link', relative, await fs.readlink(file)]) + '\n');
    } else throw conflict('会话记录中含有无法复制的特殊文件');
    const after = await fs.lstat(file, { bigint: true });
    if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => stat[k] !== after[k])) {
      throw conflict('会话记录正在变化，请稍后再试');
    }
  }
  await visit(root, '');
  return hash.digest('hex');
}

// The journal lives in the same atomic state.json as cwd. Relative project names
// also let a restored installation keep its own Claude projects root.
function safeName(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\\:\x00]/.test(name)) {
    throw new Error('会话记录路径无效');
  }
  return name;
}

function sessionArtifacts(id) {
  return [id, id + '.precompact.json', id + '.ccr-tip.json', id + '.jsonl'];
}

async function planMove({ id, sourceDir, targetDir, file, projectsDir }) {
  safeName(id);
  const project = dir => {
    if (path.relative(projectsDir, path.dirname(dir)) !== '') throw new Error('会话记录不在项目目录内');
    return safeName(path.basename(dir));
  };
  const origin = project(sourceDir);
  const target = project(targetDir);
  const actual = file ? project(path.dirname(file)) : origin;
  const steps = [];
  const sourceProjects = [...new Set([actual, origin])].filter(p => path.relative(p, target) !== '');
  // A previous client may have moved only the main transcript. Look for the
  // side directory in the configured old project even if the transcript moved.
  for (const name of sessionArtifacts(id)) {
    const sources = [];
    for (const p of sourceProjects) {
      if (await exists(path.join(projectsDir, p, name))) sources.push(p);
    }
    const destExists = await exists(path.join(targetDir, name));
    if (sources.length > 1 || (destExists && (sources.length || path.relative(actual, target)))) {
      throw conflict('目标或其他项目里已有同名会话记录，原记录已保留');
    }
    if (!sources.length) continue;
    steps.push({ from: sources[0], name });
  }
  return { token: randomUUID(), to: target, steps };
}

function pathsFor(projectsDir, id, journal, step) {
  safeName(id);
  if (!/^[0-9a-f-]{36}$/.test(journal.token) || !sessionArtifacts(id).includes(step.name)) {
    throw new Error('会话移动记录无效');
  }
  const from = path.join(projectsDir, safeName(step.from), step.name);
  const to = path.join(projectsDir, safeName(journal.to), step.name);
  if (!path.relative(from, to)) throw new Error('会话移动记录路径冲突');
  return { from, to, stage: to + '.moving-' + journal.token };
}

async function applyMove(projectsDir, id, journal, persist) {
  await fs.mkdir(path.join(projectsDir, safeName(journal.to)), { recursive: true });
  for (const step of journal.steps) {
    const { from, to, stage } = pathsFor(projectsDir, id, journal, step);
    if (await exists(to)) throw conflict('目标文件夹已出现同名会话记录');
    try { await fs.rename(from, to); }
    catch (e) {
      if (e.code !== 'EXDEV') throw e;
      // Keep the original until the new cwd has been durably committed.
      step.copy = true;
      step.sourceIdentity = await identity(from);
      const before = await fingerprint(from);
      persist();
      await fs.cp(from, stage, { recursive: true, force: false, errorOnExist: true,
        preserveTimestamps: true, verbatimSymlinks: true });
      if (await fingerprint(stage) !== before || await fingerprint(from) !== before) {
        throw conflict('复制时会话记录发生变动，已保留原记录，请重试');
      }
      if (await exists(to)) throw conflict('目标文件夹已出现同名会话记录');
      step.stagedIdentity = await identity(stage);
      persist();
      await fs.rename(stage, to);
    }
  }
}

// Quarantine under a journal-specific name on the same volume before inspecting
// or deleting. A writer that recreates the public name keeps its own entry.
// After a crash, resume from the quarantine instead of moving a second entry.
async function retireCopy(candidate, keep, journal, candidateIdentity, keepIdentity) {
  const recovery = candidate + '.move-recovery-' + journal.token;
  if (!await exists(recovery)) {
    if (!await exists(candidate)) return;
    // A restart or rollback may encounter a new, unrelated occupant.
    if (!candidateIdentity || await identity(candidate) !== candidateIdentity) return;
    await fs.rename(candidate, recovery);
  }
  if (await identity(recovery) === candidateIdentity &&
      (!keepIdentity || await identity(keep) === keepIdentity) &&
      await fingerprint(keep) === await fingerprint(recovery)) {
    await fs.rm(recovery, { recursive: true, force: true });
  } else {
    // Both versions are usable. The journal can finish and the conversation can
    // resume at its committed cwd. This also handles old directory-only stamps.
    console.warn('[move] 会话副本不同，已保留恢复记录：', recovery);
  }
}

// Reconcile an interrupted transaction. Before commit, recover the original
// layout. After commit, only a cross-volume move can still have old copies.
async function settleMove(projectsDir, id, journal, committed) {
  for (const step of [...journal.steps].reverse()) {
    const { from, to, stage } = pathsFor(projectsDir, id, journal, step);
    if (step.copy) {
      const keep = committed ? to : from;
      if (!await exists(keep)) throw new Error('会话移动恢复时找不到原始记录');
      // Older journals persisted dev/ino as the first two fields of sourceVersion.
      const sourceIdentity = step.sourceIdentity || step.sourceVersion?.split('/').slice(0, 2).join('/');
      if (committed) await retireCopy(from, to, journal, sourceIdentity, step.stagedIdentity);
      else await retireCopy(to, from, journal, step.stagedIdentity, sourceIdentity);
      await fs.rm(stage, { recursive: true, force: true });
    } else if (!committed && !await exists(from)) {
      await fs.rename(to, from);
    }
  }
}

module.exports = { planMove, applyMove, settleMove, conflict };
