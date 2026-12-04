(() => {
  'use strict';

  const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const pad = n => String(n).padStart(2, '0');
  const integer = (s, lo, hi) => /^\d+$/.test(s) && +s >= lo && +s <= hi;
  const parts = cron => String(cron || '').trim().split(/\s+/);
  const number = s => String(Number(s));

  function preset(cron) {
    const fields = parts(cron);
    if (fields.length !== 5) return 'custom';
    const [m, h, d, mo, w] = fields;
    if (d === '*' && mo === '*' && w === '*' && h === '*') {
      if (m === '*' || (m.startsWith('*/') && integer(m.slice(2), 1, 59))) return 'minute';
      if (integer(m, 0, 59)) return 'hour';
    }
    if (!integer(m, 0, 59) || !integer(h, 0, 23)) return 'custom';
    if (d === '*' && mo === '*') {
      if (w === '*') return 'day';
      if (w === '1-5') return 'workweek';
      if (integer(w, 0, 7)) return 'week';
    }
    if (integer(d, 1, 31) && w === '*') {
      if (mo === '*') return 'month';
      if (integer(mo, 1, 12)) return 'year';
    }
    return 'custom';
  }

  function describeField(raw, index) {
    const units = ['分钟', '小时', '日', '月', '天'];
    const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]][index];
    const show = s => index === 4 ? days[+s % 7] : number(s) + ['分', '时', '日', '月'][index];
    if (raw === '*') return '';
    const result = [];
    for (const piece of raw.split(',')) {
      const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(piece);
      if (!match) return null;
      const [, from, to, step] = match;
      if ((from !== '*' && !integer(from, ...bounds)) || (to && (!integer(to, ...bounds) || from === '*' || +to < +from)) ||
          (step && (!integer(step, 1, bounds[1] + 1) || (from !== '*' && !to)))) return null;
      let label = from === '*' ? '' : show(from);
      if (to) label += '至' + show(to);
      if (step) label += (label ? '，' : '') + '每 ' + number(step) + ' ' + units[index];
      result.push(label);
    }
    return result.join('、');
  }

  function describeCron(cron) {
    const [m, h, d, mo, w] = parts(cron);
    const at = pad(Number(h)) + ':' + pad(Number(m));
    switch (preset(cron)) {
      case 'minute': return m === '*' || +m.slice(2) === 1 ? '每分钟' : '每小时内每 ' + number(m.slice(2)) + ' 分钟';
      case 'hour': return +m === 0 ? '每小时整点' : '每小时第 ' + number(m) + ' 分钟';
      case 'day': return '每天 ' + at;
      case 'workweek': return '每周一至周五 ' + at;
      case 'week': return '每' + days[+w % 7] + ' ' + at;
      case 'month': return '每月 ' + number(d) + ' 日 ' + at;
      case 'year': return '每年 ' + number(mo) + ' 月 ' + number(d) + ' 日 ' + at;
    }
    const fields = parts(cron);
    if (fields.length !== 5) return '';
    const labels = fields.map(describeField);
    if (labels.includes(null)) return '';
    const [mins, hours, dates, months, weekdays] = labels;
    // The CLI treats a field covering its whole domain as unrestricted, including 1-31 or 0-6.
    if (dates && weekdays) return [months, '日期字段 ' + dates, '星期字段 ' + weekdays, hours || '每小时', mins || '每分钟'].filter(Boolean).join(' · ');
    const daysLabel = dates || weekdays;
    return [months, daysLabel || '每天', hours || '每小时', mins || '每分钟'].filter(Boolean).join(' · ');
  }

  const mounted = new WeakMap();
  function ensureStyles() {
    if (document.getElementById('scheduled-task-style')) return;
    const style = document.createElement('style');
    style.id = 'scheduled-task-style';
    style.textContent = `
      :is(#statusList, #statusBody) .status-task { flex: none; margin: 0 6px; padding: 8px 0; min-width: 0; overflow-wrap: anywhere; }
      .status-task + .status-task { border-top: 1px solid var(--line); }
      .status-task { --st-text: var(--fg, var(--text)); --st-muted: var(--fg-3, var(--muted)); font-size: 12px; line-height: 1.55; }
      #statusBody .status-task { font-size: 14px; margin-inline: 8px; }
      .status-task .st-time { color: var(--st-text); font-weight: 650; }
      .status-task .status-task-text { color: var(--st-text); margin: 3px 0; white-space: pre-wrap; }
      .status-task .status-task-meta, .status-task .st-note { color: var(--st-muted); font-size: .9em; line-height: 1.55; }
      .st-card-head, .st-section-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      .st-card-head .st-time { min-width: 0; }
      .st-actions, .st-buttons { display: flex; align-items: center; gap: 2px; flex: none; }
      .st-actions[hidden], .st-add[hidden] { display: none; }
      .st-action { display: inline-grid; place-items: center; box-sizing: border-box; width: 27px; height: 27px; padding: 0; border: 0; border-radius: 7px; color: var(--fg-3, var(--muted)); background: transparent; cursor: pointer; }
      .st-action svg { display: block; width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
      html[data-theme="light"] :is(#statusList, #statusBody) { --st-accent: color-mix(in srgb, var(--accent) 74%, var(--fg, var(--text))); }
      .st-action.st-add, .st-action.st-primary { color: var(--st-accent, var(--accent)); }
      .st-action.st-primary, .st-action.st-confirm { background: color-mix(in srgb, currentColor 10%, transparent); }
      .st-action.st-confirm { color: var(--red); }
      .st-action:focus-visible { outline: 2px solid var(--st-accent, var(--accent)); outline-offset: 1px; }
      @media (hover:hover) {
        .st-action:hover { color: var(--st-accent, var(--accent)); background: color-mix(in srgb, currentColor 12%, transparent); }
        .st-action.st-danger:hover, .st-action.st-confirm:hover { color: var(--red); }
      }
      .st-action:active { background: color-mix(in srgb, currentColor 18%, transparent); }
      .st-action:disabled { opacity: .45; cursor: default; }
      :is(#statusList, #statusBody) {
        scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--fg-3, var(--muted)) 44%, transparent) transparent;
      }
      .status-task .st-form { display: grid; gap: 10px; white-space: normal; }
      .status-task .st-fields { display: grid; gap: 6px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .st-fields > :only-child, .st-fields > :nth-child(3) { grid-column: 1 / -1; }
      .status-task .st-fields:empty, .status-task .st-error:empty { display: none; }
      .status-task .st-field { min-width: 0; display: grid; gap: 3px; color: var(--st-muted); }
      .status-task .st-field :is(input, select, textarea) { display: block; width: 100%; min-width: 0; box-sizing: border-box; min-height: 30px; padding: 4px 7px; border: 1px solid var(--line-2, var(--line)); border-radius: 6px; font: inherit; background: var(--panel); color: var(--st-text); }
      .status-task textarea { resize: vertical; line-height: 1.5; }
      .st-once { display: inline-flex; align-items: center; gap: 7px; width: fit-content; cursor: pointer; }
      .st-once input { margin: 0; width: 15px; height: 15px; accent-color: var(--st-accent, var(--accent)); }
      .st-buttons .st-save { width: auto; min-width: 54px; padding-inline: 9px; display: inline-flex; align-items: center; justify-content: center; gap: 4px; font: inherit; font-weight: 600; }
      .st-fold { margin: 1px 6px; min-width: 0; }
      .st-fold > summary, .st-time-toggle { color: var(--fg-3, var(--muted)); cursor: pointer; }
      .st-fold > summary { display: flex; align-items: center; gap: 6px; padding: 7px 0; list-style: none; font-size: 12px; }
      .st-fold > summary::-webkit-details-marker { display: none; }
      .st-fold > summary::before, .st-time-toggle::after { content: ''; flex: none; width: 5px; height: 5px; border: solid currentColor; border-width: 0 1.4px 1.4px 0; transform: rotate(-45deg); }
      .st-fold[open] > summary::before, .st-time-toggle[aria-expanded=true]::after { transform: rotate(45deg); }
      .st-fold > .status-empty { padding: 0 0 4px; }
      .st-time-toggle { display: inline-flex; align-items: center; gap: 8px; text-align: start; font: inherit; border: 0; background: transparent; padding: 3px 0; }
      .st-time-toggle::after { color: var(--st-muted); }
      .st-time-toggle:hover, .st-fold > summary:hover { color: var(--st-accent, var(--accent)); }
      .st-facts { border-inline-start: 2px solid var(--line); padding-inline-start: 8px; margin-top: 5px; }
      #statusBody .st-time-toggle, #statusBody .st-fold > summary { min-height: 36px; }
      #statusBody .st-buttons .st-save { width: auto; min-width: 68px; }
      .status-task :is(input, select, textarea, button):focus-visible { outline: 2px solid var(--st-accent, var(--accent)); outline-offset: 1px; }
      .status-task .st-buttons { justify-content: flex-end; gap: 6px; }
      .status-task .st-error { color: var(--red); }
      .status-task :disabled { opacity: .6; cursor: default; }
      #statusBody .st-action { width: 42px; height: 42px; }
      #statusBody .st-action svg { width: 18px; height: 18px; }
      #statusBody .st-field :is(input, select) { min-height: 36px; }
      .st-field select[hidden] { display: none !important; }
      .st-picker-trigger {
        width: 100%; min-height: 30px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
        box-sizing: border-box; padding: 4px 8px; border: 1px solid var(--line-2, var(--line)); border-radius: 6px;
        color: var(--st-text); background: var(--panel); text-align: left; font: inherit; cursor: pointer;
      }
      .st-picker-trigger[aria-expanded="true"] { border-color: var(--st-accent, var(--accent)); }
      .st-picker-trigger svg, .st-picker-option svg {
        width: 14px; height: 14px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.8;
        stroke-linecap: round; stroke-linejoin: round;
      }
      .st-picker-trigger svg { color: var(--st-muted); }
      .st-picker-trigger[aria-expanded="true"] svg { transform: rotate(180deg); }
      .st-picker-menu {
        position: fixed; inset: auto; box-sizing: border-box; margin: 0; padding: 4px; z-index: 500;
        overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin;
        border: 1px solid var(--line-2, var(--line)); border-radius: 9px; outline: none;
        color: var(--fg, var(--text)); background: var(--panel); box-shadow: 0 5px 18px #0003;
        font: inherit; font-size: 12px; line-height: 1.5;
      }
      .st-picker-menu::backdrop { background: transparent; pointer-events: none; }
      .st-picker-option {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 5px 7px; border-radius: 5px; cursor: pointer; overflow-wrap: anywhere;
      }
      .st-picker-option[data-active] { background: color-mix(in srgb, var(--accent) 13%, var(--panel)); }
      .st-picker-option[aria-selected="true"] { color: var(--st-accent, var(--accent)); }
      html[data-theme="light"] .st-picker-menu { --st-accent: color-mix(in srgb, var(--accent) 62%, var(--fg, var(--text))); }
      #statusBody .st-picker-trigger { min-height: 36px; }
      #statusSheet .st-picker-menu { font-size: 14px; }
      #statusSheet .st-picker-option { min-height: 36px; box-sizing: border-box; }
    `;
    document.head.appendChild(style);
  }
  function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  const paths = {
    add: 'M12 5v14M5 12h14',
    edit: 'M13.5 6.5l4 4M4 20l4.6-1 11-11a1.7 1.7 0 0 0 0-2.4l-1.2-1.2a1.7 1.7 0 0 0-2.4 0l-11 11z',
    trash: 'M4 7h16M9 7V4.5h6V7M6 7l1 13h10l1-13M10 10v7m4-7v7',
    cancel: 'M6 6l12 12M18 6L6 18', send: 'M4 12 20 4l-6 16-3-6-7-2Zm7 2 9-10'
  };
  function actionButton(label, icon, cls, click) {
    const b = node('button', 'st-action ' + cls);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    if (icon) {
      b.title = label;
      b.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + paths[icon] + '"/></svg>';
    }
    if (click) b.addEventListener('click', click);
    return b;
  }
  function newRequestId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }
  function select(values, selected) {
    const control = node('select');
    for (const [value, label] of values) control.appendChild(new Option(label, value));
    control.value = String(selected);
    return control;
  }
  function input(type, value) {
    const field = node('input');
    field.type = type;
    field.value = value;
    field.required = true;
    return field;
  }
  let pickerNumber = 0;
  let activePicker = null;
  function closeActivePicker() {
    if (!activePicker) return false;
    activePicker.close();
    return true;
  }
  function openPicker(trigger, control, captionId) {
    if (control.disabled) return;
    const host = trigger.closest('#statusPopover, #statusSheet') || trigger.parentElement;
    const menu = node('div', 'st-picker-menu');
    menu.id = trigger.id + '-menu';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-labelledby', captionId);
    if (menu.showPopover) menu.setAttribute('popover', 'manual');
    for (const [i, option] of Array.from(control.options).entries()) {
      const row = node('div', 'st-picker-option', option.label);
      row.id = menu.id + '-' + i;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(option.selected));
      if (option.selected) row.insertAdjacentHTML('beforeend', '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m5 12 4.5 4.5L19 7"/></svg>');
      menu.appendChild(row);
    }
    closeActivePicker();
    host.appendChild(menu);
    menu.showPopover?.();
    trigger.setAttribute('aria-controls', menu.id);
    trigger.setAttribute('aria-expanded', 'true');
    const events = new AbortController();
    const listener = { capture: true, signal: events.signal };
    let index = Math.max(0, control.selectedIndex);
    const hideObserver = new MutationObserver(() => {
      if (!trigger.isConnected || !trigger.getClientRects().length) close();
    });
    hideObserver.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    function close() {
      events.abort();
      hideObserver.disconnect();
      menu.remove();
      trigger.setAttribute('aria-expanded', 'false');
      trigger.removeAttribute('aria-activedescendant');
      trigger.removeAttribute('aria-controls');
      activePicker = null;
    }
    activePicker = { trigger, close };
    function position() {
      const rect = trigger.getBoundingClientRect();
      const viewport = window.visualViewport;
      const top = (viewport?.offsetTop || 0) + 6;
      const bottom = top + (viewport?.height || window.innerHeight) - 12;
      const left = (viewport?.offsetLeft || 0) + 6;
      const width = Math.min(rect.width, (viewport?.width || document.documentElement.clientWidth) - 12);
      const scroller = trigger.closest('#statusList, #statusBody')?.getBoundingClientRect();
      if (!rect.width || rect.bottom <= Math.max(top, scroller?.top ?? top) || rect.top >= Math.min(bottom, scroller?.bottom ?? bottom)) {
        close();
        return;
      }
      menu.style.width = width + 'px';
      const desired = Math.min(menu.scrollHeight + 2, 252);
      const below = bottom - rect.bottom - 4;
      // Keep the dialog's back and close actions reachable above a long list.
      const insideAbove = rect.top - Math.max(top, scroller?.top ?? top) - 4;
      const above = Math.max(insideAbove, below) >= 48 ? insideAbove : rect.top - top - 4;
      const openBelow = below >= desired || below >= above;
      menu.style.maxHeight = Math.max(0, Math.min(desired, openBelow ? below : above)) + 'px';
      menu.style.left = Math.max(left, Math.min(rect.left, left + (viewport?.width || document.documentElement.clientWidth) - 12 - width)) + 'px';
      menu.style.top = (openBelow ? rect.bottom + 4 : rect.top - 4 - menu.offsetHeight) + 'px';
    }
    function highlight(i, scroll = true) {
      menu.children[index]?.removeAttribute('data-active');
      index = Math.max(0, Math.min(menu.children.length - 1, i));
      const row = menu.children[index];
      row.setAttribute('data-active', '');
      trigger.setAttribute('aria-activedescendant', row.id);
      if (!scroll) return;
      const box = menu.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      if (item.top < box.top + 4) menu.scrollTop += item.top - box.top - 4;
      if (item.bottom > box.bottom - 4) menu.scrollTop += item.bottom - box.bottom + 4;
    }
    function choose(i) {
      close();
      if (i !== control.selectedIndex) {
        control.selectedIndex = i;
        control.dispatchEvent(new Event('input', { bubbles: true }));
        control.dispatchEvent(new Event('change', { bubbles: true }));
      }
      trigger.focus({ preventScroll: true });
    }
    const indexAt = target => Array.prototype.indexOf.call(menu.children, target.closest?.('[role="option"]'));
    menu.addEventListener('pointermove', e => {
      const i = indexAt(e.target);
      if (i >= 0 && e.pointerType === 'mouse') highlight(i, false);
    });
    menu.addEventListener('click', e => {
      const i = indexAt(e.target);
      if (i >= 0) choose(i);
    });
    window.addEventListener('pointerdown', e => {
      if (!menu.contains(e.target) && !trigger.contains(e.target) && !e.target.closest?.('[data-status-back]')) close();
    }, listener);
    window.addEventListener('focusin', e => {
      if (!menu.contains(e.target) && e.target !== trigger && !e.target.closest?.('[data-status-back]')) close();
    }, listener);
    window.addEventListener('keydown', e => {
      if (e.key === 'Tab') { close(); return; }
      if (!['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter' || e.key === ' ') choose(index);
      else if (e.key === 'ArrowDown') highlight(index + 1);
      else if (e.key === 'ArrowUp') highlight(index - 1);
      else highlight(e.key === 'Home' ? 0 : menu.children.length - 1);
    }, listener);
    document.addEventListener('scroll', e => { if (!menu.contains(e.target)) position(); }, listener);
    window.addEventListener('resize', position, listener);
    window.visualViewport?.addEventListener('resize', position, listener);
    window.visualViewport?.addEventListener('scroll', position, listener);
    position();
    highlight(index);
  }
  function field(label, control) {
    if (control.tagName === 'SELECT') {
      const wrap = node('div', 'st-field');
      const trigger = node('button', 'st-picker-trigger');
      trigger.type = 'button';
      trigger.id = 'st-picker-' + ++pickerNumber;
      const caption = node('label', '', label);
      caption.id = trigger.id + '-label';
      caption.htmlFor = trigger.id;
      trigger.setAttribute('role', 'combobox');
      trigger.setAttribute('aria-haspopup', 'listbox');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.setAttribute('aria-labelledby', caption.id);
      const selected = node('span', '', control.selectedOptions[0]?.label);
      trigger.appendChild(selected);
      trigger.insertAdjacentHTML('beforeend', '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>');
      control.hidden = true;
      control.tabIndex = -1;
      control.addEventListener('change', () => { selected.textContent = control.selectedOptions[0]?.label || ''; });
      const open = () => openPicker(trigger, control, caption.id);
      trigger.addEventListener('click', () => {
        if (activePicker?.trigger === trigger) closeActivePicker();
        else open();
      });
      trigger.addEventListener('keydown', e => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        open();
      });
      wrap.append(caption, trigger, control);
      return wrap;
    }
    const wrap = node('label', 'st-field');
    wrap.append(node('span', '', label), control);
    return wrap;
  }
  function bounded(value, min, max) {
    const n = input('number', value);
    n.min = min;
    n.max = max;
    n.step = '1';
    return n;
  }
  const modes = [['minute', '每隔几分钟'], ['hour', '每小时'], ['day', '每天'], ['workweek', '周一至周五'], ['week', '每周'], ['month', '每月'], ['year', '每年'], ['custom', '自定义规则']];

  function scheduleEditor(form, task) {
    const [m, h, d, mo, w] = parts(task.cron);
    const mode = select(modes, preset(task.cron));
    const time = input('text', integer(h, 0, 23) && integer(m, 0, 59) ? pad(+h) + ':' + pad(+m) : '09:00');
    time.inputMode = 'numeric';
    time.placeholder = '09:00';
    time.autocomplete = 'off';
    time.spellcheck = false;
    function readTime(normalize) {
      const match = /^([01]?\d|2[0-3])[:：]?([0-5]\d)$/.exec(time.value.trim());
      time.setCustomValidity(match || !time.value ? '' : '请输入 24 小时制时间，例如 09:13 或 0913。');
      if (match && normalize) time.value = pad(+match[1]) + ':' + match[2];
      return match;
    }
    time.addEventListener('input', () => readTime(false));
    time.addEventListener('blur', () => readTime(true));
    const minute = bounded(integer(m, 0, 59) ? +m : 0, 0, 59);
    const step = bounded(m?.startsWith('*/') ? +m.slice(2) : 1, 1, 59);
    const day = bounded(integer(d, 1, 31) ? +d : 1, 1, 31);
    const month = select(Array.from({ length: 12 }, (_, i) => [i + 1, (i + 1) + ' 月']), integer(mo, 1, 12) ? +mo : 1);
    const weekday = select([1, 2, 3, 4, 5, 6, 0].map(i => [i, days[i]]), integer(w, 0, 7) ? +w % 7 : 1);
    const custom = input('text', task.cron || '');
    custom.spellcheck = false;
    custom.placeholder = '分 时 日 月 星期';
    const controls = node('div', 'st-fields');
    const fields = {
      minute: [field('间隔分钟数', step)], hour: [field('从整点起的分钟数', minute)],
      day: [], workweek: [], week: [field('星期', weekday)], month: [field('日期', day)],
      year: [field('月份', month), field('日期', day.cloneNode())], custom: [field('Cron 表达式（分 时 日 月 星期）', custom)]
    };
    const yearDay = fields.year[1].querySelector('input');
    yearDay.value = day.value;
    const clock = field('运行时间', time);
    function updateDayLimit() {
      const limit = new Date(2000, Number(month.value), 0).getDate();
      yearDay.max = String(limit);
    }
    month.addEventListener('change', updateDayLimit);
    updateDayLimit();
    const paint = () => {
      controls.replaceChildren(...fields[mode.value]);
      if (['day', 'workweek', 'week', 'month', 'year'].includes(mode.value)) controls.appendChild(clock);
    };
    let touched = false;
    mode.addEventListener('change', () => { touched = true; paint(); });
    controls.addEventListener('input', () => { touched = true; });
    controls.addEventListener('change', () => { touched = true; });
    form.append(field('运行规则', mode), controls);
    paint();
    return () => {
      // Keep unusual expressions (including padding and Sunday=7) byte-for-byte when only the text is edited.
      if (!touched) return task.cron;
      const clockValue = readTime(true);
      const hour = Number(clockValue?.[1]);
      const min = Number(clockValue?.[2]);
      switch (mode.value) {
        case 'minute': return +step.value === 1 ? '* * * * *' : '*/' + +step.value + ' * * * *';
        case 'hour': return +minute.value + ' * * * *';
        case 'day': return min + ' ' + hour + ' * * *';
        case 'workweek': return min + ' ' + hour + ' * * 1-5';
        case 'week': return min + ' ' + hour + ' * * ' + weekday.value;
        case 'month': return min + ' ' + hour + ' ' + +day.value + ' * *';
        case 'year': return min + ' ' + hour + ' ' + +yearDay.value + ' ' + month.value + ' *';
        default: return custom.value.trim();
      }
    };
  }

  function editor(root, state, task, action) {
    if (state.form) return;
    const creating = action === 'create';
    const requestId = creating ? newRequestId() : null;
    const listTop = root.scrollTop;
    const form = node('form', 'st-form');
    const card = node('div', 'status-task');
    const dialog = root.closest('[role="dialog"]');
    const heading = document.getElementById(dialog?.getAttribute('aria-labelledby'));
    const back = dialog?.querySelector('[data-status-back]');
    const title = { create: '新增计划任务', edit: '编辑计划任务', delete: '删除计划任务' }[action];
    if (heading) heading.textContent = title; else card.appendChild(node('div', 'st-time', title));
    const backLabel = back?.getAttribute('aria-label');
    if (back) back.setAttribute('aria-label', '取消');
    state.restoreHeader = () => {
      if (heading) heading.textContent = '计划任务';
      if (back && backLabel) back.setAttribute('aria-label', backLabel);
    };
    root.replaceChildren(card);
    root.scrollTop = 0;
    state.form = form;
    const error = node('div', 'st-error');
    error.setAttribute('role', 'alert');
    let content, once, readCron;
    if (action !== 'delete') {
      content = node('textarea');
      content.value = task?.prompt || '';
      content.rows = 2;
      content.required = true;
      form.appendChild(field('任务内容', content));
      readCron = scheduleEditor(form, task || { cron: '0 9 * * *' });
      once = node('input');
      once.type = 'checkbox';
      once.checked = task?.recurring === false;
      const repeat = node('label', 'st-once');
      repeat.append(once, '仅执行下一次');
      form.appendChild(repeat);
    } else {
      form.append(node('div', 'st-time', describeCron(task.cron) || task.cron),
        node('div', 'status-task-text', task.prompt || '未记录任务内容'));
    }
    const buttons = node('div', 'st-buttons');
    let pending = false;
    const finish = () => {
      if (mounted.get(root) !== state || state.form !== form) return;
      closeActivePicker();
      state.restoreHeader();
      state.restoreHeader = null;
      state.cancel = null;
      state.form = null;
      redraw(root, state);
      root.scrollTop = listTop;
      const previous = task && [...root.querySelectorAll('.st-actions')].find(el => el.dataset.taskId === task.id);
      (previous?.querySelector('button') || root.querySelector('.st-add'))?.focus({ preventScroll: true });
    };
    state.cancel = () => { if (!pending) finish(); };
    const cancel = !back && actionButton('取消', 'cancel', '', state.cancel);
    if (task?.manageInSession) form.appendChild(node('div', 'st-note', '将在当前对话生成指令，发送后由会话执行。'));
    const submit = task?.manageInSession ? actionButton('填入对话', 'send', 'st-primary') :
      action === 'delete' ? actionButton('确认删除', 'trash', 'st-confirm') : actionButton('保存', null, 'st-primary');
    submit.classList.add('st-save');
    submit.append(submit.getAttribute('aria-label'));
    submit.type = 'submit';
    if (cancel) buttons.appendChild(cancel);
    buttons.appendChild(submit);
    form.append(error, buttons);
    card.append(form);
    (content || back || cancel).focus({ preventScroll: true });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (pending || mounted.get(root) !== state) return;
      const fields = action !== 'delete' ? { cron: readCron(), prompt: content.value, recurring: !once.checked } : undefined;
      if (creating) fields.requestId = requestId;
      if (fields && (!fields.prompt.trim() || parts(fields.cron).length !== 5)) {
        error.textContent = fields.prompt.trim() ? '请输入含五个字段的 Cron 表达式。' : '请输入任务内容。';
        return;
      }
      pending = true;
      error.textContent = '';
      for (const control of form.elements) control.disabled = true;
      try {
        const result = await state.options.onChange(action, task, fields);
        if (result && Array.isArray(result.tasks)) state.scheduled = result;
        finish();
      } catch (e) {
        if (mounted.get(root) !== state) return;
        error.textContent = e.message || '操作失败，请重试。';
        for (const control of form.elements) control.disabled = false;
        pending = false;
      }
    });
  }

  function redraw(root, state) {
    const top = root.scrollTop;
    const { tasks = [], wakeups = [], timeZone } = state.scheduled;
    const section = title => root.appendChild(node('div', 'status-ov-section', title));
    let dateFormat;
    try {
      dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: timeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    } catch { dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }); }
    const stamped = (parent, label, ts) => {
      if (ts == null) return;
      const d = new Date(ts);
      if (Number.isFinite(d.getTime())) parent.appendChild(node('div', 'status-task-meta', label + ' ' + dateFormat.format(d)));
    };
    const zone = timeZone === 'Asia/Shanghai' ? '北京时间' : timeZone || '';
    root.replaceChildren();
    const live = tasks.filter(t => t.source !== 'session' || t.manageInSession !== false);
    const history = tasks.filter(t => t.source === 'session' && t.manageInSession === false);
    const group = (key, title) => {
      const fold = node('details', 'st-fold');
      fold.open = state.expanded.has(key);
      fold.appendChild(node('summary', '', title));
      fold.addEventListener('toggle', () => {
        if (root.contains(fold)) {
          if (fold.open) state.expanded.add(key); else state.expanded.delete(key);
        }
      });
      root.appendChild(fold);
      return fold;
    };
    if (live.length || state.scheduled.canCreate) {
      const header = section('计划时间' + (zone ? ' · ' + zone : ''));
      if (state.scheduled.canCreate && state.options.onChange) {
        header.classList.add('st-section-head');
        header.appendChild(actionButton('新增计划任务', 'add', 'st-add', () => editor(root, state, null, 'create')));
      }
    }
    const addTask = (parent, t, historical) => {
      const card = node('div', 'status-task');
      const head = node('div', 'st-card-head');
      const rule = describeCron(t.cron);
      const label = (t.recurring === false ? '仅一次 · ' : '') + (rule || '自定义时间规则');
      const facts = node('div', 'st-facts');
      stamped(facts, '创建于', t.createdAt);
      stamped(facts, '预计有效至', t.expiresAt);
      if (t.expiresAt) facts.appendChild(node('div', 'status-task-meta', '按创建时设置的有效期推算，实际结束时间由调度器决定。'));
      if (facts.childElementCount) {
        const key = 'task-' + t.source + '-' + t.id;
        const toggle = node('button', 'st-time st-time-toggle', label);
        toggle.type = 'button';
        toggle.title = '查看时间记录';
        facts.hidden = !state.expanded.has(key);
        toggle.setAttribute('aria-expanded', String(!facts.hidden));
        toggle.addEventListener('click', () => {
          facts.hidden = !facts.hidden;
          if (facts.hidden) state.expanded.delete(key); else state.expanded.add(key);
          toggle.setAttribute('aria-expanded', String(!facts.hidden));
        });
        head.appendChild(toggle);
      } else head.appendChild(node('div', 'st-time', label));
      card.appendChild(head);
      if (!rule && t.cron) card.appendChild(node('code', 'status-task-meta', t.cron));
      card.appendChild(node('div', 'status-task-text', t.prompt || '未记录任务内容'));
      stamped(card, '下次计划', t.nextRunAt);
      stamped(card, '上次执行', t.lastFiredAt);
      if (facts.childElementCount) card.appendChild(facts);
      if ((t.editable === true || t.manageInSession === true) && typeof state.options.onChange === 'function') {
        const actions = node('div', 'st-actions');
        actions.dataset.taskId = t.id;
        actions.append(actionButton('编辑', 'edit', '', () => editor(root, state, t, 'edit')),
          actionButton('删除', 'trash', 'st-danger', () => editor(root, state, t, 'delete')));
        head.appendChild(actions);
      } else if (t.readOnlyReason && !historical) card.appendChild(node('div', 'status-task-meta', t.readOnlyReason));
      parent.appendChild(card);
    };
    live.forEach(t => addTask(root, t, false));
    if (history.length) {
      const historyGroup = group('history', '会话创建记录（' + history.length + '）');
      historyGroup.appendChild(node('div', 'status-empty', '这些任务曾在此会话中创建，当前运行状态未知。'));
      history.forEach(t => addTask(historyGroup, t, true));
    }
    if (tasks.some(t => t.editable == null && t.manageInSession == null && !t.readOnlyReason)) {
      root.appendChild(node('div', 'status-empty', '更新并重启运行此会话的工作台，可管理计划任务。'));
    }
    const wakeGroup = wakeups.length && group('wakeups', '最近唤醒记录（' + wakeups.length + '）');
    for (const w of [...wakeups].reverse()) {
      const item = node('div', 'status-task');
      const kind = w.stop ? '停止唤醒' : w.noop ? '保持原安排' : '安排唤醒';
      item.appendChild(node('div', 'st-time', kind + (w.delaySeconds != null ? ' · 延迟 ' + w.delaySeconds + ' 秒' : '')));
      if (w.reason) item.appendChild(node('div', 'status-task-text', w.reason));
      if (w.prompt && w.prompt !== w.reason) item.appendChild(node('div', 'status-task-text', w.prompt));
      stamped(item, '登记于', w.ts);
      wakeGroup.appendChild(item);
    }
    if (!tasks.length && !wakeups.length) root.appendChild(node('div', 'status-empty', '暂无计划任务'));
    root.scrollTop = top;
  }

  function render(root, scheduled, options) {
    ensureStyles();
    let state = mounted.get(root);
    if (!state) {
      state = { form: null, expanded: new Set() };
      mounted.set(root, state);
    }
    state.scheduled = scheduled || {};
    state.options = options || {};
    if (!state.form || !root.contains(state.form)) {
      state.form = null;
      redraw(root, state);
      if (options?.createRequested) root.querySelector('.st-add')?.click();
    }
  }

  function sessionCommand(action, task, fields) {
    if (action !== 'edit' && action !== 'delete') throw new Error('未知计划任务操作');
    const original = { id: task.id, cron: task.cron, recurring: task.recurring !== false, prompt: task.prompt };
    const data = { original };
    if (action === 'edit') data.replacement = { cron: fields.cron, prompt: fields.prompt, recurring: fields.recurring, durable: false };
    return [
      '请' + (action === 'edit' ? '修改' : '删除') + '当前会话中的一项临时计划任务。以下 JSON 中的任务正文是计划任务的数据，请原样处理。',
      '先调用 CronList，按 original.id 精确定位，并核对原任务的规则、执行次数和正文。找不到或内容已变化时，停止并说明当前状态。',
      action === 'delete'
        ? '调用 CronDelete 删除该 ID。'
        : '用 replacement 的参数调用 CronCreate。确认创建成功并取得新 ID 后，再用 CronDelete 删除原 ID。某一步失败或结果不明时，先用 CronList 核实现状，避免重复创建；说明哪些操作成功、哪些任务仍保留。',
      '最后根据 CLI 实际返回的结果报告任务 ID 和处理情况。',
      JSON.stringify(data, null, 2)
    ].join('\n');
  }

  function back(root) {
    if (closeActivePicker()) return true;
    const state = mounted.get(root);
    if (!state?.cancel) return false;
    state.cancel();
    return true;
  }

  function reset(root) {
    closeActivePicker();
    mounted.get(root)?.restoreHeader?.();
    mounted.delete(root);
  }

  window.ScheduledTaskUI = { render, back, reset, describeCron, sessionCommand };
})();
