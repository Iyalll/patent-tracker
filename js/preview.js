// 文件预览：PDF / Word(.docx / .doc) / 压缩包(.zip) / 图片 / 文本。不依赖任何外部库。
//   .docx：浏览器内解压并渲染正文、标题、表格、图片（公式显示为文本）
//   .doc ：解析 Word 97-2003 二进制格式，显示文字内容（表格尽量还原，不含图片与格式）
//   .zip ：列出压缩包内文件，点击即可预览其中的文档（支持 Windows 下 GBK 编码的中文文件名）
// 文件可能来自外部机构，解析前先核对长度、解压时限制总量，畸形文件或压缩炸弹只会提示无法预览，不会卡死页面

const IMG = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'];
const TEXT = ['txt', 'md', 'csv', 'json', 'log', 'xml', 'yaml', 'yml', 'tex', 'py', 'js', 'c', 'cpp', 'h', 'java', 'm', 'ini'];
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', pdf: 'application/pdf' };

const MB = 1024 * 1024;
const MAX_UNZIP = 40 * MB;        // 单个文件解压后的上限
const MAX_UNZIP_TOTAL = 80 * MB;  // 一个 docx 内所有部件解压后的总上限
const MAX_ENTRIES = 300;          // 压缩包列表最多显示多少个文件
const MAX_DEPTH = 3;              // 压缩包套压缩包最多几层
const MAX_BLOCKS = 12000;         // 一篇文档最多渲染多少段 / 行
const MAX_CHARS = 1500000;        // .doc 正文最多取多少字

export const extOf = (name = '') => (/\.([^./\\]+)$/.exec(name)?.[1] || '').toLowerCase();

export function previewKind(name) {
  const e = extOf(name);
  if (IMG.includes(e)) return 'image';
  if (e === 'pdf') return 'pdf';
  if (e === 'docx' || e === 'docm') return 'docx';
  if (e === 'doc' || e === 'wps') return 'doc';
  if (e === 'zip') return 'zip';
  if (TEXT.includes(e)) return 'text';
  return null;
}

// 能不能在新标签页打开：只有 PDF 和位图。SVG 可以带脚本，单独打开时会执行，所以只在页面里当图片显示
export const opensInTab = (name) => ['pdf', 'image'].includes(previewKind(name)) && extOf(name) !== 'svg';
// 类型以扩展名为准，不信任上传时声明的类型（否则可以把网页伪装成图片）
export const safeBlob = (name, blob) => new Blob([blob], { type: MIME[extOf(name)] || 'application/octet-stream' });

// 文件类型标签（文件列表、压缩包列表用）
export function typeLabel(name) {
  const e = extOf(name);
  const k = previewKind(name);
  const cls = { docx: 'ft-word', doc: 'ft-word', pdf: 'ft-pdf', zip: 'ft-zip', image: 'ft-img', text: 'ft-text' }[k]
    || (['xls', 'xlsx', 'csv'].includes(e) ? 'ft-xls' : ['ppt', 'pptx'].includes(e) ? 'ft-ppt' : ['rar', '7z'].includes(e) ? 'ft-zip' : 'ft-other');
  return { text: (e || '文件').slice(0, 4).toUpperCase(), cls };
}

// ---------------- 缓存（LRU 上限，避免长时间浏览内存膨胀） ----------------
const MAX_CACHE = 24;
const cache = new Map(); // key -> { promise, urls: string[] }

function trackUrl(urls, blob) {
  const u = URL.createObjectURL(blob);
  urls.push(u);
  return u;
}

function revokeEntry(entry) {
  if (!entry) return;
  for (const u of entry.urls) {
    try { URL.revokeObjectURL(u); } catch { /* ignore */ }
  }
  entry.urls.length = 0;
}

function load(key, producer) {
  if (cache.has(key)) {
    const existing = cache.get(key);
    cache.delete(key);
    cache.set(key, existing);
    return existing.promise;
  }
  while (cache.size >= MAX_CACHE) {
    const oldestKey = cache.keys().next().value;
    revokeEntry(cache.get(oldestKey));
    cache.delete(oldestKey);
  }
  const urls = [];
  const entry = { urls, promise: null };
  entry.promise = producer((blob) => trackUrl(urls, blob)).catch((e) => {
    revokeEntry(entry);
    if (cache.get(key) === entry) cache.delete(key);
    throw e;
  });
  cache.set(key, entry);
  return entry.promise;
}

export function invalidatePreview(keyPrefix) {
  for (const [k, entry] of [...cache.entries()]) {
    if (k === keyPrefix || k.startsWith(`${keyPrefix}::`)) {
      revokeEntry(entry);
      cache.delete(k);
    }
  }
}

