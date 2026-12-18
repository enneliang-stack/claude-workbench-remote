'use strict';

// 只在文件所在设备判断。浏览器使用 File.slice，工作台使用只读文件句柄。
// 返回固定文案，不缓存文件名、正文或路径。未检测出敏感信息不代表文档不含隐私。
(function (root, factory) {
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    module.exports = factory(require('node:fs/promises'), require('node:path'),
      require('node:util').promisify(require('node:zlib').inflateRaw),
      require('node:util').promisify(require('node:zlib').inflate));
  } else root.WorkbenchDocument = factory();
})(globalThis, function (fs, path, inflateRaw, inflate) {
  const MiB = 1024 * 1024;
  const utf8 = new TextDecoder();
  const binary = new TextDecoder('latin1');
  const utf16 = new TextDecoder('utf-16le');
  const be = new TextDecoder('utf-16be');
  const local = reason => ({ recommended: false, reason });
  const cloud = reason => ({ recommended: true, reason });
  const unknown = () => local('无法可靠判断，默认不勾选');
  const privacy = () => local('疑似含隐私或保密信息，默认不勾选');
  const large = () => local('文件较大，默认不勾选');
  const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const check = ok => { if (!ok) throw Error('unsupported document'); };

  function mayContainPrivateData(text) {
    // 对标题、可读正文和跨 Word 文本段的字段做保守筛查。不能识别图片内文字。
    return /隐私|私密|私人|个人(?:信息|资料|账单)|保密|机密|内部(?:资料|使用)|身份证|证件|住址|家庭地址|联系方式|手机号码?|护照|户口|银行(?:卡|流水|账单)|卡号|开户行|信用卡|工资|薪资|薪酬|社保|病历|病例|体检|诊断书|就诊|简历|密码|密钥|验证码|通讯录|签名|签字|合同|纳税人识别号/.test(text) ||
      /confidential|private|passport|payroll|medical[ _-]?record|password|secret|api[_ -]?key|bank[ _-]?(?:statement|account)|social[ _-]?security/i.test(text) ||
      /(?:^|\D)(?:1[3-9]\d{9}|\d{15,19}|\d{17}[Xx]|\d{3}-\d{2}-\d{4})(?!\d)|\b[\w.+-]{1,64}@[\w.-]{1,120}\.[A-Za-z]{2,}/.test(text);
  }

  // 限制同时运行的检查、文件读取、XML 解压量和流数量，超限时不猜测。
  let running = 0;
  const waiting = [];
  async function limited(work) {
    if (running >= 2) {
      if (waiting.length >= 32) return unknown();
      await new Promise(resolve => waiting.push(resolve));
    } else running++;
    try { return await work(); }
    catch { return unknown(); }
    finally {
      if (waiting.length) waiting.shift()();
      else running--;
    }
  }

  async function decompress(bytes, raw, limit) {
    check(limit > 0 && limit <= 4 * MiB);
    if (inflate) return (raw ? inflateRaw : inflate)(bytes, { maxOutputLength: limit });
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(raw ? 'deflate-raw' : 'deflate'));
    const reader = stream.getReader();
    const parts = [];
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.length;
        check(total <= limit);
        parts.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const result = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { result.set(part, offset); offset += part.length; }
    return result;
  }

  async function office(file, slides) {
    // 先读 ZIP 尾部和中央目录。只检查正文、备注等 XML，不解压媒体或写入磁盘。
    const tail = await file.read(Math.max(0, file.size - 65557), Math.min(file.size, 65557));
    const end = view(tail);
    let pos = tail.length - 22;
    while (pos >= 0 && end.getUint32(pos, true) !== 0x06054b50) pos--;
    check(pos >= 0 && pos + 22 + end.getUint16(pos + 20, true) === tail.length);
    check(end.getUint32(pos + 4, true) === 0);
    const files = end.getUint16(pos + 10, true);
    const size = end.getUint32(pos + 12, true);
    const offset = end.getUint32(pos + 16, true);
    check(files > 0 && files <= 4096 && size <= 512 * 1024 && offset + size <= file.size - 22);
    const bytes = await file.read(offset, size);
    const entries = view(bytes);
    let total = 0, compressed = 0, count = 0, main = false, hasSlide = false, media = false, drawing = false;
    const names = new Set();
    pos = 0;
    for (let i = 0; i < files; i++) {
      check(entries.getUint32(pos, true) === 0x02014b50 && !(entries.getUint16(pos + 8, true) & 1));
      const method = entries.getUint16(pos + 10, true);
      const packed = entries.getUint32(pos + 20, true);
      const unpacked = entries.getUint32(pos + 24, true);
      const length = entries.getUint16(pos + 28, true);
      const anchor = entries.getUint32(pos + 42, true);
      const name = utf8.decode(bytes.subarray(pos + 46, pos + 46 + length));
      pos += 46 + length + entries.getUint16(pos + 30, true) + entries.getUint16(pos + 32, true);
      check(pos <= size && !names.has(name) && anchor + 30 + packed <= offset);
      names.add(name);
      if (mayContainPrivateData(name)) return privacy();
      if (/\/(?:embeddings|activeX)\/|\/vbaProject\.bin$/i.test(name)) return unknown();
      if (/^word\/(?:media|charts)\//.test(name) && packed) media = true;
      // 图表和 SmartArt 的文字可能单独保存在 XML 中，和正文共用下方的读取及解压限额。
      const graphicText = /^(?:word|ppt)\/(?:charts\/chart(?:Ex)?|diagrams\/data)\d+\.xml$/i.test(name);
      if (!graphicText && !/^(?:docProps\/(?:core|custom)|word\/(?:document|header\d+|footer\d+|comments|endnotes|footnotes)|ppt\/(?:presentation|slides\/slide\d+|notesSlides\/notesSlide\d+|comments\/comment\d+))\.xml$/.test(name)) continue;
      total += unpacked;
      compressed += packed;
      check(++count <= 180 && total <= 4 * MiB && compressed <= 3 * MiB && unpacked > 0 && (method === 0 || method === 8));
      const header = view(await file.read(anchor, 30));
      check(header.getUint32(0, true) === 0x04034b50 && header.getUint16(8, true) === method && !(header.getUint16(6, true) & 1));
      const start = anchor + 30 + header.getUint16(26, true) + header.getUint16(28, true);
      check(start + packed <= offset && header.getUint16(26, true) === length);
      const raw = await file.read(start, packed);
      const data = method === 8 ? await decompress(raw, true, unpacked) : raw;
      check(data.length === unpacked);
      const xml = utf8.decode(data);
      check(!xml.includes('\u0000') && !xml.includes('<!DOCTYPE'));
      const text = xml.replace(/<[^<>]*>/g, '').replace(/&#(x[\da-f]+|\d+);/gi, (_, code) =>
        String.fromCodePoint(code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code)));
      if (mayContainPrivateData(text)) return privacy();
      if (slides) {
        if (name === 'ppt/presentation.xml') main = /<p:presentation[\s>]/.test(xml) && xml.includes('</p:presentation>');
        if (/^ppt\/slides\/slide\d+\.xml$/.test(name) && /<p:sld[\s>]/.test(xml) && xml.includes('</p:sld>')) hasSlide = true;
      } else if (name === 'word/document.xml') {
        main = /<w:document[\s>]/.test(xml) && xml.includes('<w:body') && xml.includes('</w:document>');
        drawing = /<(?:w:drawing|v:imagedata|a:blip|c:chart)[\s/>]/.test(xml);
      }
    }
    check(main && pos === size && names.has('[Content_Types].xml'));
    if (slides) return hasSlide ? cloud('演示文稿适合结合图文解析') : unknown();
    return drawing && media ? cloud('Word 包含图片或图表，建议图文解析') : local('Word 以文字为主，建议本地提取');
  }

  function binaryPrivate(bytes) {
    if (mayContainPrivateData(utf8.decode(bytes))) return true;
    // 旧版 PPT 字符串与部分 PDF 文本按 UTF-16 存储，可落在奇数或偶数字节。
    return [bytes, bytes.subarray(1)].some(b => mayContainPrivateData(utf16.decode(b)) || mayContainPrivateData(be.decode(b)));
  }

  function legacySlides(data) {
    const hdr = view(data);
    check(hdr.getUint32(0) === 0xd0cf11e0 && hdr.getUint32(4) === 0xa1b11ae1 &&
      hdr.getUint16(28, true) === 0xfffe && [9, 12].includes(hdr.getUint16(30, true)));
    const text = utf16.decode(data);
    check(text.includes('PowerPoint Document\0') && text.includes('Current User\0') &&
      !/EncryptedPackage|EncryptionInfo|EncryptedSummary/.test(text));
    return binaryPrivate(data) ? privacy() : cloud('演示文稿适合结合图文解析');
  }

  async function pdf(bytes) {
    // 仅根据页、位图尺寸和可见文字流判断，不执行 PDF 动作，也不把未知内容当成扫描件。
    const source = binary.decode(bytes);
    check(/^%PDF-[12]\.\d/.test(source) && source.slice(-1024).includes('%%EOF'));
    if (/\/Encrypt\b/.test(source)) return local('文档可能已加密，默认不勾选');
    const streams = /\bstream[ \t]*\r?\n/g;
    let start = 0, count = 0, pages = 0, images = 0, text = false, budget = 4 * MiB;
    while (start < source.length) {
      const m = streams.exec(source);
      const prefix = source.slice(start, m ? m.index : source.length);
      pages += (prefix.match(/\/Type\s*\/Page\b/g) || []).length;
      if (mayContainPrivateData(prefix) || (/[^\x00-\x7f]/.test(prefix) &&
          mayContainPrivateData(utf8.decode(bytes.subarray(start, m?.index))))) return privacy();
      if (!m) break;
      check(++count <= 512);
      const end = source.indexOf('endstream', streams.lastIndex);
      check(end > streams.lastIndex);
      const header = prefix.slice(prefix.lastIndexOf('obj') + 3);
      let data = bytes.subarray(streams.lastIndex, end);
      streams.lastIndex = start = end + 9;
      if (/\/Subtype\s*\/Image\b/.test(header)) {
        const width = Number(header.match(/\/Width\s+(\d+)/)?.[1]);
        const height = Number(header.match(/\/Height\s+(\d+)/)?.[1]);
        if (width >= 320 && height >= 240) images++;
        continue;
      }
      if (/\/(?:Length1|FontFile\d*|Subtype\s*\/(?:OpenType|Type1C|CIDFontType0C))\b/.test(header)) continue;
      if (/\/Filter\b/.test(header)) {
        check(/\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(header));
        // Chrome 拒绝压缩流末尾的额外换行。优先使用直接长度，间接长度只去掉分隔符。
        const len = header.match(/\/Length\s+(\d+)\b(?!\s+\d+\s+R)/);
        if (len) {
          const size = Number(len[1]);
          check(size > 0 && size <= data.length && data.length - size <= 2);
          data = data.subarray(0, size);
        } else if (data[data.length - 1] === 10) data = data.subarray(0, data[data.length - 2] === 13 ? -2 : -1);
        data = await decompress(data, false, budget);
      }
      budget -= data.length;
      check(budget >= 0);
      const raw = binary.decode(data);
      if (binaryPrivate(data)) return privacy();
      if (/\bBT\b/.test(raw) && /\bT[Jj]\b/.test(raw)) text = true;
    }
    if (!pages || !count) return unknown();
    if (images >= Math.max(1, Math.ceil(pages / 3))) {
      return cloud(text ? 'PDF 含较多图文，建议云解析' : '疑似扫描件，建议云解析识别文字');
    }
    return text ? local('PDF 以文字为主，建议本地提取') : unknown();
  }

  async function inspect(file) {
    check(Number.isSafeInteger(file.size) && file.size > 0);
    if (file.size > 100 * MiB) return large();
    if (mayContainPrivateData(file.name)) return privacy();
    if (!/\.(?:pdf|docx?|pptx?|xlsx?)$/i.test(file.name)) return unknown();
    const ext = file.name.split('.').pop().toLowerCase();
    if (['xls', 'xlsx'].includes(ext)) return local('Excel 适合本地计算和筛选');
    if (ext === 'doc') return local('旧版 Word 建议先在本地读取');
    if (ext === 'docx' || ext === 'pptx') return office(file, ext === 'pptx');
    if (ext !== 'pdf' && ext !== 'ppt') return unknown();
    if (file.size > (ext === 'ppt' ? 4 : 12) * MiB) return large();
    const bytes = await file.read(0, file.size);
    return ext === 'pdf' ? pdf(bytes) : legacySlides(bytes);
  }

  function recommendFile(file) {
    return limited(async () => {
      check(file && typeof file.name === 'string' && typeof file.slice === 'function');
      return inspect({ name: file.name, size: file.size, async read(start, length) {
        check(start >= 0 && start + length <= file.size);
        const bytes = new Uint8Array(await file.slice(start, start + length).arrayBuffer());
        check(bytes.length === length);
        return bytes;
      } });
    });
  }

  function recommendDocument(file) {
    return limited(async () => {
      check(fs && typeof file === 'string' && file.length <= 4096 && path.isAbsolute(file));
      check(!/^(?:[\\/]{2})|[\x00-\x1f]/.test(file));
      if (process.platform === 'win32') check(/^[a-z]:[\\/][^:]+$/i.test(file));
      const name = path.basename(file);
      if (!/\.(?:pdf|docx?|pptx?|xlsx?)$/i.test(name)) return unknown();
      if (mayContainPrivateData(name)) return privacy();
      const stat = await fs.lstat(file);
      check(stat.isFile());
      const handle = await fs.open(file, 'r');
      try {
        const same = s => s.isFile() && s.size === stat.size && s.mtimeMs === stat.mtimeMs &&
          s.dev === stat.dev && s.ino === stat.ino;
        check(same(await handle.stat()));
        const result = await inspect({ name, size: stat.size, async read(start, length) {
          check(start >= 0 && start + length <= stat.size);
          const bytes = new Uint8Array(length);
          check((await handle.read(bytes, 0, length, start)).bytesRead === length);
          return bytes;
        } });
        return same(await handle.stat()) ? result : unknown();
      } finally { await handle.close(); }
    });
  }

  return { recommendDocument, recommendFile, mayContainPrivateData };
});
