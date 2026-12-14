'use strict';

// 标题在尖括号外。预览、链接和文件卡片都按同一顺序取出路径。
function markdownDestination(raw) {
  const path = raw.trim().replace(/\s+(?:"[^"]*"|'[^']*')$/, '');
  return path.startsWith('<') && path.endsWith('>') ? path.slice(1, -1).trim() : path;
}

// 行内解析收到的是已转义的正文，文件卡片直接使用原文。
export function inlineDestination(escaped) {
  return markdownDestination(escaped.replace(/&(amp|lt|gt|quot|#39);/g, (_, entity) => ({
    amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'"
  }[entity])));
}

export function createArtifactFiles({ listFiles, replaceImages, mobilePaths = false }) {
  const absolute = mobilePaths ? /^(?:[A-Za-z]:[\\/]|\\\\|\/(?:sdcard|storage\/emulated|workspace|root|tmp|opt)\/)/ : /^(?:[A-Za-z]:[\\/]|\\\\)/;
  function normPath(path) {
    return path.startsWith('/') && !path.startsWith('//') ? path : path.replace(/\//g, '\\').toLowerCase();
  }

  function join(dir, name) {
    if (/[\\/]$/.test(dir)) return dir + name;
    const sep = /^[A-Za-z]:/.test(dir) || dir.includes('\\') ? '\\' : '/';
    return dir + sep + name;
  }

  function artifactSplit(p) {
    const slash = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    let dir = slash === 0 ? p[0] : slash > 0 ? p.slice(0, slash) : '';
    if (/^[A-Za-z]:$/.test(dir)) dir += '\\';
    return { dir, name: slash >= 0 ? p.slice(slash + 1) : p };
  }

  function artifactPath(raw) {
    let p = String(raw || '').trim();
    if (!p || p.includes('://')) return '';
    p = p.replace(/[ \t]+$/, '');
    p = p.replace(/[ \t]*[.,;:!?)\]}>》】”’。，；：、]+$/, '');
    // 电脑是盘符路径，手机是 /sdcard、/workspace 等绝对路径。
    if (!absolute.test(p)) {
      return '';
    }
    if (/[<>{}*|?]/.test(p)) return '';
    const name = artifactSplit(p).name;
    if (!name || !/\.[A-Za-z0-9]{1,10}$/.test(name)) return '';
    return p;
  }

  /** 绝对目录（basename 不要求扩展名）：只作为裸文件名的目录上下文 */
  function artifactDirPath(raw) {
    let p = String(raw || '').trim();
    if (!p || p.includes('://')) return '';
    p = p.replace(/[ \t]+$/, '');
    p = p.replace(/[ \t]*[.,;:!?)\]}>》】”’。，；：、]+$/, '');
    if (!absolute.test(p)) {
      return '';
    }
    if (/[<>{}*|?]/.test(p)) return '';
    p = p.replace(/[\\/]+$/, '');
    if (/^[A-Za-z]:$/.test(p)) p += '\\';
    return p;
  }

  /** Markdown 图片里的本地路径；相对路径按会话目录解析 */
  function markdownImageLocalPath(raw, baseDir) {
    let p = String(raw || '').trim();
    if (!p || /^(?:https?:|data:|blob:)/i.test(p)) return '';
    if (/^file:\/\//i.test(p)) {
      p = p.replace(/^file:\/\//i, '');
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    }
    const abs = artifactPath(p);
    if (abs) return abs;
    if (!baseDir) return '';
    return artifactPath(join(baseDir, p));
  }

  function artifactNameEnds(name) {
    return Array.from(name.matchAll(/\.[A-Za-z0-9]{1,10}(?=[\s\])）】》]|\p{Script=Han}|$)/gu),
      match => match.index + match[0].length);
  }

  function extractArtifactPaths(text, baseDir = '') {
    const src = String(text || '');
    if (!src) return [];
    const entries = [];
    const add = (raw, pos, plain = false) => {
      const p = artifactPath(raw);
      if (!p) return null;
      const entry = { path: p, ...artifactSplit(p), pos, plain };
      entries.push(entry);
      return entry;
    };

    // 目录上下文：每行先找绝对路径（文件或目录），后面的裸文件名/相对路径
    // 按最近的目录补全。目录只做上下文，不放进「生成的文件」。
    // 跨行继承只在列表项里启用，正文里的裸文件名不猜目录。
    const absRe = mobilePaths ? /(?:[A-Za-z]:[\\/]|\\\\|\/(?:sdcard|storage\/emulated|workspace|root|tmp|opt)\/)[^\s`"'“”‘’<>|?*，。；：、（）【】《》]+/g
      : /(?:[A-Za-z]:[\\/]|\\\\)[^\s`"'“”‘’<>|?*，。；：、（）【】《》]+/g;
    const bareRe = /\x60([^\x60\r\n<>:"|?*]+\.[A-Za-z0-9]{1,10})\x60|(?:^|[^\p{L}\p{M}\p{N}_./\\-])([\p{L}\p{N}_-][\p{L}\p{M}\p{N}_./\\-]*\.[A-Za-z0-9]{1,10})/gu;
    const itemRe = /^\s*(?:[-*+]|\d{1,9}\.)\s+/;
    const headingRe = /^\s{0,3}#{1,6}\s+/;
    const hrRe = /^\s*([-*_])\s*\1\s*\1[\s-*_]*$/;
    let currentContext = null;
    let fence = '';
    let lineOffset = 0;
    for (const line of src.split('\n')) {
      const lineStart = lineOffset;
      lineOffset += line.length + 1;
      // 代码块里的 # / --- 不是标题/分隔线，不能拿来重置目录上下文
      const fm = line.match(/^\s*(`{3,}|~{3,})/);
      if (fm) {
        if (!fence) fence = fm[1][0];
        else if (fm[1][0] === fence) fence = '';
        continue;
      }
      const inFence = !!fence;
      if (!inFence && (headingRe.test(line) || hrRe.test(line))) currentContext = null;
      // 裸文件名只继承上一行留下的目录，不看本行后面才出现的路径
      const inherited = currentContext;
      // 模型自己用 Markdown 图片语法放进结论的图也要进卡片；
      // 先按行扫图片语法，后面的裸文件名循环跳过图片语法范围，避免重复。
      const mdRanges = [];
      if (!inFence && line.includes('![')) {
        replaceImages(line, (alt, rawPath, whole, at) => {
          const p = markdownImageLocalPath(markdownDestination(rawPath), baseDir);
          if (p) {
            add(p, lineStart + at);
            const parts = artifactSplit(p);
            if (parts.dir) currentContext = { dir: parts.dir };
          }
          mdRanges.push({ start: at, end: at + String(whole || '').length });
          return '';
        });
      }
      const item = !inFence && itemRe.test(line);
      const itemBody = item
        ? line.replace(itemRe, '').replace(/^\[[ xX]\]\s+/, '')
        : '';
      const absList = [];
      const matches = [...line.matchAll(absRe)];
      for (const [index, m] of matches.entries()) {
        let raw = m[0];
        const end = matches[index + 1]?.index ?? line.length;
        const tail = line.slice(m.index, end);
        const quote = { '\x60': '\x60', '"': '"', "'": "'", '“': '”', '‘': '’' }[line[m.index - 1]];
        const close = quote ? tail.indexOf(quote) : -1;
        let longer = null;
        if (close >= 0) {
          raw = tail.slice(0, close);
        } else {
          const span = /^[^\x00-\x1f\x60"'“”‘’<>|?*，。；：、！？,;!]*/.exec(tail)[0];
          const leaf = artifactSplit(span).name;
          const ends = artifactNameEnds(leaf);
          if (ends.length) {
            const offset = span.length - leaf.length;
            if (!artifactPath(raw)) raw = span.slice(0, offset + ends[0]);
            // 空格前的 Reports.v2 可能是文件，也可能是更长路径的前缀，交给目录核实。
            const length = offset + ends[ends.length - 1];
            if (length > raw.length) longer = add(span.slice(0, length), lineStart + m.index, true);
          }
        }
        const file = artifactPath(raw);
        const dir = file ? artifactSplit(file).dir : artifactDirPath(raw);
        if (dir) {
          const context = { dir, longer, file };
          absList.push({ start: m.index, end: m.index + raw.length, context });
          if (!inFence) currentContext = context;
        }
        if (file) add(file, lineStart + m.index, close < 0);
      }
      if (!currentContext || inFence) continue;
      for (const m of line.matchAll(bareRe)) {
        const name = m[1] || m[2];
        const start = m.index + (m[1] ? 1 : m[0].length - name.length);
        const end = start + name.length;
        if (absList.some(a => start < a.end && end > a.start)) continue;
        if (mdRanges.some(r => start < r.end && end > r.start)) continue;
        const before = absList.filter(a => a.end <= start).pop();
        if (!before && !item) continue;
        const backticked = line[start - 1] === '`' && line[end] === '`';
        const startsItem = item && itemBody.replace(/^`/, '').startsWith(name);
        if (!before && !backticked && !startsItem) continue;
        const context = before?.context || inherited;
        if (!context) continue;
        const entry = add(join(context.dir, name), lineStart + start);
        if (entry && context.file) {
          entry.contextFile = context.file;
          entry.relativeName = name;
        }
        if (entry && context.longer && context.longer.dir !== context.dir) {
          entry.parentCandidate = context.longer;
          entry.alternatePath = join(context.longer.dir, name);
        }
      }
    }
    return entries;
  }

  function entryKey(dir, name) {
    return dir.startsWith('/') && !dir.startsWith('//') ? name : name.toLowerCase();
  }

  const artifactDirCache = new Map();
  function artifactDirEntries(dir) {
    const key = normPath(dir);
    const hit = artifactDirCache.get(key);
    if (hit && Date.now() - hit.at < 5000) return hit.promise;
    const promise = listFiles(dir).then(data => {
      const entries = new Map();
      for (const entry of data?.entries || []) {
        if (typeof entry.name === 'string') entries.set(entryKey(dir, entry.name), entry.isDir ? 'dir' : 'file');
      }
      return entries;
    }).catch(() => new Map());
    artifactDirCache.set(key, { at: Date.now(), promise });
    if (artifactDirCache.size > 32) artifactDirCache.delete(artifactDirCache.keys().next().value);
    return promise;
  }

  /** 只保留当前真正存在的路径，避免卡片出现打不开的条目 */
  async function verifyArtifactFiles(files) {
    if (!Array.isArray(files) || !files.length) return [];
    const checks = new Map();
    async function verify(f) {
      // 裸文件名跟随前面实际存在的路径；长路径不存在时继续使用原目录。
      if (f.contextFile) {
        const parts = artifactSplit(f.contextFile);
        const entries = await artifactDirEntries(parts.dir);
        if (entries.get(entryKey(parts.dir, parts.name)) === 'dir') {
          const path = join(f.contextFile, f.relativeName);
          f = { ...f, path, ...artifactSplit(path) };
        }
      }
      if (f.parentCandidate) {
        const parent = await checks.get(f.parentCandidate);
        if (parent) {
          if (f.pos < parent.pos + parent.path.length) return null;
          f = { ...f, path: f.alternatePath, ...artifactSplit(f.alternatePath) };
        }
      }
      const dir = f.dir;
      if (!dir) return null;
      const names = await artifactDirEntries(dir);
      const hasName = name => names.get(entryKey(dir, name)) === 'file';
      if (hasName(f.name)) return f;
      if (f.plain) {
        // 同一段原文优先匹配磁盘上的最长文件名，例如 report.pdf说明.docx。
        for (const end of artifactNameEnds(f.name).reverse()) {
          const name = f.name.slice(0, end);
          if (hasName(name)) return { ...f, name, path: f.path.slice(0, f.path.length - f.name.length) + name };
        }
      }
      return null;
    }
    // 父候选在解析时先入列，同目录的多个条目共享现有校验和目录读取。
    for (const f of files) checks.set(f, verify(f));
    const checked = await Promise.all(checks.values());
    const seen = new Set();
    let coveredEnd = -1;
    return checked.filter(Boolean).sort((a, b) => a.pos - b.pos || b.path.length - a.path.length).filter(f => {
      if (f.pos < coveredEnd) return false;
      if (f.plain) coveredEnd = f.pos + f.path.length;
      const key = normPath(f.path);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  return { artifactPath, artifactDirPath, artifactSplit, extractArtifactPaths,
    verifyArtifactFiles, artifactDirCache };
}