export function clearPreviewCache() {
  for (const entry of cache.values()) revokeEntry(entry);
  cache.clear();
}

// ---------------- 对外入口 ----------------
// getBlob: async () => Blob
export function buildPreview(file, getBlob, opts = {}) {
  return previewOf(file.name, file.id, getBlob, opts);
}

async function previewOf(name, key, getBlob, opts = {}) {
  const kind = previewKind(name);
  opts.onKind?.(kind);
  if (!kind) return msg('该格式暂不支持在线预览，请下载后查看', '支持 PDF、Word（.docx / .doc）、压缩包（.zip）、图片、文本');
  const data = await load(key, async (makeUrl) => prepare(kind, name, await getBlob(), makeUrl));
  return view(data, name, key, opts);
}

async function prepare(kind, name, blob, makeUrl) {
  if (kind === 'image' || kind === 'pdf') return { kind, url: await mediaUrl(name, blob, makeUrl) };
  if (kind === 'text') return { kind, text: decodeText(new Uint8Array(await blob.arrayBuffer())) };
  const buf = await blob.arrayBuffer();
  const head = new Uint8Array(buf, 0, Math.min(8, buf.byteLength));
  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  if (kind === 'zip') return { kind, zip: readZip(buf) };
  if (kind === 'docx' || isZip) return { kind: 'docx', node: await renderDocx(buf, makeUrl) };   // 改了扩展名的 docx 也能看
  return { kind: 'doc', node: renderDoc(buf) };
}

// SVG 用 data: 地址：万一被「在新标签页中打开图片」，也是在隔离环境里，碰不到本站的登录信息
async function mediaUrl(name, blob, makeUrl) {
  if (extOf(name) !== 'svg') return makeUrl(safeBlob(name, blob));
  if (blob.size > 5 * MB) throw new Error('SVG 图片过大，请下载后查看');
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('图片读取失败'));
    fr.readAsDataURL(safeBlob(name, blob));
  });
}

function view(data, name, key, opts = {}) {
  switch (data.kind) {
    case 'image': {
      const img = document.createElement('img');
      img.src = data.url; img.alt = name; img.className = 'pv-img';
      return wrap(img, 'pv-center pv-zoomable');
    }
    case 'pdf': {
      const f = document.createElement('iframe');
      f.src = data.url; f.className = 'pv-frame'; f.title = name;
      return f;
    }
    case 'text': {
      const pre = document.createElement('pre');
      pre.className = 'pv-text pv-zoomable'; pre.textContent = data.text;
      return pre;
    }
    case 'zip': return zipView(data.zip, key, opts);
    default: {
      const cloned = data.node.cloneNode(true);
      wireDocxInteractions(cloned);
      return cloned;
    }
  }
}

function wireDocxInteractions(root) {
  root.querySelectorAll('[data-cm-jump]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = root.querySelector(`[data-cm-card="${btn.dataset.cmJump}"]`);
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      target.classList.remove('flash');
      void target.offsetWidth;
      target.classList.add('flash');
    });
  });
}

function el(tag, cls, text) {
  const d = document.createElement(tag);
  if (cls) d.className = cls;
  if (text != null) d.textContent = text;
  return d;
}
function msg(text, sub) {
  const d = el('div', 'pv-msg', text);
  if (sub) { d.appendChild(document.createElement('br')); d.appendChild(el('span', 'small', sub)); }
  return d;
}
function wrap(node, cls) {
  const d = el('div', cls);
  d.appendChild(node);
  return d;
}
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// 文本：先按 UTF-8 解码，失败再按 GBK（Windows 中文记事本常见）
function decodeText(u8) {
  let t;
  try { t = new TextDecoder('utf-8', { fatal: true }).decode(u8); } catch {
    try { t = new TextDecoder('gbk').decode(u8); } catch { t = new TextDecoder('utf-8').decode(u8); }
  }
  return t.length > 400000 ? t.slice(0, 400000) + '\n\n…（内容过长，仅显示前一部分，完整内容请下载）' : t;
}

// ---------------- zip ----------------
// 边解压边计数，超过上限立即停止（文件头里声明的大小可以造假，不能只看它）
async function inflateRaw(u8, limit) {
  const reader = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > limit) { reader.cancel().catch(() => {}); throw new Error(`解压后超过 ${Math.round(limit / MB)} MB，请下载后查看`); }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let p = 0;
  for (const x of parts) { out.set(x, p); p += x.length; }
  return out;
}

