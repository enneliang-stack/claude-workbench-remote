'use strict';

// 文件只来自发送时单独确认的列表。CLI 与转录只保存随机引用，绝不从消息、
// 旧对话、引用摘要或模型返回的路径重新打开本地文件。
const fs = require('node:fs/promises');
const path = require('node:path');
const { isFlash, attachmentTypes } = require('./deepseek-gateway.js');

const marker = /\n<wb-cloud-files:([0-9a-f]{32}(?:,[0-9a-f]{32}){0,9})>[ \t\r\n]*$/;
// 本地试用版曾把随机联网引用写进 CLI 转录。仅清理历史尾标，不再生成或解析检索指令。
const legacyWebRef = /\n<wb-web:[0-9a-f]{32}>[ \t\r\n]*$/;
const stripCloudMarker = text => text.replace(marker, '').replace(legacyWebRef, '');
const MiB = 1024 * 1024;

async function prepareCloudFiles(body, gateway, model, res) {
  if (!body.cloudFiles) return '';
  if (body.cloudConsent !== true || !Array.isArray(body.cloudFiles) ||
      !body.cloudFiles.length || body.cloudFiles.length > 10) {
    throw new Error('请重新确认要发往 DeepSeek 的文档，每次最多 10 份。');
  }
  const account = gateway?.account();
  if (!account || !isFlash(model)) {
    throw new Error('云解析需要连接 DeepSeek 并选用 DS-Flash。也可以取消云解析，按原路径引用。');
  }
  if (/^\s*\//.test(body.text)) throw new Error('斜杠命令不能附带云解析文档。');

  // 先校验整批，再逐份读取，避免后面的附件不合规却已产生前面几份的费用。
  let total = 0;
  const files = [];
  for (const file of body.cloudFiles) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || /[\x00-\x1f]/.test(file) ||
        (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(file))) {
      throw new Error('请通过工作台重新选择本地文档。');
    }
    const ext = path.extname(file).toLowerCase();
    const name = path.basename(file);
    const type = attachmentTypes.get(ext);
    if (!type) throw new Error('云解析只支持 PDF、Word、PowerPoint 和 Excel 文档。');
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile() || !stat.size) throw new Error('文件不存在、为空或无法读取，请重新选择 ' + name);
    const limit = /^\.xlsx?$/.test(ext) ? 32 : 100;
    if (stat.size > limit * MiB) throw new Error(name + ' 超过云解析上限 ' + limit + ' MiB。');
    total += stat.size;
    if (total > 100 * MiB) throw new Error('本次云解析文档合计超过 100 MiB，请分批发送。');
    files.push({ file, name, type, stat });
  }

  const controller = new AbortController();
  const cancel = () => controller.abort();
  res?.once('close', cancel);
  try {
    const refs = [];
    for (const { file, name, type, stat } of files) {
      if (res?.destroyed || controller.signal.aborted) throw new Error('上传已中止。');
      if (gateway.account() !== account) throw new Error('DeepSeek 账号已切换，请重新确认附件。');
      const handle = await fs.open(file, 'r');
      let data;
      try {
        const current = await handle.stat();
        if (!current.isFile() || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs ||
            current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('待发送文件已变化，请重新选择 ' + name);
        data = await handle.readFile({ signal: controller.signal });
        const after = await handle.stat();
        if (data.length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
          throw new Error('文件已变化，请重新选择 ' + name);
        }
      } finally {
        await handle.close();
      }
      const info = await gateway.uploadFileInfo(data, type, { signal: controller.signal, account });
      if (info.account !== account || gateway.account() !== account || !/^[0-9a-f]{32}$/.test(info.reference)) {
        throw new Error('云解析附件未确认或账号已变化，请重新选择。');
      }
      refs.push(info.reference);
    }
    return '\n<wb-cloud-files:' + refs.join(',') + '>';
  } finally {
    res?.off('close', cancel);
  }
}

// 仅解析普通用户消息结尾的内部引用。旧引用失效时保留文字和历史回答，禁止重读原路径。
// 每条消息分别处理，保留 Claude Code 添加的其它字段及缓存断点。
function resolveCloudFiles(body, { account, supported }, gateway) {
  if (!Array.isArray(body.messages)) return false;
  let changed = false;
  for (const msg of body.messages) {
    if (!msg || msg.role !== 'user') continue;
    const blocks = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
    if (!Array.isArray(blocks)) continue;
    const result = [];
    let edited = false;
    for (const block of blocks) {
      const match = block?.type === 'text' && typeof block.text === 'string' && block.text.match(marker);
      if (!match) {
        if (block?.type === 'text' && typeof block.text === 'string' && legacyWebRef.test(block.text)) {
          block.text = block.text.replace(legacyWebRef, '');
          if (typeof msg.content === 'string') msg.content = block.text;
        }
        result.push(block);
        continue;
      }
      edited = true;
      const text = stripCloudMarker(block.text);
      const docs = [];
      const missing = [];
      for (const [index, ref] of match[1].split(',').entries()) {
        const id = supported && gateway.lookupReference(ref, account);
        if (id) docs.push({ type: 'document', source: { type: 'file', file_id: id } });
        else missing.push(index + 1);
      }
      result.push(...docs);
      const warning = missing.length
        ? '\n[第 ' + missing.join('、') + ' 份云解析文档已失效或当前模型不可用。如需原文，请让用户重新选择并发送。]' : '';
      if (text || warning) result.push({ ...block, text: text + warning });
      if (docs.length) changed = true;
    }
    if (edited) msg.content = result;
  }
  return changed;
}

module.exports = { prepareCloudFiles, stripCloudMarker, resolveCloudFiles };
