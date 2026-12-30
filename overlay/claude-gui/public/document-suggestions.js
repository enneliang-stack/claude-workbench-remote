'use strict';

// 共用同一组选择规则。这里没有上传入口，实际发送仍由聊天框独立确认。
(function () {
  const manual = f => f.cloudManual || (f.cloud === true && !f.cloudAdvice);
  function localTask(text) {
    const value = String(text || '');
    if (value.length > 8000) return true;
    // 否定词和动作只在同一短句内匹配，避免把“不要翻译，请上传”当作禁止上传。
    return /离线|(?:仅|只)(?:限|在)?本地|本地(?:解析|处理|完成)/.test(value)
      || /(?:不|(?:勿|禁止|不(?:要|允许|能|可|必|得|准))[^，。；！？、,.;!?\r\n]{0,12})(?:发到|发给|发送至|发送到|传给|传到|上传|外发|外传|联网|上云|云解析)/.test(value)
      || /\b(?:do\s+not|don['’]t|never)\s+(?:upload|send|share)\b|\blocal\s+only\b/i.test(value)
      || !!window.WorkbenchDocument?.mayContainPrivateData(value);
  }

  function create({ request, files, patch, settings, model, sending, input, notify }) {
    let ready = false, changing = false;
    const jobs = new WeakSet();
    const preference = document.querySelector('#smartDocumentPreference');
    const enabled = () => ready && settings()?.smartDocuments !== false && (!changing || preference?.checked);
    // 非官方 Key（中转站）不经过工作台云解析网关：按钮直接置灰，勾选和发送都不可用。
    const cloudDisabled = () => settings()?.cloudDocumentsAvailable === false;
    const cloudBlockReason = '云解析仅支持官方 DeepSeek Key';
    const available = () => !cloudDisabled() &&
      /^deepseek-(?:v4-)?flash(?:-vision-exp)?(?:\[1m\])?$/i.test(model() || '');
    const allowed = () => enabled() && available() && !localTask(input.value);
    const canInspect = f => window.ClaudeRefDigest?.canParseCloudFile(f) && !manual(f);

    // 只处理本次添加的附件。旧草稿没有建议标记时保留原来的选择。
    function inspect(f) {
      if (!f.smartCandidate || !canInspect(f) || f.cloudAdvice || jobs.has(f) ||
          !enabled() || !available() || sending()) return;
      jobs.add(f);
      // 先让当前的附件列表完成渲染，再开始检查。手机持有 File 时不发起网络请求。
      Promise.resolve().then(async () => {
        if (!enabled() || !files().includes(f) || manual(f)) return;
        const answer = f.file
          ? await window.WorkbenchDocument.recommendFile(f.file)
          : await request('/document-recommendation', { path: f.path });
        if (!answer || typeof answer.recommended !== 'boolean') throw Error('Unavailable');
        return { recommended: answer.recommended, reason: String(answer.reason || '').slice(0, 96) };
      }).catch(() => ({ recommended: false, reason: '无法在本地判断，默认不勾选' })).then(advice => {
        jobs.delete(f);
        if (!advice || sending() || !enabled() || manual(f) || !files().includes(f)) return;
        patch(f, { cloudAdvice: advice, cloud: advice.recommended && allowed() });
      });
    }

    function refresh() {
      if (preference) preference.checked = enabled();
      if (!ready || sending() || !files().length) return;
      if (cloudDisabled()) {
        // 非官方 Key 下不允许云解析：连同手动勾选一起取消，按普通路径引用发送。
        for (const f of files().slice()) {
          if (f.cloud) patch(f, { cloud: false });
        }
        return;
      }
      const allow = allowed();
      for (const f of files().slice()) {
        if (!canInspect(f)) continue;
        if (!f.cloudAdvice) { inspect(f); continue; }
        const on = allow && f.cloudAdvice.recommended;
        if (on !== !!f.cloud) patch(f, { cloud: on });
      }
    }

    function describe(button, f) {
      const disabled = cloudDisabled();
      button.setAttribute('aria-disabled', String(disabled));
      const action = disabled ? '当前不可用' : f.cloud ? '点击取消云解析' : '点击勾选，发送前确认上传';
      const reason = disabled ? cloudBlockReason
        : manual(f) ? '已按你的选择设置'
        : !enabled() ? '智能推荐已关闭'
        : !available() ? '云解析仅适用于已接入的 DS-Flash'
        : localTask(input.value) ? '本次请求可能涉及隐私，默认不勾选'
        : f.cloudAdvice?.reason || (f.smartCandidate ? '正在本地判断' : '沿用草稿选择');
      button.title = reason + '。' + action;
      button.setAttribute('aria-label', (f.name || '文件') + '，云解析。' + button.title);
      // 触屏上长按查看理由。不要让长按松手产生的合成点击改变选择。
      let timer, held = false;
      const cancel = () => { clearTimeout(timer); timer = null; };
      button.addEventListener('pointerdown', e => {
        cancel();
        held = false;
        if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
        timer = setTimeout(() => { held = true; notify(reason); }, 480);
      });
      for (const name of ['pointerup', 'pointercancel', 'pointerleave']) button.addEventListener(name, cancel);
      button.addEventListener('contextmenu', e => { if (timer) e.preventDefault(); });
      button.addEventListener('click', e => {
        const heldClick = held && e.detail;
        if (heldClick) held = false;
        if (cloudDisabled()) {
          e.preventDefault();
          e.stopImmediatePropagation();
          // 长按松手时已经提示过原因，不重复弹提示。
          if (!heldClick) notify(cloudBlockReason);
          return;
        }
        if (heldClick) { e.preventDefault(); e.stopImmediatePropagation(); }
      }, true);
      inspect(f);
    }

    if (preference) preference.addEventListener('change', async () => {
      if (changing) return;
      changing = true;
      preference.disabled = true;
      const next = preference.checked;
      if (!next) refresh();
      try {
        const saved = await request('/settings', { smartDocuments: next });
        if (saved?.settings?.smartDocuments !== next) throw Error('未能保存智能推荐设置');
        settings().smartDocuments = next;
        notify(next ? '已开启本地推荐，上传前仍会确认' : '已关闭智能推荐，保留手动选择');
      } catch { notify('设置未保存，请稍后重试'); }
      finally { changing = false; preference.disabled = false; refresh(); }
    });
    input.addEventListener('input', () => { if (files().length) refresh(); });
    return {
      describe, refresh,
      cloudDisabled,
      boot() { ready = true; refresh(); },
      // 用户点击发送后，即使先前的异步检查刚刚完成，也不追加新勾选。
      useCloud(f, text) {
        if (cloudDisabled()) return false;
        return !!f.cloud && (manual(f) || (enabled() && available() && !localTask(text)));
      }
    };
  }
  window.WorkbenchSuggestions = { create };
})();