// budget：这个压缩包总共允许解压多少字节
function readZip(buf, budget = Infinity) {
  let left = budget;
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件（rar / 7z 暂不支持）');
  const n = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  if (n === 0xffff || p === 0xffffffff) throw new Error('暂不支持 Zip64 压缩包预览，请下载后查看');
  const utf8 = new TextDecoder('utf-8');
  let gbk;
  try { gbk = new TextDecoder('gbk'); } catch { gbk = utf8; }
  const entries = [];
  for (let k = 0; k < n; k++) {
    if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) break;
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const usize = dv.getUint32(p + 24, true);
    const nl = dv.getUint16(p + 28, true);
    const xl = dv.getUint16(p + 30, true);
    const cl = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    if (p + 46 + nl > u8.length) break;
    const raw = u8.subarray(p + 46, p + 46 + nl);
    // bit 11 = UTF-8 文件名；否则 Windows 压缩软件一般是 GBK
    const name = ((flags & 0x800) ? utf8 : gbk).decode(raw).replace(/\\/g, '/');
    entries.push({ name, flags, method, csize, usize, off, dir: name.endsWith('/') });
    p += 46 + nl + xl + cl;
  }
  return {
    entries,
    async get(name) {
      const clean = name.replace(/^\//, '');
      const e = entries.find((x) => x.name === clean) || entries.find((x) => x.name.toLowerCase() === clean.toLowerCase());
      if (!e) return null;
      if (e.flags & 1) throw new Error('压缩包已加密，无法预览');
      if (e.csize === 0xffffffff || e.off === 0xffffffff) throw new Error('文件过大（zip64），请下载后查看');
      if (e.off + 30 > u8.length || dv.getUint32(e.off, true) !== 0x04034b50) throw new Error('压缩包文件头损坏，请下载后查看');
      const start = e.off + 30 + dv.getUint16(e.off + 26, true) + dv.getUint16(e.off + 28, true);
      if (start + e.csize > u8.length) throw new Error('压缩包数据不完整，请下载后查看');
      const data = u8.subarray(start, start + e.csize);
      const limit = Math.min(MAX_UNZIP, left);
      if (e.usize > limit || (e.method === 0 && e.csize > limit)) throw new Error(`解压后超过 ${Math.round(limit / MB)} MB，请下载后查看`);
      if (e.method !== 0 && e.method !== 8) throw new Error('不支持的压缩方式，请下载后查看');
      const out = e.method === 0 ? data : await inflateRaw(data, limit);
      left -= out.length;
      return out;
    },
  };
}

function zipView(zip, key, opts = {}) {
  const depth = (opts.depth || 0) + 1;
  if (depth > MAX_DEPTH) return msg('压缩包嵌套层数太多，请下载后查看');
  const all = zip.entries.filter((e) => !e.dir && !/(^|\/)(__MACOSX\/|\.|~\$)/.test(e.name));
  if (!all.length) return msg('压缩包是空的');
  const files = all.slice(0, MAX_ENTRIES);
  const inner = { ...opts, depth };
  const box = el('div', 'pv-zip');
  const list = el('div', 'pv-zip-list');
  const pane = el('div', 'pv-zip-pane');
  list.appendChild(el('div', 'pv-zip-head', `压缩包内 ${all.length} 个文件${all.length > files.length ? `，仅列出前 ${files.length} 个` : ''}`));
  const rows = [];
  const pick = async (e, row) => {
    rows.forEach((r) => r.classList.toggle('on', r === row));
    const subKind = previewKind(e.name);
    opts.onKind?.(subKind);
    if (!subKind) { pane.replaceChildren(msg('该格式暂不支持在线预览', e.name)); return; }
    pane.replaceChildren(msg('加载预览…'));
    try {
      const node = await previewOf(e.name, `${key}::${e.name}`, async () => new Blob([await zip.get(e.name)]), inner);
      if (row.classList.contains('on')) pane.replaceChildren(node);
    } catch (err) {
      if (row.classList.contains('on')) pane.replaceChildren(msg('无法预览：' + (err.message || err)));
    }
  };
  const downloadEntry = async (e, dlBtn) => {
    dlBtn.disabled = true;
    try {
      const bytes = await zip.get(e.name);
      const u = URL.createObjectURL(safeBlob(e.name, bytes));
      const a = document.createElement('a');
      a.href = u;
      a.download = e.name.split('/').pop() || 'file';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 2000);
    } catch (err) {
      pane.replaceChildren(msg('提取失败：' + (err.message || err)));
    } finally {
      dlBtn.disabled = false;
    }
  };
  for (const e of files) {
    const row = el('div', 'pv-zip-row' + (previewKind(e.name) ? '' : ' dim'));
    const btn = el('button', 'pv-zip-item');
    btn.type = 'button';
    const t = typeLabel(e.name);
    btn.appendChild(el('span', 'ftype ' + t.cls, t.text));
    const parts = e.name.split('/');
    const main = el('span', 'pv-zip-name');
    main.appendChild(el('span', '', parts.pop()));
    if (parts.length) main.appendChild(el('em', '', parts.join(' / ')));
    btn.appendChild(main);
    btn.appendChild(el('span', 'pv-zip-size', fmtSize(e.usize)));
    btn.title = e.name;
    btn.addEventListener('click', () => pick(e, row));

    const dl = el('button', 'icon-btn pv-zip-dl', '↓');
    dl.type = 'button';
    dl.title = '提取并下载此文件';
    dl.setAttribute('aria-label', '下载 ' + e.name);
    dl.addEventListener('click', (ev) => { ev.stopPropagation(); downloadEntry(e, dl); });

    row.append(btn, dl);
    rows.push(row);
    list.appendChild(row);
  }
  box.append(list, pane);
  // 默认打开第一份文档（优先 Word / PDF）
  // 里层的压缩包不自动展开，免得一层套一层停不下来
  const order = ['docx', 'doc', 'pdf', 'image', 'text'];
  let first = -1;
  for (const k of order) { first = files.findIndex((e) => previewKind(e.name) === k); if (first >= 0) break; }
  if (first >= 0) pick(files[first], rows[first]);
  else pane.replaceChildren(msg(files.some((e) => previewKind(e.name) === 'zip') ? '点击上面的压缩包继续查看' : '压缩包里没有可预览的文件', '可点击右侧 ↓ 单独提取下载'));
  return box;
}

