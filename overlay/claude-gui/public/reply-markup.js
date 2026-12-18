// Shared by the desktop, mobile web and local Android renderer.
(() => {
  'use strict';

  /**
   * 扫描 Markdown 图片或链接，支持路径里的成对括号（如 Screenshot (1).png）。
   * cb(alt, path, whole) 返回替换文本。
   */
  function replaceMarkdownTargets(s, cb, images = true) {
    if (!s.includes('](') || (images && !s.includes('!['))) return s;
    let out = '';
    let copied = 0;
    const brackets = [];
    const tokens = /\\[\\!\[\]]|!?\[|\]|\n/g;
    let match;
    while ((match = tokens.exec(s))) {
      const token = match[0];
      if (token === '\n') { brackets.length = 0; continue; }
      if (token === '[' || token === '![') { brackets.push(match.index); continue; }
      if (token !== ']') continue;
      const start = brackets.pop();
      if (start === undefined || start < copied || s[tokens.lastIndex] !== '(' || images !== (s[start] === '!')) continue;
      const dest = tokens.lastIndex + 1;
      let depth = 1;
      let j = dest;
      for (; j < s.length; j++) {
        const ch = s[j];
        if (images && ch === '\\') { j++; continue; }
        if (ch === '\n') break;
        if (ch === '(') depth++;
        else if (ch === ')') { depth--; if (depth === 0) break; }
      }
      if (depth !== 0) continue;
      const label = s.slice(start + (images ? 2 : 1), match.index);
      out += s.slice(copied, start) + cb(label, s.slice(dest, j), s.slice(start, j + 1), start);
      copied = tokens.lastIndex = j + 1;
    }
    return out + s.slice(copied);
  }

  function replaceCodeSpans(text, render) {
    if (!text.includes('`')) return text;
    const runs = [];
    for (const match of text.matchAll(/`+/g)) {
      let prefix = match.index;
      while (prefix > 0 && text[prefix - 1] === '\\') prefix--;
      runs.push({ start: match.index, length: match[0].length, slashes: match.index - prefix });
    }
    // 每个起始串找下一个等长的结束串。预先索引，避免未闭合的长回复反复扫到末尾。
    const next = new Map();
    for (let i = runs.length - 1; i >= 0; i--) {
      const run = runs[i];
      run.close = next.get(run.length - run.slashes % 2);
      next.set(run.length, i);
    }
    let out = '', cursor = 0;
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i];
      out += text.slice(cursor, run.start - run.slashes) + '\\'.repeat(Math.floor(run.slashes / 2));
      cursor = run.start + run.length;
      if (run.close === undefined) { out += '`'.repeat(run.length); continue; }
      if (run.slashes % 2) out += '`'; // 正文中的反斜杠只转义第一个反引号。
      i = run.close;
      const end = runs[i];
      // 代码内部的反斜杠是字面字符，路径末尾的 \ 不会转义结束串。
      let code = text.slice(cursor, end.start).replace(/\r\n?|\n/g, ' ');
      if (code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) code = code.slice(1, -1);
      out += render(code, run.start, end.start + end.length);
      cursor = end.start + end.length;
    }
    return out + text.slice(cursor);
  }

  // Only examine prose. Literal code, image syntax and URL destinations must round-trip untouched.
  function protectedRanges(text) {
    const ranges = [];
    if (text.includes('`')) replaceCodeSpans(text, (_, start, end) => {
      ranges.push([start, end]);
      return '';
    });
    if (text.includes('](')) {
      for (const image of [true, false]) {
        replaceMarkdownTargets(text, (label, dest, whole, at) => {
          ranges.push([image ? at : at + label.length + 2, at + whole.length]);
          return whole;
        }, image);
      }
    }
    return ranges.sort((a, b) => a[0] - b[0]);
  }

  // CommonMark escaped pipes and pipes in code/links are content, not column boundaries.
  function splitRow(line) {
    const s = line.trim();
    if (!s.includes('|')) return null;
    const ranges = protectedRanges(s);
    const cells = [];
    let cell = '', next = 0, cut = 0;
    for (let i = 0; i < s.length; i++) {
      while (ranges[next]?.[1] <= i) next++;
      if (ranges[next]?.[0] <= i) {
        const end = ranges[next][1];
        cell += s.slice(i, end);
        i = end - 1;
      } else if (s[i] === '\\' && s[i + 1] === '|') {
        cell += '|';
        i++;
      } else if (s[i] === '\\' && s[i + 1] === '\\') {
        cell += '\\\\';
        i++;
      } else if (s[i] === '|') {
        if (i) cells.push(cell.trim());
        cut = i + 1;
        cell = '';
      } else cell += s[i];
    }
    if (!cut) return null;
    if (cut < s.length) cells.push(cell.trim());
    return cells;
  }

  const escapeText = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const closeFor = { '\\(': '\\)', '\\[': '\\]', '$': '$', '$$': '$$' };
  const pass = s => s;
  const maxSource = 8192;

  // 只合并同一段中的短算式和句尾量词。保留原空白，避免复制与引用偏移变化。
  const unitTail = /^[ \t]*(?:\n[ \t]*)?(?:种|个|次|组|人|项|件|元|倍|天|年|米|秒|小时|分钟|厘米|千米|千克|平方米)(?:[。，、；！？]|(?=[ \t]*(?:\*\*)?(?:\n|$)))/;

  const detached = { lead: '', tail: '' };

  function attachUnit(before, body, after, display) {
    if (body.length > 48 || /[\n&%]|\\\\|\\(?:begin|end|tag|displaystyle|sum|prod|int|lim)\b/.test(body)) return detached;
    const tail = unitTail.exec(after)?.[0];
    if (!tail) return detached;
    // 只收起“共有 / 为 / 等于”等字样和短式之间的软换行，保留显式换段和块边界。
    const lead = /(?:[有得为是共计需占约剩]|等于)([ \t]?\n[ \t]*)$/.exec(before)?.[1] || '';
    if (lead || tail.includes('\n')) {
      const end = before.length - lead.length;
      const line = before.slice(before.lastIndexOf('\n', end - 1) + 1, end);
      if (/^\s*[>#]|\|/.test(line) || /(?:  |\\)\n/.test(tail)) return detached;
    }
    if (!lead && (display || tail.includes('\n')) && !/[^ \t\n>][ \t]*$/.test(before)) return detached;
    return { lead, tail };
  }

  function tableStyles(cells) {
    return cells.map(cell => !cell.endsWith(':') ? '' :
      cell.startsWith(':') ? ' style="text-align:center"' : ' style="text-align:right"');
  }

  function prepare(src) {
    const plain = { text: src, key: pass, replace: pass };
    if (!/\\[([]|\$/.test(src)) return plain;
    const formulas = [];
    // Choose a sentinel absent from this reply. Never interpret text from a user as an index.
    let marker = '\uE000';
    while (src.includes(marker)) marker += '\uE001';
    // 占位符末位区分行内和独立公式，避免流式表头复用上一帧的整行排版。
    const token = new RegExp(marker + '(\\d+)[\uE002\uE003]', 'g');

    function mask(s) {
      if (!/\\[([]|\$/.test(s)) return s;
      const ranges = protectedRanges(s);
      // A named folder such as C:\notes\(old\)\ should stay a file path.
      for (const path of s.matchAll(/(?:^|[\s"'“‘（(，。；：、])(?:[A-Za-z]:[\\/]|\\\\[\w.-]+\\|https?:\/\/)[^\s，。；！？、<>"`]+/g)) {
        ranges.push([path.index, path.index + path[0].length, true]);
      }
      ranges.sort((a, b) => a[0] - b[0]);
      const marks = /\\[\\()[\]$]|\${1,2}/g;
      let match, next = 0, pending, out = '', cursor = 0;
      while ((match = marks.exec(s))) {
        const part = match[0], at = match.index;
        while (ranges[next]?.[1] <= at) next++;
        if (ranges[next]?.[0] <= at && !(pending && ranges[next][2] && pending.part !== '$')) {
          marks.lastIndex = ranges[next][1];
          pending = null;
          continue;
        }
        if (part === '\\\\' || part === '\\$') continue;
        if (pending && part === closeFor[pending.part]) {
          const { start, from } = pending;
          pending = null;
          const body = s.slice(from, at);
          const compact = body.trim();
          if (!compact || body.length > maxSource) continue;
          // Single dollars also mark amounts, environment variables and shell prompts.
          if (part === '$' && (/\s$|\n/.test(body) || /[\w]/.test(s[at + 1] || '') ||
              /[\u3400-\u9fff]/.test(body) && !body.includes('\\text') ||
              /^\d[\d.,]*\s+[A-Za-z]/.test(body))) {
            if (!/\s/.test(s[at + 1] || ' ')) pending = { start: at, from: marks.lastIndex, part };
            continue;
          }
          let source = s.slice(start, marks.lastIndex);
          let display = false;
          if (part === '$$' || part === '\\]' || body.includes('\n')) {
            const prefix = s.slice(s.lastIndexOf('\n', start) + 1, start);
            // Remove only actual Markdown quote prefixes. In normal math a leading > is an inequality.
            if (/^[ \t]*>/.test(prefix)) source = source.replace(/\n[ \t]*>[ \t]?/g, '\n');
            display = (part === '$$' || part === '\\]') && (body.includes('\n') ||
              (/^[ \t>]*$/.test(prefix) && /^[ \t]*(?:\n|$)/.test(s.slice(marks.lastIndex))));
          }
          const before = s.slice(cursor, start);
          const { lead, tail } = attachUnit(before, compact, s.slice(marks.lastIndex), display);
          display = display && !tail;
          out += before.slice(0, before.length - lead.length) + marker + formulas.length + (display ? '\uE003' : '\uE002');
          formulas.push({ source, display, lead, tail });
          marks.lastIndex += tail.length;
          cursor = marks.lastIndex;
        } else if (closeFor[part] && !(part === '$' && /\s/.test(s[at + 1] || ' '))) {
          pending = { start: at, from: marks.lastIndex, part };
        }
      }
      return out + s.slice(cursor);
    }

    // Fence length matters. A triple backtick inside a longer fence is literal text.
    const lines = src.split('\n');
    let fence, start = 0;
    const parts = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/^(?:[ \t]*>[ \t]?)+/, '');
      if (fence) {
        if (fence.test(line)) { fence = null; start = i + 1; }
        parts.push(lines[i]);
        continue;
      }
      const opening = line.match(/^\s*(`{3,}[^`]*|~{3,}.*)$/);
      if (!opening && line.trim()) continue;
      if (i > start) parts.push(mask(lines.slice(start, i).join('\n')));
      parts.push(lines[i]);
      start = i + 1;
      if (opening) {
        const run = opening[1].match(/^`+|^~+/)[0];
        fence = new RegExp('^\\s*' + run[0] + '{' + run.length + ',}\\s*$');
      }
    }
    if (!fence && lines.length > start) parts.push(mask(lines.slice(start).join('\n')));
    if (!formulas.length) return plain;
    return {
      text: parts.join('\n'),
      key: s => s.replace(token, (_, n) => {
        const { source, lead, tail } = formulas[n];
        return lead + source + tail;
      }),
      replace: (s, put) => s.replace(token, (_, n) => {
        const { source, display, lead, tail } = formulas[n];
        const math = '<wb-math' + (display ? ' display' : '') + '>' + escapeText(source) + '</wb-math>';
        return put(tail ? lead + '<span style="display:inline-block;width:max-content;max-width:100%;white-space:normal">' +
          math + escapeText(tail) + '</span>' : math);
      })
    };
  }

  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
  function decodeEntities(s) {
    return String(s == null ? '' : s).replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ENTITIES[name]);
  }
  function escapeAttr(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  const TEXT_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
    ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009',
    mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', middot: '\u00b7',
    copy: '\u00a9', reg: '\u00ae', trade: '\u2122', times: '\u00d7', divide: '\u00f7',
    plusmn: '\u00b1', deg: '\u00b0', le: '\u2264', ge: '\u2265', ne: '\u2260',
    rarr: '\u2192', larr: '\u2190', uarr: '\u2191', darr: '\u2193', harr: '\u2194',
    check: '\u2713', cross: '\u2717', bull: '\u2022',
    laquo: '\u00ab', raquo: '\u00bb', lsquo: '\u2018', rsquo: '\u2019',
    ldquo: '\u201c', rdquo: '\u201d', sect: '\u00a7', para: '\u00b6'
  };

  /** 解码结论正文里的 HTML 实体（只处理常见命名实体和合法数字实体，安全转义交给调用方）。 */
  function decodeTextEntities(s) {
    const src = String(s == null ? '' : s);
    if (!src.includes('&')) return src;
    return src.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g,
      (whole, dec, hex, name) => {
        if (dec != null || hex != null) {
          const n = dec != null ? Number(dec) : parseInt(hex, 16);
          if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return whole;
          return String.fromCodePoint(n);
        }
        return Object.prototype.hasOwnProperty.call(TEXT_ENTITIES, name) ? TEXT_ENTITIES[name] : whole;
      });
  }

  /**
   * CommonMark 风格的反斜杠转义。跳过 ()[] 以保留 \(..\) / \[..\] 公式和未闭合公式原文，
   * 跳过 \\ 以保留 Windows 路径；转成占位符，避免后续被强调、HTML 或自动链接再次解释。
   */
  function replaceBackslashEscapes(text, put) {
    const src = String(text == null ? '' : text);
    if (!src.includes('\\')) return src;
    // 绝对/UNC/相对 Windows 路径中的反斜杠是分隔符，不能当成 Markdown 转义吃掉（例如 \.config、\-tool）。
    const ranges = [];
    // 允许目录内有空格；空格后独立出现的反斜杠仍按正文转义。
    const pathRe = /(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\.{1,2}[\\/])[^\r\n\u0001`'"“”‘’<>|*，。；：、（）【】《》]+/g;
    let pm;
    while ((pm = pathRe.exec(src))) ranges.push([pm.index, pm.index + pm[0].length]);
    let ri = 0;
    return src.replace(/\\([!"#$%&'*+,\-.\/:;<=>?@^_`{|}~&])/g, (whole, ch, offset) => {
      while (ri < ranges.length && ranges[ri][1] <= offset) ri++;
      if (ranges[ri] && ranges[ri][0] <= offset && !/\s/.test(src[offset - 1])) return whole;
      return put(escapeText(ch));
    });
  }

  /** Markdown 正文里的 HTML 注释不显示。 */
  function stripHtmlComments(text) {
    const src = String(text == null ? '' : text);
    return src.includes('<!--') ? src.replace(/<!--[\s\S]*?-->/g, '') : src;
  }

  // 文件参数和锚点只传给沙箱页面，磁盘检查只接收路径。保留文件名内部的 #。
  function previewTarget(raw) {
    const src = String(raw || '').trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^(?:file:\/\/|[a-z]:[\\/])/i.test(src)) return null;
    if (/^(?:\/\/|\\\\)/.test(src)) return null;
    const m = src.match(/^(.+?\.html?)([?#].*)?$/i);
    return m ? { path: m[1], suffix: m[2] || '' } : null;
  }

  function refreshPreviewUrl(url) {
    const at = url.indexOf('#');
    const page = at < 0 ? url : url.slice(0, at);
    return page + (page.includes('?') ? '&' : '?') + 'r=' + Date.now() + (at < 0 ? '' : url.slice(at));
  }

  function imagePathWithoutParams(path) {
    // Windows 文件名可以含 #；只清理已识别图片扩展名后的参数。
    return path.replace(/(\.(?:png|jpe?g|webp|gif|svg|bmp))[?#].*$/i, '$1');
  }

  // Only http(s) and mailto links leave the workbench. Everything else stays text.
  function externalUrl(raw) {
    const s = String(raw || '').trim();
    if (!s || /[\s<>"']/.test(s)) return '';
    if (/^https?:\/\//i.test(s)) {
      try {
        const url = new URL(s);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
        if (url.username || url.password) return '';
        return url.href;
      } catch { return ''; }
    }
    if (/^mailto:/i.test(s)) {
      const address = s.slice(7).split('?')[0];
      if (!/^[^\s@]+@[^\s@]+$/.test(address)) return '';
      return s;
    }
    return '';
  }

  function parseHtmlAttrs(src) {
    const attrs = Object.create(null);
    const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let match;
    while ((match = re.exec(String(src || '')))) {
      const name = match[1].toLowerCase();
      if (name in attrs) continue;
      attrs[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
    }
    return attrs;
  }

  /**
   * Turn a small fixed allowlist of inline HTML into placeholders on raw text.
   * Everything else stays literal text and is escaped by the caller afterwards.
   * hooks: { put(html), image(attrs), iframe(attrs) } — image/iframe return HTML or null.
   */
  function extractSafeHtml(text, hooks) {
    const src = String(text || '');
    if (!src.includes('<')) return src;
    const tagRe = /<(\/?)(br|sub|sup|img|iframe)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
    let out = '';
    let last = 0;
    let match;
    const depth = { sub: 0, sup: 0 };
    while ((match = tagRe.exec(src))) {
      const closing = !!match[1];
      const name = match[2].toLowerCase();
      const attrSrc = match[3] || '';
      const whole = match[0];
      if (name === 'br') {
        if (closing || /[^\s/]/.test(attrSrc)) continue;
        out += src.slice(last, match.index) + hooks.put('<br>');
        last = match.index + whole.length;
        continue;
      }
      if (name === 'sub' || name === 'sup') {
        if (attrSrc.trim()) continue;
        if (closing) {
          if (!depth[name]) continue;
          depth[name]--;
        } else depth[name]++;
        out += src.slice(last, match.index) + hooks.put(`<${closing ? '/' : ''}${name}>`);
        last = match.index + whole.length;
        continue;
      }
      if (name === 'img') {
        if (closing) continue;
        const attrs = parseHtmlAttrs(attrSrc);
        const html = attrs.src && hooks.image ? hooks.image(attrs) : null;
        if (!html) continue;
        out += src.slice(last, match.index) + hooks.put(html);
        last = match.index + whole.length;
        continue;
      }
      if (name === 'iframe') {
        if (closing) continue;
        const attrs = parseHtmlAttrs(attrSrc);
        const html = attrs.src && hooks.iframe ? hooks.iframe(attrs) : null;
        if (!html) continue;
        let end = match.index + whole.length;
        if (!/\/\s*$/.test(attrSrc)) {
          const closeRe = /<\/iframe\s*>/gi;
          closeRe.lastIndex = end;
          const close = closeRe.exec(src);
          if (close) end = close.index + close[0].length;
          else continue;
        }
        out += src.slice(last, match.index) + hooks.put(html);
        last = end;
        tagRe.lastIndex = end;
        continue;
      }
    }
    return last ? out + src.slice(last) : src;
  }

  function trimUrlTail(url) {
    let out = url;
    out = out.replace(/(?:&quot;|&#39;|&lt;|&gt;)+$/g, '');
    while (/[.,;:!?，。；：、！？、]$/.test(out)) out = out.slice(0, -1);
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
      while (out.endsWith(close)) {
        const opens = out.split(open).length - 1;
        const closes = out.split(close).length - 1;
        if (closes > opens) out = out.slice(0, -1);
        else break;
      }
    }
    return out;
  }

  /**
   * Link angle-bracket autolinks and bare URLs on escaped text.
   * Existing Markdown links, images, code and HTML are already placeholders and stay untouched.
   */
  function linkifyEscaped(text, put) {
    if (!text || !/https?:\/\/|mailto:/i.test(text)) return text;
    let out = text.replace(/&lt;((?:https?:\/\/|mailto:)[^\s<>]+?)&gt;/gi, (whole, raw) => {
      const url = externalUrl(decodeEntities(raw));
      if (!url) return whole;
      return put(`<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${raw}</a>`);
    });
    const urlRe = /(^|[^A-Za-z0-9_/])(https?:\/\/[^\s<>"'\u0001，。；：、！？（）【】《》「」『』]+)/gi;
    out = out.replace(urlRe, (whole, lead, raw, index, line) => {
      let shown = trimUrlTail(raw);
      // 收回由外层强调产生的闭合符。没有对应开头时，星号仍属于网址。
      const end = shown.match(/(\*{1,3}|~~)$/)?.[0];
      if (end) {
        const before = line.slice(line.lastIndexOf('\n', index) + 1, index + lead.length);
        if (before.split(end).length % 2 === 0) shown = trimUrlTail(shown.slice(0, -end.length));
      }
      if (!shown || shown.length < 9) return whole;
      const url = externalUrl(decodeEntities(shown));
      if (!url) return whole;
      const tail = raw.slice(shown.length);
      return lead + put(`<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${shown}</a>`) + tail;
    });
    return out;
  }

  /** Heading/anchor slug shared by desktop and mobile renderers. */
  function slugifyHeading(text) {
    const plain = String(text || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .trim()
      .toLowerCase();
    const slug = plain
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    return slug || 'section';
  }

  function node(tag, text, cls) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }

  function askResultNode(result) {
    if (!Array.isArray(result?.questions) || !result.answers) return null;
    const record = node('dl', '', 'ask-result');
    const label = result.auto == null ? '回答' : result.auto ? '自动选择' : '你的回答';
    for (const q of result.questions) {
      const text = q?.question;
      const answer = result.answers[text];
      if (!text || typeof answer !== 'string' || !answer.trim()) continue;
      const value = node('dd');
      value.append(node('span', label, 'ask-result-label'), node('span', answer, 'ask-result-value'));
      record.append(node('dt', text), value);
    }
    return record.childElementCount ? record : null;
  }

  // 历史中每条助手消息单独计数，实时快照则包含整轮的所有块。
  function webPosition(messages) {
    function lastIndex(blocks, matches) {
      for (let i = blocks.length - 1; i >= 0; i--) if (matches(blocks[i])) return i;
      return -1;
    }
    let offset = 0, position = null, fallback = 0;
    for (const m of messages) {
      const blocks = m.blocks || [];
      const web = m.webActivity;
      if (web) {
        const last = web.steps?.[web.steps.length - 1];
        const tool = last?.native ? lastIndex(blocks, b =>
          b.type === 'tool_use' && (b.id === last.id || b.key === 'tool:' + last.id)) : -1;
        if (tool >= 0) position = offset + tool + 1;
        else if (Number.isInteger(web.afterBlocks)) {
          position = offset + Math.max(0, Math.min(blocks.length, web.afterBlocks));
        }
        // 仅有引用的消息不能覆盖较早的实际查阅位置。
        if (last || position == null) fallback = offset + lastIndex(blocks, b => b.type !== 'text') + 1;
      }
      offset += blocks.length;
    }
    return position ?? fallback;
  }

  // 页面重建（特别是手机收到 run_end 后的历史回填）也要保留正在查看的记录。
  // 只传递当前 DOM 里的工具 ID，不把展开状态写入会话或跨设备存储。
  function rememberWebActivity(root) {
    const opened = new Map();
    const processOf = card => card.closest('details.activity, details.process');
    for (const card of root.querySelectorAll('.wb-web[data-web-step]')) {
      const processOpen = processOf(card)?.open;
      if (card.open || processOpen) opened.set(card.dataset.webStep, { open: card.open, processOpen });
    }
    if (!opened.size) return;
    return () => {
      for (const card of root.querySelectorAll('.wb-web[data-web-step]')) {
        const state = opened.get(card.dataset.webStep);
        if (!state) continue;
        card.open = state.open;
        // 仅恢复用户已经展开的过程，运行中单独打开来源不会展开结束后的过程。
        const process = processOf(card);
        if (state.processOpen && process) process.open = true;
      }
    };
  }

  function webAddress(source) {
    if (!source?.url) return;
    let url;
    try { url = new URL(source.url); } catch { return; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    return url;
  }

  // 同一页的不同锚点共用一个计数。实际链接仍保留原来的定位片段。
  function pageKey(source) {
    return webAddress(source)?.href.split('#')[0];
  }

  // A single expandable source list per turn. Don't inject search results into
  // Markdown, copyable answer text, quote offsets or local tool execution history.
  function renderWebActivity(container, groups, live = false, before = null) {
    if (!container) return;
    const card = buildWebActivity(groups, container.querySelector(':scope > .wb-web'), live);
    if (!card) return;
    if (card.parentNode !== container || card.nextSibling !== before) container.insertBefore(card, before);
    return card;
  }

  // 收尾时复用正在查看的卡片，更新未完成状态，再由各端移进本轮过程。
  function buildWebActivity(groups, card = null, live = false) {
    const steps = new Map(), sources = new Map();
    for (const group of groups) {
      for (const s of group?.steps || []) {
        if (s?.id && (!steps.get(s.id)?.done || s.done)) steps.set(s.id, s);
      }
      for (const s of group?.sources || []) if (webAddress(s)) sources.set(s.url, s);
    }
    if (!steps.size && !sources.size) return;
    if (!document.getElementById('wb-web-style')) {
      const style = document.createElement('style');
      style.id = 'wb-web-style';
      style.textContent = `
.wb-web { box-sizing:border-box; max-width:100%; min-width:0; align-self:stretch; color:var(--fg-2,var(--muted));
  font-size:13px; line-height:1.55; border:0; background:transparent; box-shadow:none }
.wb-web > summary { cursor:pointer; display:flex; align-items:baseline; gap:8px; width:fit-content;
  max-width:100%; min-height:24px; padding:2px 0; box-sizing:border-box; list-style:none; overflow-wrap:anywhere;
  font-variant-numeric:tabular-nums; font-weight:500; user-select:none }
.wb-web > summary::-webkit-details-marker { display:none }
.wb-web > summary::before { content:""; flex:none; width:6px; height:6px; box-sizing:content-box;
  border:solid var(--accent); border-width:1.6px 1.6px 0 0; transform:translateY(-.12em) rotate(45deg) }
.wb-web[open] > summary::before { transform:translate(1px,-.25em) rotate(135deg) }
.wb-web > summary:hover { color:var(--accent) }
.wb-web > .wb-web-list { margin:2px 0 0 16px }
@media (pointer:coarse) { .wb-web > summary { padding:6px 0; min-height:32px } }
.wb-web a { display:flex; align-items:baseline; gap:.6em; color:var(--blue,#91b6df); padding:5px 0;
  overflow-wrap:anywhere; text-decoration:none; min-width:0 }
html[data-theme="light"] .wb-web a { color:#245e99 }
.wb-web a:hover { text-decoration:underline }
.wb-web a span { min-width:0 }
.wb-web small { color:var(--fg-2,var(--muted)); font-size:12px; font-weight:400; margin-left:.6em }
.wb-web .wb-step { padding:3px 0; overflow-wrap:anywhere }
.wb-web .wb-step a { display:inline; margin-left:.6em }
.wb-web .wb-step.failed { color:var(--red,#cf756c) }
.wb-web .wb-subhead { font-weight:600; padding-top:4px; color:var(--fg,var(--text)) }
.wb-web a:focus-visible,.wb-web summary:focus-visible { outline:2px solid var(--accent); outline-offset:2px }`;
      document.head.appendChild(style);
    }
    const actions = [...steps.values()];
    const complete = actions.filter(s => s.done && !s.failed);
    const searches = complete.filter(s => s.action === 'search' && (s.native || s.count > 0));
    const deep = searches.filter(s => s.deep).length;
    const pages = new Set(complete.filter(s => s.action !== 'search' && !s.unverified).map(s => pageKey(s.page)).filter(Boolean));
    const hasResults = searches.some(s => s.count > 0 || s.links?.length);
    const failed = actions.filter(s => s.failed).length;
    const unverified = complete.filter(s => s.unverified).length;
    const summary = [];
    if (deep) summary.push('深度搜索 ' + deep + ' 次');
    if (searches.length > deep) summary.push('联网搜索 ' + (searches.length - deep) + ' 次');
    if (pages.size) summary.push('已读 ' + pages.size + ' 页');
    const notices = [...new Set(actions.map(s => s.notice).filter(Boolean))];
    if (notices.length) summary.push(...notices);
    else if (!pages.size && !hasResults && searches.some(s => s.native && s.count == null)) summary.push('结果数量未知');
    else if (!pages.size && !hasResults && complete.some(s => s.count === 0)) summary.push('未找到匹配结果');
    else if (!live && !pages.size && hasResults && actions.some(s => !s.native && s.action !== 'search')) summary.push('未读到网页正文');
    const pending = actions.find(s => !s.done);
    if (pending) summary.push(!live ? '有未完成的查询' :
      pending.native && pending.action === 'search' ? '正在联网搜索…' : '正在查阅网页…');
    if (failed) summary.push(failed + ' 次未成功');
    if (unverified) summary.push(unverified + ' 次未确认读取');
    if (sources.size) summary.push('引用 ' + sources.size + ' 个来源');

    if (!card) {
      card = node('details', '', 'wb-web');
      card.append(node('summary'), node('div', '', 'wb-web-list'));
    }
    if (actions.length) card.dataset.webStep = actions[0].id;
    card.firstElementChild.textContent = summary.join(' · ') || '网页查阅记录';
    // 折叠时只更新摘要。新快照替换待渲染的内容，展开时只生成最新一份链接。
    if (card.open) fillList();
    else card.ontoggle = fillList;
    return card;

    function fillList() {
      if (!card.open) return;
      card.ontoggle = null;
      const link = (s, label = '') => {
        const url = webAddress(s);
        if (!url) return null;
        const a = node('a', label);
        a.href = url.href;
        a.title = url.href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        const title = node('span', s.title || url.hostname);
        if (s.title) title.appendChild(node('small', url.hostname));
        a.appendChild(title);
        return a;
      };
      const rows = [];
      const sourceNumbers = new Map();
      for (const source of sources.values()) {
        const number = sourceNumbers.size + 1;
        const a = link(source, number + '.');
        if (a) {
          sourceNumbers.set(source.url, number);
          rows.push(a);
        }
      }
      if (sourceNumbers.size && actions.length) rows.push(node('div', '查阅记录', 'wb-subhead'));
      // WebFetch 往往只给出 URL。同一地址已有搜索标题时，用标题区分同站点的不同页面。
      const titles = new Map();
      for (const step of searches) {
        if (!step.native) continue;
        for (const source of step.links || []) {
          const key = pageKey(source);
          if (key && source.title && !titles.has(key)) titles.set(key, source.title);
        }
      }
      const displayed = new Set();
      for (const step of actions) {
        const key = step.done && !step.failed && pageKey(step.page);
        if (key && step.native && displayed.has(key)) continue;
        if (key) displayed.add(key);
        const verb = ({ search: '搜索网页', open_page: '打开网页', find_in_page: '页内查找', read_link: '阅读链接' })[step.action] || '查阅网页';
        const status = step.failed ? '未成功' : !step.done ? (live ? '进行中' : '未完成') :
          step.unverified ? '未确认读取' : step.count === 0 ? '未找到匹配结果' : step.count != null ? '找到 ' + step.count + ' 条结果' :
          step.native && step.action === 'search' ? '已完成，结果数量未知' : '已完成';
        const row = node('div', verb + ' · ' + status, step.failed ? 'wb-step failed' : 'wb-step');
        if (step.page) {
          const cited = sourceNumbers.get(step.page.url);
          if (cited) row.appendChild(node('small', '来源 ' + cited));
          else {
            const a = link({ ...step.page, title: step.page.title || titles.get(key) });
            if (a) row.appendChild(a);
          }
        }
        rows.push(row);
      }
      // WebSearch 返回的是候选。读过的页面及已引用来源只展示一次，其余放在独立分组。
      const listed = new Set([...pages, ...[...sources.values()].map(pageKey)]);
      let candidates = 0;
      for (const step of searches) {
        if (!step.native && (live || sourceNumbers.size || (pages.size && !notices.length))) continue;
        const limit = step.native ? 10 : notices.length ? 5 : 2;
        for (const result of step.links || []) {
          if (candidates >= limit) break;
          const key = pageKey(result);
          if (!key || listed.has(key)) continue;
          if (!candidates) rows.push(node('div', '搜索结果（未读原文）', 'wb-subhead'));
          listed.add(key);
          rows.push(link(result));
          candidates++;
        }
      }
      card.lastElementChild.replaceChildren(...rows);
    }
  }

  // 保持“复制”原有占位，重复点击只重置同一段反馈。
  function copyFeedback(btn, ok) {
    clearTimeout(btn._copyReset);
    btn.classList.toggle('copy-ok', ok);
    btn.textContent = ok ? '已复制' : '复制失败';
    btn._copyReset = setTimeout(() => {
      btn.classList.remove('copy-ok');
      btn.textContent = '复制';
    }, 1400);
  }

  window.ReplyMarkup = { copyFeedback, prepare, splitRow, tableStyles, replaceCodeSpans, replaceMarkdownTargets, buildWebActivity, renderWebActivity, rememberWebActivity, webPosition, askResultNode,
    decodeEntities, externalUrl, extractSafeHtml, linkifyEscaped, slugifyHeading,
    decodeTextEntities, replaceBackslashEscapes, stripHtmlComments, imagePathWithoutParams, previewTarget, refreshPreviewUrl };
  if (!window.customElements || customElements.get('wb-math')) return;

  // Local KaTeX 0.19.1 (see katex-LICENSE.txt). Load once, only when a formula is actually shown.
  // WOFF2 fonts are embedded in the CSS so even Android's local server needs no new routes.
  const mathStyle = `
    :host { display:inline-block; position:relative; max-width:100%; vertical-align:middle;
      line-height:normal; overflow:auto hidden; scrollbar-width:thin; box-sizing:border-box; }
    :host([display]) { width:100%; margin:.25em 0; }
    .katex { font-size:1.08em; }
    .katex-display { margin:0; }
    /* KaTeX 的 2px 对齐占位可能伸出公式。内层限于实际排版宽度，长公式仍由外层横滑。 */
    .visual { display:block; width:max-content; margin:auto; padding:.12em .06em;
      overflow:hidden; overflow:clip visible;
      pointer-events:none; user-select:none; -webkit-user-select:none; }
    .source { position:absolute; inset:0; color:transparent; overflow:hidden;
      white-space:pre; font-size:1px; user-select:all; -webkit-user-select:all; }
    .source::selection { color:transparent; }
  `;
  let engine, sheet, css, layoutFrame;
  const cache = new Map();

  async function loadMath() {
    const script = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.onload = resolve;
      el.onerror = reject;
      el.src = '/katex.min.js?v=20261214b';
      document.head.appendChild(el);
    });
    const [style] = await Promise.all([fetch('/katex.min.css?v=20261214b').then(r => {
      if (!r.ok) throw Error('Missing math styles');
      return r.text();
    }), script]);
    if (!style.includes('.katex') || !window.katex?.renderToString) throw Error('Missing math resources');
    const fonts = document.createElement('style');
    fonts.textContent = style.match(/@font-face\{[^}]*\}/g).join('');
    document.head.appendChild(fonts);
    css = style.replace(/@font-face\{[^}]*\}/g, '') + mathStyle;
    if (window.CSSStyleSheet?.prototype.replaceSync && 'adoptedStyleSheets' in ShadowRoot.prototype) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
    }
    return true;
  }

  // 仅整理逐行书写的连续推导，不接管作者指定的环境、换行或跨行分组。
  function alignCalculation(tex) {
    if (!tex.includes('\n') || /[&%]|\\\\|\\(?:begin|end|tag|newline|cr|def|gdef|newcommand)\b/.test(tex)) return tex;
    const rows = tex.split('\n').map(line => line.trim());
    if (!rows.slice(1).every(line => /^=(?![=>])\s*\S/.test(line))) return tex;
    let equal = -1;
    for (const [index, row] of rows.entries()) {
      let depth = 0, parens = 0;
      for (let i = 0; i < row.length; i++) {
        const c = row[i];
        if (c === '\\') { i++; continue; }
        if (c === '{') depth++;
        if (c === '}' && --depth < 0) return tex;
        if (depth || index || equal >= 0) continue;
        // P(X=2) 和带上下标的求和中，内部等号不是推导的对齐点。
        if (c === '(' || c === '[') parens++;
        if ((c === ')' || c === ']') && parens) parens--;
        if (c === '=' && !parens) equal = i;
      }
      if (depth) return tex;
    }
    const first = rows[0];
    if (equal >= 0 && (/[<>=:!]$/.test(first.slice(0, equal).trimEnd()) || /^\s*[=>]/.test(first.slice(equal + 1)))) return tex;
    // 有左端项时各行等号对齐，否则把等号放到首行左侧，使每行算式的起点一致。
    const firstRow = equal < 0 ? '&{' + first + '}' : first.slice(0, equal) + '&={' + first.slice(equal + 1) + '}';
    const next = equal < 0 ? '={}&' : '&=';
    const rest = rows.slice(1).map(line => next + '{' + line.slice(1) + '}');
    return '\\begin{aligned}' + [firstRow, ...rest].join('\\\\') + '\\end{aligned}';
  }

  // Slotted original text is the only selectable content. All quote offsets stay in the light DOM.
  function typeset(host) {
    const raw = host.textContent, displayMode = host.hasAttribute('display');
    const key = Number(displayMode) + raw;
    let template = cache.get(key);
    if (template === undefined) {
      const n = raw.startsWith('$') && !raw.startsWith('$$') ? 1 : 2;
      const original = raw.slice(n, -n).trim();
      const tex = displayMode ? alignCalculation(original) : original;
      try {
        const render = value => window.katex.renderToString(value, {
          displayMode, trust: false, strict: 'ignore', throwOnError: true,
          maxSize: 12, maxExpand: 500
        });
        let html;
        try { html = render(tex); }
        catch (error) {
          if (tex === original) throw error;
          html = render(original);
        }
        if (html.length > 256 * 1024) return;
        template = document.createElement('template');
        template.innerHTML = '<span class="visual">' + html + '</span>' +
          '<span class="source" aria-hidden="true"><slot></slot></span>';
      } catch { template = null; }
      if (cache.size >= 96) cache.delete(cache.keys().next().value);
      cache.set(key, template);
    }
    if (!template) return;
    const root = host.attachShadow({ mode: 'open' });
    if (sheet) root.adoptedStyleSheets = [sheet];
    else {
      const style = document.createElement('style');
      style.textContent = css;
      root.appendChild(style);
    }
    root.appendChild(template.content.cloneNode(true));
    if (!layoutFrame) layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      document.dispatchEvent(new Event('wb-math-layout'));
    });
  }

  customElements.define('wb-math', class extends HTMLElement {
    async connectedCallback() {
      if (this.shadowRoot) return;
      if (!engine) engine = loadMath().catch(() => { engine = null; return false; });
      if (await engine && this.isConnected && !this.shadowRoot) typeset(this);
    }
  });
})();
