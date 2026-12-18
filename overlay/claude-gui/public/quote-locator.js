// Portable coordinates for sent quotes. Both renderers use UTF-16 DOM offsets.
(() => {
  'use strict';

  // Mobile list markers and code toolbars are rendered UI, outside the quoted prose.
  const decorations = '.md-bullet, .md-check, .code-head';

  function fingerprint(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return text.length.toString(36) + '.' + (h >>> 0).toString(36);
  }

  function readScope(scope) {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n; (n = walker.nextNode());) {
      if (n.length && !n.parentElement?.closest(decorations)) nodes.push(n);
    }
    return { nodes, text: nodes.map(n => n.data).join('') };
  }

  function offsetAt(scope, nodes, container, offset) {
    const prefix = new Range();
    prefix.selectNodeContents(scope);
    prefix.setEnd(container, offset);
    let at = 0;
    for (const node of nodes) {
      if (node === container) return at + offset;
      if (prefix.comparePoint(node, node.length) > 0) break;
      at += node.length;
    }
    return at;
  }

  function capture(range, scopeForNode, rowIdForScope) {
    const first = scopeForNode(range.startContainer), last = scopeForNode(range.endContainer);
    if (!first || !last || range.collapsed) return null;
    const firstBody = readScope(first);
    const lastBody = first === last ? firstBody : readScope(last);
    function point(scope, body, node, offset) {
      const at = offsetAt(scope, body.nodes, node, offset);
      // The reply may still be streaming. Verify only the prefix already seen by the reader.
      const n = Math.min(at + 24, body.text.length);
      return { row: rowIdForScope(scope) || '', at, n, sig: fingerprint(body.text.slice(0, n)) };
    }
    const s = point(first, firstBody, range.startContainer, range.startOffset);
    const e = point(last, lastBody, range.endContainer, range.endOffset);
    const same = first === last;
    const text = same ? firstBody.text.slice(s.at, e.at) : range.toString();
    return text ? { v: 1, s, e, same, sig: fingerprint(text) } : null;
  }

  function validPoint(p) {
    return p && typeof p.row === 'string' && typeof p.sig === 'string' &&
      Number.isSafeInteger(p.at) && p.at >= 0 && Number.isSafeInteger(p.n) && p.n >= p.at && p.n - p.at <= 24;
  }

  function rowIds(loc) {
    return loc?.v === 1 && validPoint(loc.s) && validPoint(loc.e)
      ? [...new Set([loc.s.row, loc.e.row].filter(Boolean))] : [];
  }

  function textPoint(nodes, at, end) {
    for (const node of nodes) {
      if (at < node.length || (end && at === node.length)) return [node, at];
      at -= node.length;
    }
    const last = nodes[nodes.length - 1];
    return last && at === 0 ? [last, last.length] : null;
  }

  function resolve(loc, scopes, rowIdMatches) {
    if (loc?.v !== 1 || !validPoint(loc.s) || !validPoint(loc.e) || typeof loc.same !== 'boolean') return null;
    let start, end, result;
    const inRow = (p, scope) => !p.row || rowIdMatches(scope, p.row);
    const matches = (p, text) => p.n <= text.length && fingerprint(text.slice(0, p.n)) === p.sig;
    function makeRange(a, b) {
      if (!a || !b) return null;
      const r = new Range();
      r.setStart(...a);
      r.setEnd(...b);
      return r.collapsed ? null : r;
    }
    for (const scope of scopes) {
      const canStart = inRow(loc.s, scope), canEnd = inRow(loc.e, scope);
      if (!canStart && !canEnd) continue;
      const { text, nodes } = readScope(scope);
      const hitStart = canStart && matches(loc.s, text), hitEnd = canEnd && matches(loc.e, text);
      if (loc.same) {
        if (!hitStart || !hitEnd || fingerprint(text.slice(loc.s.at, loc.e.at)) !== loc.sig) continue;
        if (result) return null;
        result = makeRange(textPoint(nodes, loc.s.at, false), textPoint(nodes, loc.e.at, true));
      } else {
        if ((hitStart && start) || (hitEnd && end)) return null;
        if (hitStart) start = textPoint(nodes, loc.s.at, false);
        if (hitEnd) end = textPoint(nodes, loc.e.at, true);
      }
    }
    if (loc.same) return result || null;
    result = makeRange(start, end);
    return result && fingerprint(result.toString()) === loc.sig ? result : null;
  }

  // Old clients saved offsets, surrounding text and a decimal-length FNV checksum.
  // Their DOM class names differ, but transcript row IDs and the checksum agree.
  function oldFingerprint(text) {
    const sig = fingerprint(text);
    return text.length + sig.slice(sig.indexOf('.'));
  }

  function matchesTurn(scope, turn) {
    if (!turn?.id && !turn?.hash && !turn?.user) return true;
    const rows = document.querySelectorAll('#messages .msg.user');
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.closest('.steer-inline') || row.querySelector(':scope > .steer-tag')) continue;
      if (!row.contains(scope) && !(row.compareDocumentPosition(scope) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if (turn.id) return turn.id === row.dataset.historyId || turn.id === row.dataset.quoteRow;
      const text = row.querySelector('.bubble-text, .utext')?.textContent || '';
      return oldFingerprint(text) === (turn.hash || turn.user);
    }
    return false;
  }

  function resolveLegacy(anchor, scopes, scopeRowId) {
    if (!anchor?.start || !anchor?.end || typeof anchor.hash !== 'string') return null;
    const bodies = Array.from(scopes);
    const mobile = anchor.format === 'mobile-1';
    const selectors = { md: '.md,.txt', txt: '.md,.txt', 'bubble-text': '.bubble-text,.utext', utext: '.bubble-text,.utext' };
    function endpoint(p, end) {
      if (!Object.prototype.hasOwnProperty.call(selectors, p.kind) || !Number.isSafeInteger(p.at) || p.at < 0 ||
          typeof p.before !== 'string' || typeof p.after !== 'string') return null;
      const context = p.before + p.after;
      if (!context) return null;
      let found = null;
      for (const scope of bodies) {
        if (!scope.matches(selectors[p.kind])) continue;
        if (p.row) {
          // Older desktop rows used the first transcript ID of a grouped assistant reply.
          const group = !mobile && scope.closest('.msg.assistant');
          if (scopeRowId(scope) !== p.row && group?.dataset?.historyId !== p.row && !group?.quoteRows?.includes(p.row)) continue;
        } else if (!matchesTurn(scope, mobile ? p.turn : p.live)) continue;
        const body = readScope(scope);
        let at = p.at;
        if (body.text.slice(Math.max(0, at - p.before.length), at) !== p.before ||
            body.text.slice(at, at + p.after.length) !== p.after) {
          const i = body.text.indexOf(context);
          if (i < 0) continue;
          if (body.text.indexOf(context, i + 1) >= 0) return null;
          at = i + p.before.length;
        }
        const node = textPoint(body.nodes, at, end);
        if (!node) continue;
        if (found) return null;
        found = node;
      }
      return found;
    }
    const a = endpoint(anchor.start, false), b = endpoint(anchor.end, true);
    if (!a || !b) return null;
    const range = new Range();
    range.setStart(...a);
    range.setEnd(...b);
    return !range.collapsed && oldFingerprint(range.toString()) === anchor.hash ? range : null;
  }

  function linkKey(messageId, index) {
    return typeof messageId === 'string' && /^[\w:-]{1,128}$/.test(messageId) &&
      Number.isInteger(index) && index >= 0 && index < 1000000 ? 'legacy.' + messageId + '.' + index : '';
  }

  function findMatches(text, scopes, limit = Infinity) {
    const matches = [];
    if (!text || limit <= 0) return matches;
    for (const scope of scopes) {
      const body = readScope(scope);
      let startIndex = 0, startOffset = 0, endIndex = 0, endOffset = 0;
      for (let at = body.text.indexOf(text); at !== -1; at = body.text.indexOf(text, at + 1)) {
        while (at >= startOffset + body.nodes[startIndex].length) startOffset += body.nodes[startIndex++].length;
        const end = at + text.length;
        while (end > endOffset + body.nodes[endIndex].length) endOffset += body.nodes[endIndex++].length;
        const r = new Range();
        r.setStart(body.nodes[startIndex], at - startOffset);
        r.setEnd(body.nodes[endIndex], end - endOffset);
        matches.push(r);
        if (matches.length >= limit) return matches;
      }
    }
    return matches;
  }

  let dismissChoices;
  function chooseLegacy(ranges, { title, active } = {}) {
    dismissChoices?.();
    if (!ranges.length || active?.() === false) return Promise.resolve(null);
    if (!document.getElementById('quote-choice-style')) {
      const style = document.createElement('style');
      style.id = 'quote-choice-style';
      style.textContent = `
        .quote-choice{box-sizing:border-box;width:min(29rem,calc(100% - 2rem));max-height:76vh;
          padding:1rem;border:1px solid #8887;border-radius:14px;background:Canvas;color:CanvasText;font:inherit}
        .quote-choice::backdrop{background:#0006}
        .quote-choice header{display:flex;align-items:center;justify-content:space-between;gap:.8rem}
        .quote-choice h2{font-size:1.1rem;font-weight:600;line-height:1.4;margin:0}
        .quote-choice p{margin:.5rem 0 .7rem;font-size:.9em;opacity:.78}
        .quote-choice button{font:inherit;color:inherit;cursor:pointer}
        .quote-choice header button,.quote-choice .quote-choice-more{background:transparent;border:0;padding:.4rem}
        .quote-choice .quote-choice-option{display:block;width:100%;border:1px solid #8885;border-radius:8px;
          background:transparent;text-align:start;white-space:pre-wrap;overflow-wrap:anywhere;padding:.7rem;margin-top:.4rem}
        .quote-choice .quote-choice-option:focus-visible{outline:2px solid Highlight}
        .quote-choice mark{background:#ffe59b;color:#211900;border-radius:2px}`;
      document.head.append(style);
    }
    return new Promise(resolveChoice => {
      const dialog = document.createElement('dialog');
      dialog.className = 'quote-choice';
      dialog.setAttribute('aria-label', '选择引用原文');
      const head = document.createElement('header'), heading = document.createElement('h2');
      heading.textContent = '选择引用原文';
      const cancel = document.createElement('button');
      cancel.textContent = '取消';
      head.append(heading, cancel);
      const description = document.createElement('p');
      description.textContent = (title ? '「' + title + '」中' : '') + '有 ' + ranges.length + ' 处匹配。请选择当时引用的位置。';
      const list = document.createElement('div'), more = document.createElement('button');
      more.className = 'quote-choice-more';
      more.textContent = '显示更多位置';
      dialog.append(head, description, list, more);
      let shown = 0;
      function finish(range) {
        if (dismissChoices !== cancelChoice) return;
        dismissChoices = null;
        window.removeEventListener('hashchange', cancelChoice);
        dialog.remove();
        resolveChoice(range?.startContainer.isConnected && active?.() !== false ? range : null);
      }
      const cancelChoice = () => finish(null);
      dismissChoices = cancelChoice;
      function showMore() {
        const until = Math.min(shown + 20, ranges.length);
        while (shown < until) {
          const r = ranges[shown++];
          const start = r.startContainer.parentElement;
          const scope = start.closest('.md,.txt,.bubble-text,.utext') || start;
          const around = document.createRange();
          around.selectNodeContents(scope);
          around.setEnd(r.startContainer, r.startOffset);
          const before = around.toString(), excerpt = r.toString();
          around.selectNodeContents(scope);
          around.setStart(r.endContainer, r.endOffset);
          const after = around.toString();
          const btn = document.createElement('button'), mark = document.createElement('mark');
          btn.className = 'quote-choice-option';
          mark.textContent = excerpt.length > 80 ? excerpt.slice(0, 79) + '…' : excerpt;
          btn.append(shown + '. ' + (before.length > 36 ? '…' : '') + before.slice(-36), mark,
            after.slice(0, 36) + (after.length > 36 ? '…' : ''));
          btn.onclick = () => finish(r);
          list.append(btn);
        }
        more.hidden = shown === ranges.length;
      }
      cancel.onclick = cancelChoice;
      more.onclick = showMore;
      dialog.addEventListener('cancel', cancelChoice);
      dialog.addEventListener('close', cancelChoice);
      window.addEventListener('hashchange', cancelChoice);
      showMore();
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  window.QuoteLocator = { capture, resolve, rowIds, resolveLegacy, linkKey, findMatches, chooseLegacy };
})();