// ---------------- docx ----------------
const kids = (n) => Array.from(n?.childNodes || []).filter((c) => c.nodeType === 1);
const ln = (n) => n.localName;
const attr = (n, name) => {
  if (!n) return null;
  for (const a of n.attributes) if (a.localName === name) return a.value;
  return null;
};
const child = (n, name) => kids(n).find((c) => ln(c) === name);
const find = (n, name) => {
  const out = [];
  const walk = (x) => { for (const c of kids(x)) { if (ln(c) === name) out.push(c); walk(c); } };
  walk(n);
  return out;
};

function resolveZipPath(baseDir, target) {
  if (target.startsWith('/')) return target.slice(1);
  const stack = baseDir ? baseDir.split('/').filter(Boolean) : [];
  for (const seg of target.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') stack.pop();
    else stack.push(seg);
  }
  return stack.join('/');
}

async function renderDocx(buf, makeUrl) {
  const zip = readZip(buf, MAX_UNZIP_TOTAL);
  const docXml = await zip.get('word/document.xml');
  if (!docXml) throw new Error('文件里没有正文（word/document.xml）');
  const parse = (bytes) => {
    const xml = new TextDecoder().decode(bytes);
    if (/<!(DOCTYPE|ENTITY)/i.test(xml)) throw new Error('文档结构异常，请下载后查看');   // 正常的 Word 文件不会有，用来防实体膨胀
    return new DOMParser().parseFromString(xml, 'application/xml');
  };
  const doc = parse(docXml);

  const rels = {};
  const relXml = await zip.get('word/_rels/document.xml.rels');
  if (relXml) for (const r of find(parse(relXml), 'Relationship')) rels[r.getAttribute('Id')] = r.getAttribute('Target');

  // 解析 Word 批注（word/comments.xml）
  const commentsMap = new Map();
  const cmXml = await zip.get('word/comments.xml');
  if (cmXml) {
    for (const cm of find(parse(cmXml), 'comment')) {
      const id = attr(cm, 'id');
      if (id == null) continue;
      const author = attr(cm, 'author') || '批注';
      const date = (attr(cm, 'date') || '').slice(0, 10);
      const text = find(cm, 'p').map((p) => find(p, 't').map((t) => t.textContent).join('')).join('\n').trim();
      if (text) commentsMap.set(id, { id, author, date, text, num: 0 });
    }
  }
  const usedComments = [];
  let hasRevisions = false;
  const activeCommentIds = new Set();

  const imgCache = {};
  async function image(rid) {
    const target = rels[rid];
    if (!target || /^https?:\/\//i.test(target)) return null;
    if (imgCache[target] !== undefined) return imgCache[target];
    const path = resolveZipPath('word', target);
    const ext = extOf(path);
    let url = null;
    if (MIME[ext] && ext !== 'pdf') {
      const bytes = await zip.get(path);
      if (bytes) url = await mediaUrl(path, new Blob([bytes]), makeUrl);
    }
    imgCache[target] = url;
    return url;
  }

  const root = el('div', 'pv-docx pv-zoomable');
  const body = find(doc, 'body')[0];

  async function runs(container, parent) {
    for (const c of kids(parent)) {
      const n = ln(c);
      if (n === 'commentRangeStart') {
        const cid = attr(c, 'id');
        if (cid && commentsMap.has(cid)) activeCommentIds.add(cid);
      } else if (n === 'commentRangeEnd') {
        const cid = attr(c, 'id');
        if (cid) activeCommentIds.delete(cid);
      } else if (n === 'r') {
        const rPr = child(c, 'rPr');
        const bold = rPr && child(rPr, 'b') && attr(child(rPr, 'b'), 'val') !== '0';
        const ital = rPr && child(rPr, 'i') && attr(child(rPr, 'i'), 'val') !== '0';
        const va = rPr && attr(child(rPr, 'vertAlign'), 'val');
        const inComment = activeCommentIds.size > 0;
        for (const x of kids(c)) {
          const xn = ln(x);
          if (xn === 't' || xn === 'delText') {
            let node = document.createTextNode(x.textContent);
            if (bold || ital || va === 'superscript' || va === 'subscript' || inComment) {
              const tag = va === 'superscript' ? 'sup' : va === 'subscript' ? 'sub' : bold ? 'b' : ital ? 'i' : 'mark';
              const s = document.createElement(tag);
              if (bold && tag !== 'b') s.style.fontWeight = '600';
              if (ital) s.style.fontStyle = 'italic';
              if (inComment) s.classList.add('pv-cm-mark');
              s.appendChild(node); node = s;
            }
            container.appendChild(node);
          } else if (xn === 'tab') container.appendChild(document.createTextNode(' '));
          else if (xn === 'br' || xn === 'cr') container.appendChild(document.createElement('br'));
          else if (xn === 'commentReference') {
            const cid = attr(x, 'id');
            const cm = cid ? commentsMap.get(cid) : null;
            if (cm) {
              if (!cm.num) { cm.num = usedComments.length + 1; usedComments.push(cm); }
              const ref = el('button', 'pv-cm-ref', `[批注${cm.num}]`);
              ref.type = 'button';
              ref.dataset.cmJump = cm.id;
              ref.title = `${cm.author}${cm.date ? ' ' + cm.date : ''}：${cm.text}`;
              container.appendChild(ref);
            }
          } else if (xn === 'drawing' || xn === 'pict' || xn === 'object') {
            const blip = find(x, 'blip')[0] || find(x, 'imagedata')[0];
            const rid = blip && (attr(blip, 'embed') || attr(blip, 'id'));
            const url = rid ? await image(rid) : null;
            if (url) {
              const img = document.createElement('img');
              img.src = url; img.className = 'pv-docx-img';
              container.appendChild(img);
            } else container.appendChild(el('span', 'pv-ph', xn === 'object' ? '[对象/公式]' : '[图片]'));
          }
        }
      } else if (n === 'ins') {
        hasRevisions = true;
        const ins = el('ins', 'pv-ins');
        const au = attr(c, 'author'); const dt = (attr(c, 'date') || '').slice(0, 10);
        if (au || dt) ins.title = `修订新增${au ? ' · ' + au : ''}${dt ? ' · ' + dt : ''}`;
        await runs(ins, c);
        if (ins.childNodes.length) container.appendChild(ins);
      } else if (n === 'del') {
        hasRevisions = true;
        const del = el('del', 'pv-del');
        const au = attr(c, 'author'); const dt = (attr(c, 'date') || '').slice(0, 10);
        if (au || dt) del.title = `修订删除${au ? ' · ' + au : ''}${dt ? ' · ' + dt : ''}`;
        await runs(del, c);
        if (del.childNodes.length) container.appendChild(del);
      } else if (['hyperlink', 'smartTag', 'sdtContent', 'fldSimple'].includes(n)) {
        await runs(container, c);
      } else if (n === 'sdt') {
        const sc = child(c, 'sdtContent');
        if (sc) await runs(container, sc);
      } else if (n === 'oMath' || n === 'oMathPara') {
        container.appendChild(el('span', 'pv-math', find(c, 't').map((t) => t.textContent).join('')));
      }
    }
  }

  async function para(p) {
    const pPr = child(p, 'pPr');
    const style = (pPr && attr(child(pPr, 'pStyle'), 'val')) || '';
    const m = /^(?:heading|标题)\s*(\d)$/i.exec(style) || /^(\d)$/.exec(style);
    let node;
    if (/^title$/i.test(style)) node = document.createElement('h1');
    else if (m) node = document.createElement('h' + Math.min(4, Math.max(1, +m[1] + 1)));
    else node = document.createElement('p');
    const jc = pPr && attr(child(pPr, 'jc'), 'val');
    if (jc === 'center') node.style.textAlign = 'center';
    else if (jc === 'right' || jc === 'end') node.style.textAlign = 'right';
    if (pPr && child(pPr, 'numPr')) node.classList.add('pv-li');
    await runs(node, p);
    if (!node.textContent.trim() && !node.querySelector('img')) node.innerHTML = '&nbsp;';
    return node;
  }

  let blocks = 0;
  async function block(parent, target) {
    for (const c of kids(parent)) {
      if (blocks >= MAX_BLOCKS) return;
      const n = ln(c);
      if (n === 'p' || n === 'tbl') blocks++;
      if (n === 'p') target.appendChild(await para(c));
      else if (n === 'tbl') {
        const t = document.createElement('table');
        for (const tr of kids(c).filter((x) => ln(x) === 'tr')) {
          const row = document.createElement('tr');
          for (const tc of kids(tr).filter((x) => ln(x) === 'tc')) {
            const td = document.createElement('td');
            const span = attr(find(tc, 'gridSpan')[0], 'val');
            if (+span > 0) td.colSpan = Math.min(100, +span);
            await block(tc, td);
            row.appendChild(td);
          }
          t.appendChild(row);
        }
        target.appendChild(t);
      } else if (n === 'sdt') {
        const sc = child(c, 'sdtContent');
        if (sc) await block(sc, target);
      }
    }
  }

  if (!body) throw new Error('文件里没有正文');
  await block(body, root);
  if (blocks >= MAX_BLOCKS) root.appendChild(el('div', 'pv-note', '文档过长，仅显示前一部分，完整内容请下载'));
  // 补上未被正文引用的孤立批注
  for (const cm of commentsMap.values()) {
    if (!cm.num) { cm.num = usedComments.length + 1; usedComments.push(cm); }
  }
  if (usedComments.length || hasRevisions) {
    const bits = [];
    if (usedComments.length) bits.push(`${usedComments.length} 条 Word 批注（点击行内 [批注] 可定位，文末汇总）`);
    if (hasRevisions) bits.push('包含修订痕迹（绿底为新增，红线为删除）');
    root.insertBefore(el('div', 'pv-note pv-rev-banner', bits.join(' · ')), root.firstChild);
  }
  if (usedComments.length) {
    const sec = el('div', 'pv-comments');
    sec.appendChild(el('div', 'pv-cm-title', `Word 文档批注（${usedComments.length}）`));
    for (const cm of usedComments) {
      const card = el('div', 'pv-cm-card');
      card.dataset.cmCard = cm.id;
      const head = el('div', 'pv-cm-head');
      head.appendChild(el('span', 'pv-cm-num', `批注 ${cm.num}`));
      head.appendChild(el('b', '', cm.author));
      if (cm.date) head.appendChild(el('span', 'pv-cm-date', cm.date));
      card.append(head, el('div', 'pv-cm-body', cm.text));
      sec.appendChild(card);
    }
    root.appendChild(sec);
  }
  if (!root.textContent.trim() && !root.querySelector('img')) root.appendChild(msg('文档没有可显示的文字内容'));
  return root;
}

// ---------------- doc（Word 97-2003 二进制）----------------
// 复合文档（CFB / OLE2）读取
function readCFB(buf) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  if (u8.length < 512 || dv.getUint32(0, true) !== 0xe011cfd0 || dv.getUint32(4, true) !== 0xe11ab1a1) {
    const head = new TextDecoder().decode(u8.subarray(0, 6));
    if (head.startsWith('{\\rtf')) throw new Error('这个 .doc 实际是 RTF 格式，暂不支持预览，请下载后查看');
    throw new Error('不是有效的 Word 97-2003 文档');
  }
  const broken = () => new Error('文件结构损坏，请下载后用 Word 打开');
  const shift = dv.getUint16(0x1e, true);
  if ((shift !== 9 && shift !== 12) || dv.getUint16(0x20, true) !== 6) throw broken();   // 规范只允许这两种扇区大小
  const ss = 1 << shift;
  const mss = 64;
  const maxSecs = Math.ceil(u8.length / ss);
  const nFat = Math.min(dv.getUint32(0x2c, true), maxSecs);
  const dirStart = dv.getInt32(0x30, true);
  const cutoff = dv.getUint32(0x38, true);
  const miniFatStart = dv.getInt32(0x3c, true);
  const difStart = dv.getInt32(0x44, true);
  const nDif = Math.min(dv.getUint32(0x48, true), maxSecs);
  const secOff = (sid) => (sid + 1) * ss;
  const per = ss / 4;

  const fatSecs = [];
  for (let i = 0; i < 109 && fatSecs.length < nFat; i++) fatSecs.push(dv.getInt32(0x4c + i * 4, true));
  for (let d = difStart, k = 0; k < nDif && d >= 0 && fatSecs.length < nFat; k++) {
    const o = secOff(d);
    for (let i = 0; i < per - 1 && fatSecs.length < nFat; i++) fatSecs.push(dv.getInt32(o + i * 4, true));
    d = dv.getInt32(o + ss - 4, true);
  }
  const fat = new Int32Array(fatSecs.length * per);
  fatSecs.forEach((s, i) => {
    const o = secOff(s);
    if (o + ss > u8.length) return;
    for (let j = 0; j < per; j++) fat[i * per + j] = dv.getInt32(o + j * 4, true);
  });
  const chain = (start, table) => {
    const out = [];
    const seen = new Set();
    for (let s = start; s >= 0 && s < table.length && !seen.has(s); s = table[s]) { seen.add(s); out.push(s); }
    return out;
  };
  const readBig = (start, size) => {
    const secs = chain(start, fat);
    // 声明的长度不能超过实际扇区总量，否则几个字节就能让页面申请几 GB 内存
    const out = new Uint8Array(Math.min(size ?? Infinity, secs.length * ss));
    let p = 0;
    for (const s of secs) {
      const n = Math.min(ss, out.length - p);
      if (n <= 0) break;
      const o = secOff(s);
      out.set(u8.subarray(o, o + n), p);
      p += n;
    }
    return out;
  };

  const dir = readBig(dirStart);
  const ddv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
  const entries = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const type = dir[o + 0x42];
    if (!type) continue;
    const nl = Math.min(64, ddv.getUint16(o + 0x40, true));
    let name = '';
    for (let i = 0; i < Math.max(0, nl / 2 - 1); i++) name += String.fromCharCode(ddv.getUint16(o + i * 2, true));
    entries.push({ name, type, start: ddv.getInt32(o + 0x74, true), size: ddv.getUint32(o + 0x78, true) });
  }
  const root = entries.find((e) => e.type === 5);
  const miniStream = root && root.start >= 0 ? readBig(root.start, root.size) : new Uint8Array(0);
  let miniFat = new Int32Array(0);
  if (miniFatStart >= 0) {
    const b = readBig(miniFatStart);
    miniFat = new Int32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  }
  return {
    get(name) {
      const e = entries.find((x) => x.type === 2 && x.name === name);
      if (!e) return null;
      if (e.size >= cutoff) return readBig(e.start, e.size);
      const out = new Uint8Array(Math.min(e.size, miniStream.length));
      let p = 0;
      for (const s of chain(e.start, miniFat)) {
        const n = Math.min(mss, out.length - p);
        if (n <= 0) break;
        out.set(miniStream.subarray(s * mss, s * mss + n), p);
        p += n;
      }
      return out;
    },
  };
}

