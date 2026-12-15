'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/** 读取当前 Claude 配置里的 DeepSeek 接口地址与 Key。 */
function loadConfig() {
  const cfgPath = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
  let s;
  try { s = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^﻿/, '')); }
  catch (e) { throw new Error('读取 ' + cfgPath + ' 失败：' + e.message); }
  const env = s.env || {};
  const base = String(env.ANTHROPIC_BASE_URL || '').trim();
  const token = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
  if (!token) throw new Error('未在 ' + cfgPath + ' 找到 API Key（ANTHROPIC_AUTH_TOKEN）');
  let url;
  try { url = new URL(base); }
  catch { throw new Error('请先配置有效的 DeepSeek API 地址。'); }
  if (url.protocol !== 'https:' || !/(^|\.)deepseek\.com$/i.test(url.hostname) || url.username || url.password) {
    throw new Error('当前接口不是 DeepSeek HTTPS 服务，无法使用 deepseek-tools。');
  }
  return { root: url.origin, token };
}

async function requestTool(name, payload) {
  // 旧安装或用户自建脚本也可能引用此模块。固定接口，不拼接调用方指定的路径。
  if (name !== 'ocr' || !(payload instanceof FormData)) throw new Error('仅支持 OCR 文件识别。');
  if (process.env.WORKBENCH_DOCUMENT_CONSENT === 'required') {
    throw new Error('工作台不允许脚本直接上传原件。请勾选附件的「云解析」并确认。');
  }
  const { root, token } = loadConfig();
  const response = await fetch(root + '/v1/tools/ocr', {
    method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + token },
    body: payload, signal: AbortSignal.timeout(400000)
  });
  const prefix = response.ok ? '' : 'HTTP ' + response.status + ' ';
  let result;
  try { result = await response.json(); }
  catch { throw new Error(prefix + 'DeepSeek 返回的内容无法解析。'); }
  if (!response.ok || !result || result.error) {
    throw new Error(prefix + String(result?.error?.message || 'DeepSeek OCR 调用失败。').slice(0, 300));
  }
  return result;
}

/** 极简参数解析：第一个非 -- 参数作为位置参数，其余按标志收集。 */
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (key === 'json' || key === 'layout' || key === 'help') flags[key] = true;
      else if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++; }
      else flags[key] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

function fail(msg) {
  console.error('错误：' + msg);
  process.exit(1);
}

module.exports = { parseArgs, fail, requestTool };
