// 通用小工具：转义、格式化、图标、提示、弹窗

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const fmtDate = (d) => (d ? String(d).slice(0, 10) : '—');
export const fmtShort = (d) => (d ? String(d).slice(5, 10) : '—');
export const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function relTime(ts) {
  if (!ts) return '';
  const s = (Date.now() - new Date(ts).getTime()) / 1000;
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function fmtSize(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

const PALETTE = ['#3d6b5c', '#5b6b9a', '#9a6b4d', '#7a5c8f', '#4d7f94', '#8f5c66', '#6b7a3d', '#94704d'];
export function avatarColor(id = '') {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
const initials = (name = '?') => {
  if (!/[\u4e00-\u9fa5]/.test(name)) return name.slice(0, 1).toUpperCase();
  const suf = /(老师|教授|博士|同学|主任|（.*?）|\(.*?\))$/;
  const core = name.replace(suf, '').replace(suf, '') || name;
  if (core === name) return name.slice(-2);          // 普通姓名：取后两个字
  return core.length <= 2 ? core : core.slice(0, 1);  // 「陈老师」→ 陈，「欧阳老师」→ 欧阳
};
export const avatar = (p, size = '') =>
  `<span class="avatar ${size}" style="--c:${avatarColor(p?.id)}">${esc(initials(p?.name))}</span>`;

const svg = (d, extra = '') =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;
export const icon = {
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'),
  clip: svg('<path d="m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7"/>'),
  upload: svg('<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>'),
  download: svg('<path d="M12 4v12M7 11l5 5 5-5"/><path d="M4 20h16"/>'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>'),
  chevron: svg('<path d="m9 6 6 6-6 6"/>'),
  down: svg('<path d="m6 9 6 6 6-6"/>'),
  back: svg('<path d="m15 6-6 6 6 6"/>'),
  send: svg('<path d="M4 12h14M13 6l6 6-6 6"/>'),
  search: svg('<circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/>'),
  x: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  check: svg('<path d="m5 12.5 4.5 4.5L19 7"/>'),
  bell: svg('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10.3 20a2 2 0 0 0 3.4 0"/>'),
  expand: svg('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
  refresh: svg('<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>'),
  external: svg('<path d="M14 5h5v5"/><path d="M10 14 19 5"/><path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4"/>'),
  export: svg('<path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 19h16"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  wide: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>'),
};

// ---------- toast ----------
let toastBox;
// action = { label, run, onClose }：带按钮的提示不会自动消失，点按钮执行，点 × 关掉
export function toast(msg, type = 'info', action = null) {
  if (!toastBox) {
    toastBox = document.createElement('div');
    toastBox.className = 'toasts';
    document.body.appendChild(toastBox);
  }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  toastBox.appendChild(el);
  if (action) {
    el.classList.add('sticky');
    el.setAttribute('role', 'status');
    el.insertAdjacentHTML('beforeend', `<button class="toast-btn" type="button">${esc(action.label)}</button><button class="toast-x" type="button" title="先不处理" aria-label="关闭">×</button>`);
    el.querySelector('.toast-btn').onclick = action.run;
    el.querySelector('.toast-x').onclick = () => { el.remove(); action.onClose?.(); };
    return el;
  }
  setTimeout(() => el.classList.add('out'), type === 'error' ? 4200 : 2400);
  setTimeout(() => el.remove(), type === 'error' ? 4600 : 2800);
  return el;
}

// ---------- modal ----------
let modalCount = 0;
export function openModal({ title, body, wide = false, cls = '', onMount, onClose }) {
  const prevFocus = document.activeElement;
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `
    <div class="modal ${wide ? 'wide' : ''} ${cls}" role="dialog" aria-modal="true">
      <div class="modal-head"><h3>${esc(title)}</h3><button class="icon-btn" data-close aria-label="关闭">${icon.x}</button></div>
      <div class="modal-body">${body}</div>
    </div>`;
  document.body.appendChild(ov);
  modalCount++;
  document.body.classList.add('modal-open');
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    ov.remove();
    document.removeEventListener('keydown', onKey);
    modalCount = Math.max(0, modalCount - 1);
    if (!modalCount) document.body.classList.remove('modal-open');
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      try { prevFocus.focus(); } catch { /* ignore */ }
    }
    onClose?.();
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
  ov.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
  const first = ov.querySelector('input,textarea,select');
  if (first) setTimeout(() => { if (!ov.contains(document.activeElement)) first.focus(); }, 30);   // 已经在填别的格子就不抢光标
  onMount?.(ov.querySelector('.modal'), close);
  return { el: ov, close };
}

export function confirmDialog(message, okText = '确定删除') {
  return new Promise((resolve) => {
    let ok = false;
    openModal({
      title: '请确认',
      body: `<p class="confirm-text">${esc(message)}</p>
        <div class="modal-actions"><button class="btn ghost" data-close>取消</button><button class="btn danger" data-ok>${esc(okText)}</button></div>`,
      onMount(m, close) {
        m.querySelector('[data-ok]').addEventListener('click', () => { ok = true; close(); });
      },
      onClose: () => resolve(ok),
    });
  });
}

export function busy(btn, on, text) {
  if (!btn) return;
  if (on) { btn.dataset.text = btn.innerHTML; btn.disabled = true; if (text) btn.textContent = text; }
  else { btn.disabled = false; if (btn.dataset.text) btn.innerHTML = btn.dataset.text; }
}