// 按 piece table 取出正文文字
function docText(cfb) {
  const wd = cfb.get('WordDocument');
  if (!wd) throw new Error('不是 Word 文档（缺少 WordDocument）');
  const dv = new DataView(wd.buffer, wd.byteOffset, wd.byteLength);
  if (dv.getUint16(0, true) !== 0xa5ec) throw new Error('不是 Word 97-2003 文档（可能是更早的 Word 6/95 格式）');
  if (wd.length < 512) throw new Error('文件结构损坏，请下载后用 Word 打开');
  const flags = dv.getUint16(0x0a, true);
  if (flags & 0x0100) throw new Error('文档已加密，无法预览');
  const table = cfb.get(flags & 0x0200 ? '1Table' : '0Table');
  if (!table) throw new Error('文档结构不完整');
  const csw = dv.getUint16(32, true);
  const lwPos = 34 + csw * 2 + 2;
  const cslw = dv.getUint16(34 + csw * 2, true);
  const ccpText = dv.getInt32(lwPos + 12, true);
  const blob = lwPos + cslw * 4 + 2;
  const fcClx = dv.getUint32(blob + 33 * 8, true);
  const lcbClx = dv.getUint32(blob + 33 * 8 + 4, true);
  const tv = new DataView(table.buffer, table.byteOffset, table.byteLength);
  let q = fcClx;
  const end = fcClx + lcbClx;
  while (q < end && table[q] === 0x01) q += 3 + Math.max(0, tv.getInt16(q + 1, true));   // 跳过 Prc；长度为负时会原地打转
  if (table[q] !== 0x02) throw new Error('无法解析文档结构');
  const lcb = tv.getUint32(q + 1, true);
  const plc = q + 5;
  const n = Math.min(Math.floor((lcb - 4) / 12), Math.floor((table.length - plc) / 12));
  const utf16 = new TextDecoder('utf-16le');
  let cp1252;
  try { cp1252 = new TextDecoder('windows-1252'); } catch { cp1252 = new TextDecoder('latin1'); }
  let text = '';
  for (let i = 0; i < n && text.length < MAX_CHARS; i++) {
    const cpS = tv.getUint32(plc + i * 4, true);
    if (cpS >= ccpText) break;
    const cpE = Math.min(tv.getUint32(plc + (i + 1) * 4, true), ccpText);
    const len = cpE - cpS;
    if (len <= 0) continue;
    let fc = tv.getUint32(plc + (n + 1) * 4 + i * 8 + 2, true);
    if (fc & 0x40000000) {
      fc = (fc & 0x3fffffff) >>> 1;
      text += cp1252.decode(wd.subarray(fc, fc + len));
    } else {
      text += utf16.decode(wd.subarray(fc, fc + len * 2));
    }
  }
  return text.slice(0, MAX_CHARS);
}

function renderDoc(buf) {
  let text;
  try { text = docText(readCFB(buf)); } catch (e) {
    if (e instanceof RangeError) throw new Error('文件结构损坏，请下载后用 Word 打开');   // 读到了文件外面
    throw e;
  }
  const root = el('div', 'pv-docx pv-doc-plain pv-zoomable');
  root.appendChild(el('div', 'pv-note', '旧版 .doc 文件仅预览文字内容（不含图片、公式和排版），完整效果请下载后用 Word 打开'));
  let cur = '';
  let table = null;
  let row = null;
  let lastCell = false;
  let rows = 0;      // 已生成的段落 / 表格行数
  const fields = []; // 域：0x13 开始，0x14 分隔（之后是显示结果），0x15 结束
  const flushPara = () => {
    rows++;
    table = null;
    const p = el('p');
    if (cur.trim()) p.textContent = cur; else p.innerHTML = '&nbsp;';
    root.appendChild(p);
    cur = '';
  };
  const pushCell = () => {
    if (!table) { table = el('table'); root.appendChild(table); }
    if (!row) { row = el('tr'); table.appendChild(row); rows++; }
    row.appendChild(el('td', '', cur.trim()));
    cur = '';
  };
  for (const ch of text) {
    if (rows > MAX_BLOCKS) { cur += '\n……（文档过长，仅显示前一部分，完整内容请下载）'; break; }
    const c = ch.charCodeAt(0);
    if (c === 0x13) { fields.push('code'); continue; }
    if (c === 0x14) { if (fields.length) fields[fields.length - 1] = 'result'; continue; }
    if (c === 0x15) { fields.pop(); continue; }
    if (fields.includes('code')) continue;
    if (c === 0x07) {                       // 单元格结束；紧跟着的第二个 = 行结束
      if (lastCell && !cur) { row = null; lastCell = false; continue; }
      pushCell(); lastCell = true; continue;
    }
    lastCell = false;
    if (c === 0x0d) { if (row) cur += '\n'; else flushPara(); continue; }
    if (c === 0x0b) { cur += '\n'; continue; }
    if (c === 0x0c) { if (!row) flushPara(); continue; }
    if (c === 0x01) { cur += '[图片]'; continue; }
    if (c === 0x08) { cur += '[图形]'; continue; }
    if (c === 0x1e) { cur += '-'; continue; }
    if (c === 0x09) { cur += '\t'; continue; }
    if (c < 0x20) continue;
    cur += ch;
  }
  if (cur.trim()) flushPara();
  // 去掉开头和结尾的连续空段
  while (root.children.length > 1 && root.lastChild.tagName === 'P' && !root.lastChild.textContent.trim()) root.lastChild.remove();
  if (!root.textContent.replace(root.firstChild.textContent, '').trim()) root.appendChild(msg('文档没有可显示的文字内容'));
  return root;
}
