// 引用后面的 ?v= 是版本号：改过 js / css / config 后，把全站的版本号统一加一。
// 浏览器据此不会混用新旧文件；已经打开的旧页面也据此提示刷新（见 checkVersion）
import { api } from './api.js?v=8';
import { createLogic } from './logic.js?v=8';
import {
  esc, fmtDate, fmtShort, today, relTime, fmtSize, avatar, avatarColor, icon,
  toast, openModal, confirmDialog, busy,
} from './ui.js?v=8';
import { buildPreview, previewKind, opensInTab, safeBlob, typeLabel, invalidatePreview, clearPreviewCache } from './preview.js?v=8';
import { mountNetCanvases } from './bg-net.js?v=8';

const cfg = window.APP_CONFIG;
// 阶段的含义看 flag（见 config.js），名称随便改都不影响提醒、统计和筛选。
// 旧版 config.js 没有 flag 时，按默认名称补上
const FLAG_BY_NAME = {
  导师审核: 'mentor', 交专利中心审核: 'agency', 返回修改: 'revise', 已提交受理: 'filed', 实质审查: 'filed', 'OA 答辩': 'oa', '已授权/登记': 'done',
};
const STAGES = cfg.STAGES.map((s) => ({ ...s, flag: s.flag || (s.done ? 'done' : FLAG_BY_NAME[s.name] || '') }));
const flagOfStage = (name) => STAGES.find((s) => s.name === name)?.flag || '';
const flagOf = (p) => flagOfStage(p.stage);
const stageByFlag = (flag) => (flag && STAGES.find((s) => s.flag === flag)?.name) || '';
const SUBMITTED_FLAGS = ['agency', 'revise', 'filed', 'oa', 'done'];
const KINDS = cfg.KINDS;

const EVENT_KINDS = {
  submit:   { label: '提交专利中心',   verb: '提交了专利中心',     cls: 'ev-submit',   flag: 'agency' },
  feedback: { label: '专利中心意见',   verb: '提出了专利中心意见', cls: 'ev-feedback', flag: 'revise' },
  advisor:  { label: '老师批注',       verb: '进行了批注',         cls: 'ev-advisor',  flag: '' },
  revise:   { label: '修改 / 新版本',  verb: '上传了新版本',       cls: 'ev-revise',   flag: '' },
  note:     { label: '备注',           verb: '添加了备注',         cls: 'ev-note',     flag: '' },
};
const SYSTEM_KINDS = {   // 由系统自动记录，不能手工添加
  stage:  { label: '阶段变更', verb: '更新了阶段', cls: 'ev-system', flag: '' },
  assign: { label: '分配变更', verb: '调整了分配', cls: 'ev-system', flag: '' },
};
const kindInfo = (k) => EVENT_KINDS[k] || SYSTEM_KINDS[k] || EVENT_KINDS.note;
const PERMS = [
  ['can_own', '可撰写', '新建 / 修改 / 删除自己名下的条目，上报进度、上传文件'],
  ['can_comment', '可审核', '对看得到的条目提出意见、批注、备注，上传批注文件；不能改别人的条目'],
  ['can_edit_all', '可修改所有', '修改、删除所有人的条目，删除任何人的记录和文件，管理回收站'],
  ['can_manage', '可管理', '管理账号（直接建号、重置密码、停用）、人员名单、合作机构、角色和设置'],
];
const PREVIEW_AUTO_MB = 8;
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const lsNum = (k, d, min, max) => {
  const v = parseFloat(localStorage.getItem(k));
  return Number.isFinite(v) ? clamp(v, min, max) : d;
};

const S = {
  me: null, who: null, roles: [], profiles: [], agencies: [], topics: [], topicMembers: [], requests: [], signups: [], roster: [], settings: [],
  patents: [], trash: [], events: [], files: [], marks: [], loaded: false,
};
const IDX = {
  roles: new Map(), profiles: new Map(), agencies: new Map(), topics: new Map(), topicMembers: new Map(), leads: new Map(), patents: new Map(), patentsByTopic: new Map(),
  eventsByPatent: new Map(), filesByPatent: new Map(), patentsByOwner: new Map(), marks: new Map(),
};
const savedHomeView = () => (localStorage.getItem('pt_home_view') === 'member' ? 'member' : 'topic');
const UI = {
  expanded: new Set(), moreComments: false, cmPendingOnly: false, homeTab: null, wsTab: null,
  preview: {}, pvForce: new Set(), loginTab: 'login', loginMsg: '', regInfo: null, booted: false,
  homeView: savedHomeView(),
  reply: {}, stagesSynced: '', sysSeen: new Set(),
  zoom: lsNum('pt_pv_zoom', 1, 0.5, 2),
  pvHeight: lsNum('pt_pv_height', 560, 260, 900),
  widePv: localStorage.getItem('pt_pv_wide') === '1',
  lastLoadAt: 0,
};
const root = document.getElementById('app');
document.title = cfg.APP_NAME;
mountNetCanvases(document);

// ======================= 数据索引与权限 =======================
function group(list, key) {
  const m = new Map();
  for (const x of list) { if (!m.has(x[key])) m.set(x[key], []); m.get(x[key]).push(x); }
  return m;
}
function rebuildIndex() {
  IDX.roles = new Map(S.roles.map((r) => [r.key, r]));
  IDX.profiles = new Map(S.profiles.map((p) => [p.id, p]));
  IDX.agencies = new Map(S.agencies.map((a) => [a.id, a]));
  IDX.patents = new Map(S.patents.map((p) => [p.id, p]));
  IDX.topics = new Map(S.topics.map((x) => [x.id, x]));
  IDX.topicMembers = new Map([...group(S.topicMembers || [], 'topic_id')].map(([k, l]) => [k, new Set(l.map((m) => m.user_id))]));
  IDX.leads = new Map([...group((S.topicMembers || []).filter((m) => m.is_lead), 'topic_id')].map(([k, l]) => [k, new Set(l.map((m) => m.user_id))]));
  IDX.patentsByOwner = group(S.patents, 'owner_id');
  IDX.patentsByTopic = new Map([[NO_TOPIC, []], ...S.topics.map((x) => [x.id, []])]);
  S.patents.forEach((p) => IDX.patentsByTopic.get(topicKey(p)).push(p));
  IDX.eventsByPatent = group(S.events, 'patent_id');
  IDX.filesByPatent = group(S.files, 'patent_id');
  IDX.marks = new Map(S.marks.map((m) => [`${m.user_id}:${m.patent_id}:${m.lane || ''}`, m.seen_at]));
  logic.reset();
}

// ---- 主题 ----
const NO_TOPIC = 'unassigned';                       // 「未分类」在网址和筛选里的写法
const topicKey = (p) => (IDX.topics.has(p.topic_id) ? p.topic_id : NO_TOPIC);
const topicOf = (p) => IDX.topics.get(p.topic_id);
const inTopic = (key) => IDX.patentsByTopic.get(key) || [];
const topicsOn = () => !isPartner() && S.who?.version >= 4;   // 数据库还没升级时，主题相关的入口全部不出现
// 可见范围由数据库把关（数据库 v6 起），这里只决定页面怎么说明：管理员、老师看全部，其他人只看自己的和所在主题的
const membersOn = () => topicsOn() && S.who.version >= 6;
const roleSeesAll = (r) => !!(r.can_comment || r.can_edit_all || r.can_manage);
const scoped = () => membersOn() && !roleSeesAll(roleOf(S.me));
const topicMembers = (id) => IDX.topicMembers.get(id) || new Set();
const joined = (id) => !scoped() || topicMembers(id).has(S.me.id);
// 主题负责人：只在自己负责的主题里能改名称说明、增减成员、分配机构，并能新建机构、给自己建的机构开账号
const leadsOf = (id) => IDX.leads.get(id) || new Set();
const isLead = (id) => membersOn() && leadsOf(id).has(S.me.id);
const isAnyLead = () => membersOn() && S.topics.some((x) => isLead(x.id));
const canAssignTopic = (id) => canAssign() || isLead(id);
const canAssignItem = (p) => canAssign() || isLead(p.topic_id);
const canEditTopic = (id) => can('manage') || isLead(id);
const canEditAgency = (a) => can('manage') || (isAnyLead() && a.created_by === S.me.id);
const canOpenAccount = (a) => can('manage') || (canEditAgency(a) && a.is_active);   // 机构还接了别的主题时，服务端会拒绝并说明
const myTopicList = () => S.topics.filter((x) => joined(x.id));
const safeColor = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : '#64748b');
const topicTag = (x) => `<a class="topic-tag" style="--tc:${safeColor(x.color)}" href="#/topic/${x.id}">${esc(x.name)}</a>`;

const profile = (id) => IDX.profiles.get(id);
const patent = (id) => IDX.patents.get(id);
const eventsOf = (pid) => IDX.eventsByPatent.get(pid) || [];
const filesOf = (pid) => IDX.filesByPatent.get(pid) || [];
const lastEvent = (pid, kind) => eventsOf(pid).find((e) => e.kind === kind);       // events 已按时间倒序
const firstEvent = (pid, kind) => { const l = eventsOf(pid).filter((e) => e.kind === kind); return l[l.length - 1]; };
const patentsOf = (uid) => IDX.patentsByOwner.get(uid) || [];
const roleOf = (p) => IDX.roles.get(p?.role) || { label: '' };
const can = (flag) => !!roleOf(S.me)['can_' + flag];
const isPartner = () => !!S.who?.agency_id;                 // 当前登录的是代理机构账号
const canAssign = () => can('manage') || can('edit_all');   // 分配合作机构
const canEdit = (p) => can('edit_all') || (can('own') && p.owner_id === S.me?.id);
const canAddEvent = (p) => canEdit(p) || can('comment');
const kindsFor = (p) => (canEdit(p) ? Object.keys(EVENT_KINDS) : isPartner() ? ['feedback', 'note'] : ['feedback', 'advisor', 'note']);
const canEditEvent = (e, p) => !SYSTEM_KINDS[e.kind] && (can('edit_all') || (e.author_id === S.me?.id && canAddEvent(p)));
const canDelEvent = (e, p) => can('edit_all') || canEditEvent(e, p);
const canUpload = (p) => canEdit(p) || can('comment');
const canDelFile = (f, p) => can('edit_all') || (f.uploaded_by === S.me?.id && canUpload(p));
const canCreate = () => can('own') || can('edit_all');
const canDelMember = (m) => can('manage') || m.id === S.me?.id;
const isInternal = (p) => !p.agency_id && !!p.role;
const canBeOwner = (p) => isInternal(p) && p.is_active && (roleOf(p).can_own || roleOf(p).can_edit_all);
const activeManagers = (exceptId) => S.profiles.filter((p) => p.id !== exceptId && p.is_active && roleOf(p).can_manage);
const boardMembers = () => S.profiles.filter((p) => p.show_on_board && p.is_active && isInternal(p));
const stageOf = (name) => STAGES.find((s) => s.name === name) || { name, color: '#868e96', bg: '#f1f3f5', flag: '' };
const stageRank = (name) => { const i = STAGES.findIndex((s) => s.name === name); return i >= 0 ? i : 999; };
const setting = (key) => S.settings.find((s) => s.key === key)?.value ?? '';
const parseAliases = (s) => String(s || '').split(/[,，、;；\s]+/).map((x) => x.trim()).filter(Boolean);
const agencyName = (id) => IDX.agencies.get(id)?.name || (id && id === S.who?.agency_id ? S.who.agency_name : '') || '合作机构';
const activeAgencies = () => S.agencies.filter((a) => a.is_active);
const isDone = (p) => flagOf(p) === 'done';
const isSubmitted = (p) => SUBMITTED_FLAGS.includes(flagOf(p)) || !!lastEvent(p.id, 'submit');
// 已经交专利中心，代理却看不到（没分配合作机构，或分配了没开放）：需要有人处理
const isBlocked = (p) => !(p.agency_id && p.agency_visible) && ['agency', 'revise', 'filed', 'oa'].includes(flagOf(p));

const ts = (x) => (x ? Date.parse(x) || 0 : 0);
// 「学生型」账号：只撰写自己的条目，登录后直接进自己的页面
const isWriterOnly = () => can('own') && !can('comment') && !can('manage') && !can('edit_all');

// 彩色姓名标签
const chip = (id, name, { title = '', org = '' } = {}) =>
  `<span class="who" style="--c:${avatarColor(id || name)}" title="${esc(title)}">${esc(name)}${org ? `<i>${esc(org)}</i>` : ''}</span>`;
const who = (p, fallback = '已删除成员') => chip(p?.id, p?.name || fallback, { title: roleOf(p).label });
// 记录 / 文件的作者：账号删掉了也还显示当时的姓名
const authorName = (x) => profile(x.author_id ?? x.uploaded_by)?.name || x.author_name || x.uploader_name || '已删除成员';
const whoOf = (x) => chip(x.author_id ?? x.uploaded_by, authorName(x), {
  title: x.agency_id ? agencyName(x.agency_id) : roleOf(profile(x.author_id ?? x.uploaded_by)).label,
  org: x.agency_id && !isPartner() ? agencyName(x.agency_id) : '',
});

// 可见范围标签：只有分配了合作机构的条目才需要区分；代理那边不显示
const visTag = (x, p) => (isPartner() || !p.agency_id ? '' : x.visibility === 'shared'
  ? `<span class="vis shared" title="${esc(agencyName(p.agency_id))}可以看到">共享</span>`
  : `<span class="vis" title="合作机构看不到">仅内部</span>`);

// 截止日期状态（仅对未完成条目提示临期 / 逾期）
function dueInfo(p) {
  if (!p?.due_date || isDone(p)) return null;
  const due = new Date(`${String(p.due_date).slice(0, 10)}T00:00:00`);
  const now = new Date(`${today()}T00:00:00`);
  if (Number.isNaN(due.getTime())) return null;
  const diff = Math.round((due - now) / 86400000);
  if (diff < 0) return { kind: 'overdue', cls: 'due-overdue', diff, text: `逾期 ${-diff} 天` };
  if (diff === 0) return { kind: 'soon', cls: 'due-soon', diff, text: '今日截止' };
  if (diff <= 7) return { kind: 'soon', cls: 'due-soon', diff, text: `${diff} 天后截止` };
  return { kind: 'normal', cls: '', diff, text: fmtDate(p.due_date) };
}
const isDueAlert = (p) => { const d = dueInfo(p); return !!d && d.kind !== 'normal'; };
const dueAlertBadge = (p) => {
  const d = dueInfo(p);
  if (!d || d.kind === 'normal') return '';
  return `<span class="due-badge ${d.cls}" title="截止日期 ${fmtDate(p.due_date)}">${icon.clock}${d.text}</span>`;
};

// ======================= 意见与通知（判断规则在 logic.js） =======================
const logic = createLogic({
  eventsOf, filesOf, flagOf, can, me: () => S.me, markOf: (uid, pid, lane) => IDX.marks.get(`${uid}:${pid}:${lane}`),
});
const itemText = (it) => (it.type === 'file' ? `批注文件：${it.raw.name}` : it.raw.content || '');
const itemDate = (it) => (it.type === 'file' ? it.raw.created_at : it.raw.happened_on);
const lastOpinion = (p) => logic.opinionsOf(p)[0];

// 撰写人本人看到「新意见」（红）；其他人看到「待回复」（黄）
function pendingBadge(p) {
  const n = logic.pendingOf(p).length;
  if (p.owner_id !== S.me?.id) return n ? `<span class="badge-wait" title="撰写人还没有回复的意见">待回复${n > 1 ? ' ' + n : ''}</span>` : '';
  if (n) return `<span class="badge-new" title="有 ${n} 条新意见，回复或点「知道了」后消失">新意见${n > 1 ? ' ' + n : ''}</span>`;
  return logic.updatesForOwner(p).length ? '<span class="badge-notice" title="别人更新了这篇的阶段或材料">新动态</span>' : '';
}
const doneBadge = (p) => (isDone(p) ? `<span class="badge-done">${icon.check}已完成</span>` : '');

function myNotices() {
  if (!can('comment')) return [];
  return S.patents.map((p) => ({ p, items: logic.noticesFor(p) })).filter((n) => n.items.length)
    .sort((a, b) => b.items[0].at - a.items[0].at);
}
function noticeSummary(items) {
  const parts = {};
  for (const it of items) {
    const label = it.kind === 'await' ? '等待审核' : it.type === 'file' ? '上传文件' : kindInfo(it.kind).label;
    parts[label] = (parts[label] || 0) + 1;
  }
  return Object.entries(parts).map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join('、');
}
const noticeBadge = (p) => (logic.noticesFor(p).length ? '<span class="badge-notice" title="在你上次处理之后有新的提交、意见或文件">新动态</span>' : '');
function noticeList(list) {
  if (!list.length) return '<div class="empty small">没有待查看的新动态</div>';
  return list.map(({ p, items }) => `<div class="nt-item">
      <a class="nt-main" href="#/patent/${p.id}">
        <span class="nt-top">${who(profile(p.owner_id))}<span class="nt-title">《${esc(p.title)}》</span></span>
        <span class="nt-sum"><span class="badge-notice">${items.length} 条新动态</span>${esc(noticeSummary(items))} · ${relTime(items[0].at)}</span>
      </a>
      <button class="btn sm ghost" data-action="dismiss" data-id="${p.id}" title="标为已处理，不再提醒">忽略</button>
    </div>`).join('');
}

// ---- 撰写人回复时：这次在回复谁 ----
// 没手动选过时，只有一方的意见没处理就默认回复它；有多方时不替撰写人猜，没选到的继续提醒
function replyLanes(p) {
  if (p.owner_id !== S.me.id) return [];
  const pending = logic.pendingLanes(p).map((x) => x.lane);
  if (UI.reply[p.id]) return pending.filter((l) => UI.reply[p.id].has(l));
  return pending.length === 1 ? pending : [];
}
function replyIds(p) {
  const on = new Set(replyLanes(p));
  return logic.pendingOf(p).filter((it) => on.has(it.lane)).map((it) => it.id);
}

const pill = (stage, cls = '') => {
  const s = stageOf(stage);
  const done = s.flag === 'done';
  return `<span class="pill ${cls} ${done ? 'done' : ''}" style="--pc:${s.color};--pb:${s.bg}">${done ? icon.check : ''}${esc(s.name)}</span>`;
};
const bar = (v, cls = '') => `<span class="bar ${cls} ${v >= 100 ? 'done' : ''}"><i style="width:${Math.max(0, Math.min(100, v))}%"></i></span>`;

async function reload() {
  checkVersion();
  const d = await api.loadAll();
  Object.assign(S, d, { patents: d.patents.filter((p) => !p.deleted_at), trash: d.patents.filter((p) => p.deleted_at) });
  rebuildIndex();
  S.me = profile(api.getSession()?.userId) || null;
  S.loaded = true;
  UI.lastLoadAt = Date.now();
  syncStages();
}
// 把 config.js 的阶段列表同步给数据库，数据库据此拒绝列表外的阶段
function syncStages() {
  const want = JSON.stringify(STAGES.map((s) => s.name));
  if (!can('manage') || setting('stages') === want || UI.stagesSynced === want) return;
  UI.stagesSynced = want;
  api.setSetting('stages', want).catch(() => { UI.stagesSynced = ''; });
}

function bellMenuHtml(notices) {
  const reqs = reqAlerts();
  return `${reqs.length ? `<div class="bell-head"><b>申请</b></div><div class="bell-list bell-reqs">${reqs.map(reqRow).join('')}</div>` : ''}
    ${can('comment') || !reqs.length ? `<div class="bell-head"><b>待查看的新动态</b>${notices.length ? '<button class="link-btn" data-action="dismiss-all">全部忽略</button>' : ''}</div>
    <div class="bell-list">${noticeList(notices.slice(0, 12))}${notices.length > 12
      ? `<div class="bell-more">还有 ${notices.length - 12} 条未展开，<a href="#/" class="link-btn" style="padding:0">查看全部</a></div>` : ''}</div>` : ''}`;
}
const bellCount = (notices) => notices.length + reqAlerts().length;
const bellInner = (notices) => `${icon.bell}${bellCount(notices) ? `<span class="bell-n">${bellCount(notices)}</span>` : ''}`;

function updateTopbarNotices() {
  const wrap = root.querySelector('.bell-wrap');
  if (!wrap) return;
  const notices = myNotices();
  const btn = wrap.querySelector('.bell');
  btn.classList.toggle('has', bellCount(notices) > 0);
  btn.innerHTML = bellInner(notices);
  wrap.querySelector('.bell-menu').innerHTML = bellMenuHtml(notices);
}

// ======================= 版本检查 =======================
// 页面一直开着、或浏览器用了缓存时，跑的还是旧代码，而数据库可能已经升级，操作会莫名报错。
// 拿服务器上 index.html 里的版本号和自己的比，落后了就提示刷新
const MY_VER = Number(new URL(import.meta.url).searchParams.get('v')) || 0;
const VER = { at: 0, tip: null };
async function checkVersion(now = false) {
  if (VER.tip?.isConnected || Date.now() - VER.at < (now ? 3_000 : 300_000)) return;
  VER.at = Date.now();
  try {
    const r = await fetch(`./?t=${VER.at}`, { cache: 'no-store' });
    const live = r.ok ? Number((await r.text()).match(/js\/app\.js\?v=(\d+)/)?.[1]) || 0 : 0;
    if (live > MY_VER && !VER.tip?.isConnected) {
      VER.tip = toast('网页已更新，请刷新后继续使用', 'info', {
        label: '刷新', run: () => location.reload(), onClose: () => { VER.at = Date.now(); },   // 关掉后过 5 分钟再提醒
      });
    }
  } catch { /* 断网、本地直接打开文件时不检查 */ }
}

async function run(fn, okMsg, opts = {}) {
  const { refreshOnError = false, softDetail = null } = typeof opts === 'boolean' ? { refreshOnError: opts } : opts;
  try {
    await fn();
    await reload();
    if (softDetail && refreshDetailSoft(softDetail)) updateTopbarNotices();
    else render();
    if (okMsg) toast(okMsg, 'ok');
    return true;
  } catch (e) {
    handleErr(e);
    if (refreshOnError && e?.code !== 'AUTH') {
      try {
        await reload();
        if (softDetail && refreshDetailSoft(softDetail)) updateTopbarNotices();
        else render();
      } catch { /* ignore */ }
    }
    return false;
  }
}

function handleErr(e) {
  console.error(e);
  if (e?.code === 'AUTH') {
    S.loaded = false;
    clearPreviewCache();
    UI.loginTab = 'login';
    UI.loginMsg = e.message || '请重新登录';
    document.querySelectorAll('.overlay').forEach((o) => o.querySelector('[data-close]')?.click());
    renderLogin();
    return;
  }
  if (e?.code === 'DB_OLD') { renderDbOld(); return; }
  toast(e?.message || String(e), 'error');
  checkVersion(true);   // 报错的原因可能就是页面过期
}

function renderDbOld() {
  root.innerHTML = `<div class="center-screen"><div class="card narrow">
    <h2>系统正在升级</h2>
    <p class="muted">网页已经是新版，但数据库脚本还没有运行。请管理员打开 Supabase → SQL Editor，粘贴并运行仓库里最新的 <code>supabase/schema.sql</code>，然后回来点「重试」。</p>
    <div class="head-actions"><button class="btn primary" data-action="retry">重试</button><button class="btn ghost" data-action="logout">退出登录</button></div></div></div>`;
}

// ======================= 路由 =======================
function parseRoute() {
  const h = location.hash.replace(/^#\/?/, '');
  const [name, id, sub] = h.split('/');
  return { name: name || 'home', id, sub };
}

async function render() {
  if (!api.getSession()) return renderLogin();
  if (!S.loaded) {
    root.innerHTML = `<div class="center-screen"><div class="spinner"></div></div>`;
    try { await reload(); } catch (e) {
      if (e?.code) return handleErr(e);
      root.innerHTML = `<div class="center-screen"><div class="card narrow"><h2>加载失败</h2><p class="muted">${esc(e.message || e)}</p>
        <button class="btn primary" data-action="retry">重试</button></div></div>`;
      return;
    }
  }
  if (!S.me) {
    root.innerHTML = `<div class="center-screen"><div class="card narrow">
      <h2>账号未加入成员表</h2>
      <p class="muted">登录成功，但数据库里没有你的成员记录。请管理员重新执行 supabase/schema.sql（会自动补建）。</p>
      <button class="btn" data-action="logout">退出登录</button></div></div>`;
    return;
  }
  const partner = isPartner();
  // 只撰写自己条目的账号，打开网站直接进入自己的页面
  if (!UI.booted) {
    UI.booted = true;
    if ((!location.hash || location.hash === '#') && isWriterOnly()) {
      location.replace(`#/member/${S.me.id}`);
      return;
    }
  }
  const r = parseRoute();
  // 统计卡片跳转：#/all/<筛选>[/<主题>]，套用筛选后回到 #/all
  if (!partner && r.name === 'all' && r.id) {
    Object.assign(F, NO_FILTER);
    if (r.id === 'fix') F.stage = stageByFlag('revise');
    else if (r.id !== 'reset') F.flag = r.id;
    if (r.sub && topicsOn()) F.topic = r.sub;
    location.replace('#/all');
    return;
  }
  const notices = myNotices();
  let view;
  if (r.name === 'patent' && patent(r.id)) view = viewPatent(patent(r.id));
  else if (partner) view = viewWorkspace(notices);
  else if (r.name === 'member' && profile(r.id) && isInternal(profile(r.id))) view = viewMember(profile(r.id));
  else if (r.name === 'topic' && topicsOn() && (r.id === NO_TOPIC || IDX.topics.has(r.id))) view = joined(r.id) || r.id === NO_TOPIC ? viewTopic(r.id, notices) : viewLockedTopic(IDX.topics.get(r.id));
  else if (r.name === 'patent') view = `<div class="card empty-page"><b>打不开这篇条目</b><p class="muted">它可能已被删除，或者不在你能看到的范围里。</p><a class="btn" href="#/">回到总览</a></div>`;
  else if (r.name === 'all') view = viewAll();
  else if ((r.name === 'admin' || r.name === 'team') && (canAssign() || isAnyLead())) view = viewAdmin(r.id);
  else view = viewHome(notices);

  const mine = r.name === 'member' && r.id === S.me.id;
  const active = (name) => (name === 'mine' ? mine
    : r.name === name || (name === 'home' && !mine && ['member', 'patent', 'topic'].includes(r.name)) || (name === 'admin' && r.name === 'team'));
  const nav = (name, label, href) => `<a href="${href}" class="${active(name) ? 'active' : ''}">${label}</a>`;

  root.innerHTML = `
    <header class="topbar ${window.scrollY > 6 ? 'scrolled' : ''}"><div class="wrap topbar-in">
      <a class="brand" href="#/"><span class="brand-mark"></span><span class="brand-text">${esc(cfg.APP_NAME)}</span></a>
      <nav class="nav">${partner ? '<a href="#/" class="active">工作台</a>' : `
        ${can('own') ? nav('mine', '我的条目', `#/member/${S.me.id}`) : ''}
        ${nav('home', '总览', '#/')}
        ${nav('all', '全部条目', '#/all')}
        ${canAssign() ? nav('admin', '管理', can('manage') ? '#/admin' : '#/admin/trash') : isAnyLead() ? nav('admin', '合作机构', '#/admin/agencies') : ''}`}
      </nav>
      <div class="spacer"></div>
      ${api.mode === 'demo' ? '<span class="demo-badge" title="演示模式，数据只保存在当前浏览器">演示模式</span>' : ''}
      <button class="icon-btn" data-action="refresh" title="刷新最新数据" aria-label="刷新">${icon.refresh}</button>
      ${can('comment') || reqAlerts().length ? `<div class="bell-wrap">
        <button class="bell ${bellCount(notices) ? 'has' : ''}" data-action="bell" title="待查看的新动态" aria-label="待查看的新动态">${bellInner(notices)}</button>
        <div class="bell-menu" hidden>${bellMenuHtml(notices)}</div>
      </div>` : ''}
      <div class="user-menu">
        <button class="user-btn" data-action="menu">${avatar(S.me, 'sm')}<span>${esc(S.me.name)}</span>${icon.down}</button>
        <div class="menu" hidden>
          <div class="menu-who"><b>${esc(S.me.name)}</b><span class="muted small">${esc(partner ? S.who.agency_name : roleOf(S.me).label)}${S.me.username ? ' · ' + esc(S.me.username) : ''}</span></div>
          <hr>
          ${partner ? '' : '<button data-action="rename-self">修改显示名</button>'}
          <button data-action="guide">使用说明</button>
          <button data-action="change-pw">修改密码</button>
          ${api.mode === 'demo' ? '<button data-action="reset-demo">重置演示数据</button>' : ''}
          <hr><button data-action="logout">退出登录</button>
        </div>
      </div>
    </div></header>
    <main class="wrap main">${view}</main>`;
  afterRender();
  // 「别人更新了阶段 / 材料」这类动态，撰写人打开看过就算已读（意见不会自动已读）
  const p = r.name === 'patent' && patent(r.id);
  if (p && logic.updatesForOwner(p).length && !UI.sysSeen.has(p.id)) {
    UI.sysSeen.add(p.id);
    api.markSeen([p.id], 'sys').catch(() => UI.sysSeen.delete(p.id));
  }
}

window.addEventListener('hashchange', () => { UI.homeView = savedHomeView(); render(); window.scrollTo(0, 0); });
window.addEventListener('scroll', () => {
  root.querySelector('.topbar')?.classList.toggle('scrolled', window.scrollY > 6);
}, { passive: true });

// 切回标签页超过 60 秒自动静默同步，不打断正在输入的表单或阅读位置
document.addEventListener('visibilitychange', async () => {
  if (!document.hidden) checkVersion();
  if (document.hidden || !api.getSession() || !S.loaded) return;
  if (Date.now() - UI.lastLoadAt < 60_000) return;
  if (document.querySelector('.overlay')) return;
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
  try {
    await reload();
    softRender();
  } catch (e) { if (e?.code) handleErr(e); /* 其他后台刷新失败静默忽略 */ }
});

// ======================= 登录 / 注册 =======================
function renderLogin() {
  const demo = api.mode === 'demo';
  const reg = UI.loginTab === 'register';
  const info = UI.regInfo;
  root.innerHTML = `
    <div class="login-screen band-navy">
      <canvas class="net-canvas" data-net data-theme="dark" data-density="0.7" aria-hidden="true"></canvas>
      <div class="login-card">
        <div class="brand lg"><span class="brand-mark"></span>${esc(cfg.APP_NAME)}</div>
        <p class="muted small">仅限团队成员使用 · 专利与软著协作追踪</p>
        <div class="seg">
          <button class="${reg ? '' : 'on'}" data-action="login-tab" data-tab="login">登录</button>
          <button class="${reg ? 'on' : ''}" data-action="login-tab" data-tab="register">注册账号</button>
        </div>
        ${!reg && UI.loginMsg ? `<div class="form-alert">${esc(UI.loginMsg)}</div>` : ''}
        ${reg ? `
        <form class="form" data-form="register" autocomplete="off">
          ${info?.error ? `<div class="form-alert">注册服务暂不可用：${esc(info.error)}</div>` : ''}
          ${info?.code_required ? '<label class="field"><span>注册码</span><input name="code" required placeholder="向管理员获取" data-check-code></label>' : ''}
          <label class="field"><span>姓名</span><input name="name" required placeholder="人员名单中的姓名或别名" data-check-name>
            <em class="hint" data-name-hint>名单里的人可以直接注册</em></label>
          <label class="field"><span>用户名（用于登录）</span><input name="username" required placeholder="小写字母 / 数字 / 拼音，如 zhangsan" autocomplete="username"></label>
          <div class="form-row">
            <label class="field"><span>密码</span><input name="password" type="password" minlength="6" required autocomplete="new-password"></label>
            <label class="field"><span>确认密码</span><input name="password2" type="password" minlength="6" required autocomplete="new-password"></label>
          </div>
          <button class="btn primary block" type="submit">注册并登录</button>
        </form>` : `
        <form class="form" data-form="login" autocomplete="on">
          <label class="field"><span>用户名 / 姓名</span><input name="login" autocomplete="username" required placeholder="用户名，或名单中的姓名 / 别名"></label>
          <label class="field"><span>密码</span><input name="password" type="password" autocomplete="current-password" required></label>
          <button class="btn primary block" type="submit">登录</button>
        </form>`}
        ${demo ? `<div class="demo-hint">演示模式 · 账号 <code>zhangsan</code>（管理员）/ <code>lisi</code>（学生）/ <code>wangwu</code>（主题负责人）/ <code>chen</code>（老师，也是管理员）/ <code>zhou</code>、<code>wu</code>（两家代理机构），密码 <code>123456</code>；名单中「赵六」尚未注册，可用来试注册；填名单外的姓名可以试提交申请</div>` : ''}
      </div>
    </div>`;
  mountNetCanvases(root);
}

async function loadRegInfo() {
  try { UI.regInfo = await api.registrationInfo(); } catch (e) { UI.regInfo = { error: e.message }; }
  if (UI.loginTab !== 'register' || api.getSession()) return;
  const form = root.querySelector('[data-form=register]');
  const values = form ? Object.fromEntries(new FormData(form)) : {};
  const hint = root.querySelector('[data-name-hint]');
  const hintState = hint && [hint.textContent, hint.className];
  const focused = document.activeElement?.name;
  renderLogin();
  const nf = root.querySelector('[data-form=register]');
  for (const [k, v] of Object.entries(values)) if (nf.elements[k]) nf.elements[k].value = v;
  if (hintState) { const h = root.querySelector('[data-name-hint]'); [h.textContent, h.className] = hintState; }
  if (focused && nf.elements[focused]) nf.elements[focused].focus();
}

// ======================= 总览 =======================
function opinionRow({ it, p }) {
  const state = logic.opinionState(it, p);
  const mineP = p.owner_id === S.me.id;
  const status = state === 'pending'
    ? (mineP ? '<span class="badge-new">未读</span>' : '<span class="badge-wait">待回复</span>')
    : `<span class="badge-ok">${state === 'replied' ? '已回复' : '已读'}</span>`;
  const k = it.type === 'file' ? { cls: 'ev-advisor', verb: '上传了批注文件' } : kindInfo(it.kind);
  const text = it.type === 'file' ? it.raw.name : it.raw.content;
  return `<a class="cm-row ${state === 'pending' ? '' : 'handled'}" href="#/patent/${p.id}">
    <span class="cm-date">${fmtShort(itemDate(it))}</span>
    <span class="ev-dot ${k.cls}"></span>
    <span class="cm-text">${whoOf(it.raw)} 对 ${who(profile(p.owner_id))}《${esc(p.title)}》${k.verb}${text ? '：' : ''}<span class="muted">${esc(text)}</span></span>
    ${status}
  </a>`;
}

// 下面几块在「按成员」首页和专题页共用：ps = 统计范围，topic = 专题页的主题（NO_TOPIC 或 id），首页不传
const counter = (list) => (fn) => list.filter(fn).length;
function statsHtml(ps, topic = '') {
  const count = counter(ps);
  const filed = count((p) => ['filed', 'oa'].includes(flagOf(p)));
  const done = count(isDone);
  const toFix = count((p) => flagOf(p) === 'revise');
  const pending = count((p) => logic.pendingOf(p).length);
  const dueAlerts = count(isDueAlert);
  const items = [
    ['条目总数', ps.length, '', 'reset'],
    ['已交专利中心', count(isSubmitted), '', 'submitted'],
    ...(filed ? [['受理 / 审查中', filed, '', 'filed']] : []),
    ['已完成', done, done ? 'good' : '', 'done'],
    ['返回修改', toFix, toFix ? 'warn' : '', 'fix'],
    ['意见待回复', pending, pending ? 'warn' : '', 'pending'],
    ...(dueAlerts ? [['临期 / 逾期', dueAlerts, 'due-alert', 'due']] : []),
  ];
  return `<div class="stats" style="${items.length > 5 ? 'grid-template-columns:repeat(auto-fit,minmax(150px,1fr))' : ''}">${items.map(([k, v, c, f]) =>
    `<a class="stat ${c}" href="#/all/${f}${topic ? `/${topic}` : ''}" title="查看${k}的条目"><div class="stat-v">${v}</div><div class="stat-k">${k}${icon.chevron}</div></a>`).join('')}</div>`;
}

// 「待查看的新动态」与「专利中心 / 老师意见」合并成一张标签卡片
function attentionHtml(ps, notices, topic = '') {
  const allOpinions = ps.flatMap((p) => logic.opinionsOf(p).map((it) => ({ it, p }))).sort((a, b) => b.it.at - a.it.at);
  const waiting = allOpinions.filter(({ it, p }) => logic.opinionState(it, p) === 'pending');
  const opinions = UI.cmPendingOnly ? waiting : allOpinions;
  const shown = opinions.slice(0, UI.moreComments ? 20 : 4);

  const partner = isPartner();   // 代理这边只统计自己机构提的意见
  const title = partner ? '你们提的意见' : '专利中心 / 老师意见';
  const showNoticeTab = can('comment') && notices.length > 0;
  const activeTab = showNoticeTab ? (UI.homeTab || 'notices') : 'comments';
  const opinionsBody = shown.map(opinionRow).join('')
    || `<div class="empty small">${UI.cmPendingOnly ? '所有意见都已处理 👍' : '暂无意见'}</div>`;
  return `<section class="card home-panel">
    <div class="hp-head">
      ${showNoticeTab ? `<div class="hp-tabs">
        <button class="hp-tab ${activeTab === 'notices' ? 'on' : ''}" data-action="home-tab" data-tab="notices">待查看的新动态 <span class="count hot">${notices.length}</span></button>
        <button class="hp-tab ${activeTab === 'comments' ? 'on' : ''}" data-action="home-tab" data-tab="comments">${title} <span class="count">${allOpinions.length}</span></button>
      </div>` : `<h2 class="sec-title in-card" style="margin:0">${title} <span class="count">${allOpinions.length}</span></h2>`}
      <div class="hp-right">
        ${activeTab === 'notices'
          ? `<button class="link-btn" data-action="dismiss-all" data-topic="${topic}" style="padding:0">全部忽略</button>`
          : `<div class="seg mini">
              <button class="${UI.cmPendingOnly ? '' : 'on'}" data-action="cm-filter" data-v="all">全部</button>
              <button class="${UI.cmPendingOnly ? 'on' : ''}" data-action="cm-filter" data-v="pending">待回复 ${waiting.length}</button>
            </div>`}
      </div>
    </div>
    ${activeTab === 'notices'
      ? `<p class="muted small nt-tip">${partner ? '你们上次处理之后新增的提交、文件和回复。提交意见后自动消失，也可以点「忽略」。' : '你上次处理之后新增的提交、文件、阶段变化和代理意见。你在该条目里留下意见或上传文件后自动消失，也可以点「忽略」。'}</p>${noticeList(notices)}`
      : `${opinionsBody}${opinions.length > 4 ? `<button class="link-btn" data-action="more-comments">${UI.moreComments ? '收起' : `查看更多（共 ${opinions.length} 条）`}</button>` : ''}`}
  </section>`;
}

function blockedHtml(ps, topic = '') {
  const n = activeAgencies().length ? ps.filter((p) => canAssignItem(p) && isBlocked(p)).length : 0;
  return n ? `<div class="notice-bar">${icon.bell}<span>有 <b>${n}</b> 篇已交专利中心，但代理还看不到（没分配合作机构，或还没开放）。</span>
      <a class="btn sm" href="#/all/blocked${topic ? `/${topic}` : ''}">查看</a></div>` : '';
}

function feedHtml(ps) {
  const ids = new Set(ps.map((p) => p.id));
  // 分配变更多是管理员批量操作，不进首页动态，免得刷屏（条目详情里能看到）
  const recent = S.events.filter((e) => ids.has(e.patent_id) && e.kind !== 'assign')
    .sort((a, b) => ts(b.created_at) - ts(a.created_at)).slice(0, 10);
  const line = (e) => {
    const p = patent(e.patent_id);
    const k = kindInfo(e.kind);
    return `<a class="feed-row" href="#/patent/${p.id}" title="${esc(e.content)}">
      <span class="ev-dot ${k.cls}"></span><span class="fr-kind">${esc(k.label)}</span>
      <span class="fr-who">${esc(authorName(e))}</span>
      <span class="fr-title">${esc(p.title)}</span><span class="fr-content">${esc(e.content)}</span>
      <span class="fr-date">${fmtShort(e.happened_on)}</span></a>`;
  };
  const latest = recent[0];
  return `<details class="card feed-box" data-feed ${localStorage.getItem('pt_feed_open') === '1' ? 'open' : ''}>
    <summary><span class="fb-title">全部动态</span><span class="count">${recent.length}</span>
      <span class="fb-latest">${latest ? `<span class="ev-dot ${kindInfo(latest.kind).cls}"></span>${esc(authorName(latest))} · ${esc(kindInfo(latest.kind).label)} · ${esc(patent(latest.patent_id).title)}` : '暂无动态'}</span>
      <span class="fb-toggle">${icon.down}</span></summary>
    <div class="feed-list">${recent.map(line).join('') || '<div class="empty small">暂无动态</div>'}</div>
  </details>`;
}

const heroHtml = (title, sub, actions, stats, en = '') => `<section class="hero-band band-navy">
      <canvas class="net-canvas" data-net data-theme="dark" data-density="0.6" aria-hidden="true"></canvas>
      <div class="hero-top">
        <div class="hero-text"><h1 class="hero-title">${title}${en ? ` <span class="hero-en">${en}</span>` : ''}</h1>${sub}</div>
        <div class="hero-actions">${actions}</div>
      </div>
      ${stats}
    </section>`;

// ======================= 首页：按主题（默认）/ 按成员 =======================
function viewHome(notices) {
  const byTopic = topicsOn() && UI.homeView === 'topic';
  const writers = new Set(S.patents.map((p) => p.owner_id)).size;
  const board = boardMembers().filter((m) => !scoped() || m.id === S.me.id || patentsOf(m.id).length);   // 看不到条目的人不列出来，免得误以为 TA 一篇没写
  const hero = heroHtml('团队进度',
    `<p class="hero-sub">${today()} · ${byTopic && S.topics.length ? `${S.topics.length} 个主题 · ` : ''}${byTopic ? writers : board.length} 位成员参与撰写 · ${scoped() ? '只统计你自己和所在主题的条目' : '点击统计卡片快速筛选'}</p>`,
    `${topicsOn() ? `<div class="seg mini on-dark" role="group" aria-label="首页显示方式">
        <button class="${byTopic ? 'on' : ''}" data-action="home-view" data-v="topic" aria-pressed="${byTopic}">按主题</button>
        <button class="${byTopic ? '' : 'on'}" data-action="home-view" data-v="member" aria-pressed="${!byTopic}">按成员</button></div>` : ''}
     ${canCreate() ? `<button class="btn warm" data-action="new-patent">${icon.plus}新建条目</button>` : ''}`,
    statsHtml(S.patents), 'OVERVIEW');
  const upgrade = !topicsOn() && can('manage')
    ? `<div class="notice-bar">${icon.bell}<span>网页已是新版，数据库还没升级。请在 Supabase → SQL Editor 运行最新的 schema.sql，之后就能按主题管理。</span></div>` : '';
  if (byTopic) return `${hero}${requestsHtml()}${blockedHtml(S.patents)}${topicBoardHtml(notices)}`;
  const members = board.map((m) => memberCard(m)).join('') ||
    `<div class="empty">还没有在首页显示的成员。${can('manage') ? '可在「管理 → 账号」里勾选「首页显示」。' : ''}</div>`;
  return `${hero}${upgrade}${requestsHtml()}${blockedHtml(S.patents)}${attentionHtml(S.patents, notices)}${feedHtml(S.patents)}
    <h2 class="sec-title accent-bar">成员进度</h2>
    <div class="member-grid">${members}</div>`;
}

function topicBoardHtml(notices) {
  const rest = inTopic(NO_TOPIC);
  const locked = S.topics.filter((x) => !joined(x.id));
  const tip = notices.length ? `<div class="notice-bar">${icon.bell}<span>你有 <b>${notices.length}</b> 篇待查看的新动态。</span>
      <button class="btn sm" data-action="open-notices">查看</button></div>` : '';
  const intro = S.topics.length ? '' : `<div class="card topic-intro"><div><b>还没有主题</b>
      <p class="muted">把相关的专利归到同一个主题下，就能按研究方向看进度、统一分配代理机构。${can('manage') ? '' : '新建主题要先申请，通过后你就是负责人。'}</p></div>
      ${can('manage') ? `<button class="btn primary" data-action="add-topic">${icon.plus}新建第一个主题</button>` : membersOn() ? '<button class="btn primary" data-action="ask-topic">申请新建主题</button>' : ''}</div>`;
  return `${tip}
    <div class="topic-bar"><h2 class="sec-title accent-bar">研究主题 <span class="count">${S.topics.length}</span></h2>
      ${can('manage') && S.topics.length ? `<button class="btn sm" data-action="add-topic">${icon.plus}新建主题</button>` : membersOn() && !can('manage') && S.topics.length ? '<button class="btn sm" data-action="ask-topic">申请新建主题</button>' : ''}</div>
    ${intro}
    <div class="topic-list">${myTopicList().map((x) => topicCard(x)).join('')}${rest.length ? topicCard(null) : ''}${locked.map(lockedCard).join('')}</div>`;
}

// 某个范围里各撰写人的篇数，多的在前
const byCount = (a, b) => b.n - a.n || String(a.m?.name).localeCompare(String(b.m?.name), 'zh-CN');
function writersOf(ps) {
  return [...group(ps, 'owner_id')].map(([id, l]) => ({ m: profile(id), n: l.length })).sort(byCount);
}
// 本来就能看全部、不靠主题成员身份的人（管理员）。例外：没有管理权限的审核类角色当了负责人，负责人身份对 TA 有实际作用
const alwaysSees = (topicId, u) => roleSeesAll(roleOf(u)) && (roleOf(u).can_manage || !leadsOf(topicId).has(u.id));
// 主题成员的统一口径：首页卡片、管理页人数、编辑弹窗都用它。
// 有条目的人都算（含管理员）；没有条目的，只算真正加入的成员和负责人
function topicPeople(id) {
  const list = writersOf(inTopic(id));
  const has = new Set(list.map(({ m }) => m?.id));
  const idle = [...topicMembers(id)].map(profile).filter((m) => m && isInternal(m) && !has.has(m.id) && !alwaysSees(id, m));
  return [...list, ...idle.map((m) => ({ m, n: 0 }))].sort(byCount);
}
// 各机构的篇数；未分配的排最后
function agencySplit(ps) {
  const m = group(ps, 'agency_id');
  return { list: [...m].filter(([id]) => id).map(([id, l]) => ({ name: agencyName(id), n: l.length })).sort((a, b) => b.n - a.n), none: (m.get(null) || []).length };
}
const defaultAgency = (x) => activeAgencies().find((a) => a.id === x?.default_agency_id);

// ---- 申请：加入主题 / 新建主题 ----
const myOpen = (kind, tid) => S.requests.find((r) => r.user_id === S.me.id && r.status === 'pending' && r.kind === kind && (kind === 'create' || r.topic_id === tid));
const reqTodo = () => S.requests.filter((r) => r.status === 'pending' && r.user_id !== S.me.id && (can('manage') || (r.kind === 'join' && isLead(r.topic_id))));
const reqMine = () => S.requests.filter((r) => r.user_id === S.me.id);
const signupTodo = () => (can('manage') ? S.signups || [] : []);   // 不在名单里的人提交的注册申请
const reqAlerts = () => [...signupTodo(), ...(membersOn() ? [...reqTodo(), ...reqMine().filter((r) => r.status !== 'pending')] : [])];
const reqTitle = (r) => (r.kind === 'join' ? `加入「${esc(IDX.topics.get(r.topic_id)?.name || '已删除的主题')}」` : `新建主题「${esc(r.name)}」`);
function reqRow(r) {
  if (r.username) return `<div class="rq-row"><div class="rq-main"><b>${esc(r.name)}</b> 申请注册账号<span class="muted small">用户名 ${esc(r.username)} · ${r.reason ? `${esc(r.reason)} · ` : ''}${relTime(r.created_at)}</span></div>
    <button class="btn sm primary" data-action="decide-signup" data-id="${r.id}">处理</button></div>`;
  if (r.user_id !== S.me.id) return `<div class="rq-row"><div class="rq-main">${who(profile(r.user_id))} 申请${reqTitle(r)}<span class="muted small">${r.reason ? `理由：${esc(r.reason)} · ` : ''}${relTime(r.created_at)}</span></div>
    <button class="btn sm primary" data-action="decide-request" data-id="${r.id}">处理</button></div>`;
  const done = { approved: r.kind === 'create' ? '已通过，你是这个主题的负责人' : '已通过', rejected: '没有通过' }[r.status];
  return `<div class="rq-row"><div class="rq-main">你申请${reqTitle(r)}：<b>${done || '等待处理'}</b>${r.reply ? `<span class="muted small">回复：${esc(r.reply)}</span>` : ''}</div>
    ${r.status === 'approved' && r.topic_id ? `<a class="btn sm" href="#/topic/${r.topic_id}">去看看</a>` : ''}
    <button class="btn sm ghost" data-action="close-request" data-id="${r.id}">${done ? '知道了' : '撤回'}</button></div>`;
}
function requestsHtml() {
  const rows = [...signupTodo(), ...(membersOn() ? [...reqTodo(), ...reqMine()] : [])];
  return rows.length ? `<section class="card rq-card"><h2 class="sec-title in-card">申请 <span class="count ${reqAlerts().length ? 'hot' : ''}">${rows.length}</span></h2>${rows.map(reqRow).join('')}</section>` : '';
}
// 「账号」「人员名单」页顶部：只放注册申请
const signupsHtml = () => (signupTodo().length ? `<section class="card rq-card"><h2 class="sec-title in-card">注册申请 <span class="count hot">${signupTodo().length}</span></h2>${signupTodo().map(reqRow).join('')}</section>` : '');
const joinBtn = (x) => (myOpen('join', x.id) ? '<span class="muted small">已申请，等待处理</span>' : `<button class="btn sm" data-action="join-topic" data-id="${x.id}">申请加入</button>`);

// 没加入的主题：只有名称和说明
const lockedCard = (x) => `<article class="card topic-card locked" style="--tc:${safeColor(x.color)}">
    <div class="tc-head"><h3 class="tc-name">${esc(x.name)}</h3><span class="tag">未加入</span><div class="tc-actions">${joinBtn(x)}</div></div>
    ${x.description ? `<p class="tc-desc">${esc(x.description)}</p>` : ''}</article>`;
const viewLockedTopic = (x) => `<div class="crumbs"><a href="#/">总览</a>${icon.chevron}<span class="clip">${esc(x.name)}</span></div>
  <div class="card empty-page"><b>你还没有加入「${esc(x.name)}」</b>${x.description ? `<p class="muted">${esc(x.description)}</p>` : ''}
    <p class="muted">加入后才能看到其中的条目和文件。</p><p>${joinBtn(x)}</p></div>`;

// 宽幅主题卡片；x 为空 = 未分类
function topicCard(x) {
  const key = x?.id || NO_TOPIC;
  const ps = inTopic(key);
  const count = counter(ps);
  const [done, pending, due] = [count(isDone), count((p) => logic.pendingOf(p).length), count(isDueAlert)];
  const filed = count((p) => ['filed', 'oa'].includes(flagOf(p)));
  const org = agencySplit(ps);
  const def = defaultAgency(x);
  const nFiles = ps.reduce((n, p) => n + filesOf(p.id).length, 0);
  const people = x ? topicPeople(x.id) : writersOf(ps);
  const metric = (k, v) => `<span>${k} <b>${v}</b></span>`;
  return `<article class="card topic-card ${x ? '' : 'loose'}" style="--tc:${safeColor(x?.color)}" data-href="#/topic/${key}">
    <div class="tc-head">
      <h3 class="tc-name"><a href="#/topic/${key}">${esc(x?.name || '未分类条目')}</a></h3>
      <div class="tc-badges"><span class="tag">共 ${ps.length} 篇</span>
        ${done ? `<span class="tag tone-good">已完成 ${done}</span>` : ''}${pending ? `<span class="tag tone-warn">意见待回复 ${pending}</span>` : ''}${due ? `<span class="tag tone-due">临期 / 逾期 ${due}</span>` : ''}</div>
      <div class="tc-actions">
        ${canAssignTopic(key) && ps.length ? `<button class="btn sm" data-action="topic-assign" data-id="${key}">分配机构</button>` : ''}
        ${canAssign() ? `<button class="btn sm" data-action="topic-pick" data-id="${key}">归类条目</button>` : ''}
        ${x && canEditTopic(key) ? `<button class="icon-btn" data-action="edit-topic" data-id="${key}" title="编辑主题" aria-label="编辑主题">${icon.edit}</button>` : ''}
        <a class="tc-enter" href="#/topic/${key}">${x ? '进入专题' : '查看'}${icon.chevron}</a>
      </div>
    </div>
    <div class="tc-body">
      <div class="tc-main">
        <p class="tc-desc ${x?.description ? '' : 'none'}">${x ? esc(x.description || `还没有填写说明${x && canEditTopic(key) ? '，点右上角的铅笔补充研究方向或对应项目' : ''}`) : '还没有归到任何主题的条目。撰写人可以在条目的「编辑」里自己选主题，管理员也可以批量归类。'}</p>
        ${ps.length ? `<div class="stage-wrap">${stageBar(ps)}</div>` : '<p class="muted small">这个主题还没有条目</p>'}
        ${ps.length ? `<div class="tc-metrics">${metric('已交专利中心', count(isSubmitted))}${metric('受理 / 审查中', filed)}${metric('已完成', done)}${metric('附件', nFiles)}</div>` : ''}
      </div>
      <div class="tc-side">
        <div><div class="ov-k">组成人员</div><div class="tc-chips">${people.map(({ m, n }) =>
          `<span class="person-chip"${n ? '' : ' title="主题成员，还没有条目"'}>${avatar(m, 'xs')}${esc(m?.name || '已删除成员')}${x && leadsOf(x.id).has(m?.id) ? '<i>负责人</i>' : ''}${n ? `<b>${n}</b>` : ''}</span>`).join('') || '<span class="muted small">暂无</span>'}</div></div>
        ${org.list.length || S.agencies.length ? `<div><div class="ov-k">合作机构</div><div class="tc-chips">${org.list.map((o) => `<span class="tag org">${esc(o.name)} ${o.n} 篇</span>`).join('')}${org.none ? `<span class="tag">未分配 ${org.none} 篇</span>` : ''}${ps.length ? '' : '<span class="muted small">暂无</span>'}</div>
          ${def && org.none && canAssignTopic(key) ? `<button class="link-btn" data-action="topic-assign" data-id="${key}">把未分配的 ${org.none} 篇分给「${esc(def.name)}」</button>` : ''}</div>` : ''}
      </div>
    </div>
  </article>`;
}

// ======================= 专题页 =======================
function viewTopic(key, allNotices) {
  const x = IDX.topics.get(key);
  const ps = inTopic(key);
  const notices = allNotices.filter(({ p }) => topicKey(p) === key);
  const org = agencySplit(ps);
  const orgText = [...org.list.map((o) => `${o.name} ${o.n} 篇`), ...(org.none && S.agencies.length ? [`未分配 ${org.none} 篇`] : [])].join(' · ');
  const order = new Map(S.profiles.map((p, i) => [p.id, i]));
  // 只要在这个主题下有条目就列出来，不看「首页显示」
  const owners = [...group(ps, 'owner_id')].sort(([a], [b]) => (order.get(a) ?? 999) - (order.get(b) ?? 999));
  return `
    <div class="crumbs"><a href="#/">总览</a>${icon.chevron}<span class="clip">${esc(x?.name || '未分类条目')}</span></div>
    ${heroHtml(esc(x?.name || '未分类条目'),
      `${x?.description ? `<p class="hero-sub hero-desc">${esc(x.description)}</p>` : ''}<p class="hero-sub">共 ${ps.length} 篇 · ${owners.length} 位成员参与${orgText ? ` · ${esc(orgText)}` : ''}</p>`,
      `${canAssignTopic(key) && ps.length ? `<button class="btn on-dark" data-action="topic-assign" data-id="${key}">分配机构</button>` : ''}
       ${canAssign() ? `<button class="btn on-dark" data-action="topic-pick" data-id="${key}">归类条目</button>` : ''}
       ${x && canEditTopic(key) ? `<button class="btn on-dark" data-action="edit-topic" data-id="${key}">${icon.edit}${membersOn() ? '编辑 / 成员' : '编辑'}</button>` : ''}
       ${canCreate() ? `<button class="btn warm" data-action="new-patent" data-topic="${x ? key : ''}">${icon.plus}新建条目</button>` : ''}`,
      statsHtml(ps, key))}
    ${blockedHtml(ps, key)}
    ${attentionHtml(ps, notices, key)}
    ${feedHtml(ps)}
    <h2 class="sec-title accent-bar">成员进度</h2>
    <div class="member-grid">${owners.map(([id, l]) => memberCard(profile(id), l)).join('') || `<div class="empty">${x ? '这个主题还没有条目' : '所有条目都已归类'}</div>`}</div>`;
}

function stageBar(list) {
  if (!list.length) return '<div class="stagebar empty-bar"></div>';
  const segs = STAGES.map((s) => [s, list.filter((p) => p.stage === s.name).length]).filter(([, n]) => n);
  const other = list.filter((p) => !STAGES.some((s) => s.name === p.stage)).length;
  if (other) segs.push([{ name: '其他', color: '#868e96' }, other]);
  return `<div class="stagebar">${segs.map(([s, n]) =>
    `<i style="flex:${n};background:${s.color}" title="${esc(s.name)} ${n}"></i>`).join('')}</div>
    <div class="stage-legend">${segs.map(([s, n]) => `<span><i style="background:${s.color}"></i>${esc(s.name)} <b>${n}</b></span>`).join('')}</div>`;
}

// list：专题页、代理工作台传入限定范围且排好序的条目；keep：默认显示几篇
function memberCard(m, list = null, keep = 3) {
  const scoped = !!list;
  const partner = isPartner();
  if (!partner) list = (list || patentsOf(m.id)).slice().sort((a, b) => ts(a.created_at) - ts(b.created_at));   // 课题组这边始终按新建顺序
  const done = list.filter(isDone).length;
  const nNew = list.filter((p) => logic.pendingOf(p).length).length;
  const open = UI.expanded.has(m.id);
  return `<div class="card member-card ${open ? 'expanded' : ''}" data-card="${m.id}">
    <div class="mc-head">
      ${partner ? '<div class="mc-link">' : `<a class="mc-link" href="#/member/${m.id}">`}
        ${avatar(m, 'lg')}
        <div class="mc-who"><div class="mc-name">${esc(m.name)}${partner ? '' : ` <span class="role-tag">${esc(roleOf(m).label)}</span>`}</div>
          <div class="muted small">${list.length} 篇${done ? ` · <span class="good-text">已完成 ${done}</span>` : ''}${nNew ? ` · <span class="warn-text">${nNew} 篇意见待回复</span>` : ''}</div></div>
      ${partner ? '</div>' : '</a>'}
      ${!scoped && canDelMember(m) ? `<button class="icon-btn subtle mc-del" data-action="del-member" data-id="${m.id}" title="${m.id === S.me.id ? '注销我的账号' : '停用 / 删除账号'}">${icon.trash}</button>` : ''}
    </div>
    ${stageBar(list)}
    <ul class="mc-list">
      ${list.map((p, i) => `<li class="${i >= keep ? 'extra' : ''} ${isDone(p) ? 'done' : ''}"><a href="#/patent/${p.id}">
        <span class="mc-t">${isDone(p) ? `<span class="done-ic">${icon.check}</span>` : ''}${esc(p.title)}</span>
        <span class="mc-b">${dueAlertBadge(p)}${pendingBadge(p)}${noticeBadge(p)}</span>
        ${bar(p.progress, 'thin')}<span class="mc-p">${p.progress}%</span>${pill(p.stage, 'sm')}</a></li>`).join('')}
      ${!list.length ? '<li class="more">暂无条目</li>' : ''}
    </ul>
    ${list.length > keep ? `<button class="mc-more" data-action="toggle-card" data-id="${m.id}">
      <span class="when-closed">展开全部 ${list.length} 篇</span><span class="when-open">收起</span>${icon.down}</button>` : ''}
  </div>`;
}

// ======================= 个人页 =======================
function viewMember(m) {
  const list = patentsOf(m.id).slice().sort((a, b) => ts(a.created_at) - ts(b.created_at));
  const done = list.filter(isDone).length;
  const submitted = list.filter(isSubmitted).length;
  const self = m.id === S.me.id;
  const canNew = m.is_active && (can('edit_all') || (can('own') && self));
  const rows = list.map((p) => itemRow(p)).join('') || `<div class="empty">${scoped() && !self ? 'TA 没有你能看到的条目' : `还没有条目${canNew ? '，点击右上角「新建条目」添加' : ''}`}</div>`;
  return `
    <div class="crumbs"><a href="#/">总览</a>${icon.chevron}<span>${esc(m.name)}</span></div>
    <div class="page-head">
      <div class="person-head">${avatar(m, 'xl')}<div>
        <h1>${esc(m.name)} <span class="role-tag lg">${esc(roleOf(m).label)}</span>${m.is_active ? '' : '<span class="role-tag lg">已停用</span>'}</h1>
        <p class="muted">${list.length} 篇 · 已交专利中心 ${submitted}${done ? ` · <span class="good-text">已完成 ${done}</span>` : ''}${scoped() && !self ? ' · 只显示你能看到的条目' : ''}</p>
      </div></div>
      <div class="head-actions">
        ${canDelMember(m) ? `<button class="btn ghost danger-text" data-action="del-member" data-id="${m.id}">${icon.trash}${self ? '注销我的账号' : '停用 / 删除账号'}</button>` : ''}
        ${canNew ? `<button class="btn primary" data-action="new-patent" data-owner="${m.id}">${icon.plus}新建条目</button>` : ''}
      </div>
    </div>
    ${self ? requestsHtml() : ''}
    ${list.length ? `<div class="stage-wrap">${stageBar(list)}</div>` : ''}
    <div class="item-list">${rows}</div>`;
}

function itemRow(p) {
  const sub = firstEvent(p.id, 'submit');
  const op = lastOpinion(p);
  const partner = isPartner();
  return `<a class="card item-row ${isDone(p) ? 'done' : ''}" href="#/patent/${p.id}">
    <div class="ir-main">
      <div class="ir-title">${esc(p.title)} ${doneBadge(p)}${dueAlertBadge(p)}${pendingBadge(p)}${noticeBadge(p)}</div>
      <div class="ir-meta"><span class="tag">${esc(p.kind)}</span>${partner ? who(profile(p.owner_id)) : ''}${topicOf(p) ? `<span class="topic-tag" style="--tc:${safeColor(topicOf(p).color)}">${esc(topicOf(p).name)}</span>` : ''}${!partner && p.agency_id ? `<span class="tag org">${esc(agencyName(p.agency_id))}${p.agency_visible ? '' : ' · 未开放'}</span>` : ''}
        <span class="muted">更新于 ${relTime(p.updated_at)}</span>
        ${p.due_date ? `<span class="muted">· 截止 ${fmtDate(p.due_date)}</span>` : ''}${p.application_no ? `<span class="muted">· ${esc(p.application_no)}</span>` : ''}</div>
      ${op ? `<div class="ir-fb"><span class="ev-dot ${op.type === 'file' ? 'ev-advisor' : kindInfo(op.kind).cls}"></span><b>${fmtShort(itemDate(op))} ${esc(authorName(op.raw))}：</b>${esc(itemText(op))}</div>` : ''}
    </div>
    <div class="ir-prog">${bar(p.progress)}<span>${p.progress}%</span></div>
    <div class="ir-stage">${pill(p.stage)}</div>
    <div class="ir-dates">
      <div><span class="muted">提交</span> ${sub ? fmtDate(sub.happened_on) : '—'}</div>
      <div><span class="muted">意见</span> ${op ? fmtDate(itemDate(op)) : '—'}</div>
    </div>
    <div class="ir-files" title="文件数">${icon.clip}${filesOf(p.id).length}</div>
  </a>`;
}

// ======================= 代理机构工作台 =======================
// 只有开放给本机构的条目；没有成员卡片、统计和其他机构的任何信息
// 排序：已提交、修改中 → 受理、审查、答辩 → 已完成 → 还没提交；同一档里最近有动静的在前
const wsRank = (p) => { const f = flagOf(p); return f === 'done' ? 2 : ['filed', 'oa'].includes(f) ? 1 : isSubmitted(p) ? 0 : 3; };
const lastActive = (p) => Math.max(ts(p.updated_at), ...eventsOf(p.id).map((e) => ts(e.created_at)), ...filesOf(p.id).map((f) => ts(f.created_at)));
function bySubmission(list) {
  const key = new Map(list.map((p) => [p.id, [wsRank(p), lastActive(p)]]));
  return list.slice().sort((a, b) => key.get(a.id)[0] - key.get(b.id)[0] || key.get(b.id)[1] - key.get(a.id)[1]);
}
const WS_TABS = [
  ['all', '全部', () => true],
  ['wait', '待审', (p) => logic.awaitingReview(p) > 0],
  ['back', '已返回修改', (p) => flagOf(p) === 'revise'],
  ['filed', '已受理', (p) => ['filed', 'oa', 'done'].includes(flagOf(p))],
  ['due', '临期 / 逾期', isDueAlert],
];
function viewWorkspace(notices) {
  const groups = WS_TABS.map(([key, label, fn]) => ({ key, label, list: S.patents.filter(fn) }));
  const cur = groups.find((g) => g.key === UI.wsTab) || groups[0];
  const list = bySubmission(cur.list);
  const hero = `<section class="hero-band band-navy">
      <canvas class="net-canvas" data-net data-theme="dark" data-density="0.6" aria-hidden="true"></canvas>
      <div class="hero-top"><div>
        <h1 class="hero-title">${esc(S.who.agency_name)} <span class="hero-en">WORKSPACE</span></h1>
        <p class="hero-sub">${today()} · 共 ${S.patents.length} 篇合作条目 · 点击卡片切换</p>
      </div></div>
      <div class="stats">${groups.map((g) => `<button class="stat ${g.key === cur.key ? 'on' : ''} ${g.list.length && g.key === 'wait' ? 'warn' : ''} ${g.list.length && g.key === 'due' ? 'due-alert' : ''}" data-action="ws-tab" data-tab="${g.key}">
        <div class="stat-v">${g.list.length}</div><div class="stat-k">${g.label}</div></button>`).join('')}</div>
    </section>`;
  // 点了某一类：直接列出这一类的条目
  if (cur.key !== 'all') return `${hero}
    <h2 class="sec-title accent-bar">${cur.label} <span class="count">${list.length}</span></h2>
    <div class="item-list" style="margin-top:0">${list.map((p) => itemRow(p)).join('') || `<div class="empty">${cur.key === 'wait' ? '没有等待审核的条目' : '这里还没有条目'}</div>`}</div>`;
  // 「全部」：和课题组的总览同一套版式。成员按各自最靠前的那篇排，卡片默认只露最相关的两篇
  return `${hero}${attentionHtml(S.patents, notices)}${feedHtml(S.patents)}
    <h2 class="sec-title accent-bar">成员进度</h2>
    <div class="member-grid">${[...group(list, 'owner_id')].map(([id, l]) => memberCard(profile(id) || { id, name: '已删除成员' }, l, 2)).join('')
      || '<div class="empty">还没有交给你们的条目</div>'}</div>`;
}

// ======================= 条目详情（支持局部刷新，不打断右侧文档阅读） =======================
// 审核人给的建议（阶段 / 截止日期 / 申请号），由撰写人或管理员一键采纳
const SUGGEST_FIELDS = ['stage', 'due_date', 'application_no'];
const suggestDiff = (p, s) => Object.fromEntries(SUGGEST_FIELDS.filter((k) => s?.[k] && String(p[k] || '').slice(0, 60) !== s[k]).map((k) => [k, s[k]]));
const latestSuggest = (p) => eventsOf(p.id).filter((e) => e.suggest).sort((a, b) => ts(b.created_at) - ts(a.created_at))[0];
function suggestHtml(e, p) {
  if (!e.suggest) return '';
  const s = e.suggest;
  const bits = [s.stage ? `阶段改为 ${pill(s.stage, 'sm')}` : '', s.due_date ? `截止日期 <b>${esc(s.due_date)}</b>` : '', s.application_no ? `申请号 <b>${esc(s.application_no)}</b>` : ''].filter(Boolean);
  const newest = latestSuggest(p) === e;
  const left = Object.keys(suggestDiff(p, s)).length;
  const act = !newest ? '' : !left ? '<span class="badge-ok">已采纳</span>'
    : canEdit(p) ? `<button class="btn sm" data-action="adopt" data-id="${e.id}">采纳</button>` : '<span class="muted">待采纳</span>';
  return `<div class="suggest"><span>建议：${bits.join('，')}</span>${act}</div>`;
}

// 撰写人看到的提醒：每一方的意见单独一行，分别回复或确认
function ownerNoticeHtml(p) {
  if (p.owner_id !== S.me.id) return '';
  const lanes = logic.pendingLanes(p);
  const ups = logic.updatesForOwner(p);
  return `${lanes.length ? `<div class="notice-bar mine">${icon.bell}<div class="nb-list">
      ${lanes.map(({ lane, items }) => `<div class="nb-row"><span class="nb-text">${whoOf(items[0].raw)} 有 <b>${items.length}</b> 条新意见：${esc(itemText(items[0]))}</span>
        <button class="btn sm" data-action="reply-lane" data-id="${p.id}" data-lane="${esc(lane)}">回复</button>
        <button class="btn sm ghost" data-action="ack" data-id="${p.id}" data-lane="${esc(lane)}">知道了</button></div>`).join('')}
    </div></div>` : ''}
    ${ups.length ? `<div class="notice-bar">${icon.bell}<span>${whoOf(ups[0].raw)} 更新了这篇：${esc(noticeSummary(ups))}${ups[0].raw.content ? `（${esc(ups[0].raw.content.slice(0, 60))}）` : ''}</span>
      <button class="btn sm" data-action="ack" data-id="${p.id}" data-lane="sys">知道了</button></div>` : ''}`;
}

function agencyLineHtml(p) {
  const bits = [];
  if (topicsOn() && S.topics.length) {
    bits.push(`<div class="ol-item"><span class="ov-k">所属主题</span>${topicOf(p) ? topicTag(topicOf(p)) : `<a class="muted" href="#/topic/${NO_TOPIC}">未分类</a>`}</div>`);
  }
  if (!isPartner() && (p.agency_id || S.agencies.length)) {
    bits.push(`<div class="ol-item"><span class="ov-k">合作机构</span>${p.agency_id
      ? `<b>${esc(agencyName(p.agency_id))}</b><span class="vis ${p.agency_visible ? 'shared' : ''}">${p.agency_visible ? '已开放' : '暂未开放'}</span>
         ${canEdit(p) || canAssignItem(p) ? `<button class="link-btn" data-action="toggle-open" data-id="${p.id}">${p.agency_visible ? '暂停开放' : '开放'}</button>` : ''}`
      : '<span class="muted">未分配</span>'}
      ${canAssignItem(p) ? `<button class="link-btn" data-action="assign" data-id="${p.id}">${p.agency_id ? '调整' : '分配'}</button>` : ''}</div>`);
  }
  if (p.application_no) bits.push(`<div class="ol-item"><span class="ov-k">申请号 / 登记号</span><b>${esc(p.application_no)}</b></div>`);
  return bits.length ? `<div class="card ov-line">${bits.join('')}</div>` : '';
}

function detailTopHtml(p) {
  const owner = profile(p.owner_id);
  const editable = canEdit(p);
  const partner = isPartner();
  const sub = firstEvent(p.id, 'submit');
  const op = lastOpinion(p);
  const notices = logic.noticesFor(p);
  const stageOpts = `${STAGES.some((s) => s.name === p.stage) ? '' : `<option selected>${esc(p.stage)}</option>`}${STAGES.map((s) => `<option ${s.name === p.stage ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}`;
  const name = esc(owner?.name || '已删除成员');

  let note = '';
  if (partner) note = `<div class="readonly-note review">你可以对这篇条目提出意见、上传批注文件，也可以建议调整阶段；提交后 ${name} 会收到提醒</div>`;
  else if (!editable && can('comment')) note = `<div class="readonly-note review">审核模式 · 你可以对 ${name} 的这篇条目提出意见、批注，或上传批注文件；不能修改条目本身</div>`;
  else if (!editable) note = `<div class="readonly-note">只读 · 这是 ${name} 的条目，你可以查看和下载文件</div>`;
  const blocked = !partner && isBlocked(p) && (p.agency_id || activeAgencies().length);

  return `
    <div class="crumbs"><a href="#/">${partner ? '工作台' : '总览'}</a>${icon.chevron}${partner ? '' : `${topicOf(p) ? `<a class="crumb-topic" href="#/topic/${p.topic_id}">${esc(topicOf(p).name)}</a>${icon.chevron}` : ''}${owner ? `<a href="#/member/${owner.id}">${name}</a>` : `<span>${name}</span>`}${icon.chevron}`}<span class="clip">${esc(p.title)}</span></div>
    <div class="page-head detail-head">
      <div>
        <div class="tags"><span class="tag">${esc(p.kind)}</span>${pill(p.stage)}${dueAlertBadge(p)}${pendingBadge(p)}</div>
        <h1 class="detail-title">${esc(p.title)}</h1>
        <p class="muted">撰写人 ${name} · 创建于 ${fmtDate(p.created_at)} · 更新于 ${relTime(p.updated_at)}</p>
      </div>
      ${editable ? `<div class="head-actions">
        <button class="btn" data-action="edit-patent" data-id="${p.id}">${icon.edit}编辑</button>
        <button class="btn ghost danger-text" data-action="del-patent" data-id="${p.id}">${icon.trash}删除</button></div>` : ''}
    </div>

    <div class="card overview">
      <div class="ov-cell ov-prog">
        <div class="ov-k">撰写进度</div>
        <div class="ov-prog-row">
          ${editable
            ? `<input type="range" min="0" max="100" step="5" value="${p.progress}" data-change="progress" data-id="${p.id}" style="--v:${p.progress}%">`
            : bar(p.progress)}
          <span class="ov-big" data-progress-label>${p.progress}%</span>
        </div>
      </div>
      <div class="ov-cell"><div class="ov-k">当前阶段</div>
        ${editable ? `<select class="stage-select" data-change="stage" data-id="${p.id}">${stageOpts}</select>` : pill(p.stage)}</div>
      <div class="ov-cell"><div class="ov-k">首次提交</div><div class="ov-v">${sub ? fmtDate(sub.happened_on) : '—'}</div></div>
      <div class="ov-cell"><div class="ov-k">最近意见</div><div class="ov-v">${op ? fmtDate(itemDate(op)) : '—'}</div></div>
      <div class="ov-cell"><div class="ov-k">截止日期</div><div class="ov-v">${p.due_date ? `${fmtDate(p.due_date)}${dueAlertBadge(p)}` : '—'}</div></div>
    </div>
    ${agencyLineHtml(p)}
    ${isDone(p) ? `<div class="done-bar">${icon.check}<span>该条目已完成（${esc(p.stage)}）</span></div>` : ''}
    ${ownerNoticeHtml(p)}
    ${notices.length ? `<div class="notice-bar">${icon.bell}<span>${notices[0].kind === 'await' ? `这篇正在等待审核（${esc(p.stage)}）。` : `在你上次处理之后有 <b>${notices.length}</b> 条新动态：${esc(noticeSummary(notices))}。`}留下意见后会自动标为已处理。</span>
      <button class="btn sm" data-action="dismiss" data-id="${p.id}">标为已处理</button></div>` : ''}
    ${blocked ? `<div class="notice-bar">${icon.bell}<span>这篇已交专利中心，但${p.agency_id ? `还没开放给「${esc(agencyName(p.agency_id))}」，对方看不到。` : `还没分配合作机构，代理看不到。${canAssign() ? '' : '请管理员分配。'}`}</span>
      ${p.agency_id ? (editable ? `<button class="btn sm" data-action="toggle-open" data-id="${p.id}">开放</button>` : '')
        : canAssignItem(p) ? `<button class="btn sm" data-action="assign" data-id="${p.id}">分配</button>` : ''}</div>` : ''}
    ${note}
    ${p.description ? `<div class="card desc"><div class="ov-k">说明${S.agencies.length ? '（仅课题组可见）' : ''}</div><div class="desc-text">${esc(p.description)}</div></div>` : ''}`;
}

function detailTimelineHtml(p) {
  const evs = eventsOf(p.id);
  const nIds = new Set(logic.noticesFor(p).map((x) => x.id));
  const states = new Map(logic.opinionsOf(p).map((it) => [it.id, logic.opinionState(it, p)]));
  const mine = p.owner_id === S.me.id;
  const attached = group(filesOf(p.id).filter((f) => f.event_id), 'event_id');
  return evs.map((e) => {
    const k = kindInfo(e.kind);
    const fresh = nIds.has(e.id) ? '<span class="badge-notice">新动态</span>' : '';
    const del = canDelEvent(e, p) ? `<button class="icon-btn subtle" data-action="del-event" data-id="${e.id}" title="删除记录">${icon.trash}</button>` : '';
    if (SYSTEM_KINDS[e.kind]) {
      const m = e.kind === 'stage' && /^(.+) → (.+)$/.exec(e.content);
      return `<li class="tl-item system"><span class="ev-dot ${k.cls}"></span><div class="tl-body"><div class="tl-top">
        <span class="muted">${fmtDate(e.happened_on)} ${e.author_id || e.author_name ? esc(authorName(e)) : '系统'}</span>
        ${m ? `<span class="muted">把阶段从 ${esc(m[1])} 改为</span>${pill(m[2], 'sm')}` : `<span class="muted">${esc(e.content)}</span>`}${fresh}
        ${del ? `<span class="tl-actions">${del}</span>` : ''}</div></div></li>`;
    }
    const state = states.get(e.id);
    const files = (attached.get(e.id) || []).slice().reverse();   // 按上传先后
    return `<li class="tl-item ${state ? 'from-other' : ''} ${nIds.has(e.id) ? 'is-notice' : ''}">
      <span class="ev-dot ${k.cls}"></span>
      <div class="tl-body">
        <div class="tl-top"><b>${k.label}</b>${whoOf(e)}<span class="muted">${fmtDate(e.happened_on)}</span>${visTag(e, p)}
          ${state === 'pending' ? (mine ? '<span class="badge-new">新</span>' : '<span class="badge-wait">待回复</span>') : ''}${fresh}
          ${del ? `<span class="tl-actions">
            ${canEditEvent(e, p) ? `<button class="icon-btn" data-action="edit-event" data-id="${e.id}" title="编辑记录">${icon.edit}</button>` : ''}${del}
          </span>` : ''}</div>
        ${e.content ? `<div class="tl-content">${esc(e.content)}</div>` : ''}
        ${files.length ? `<div class="tl-files">${files.map((f) => `<button data-action="pv-file" data-id="${f.id}" title="预览 ${esc(f.name)}">${icon.clip}${esc(f.name)}</button>`).join('')}</div>` : ''}
        ${suggestHtml(e, p)}
      </div></li>`;
  }).join('') || '<li class="empty small">还没有记录</li>';
}

function detailFilesListHtml(p, pvId) {
  const nIds = new Set(logic.noticesFor(p).map((x) => x.id));
  const fresh = new Set(p.owner_id === S.me.id ? logic.pendingOf(p).map((x) => x.id) : []);
  const evOf = new Map(eventsOf(p.id).map((e) => [e.id, e]));
  return filesOf(p.id).map((f) => {
    const ev = evOf.get(f.event_id);
    const isNew = nIds.has(f.id) || fresh.has(f.id) || nIds.has(f.event_id) || fresh.has(f.event_id);
    const note = f.note || (ev ? `随「${kindInfo(ev.kind).label}」提交` : '');
    return `<li class="file-item ${f.id === pvId ? 'on' : ''}">
      <button class="file-pick" data-action="pv-file" data-id="${f.id}" title="预览">
        <span class="ftype ${typeLabel(f.name).cls}">${esc(typeLabel(f.name).text)}</span>
        <span class="file-main"><span class="file-name">${esc(f.name)}</span>
          <span class="muted small">${isNew ? '<span class="badge-notice">新</span> ' : ''}${visTag(f, p)}${fmtSize(f.size)} · ${esc(authorName(f))} · ${relTime(f.created_at)}${note ? ` · ${esc(note)}` : ''}</span></span>
      </button>
      <span class="file-actions">
        ${canDelFile(f, p) ? `<button class="icon-btn" data-action="edit-file" data-id="${f.id}" title="修改备注${!isPartner() && p.agency_id && !f.agency_id ? ' / 可见范围' : ''}">${icon.edit}</button>` : ''}
        <button class="icon-btn" data-action="dl-file" data-id="${f.id}" title="下载">${icon.download}</button>
        ${canDelFile(f, p) ? `<button class="icon-btn subtle" data-action="del-file" data-id="${f.id}" title="删除">${icon.trash}</button>` : ''}
      </span>
    </li>`;
  }).join('') || '<li class="empty small">还没有文件</li>';
}

function resolvePvFile(p) {
  const fs = filesOf(p.id);
  let pvId = UI.preview[p.id];
  if (!fs.some((f) => f.id === pvId)) pvId = (fs.find((f) => previewKind(f.name)) || fs[0])?.id;
  return { fs, pvId, pvFile: fs.find((f) => f.id === pvId) || null };
}

// ---- 可见范围 ----
// 默认值：备注只给内部；回复代理，或回复一条代理也看得到的意见 → 共享；其余（含老师批注）看这篇有没有开放
function defaultVis(p, kind, lanes = []) {
  if (lanes.length) {
    const on = new Set(lanes);
    return logic.pendingOf(p).some((it) => on.has(it.lane) && (it.agency || it.raw.visibility === 'shared')) ? 'shared' : 'internal';
  }
  if (kind === 'note') return 'internal';
  return p.agency_visible || (kind === 'submit' && canEdit(p)) ? 'shared' : 'internal';
}
// 单独上传文件时按阶段猜：已经在和专利中心往来的给对方看，还在内部写的不给
const defaultFileVis = (p) => {
  const lanes = replyLanes(p);
  if (lanes.length) return defaultVis(p, '', lanes);
  return p.agency_visible && SUBMITTED_FLAGS.includes(flagOf(p)) ? 'shared' : 'internal';
};
function visSelect(p, name, value) {
  const org = agencyName(p.agency_id);
  const later = p.agency_visible ? '' : canEdit(p) && name === 'visibility' ? '（同时开放这篇）' : '（开放后）';
  return `<select name="${name}" data-vis title="谁能看到"><option value="shared" ${value === 'shared' ? 'selected' : ''}>${esc(org)}可见${later}</option>
    <option value="internal" ${value === 'internal' ? 'selected' : ''}>仅内部可见</option></select>`;
}

// 撰写人有未处理的意见时，选这次在回复谁
function replySlotHtml(p) {
  const lanes = p.owner_id === S.me.id ? logic.pendingLanes(p) : [];
  if (!lanes.length) return '';
  const on = new Set(replyLanes(p));
  return `<div class="reply-slot"><span>${lanes.length > 1 ? '这次在回复谁（可多选，没选的会继续提醒）' : '回复'}</span>
    ${lanes.map(({ lane, items }) => `<button type="button" class="reply-chip ${on.has(lane) ? 'on' : ''}" aria-pressed="${on.has(lane)}" data-action="toggle-reply" data-id="${p.id}" data-lane="${esc(lane)}">
      ${on.has(lane) ? icon.check : ''}${esc(items[0].agency ? agencyName(items[0].agency) : authorName(items[0].raw))}</button>`).join('')}</div>`;
}

function composerHtml(p) {
  const kinds = kindsFor(p);
  const mine = p.owner_id === S.me.id;
  const editable = canEdit(p);
  const partner = isPartner();
  const defKind = mine ? (logic.pendingOf(p).length ? 'revise' : 'submit') : partner ? 'feedback' : kinds.includes('advisor') ? 'advisor' : kinds[0];
  const stageOpts = (none, sel) => `<option value="">${none}</option>${STAGES.map((s) => `<option ${s.name === sel ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}`;
  return `<form class="event-form" data-form="add-event" data-id="${p.id}">
    <div data-reply-slot>${replySlotHtml(p)}</div>
    <div class="ef-row">
      <select name="kind" data-change="event-kind">${kinds.map((k) => `<option value="${k}" ${k === defKind ? 'selected' : ''}>${EVENT_KINDS[k].label}</option>`).join('')}</select>
      <input type="date" name="happened_on" value="${today()}" required>
      <span data-vis-slot>${recordVisHtml(p, defKind)}</span>
    </div>
    <textarea name="content" rows="2" placeholder="${mine ? '内容：提交了哪些材料 / 收到的意见 / 修改说明…' : partner ? '审核意见，会提醒撰写人' : '意见 / 批注内容，会同步显示在撰写人的进展记录和首页'}"></textarea>
    <div class="ef-attach">
      <label class="ef-attach-btn">${icon.clip}<span>顺手附带文件</span><input type="file" name="attach" multiple hidden data-change="ev-attach"></label>
      <span class="ef-attach-name" data-attach-name></span>
      <button type="button" class="icon-btn" data-action="clear-attach" title="移除附件" hidden style="width:22px;height:22px">${icon.x}</button>
    </div>
    ${editable ? '' : `<details class="ef-suggest"><summary>建议调整阶段${partner ? ' / 申请号' : ''} / 截止日期（可选）</summary><div class="ef-row">
      <label class="inline muted small">阶段改为 <select name="s_stage">${stageOpts('不建议', '')}</select></label>
      <label class="inline muted small">截止日期 <input type="date" name="s_due"></label>
      ${partner ? '<label class="inline muted small">申请号 <input name="s_no" maxlength="60" placeholder="受理后填写"></label>' : ''}
      </div><p class="muted small">由撰写人或管理员确认后生效</p></details>`}
    <div class="ef-row">
      ${editable ? `<label class="inline muted small">同时把阶段改为
        <select name="stage_sync">${stageOpts('不变', stageByFlag(EVENT_KINDS[defKind].flag))}</select></label>` : '<span></span>'}
      <button class="btn primary sm" type="submit">${icon.send}${mine ? '添加记录' : '提交意见'}</button>
    </div>
  </form>`;
}

function viewPatent(p) {
  const { fs, pvId, pvFile } = resolvePvFile(p);
  return `
    <div data-detail-page="${p.id}">
      <div data-detail-top>${detailTopHtml(p)}</div>
      <div class="detail-grid ${UI.widePv ? 'wide-pv' : ''}" data-detail-grid>
        <section class="card">
          <h2 class="sec-title in-card">进展记录 <span class="count" data-ev-count>${eventsOf(p.id).length}</span></h2>
          ${canAddEvent(p) ? composerHtml(p) : ''}
          <ul class="timeline" data-timeline>${detailTimelineHtml(p)}</ul>
        </section>

        <section class="card files-card">
          <div class="card-head-row">
            <h2 class="sec-title in-card">文件 <span class="count" data-files-count>${fs.length}</span></h2>
            <button class="icon-btn ${UI.widePv ? 'active' : ''}" data-action="pv-wide" title="${UI.widePv ? '切换回左右分栏' : '切换为宽屏预览'}">${icon.wide}</button>
          </div>
          <div data-pv-slot>${pvFile ? pvBoxHtml(pvFile) : ''}</div>
          ${canUpload(p) ? `<label class="dropzone" data-drop="${p.id}">
            <input type="file" multiple data-change="upload" data-id="${p.id}" hidden>
            ${icon.upload}<span data-drop-label>点击或拖拽文件上传${canEdit(p) ? '' : '（批注文件）'}</span>
            <span class="muted small">单个文件 ≤ ${cfg.MAX_FILE_MB} MB</span>
            <div class="upload-prog" hidden><div class="upload-prog-bar"></div></div>
          </label>
          <div class="file-opts"><input class="file-note" placeholder="文件备注（可选，例如：说明书 v3 / 批注版）" data-file-note>
            <span data-file-vis-slot>${fileVisHtml(p)}</span></div>` : ''}
          <ul class="file-list" data-file-list>${detailFilesListHtml(p, pvId)}</ul>
        </section>
      </div>
    </div>`;
}
const recordVisHtml = (p, kind) => (!isPartner() && p.agency_id ? visSelect(p, 'visibility', defaultVis(p, kind, replyLanes(p))) : '');
const fileVisHtml = (p) => (!isPartner() && p.agency_id ? visSelect(p, 'file_visibility', defaultFileVis(p)) : '');

// 详情页局部更新：不破坏右侧预览框及其阅读滚动位置，也不清掉正在输入的内容
function refreshDetailSoft(pid) {
  const wrap = root.querySelector(`[data-detail-page="${pid}"]`);
  const p = patent(pid);
  if (!wrap || !p) return false;
  const set = (sel, html) => { const el = wrap.querySelector(sel); if (el) el.innerHTML = html; };
  set('[data-detail-top]', detailTopHtml(p));
  set('[data-timeline]', detailTimelineHtml(p));
  set('[data-ev-count]', eventsOf(p.id).length);
  refreshReply(p);

  const { fs, pvId, pvFile } = resolvePvFile(p);
  set('[data-files-count]', fs.length);
  set('[data-file-list]', detailFilesListHtml(p, pvId));

  const slot = wrap.querySelector('[data-pv-slot]');
  const curBox = slot?.querySelector('[data-pv]');
  if (!pvFile) {
    if (slot) slot.innerHTML = '';
  } else if (!curBox) {
    slot.innerHTML = pvBoxHtml(pvFile);
    fillPreview(slot.querySelector('[data-pv]'), pvFile);
  } else if (curBox.dataset.pv !== pvFile.id) {
    mountPreview(curBox, pvFile);
  } else {
    // 仅刷新工具栏（如文件总数变更），保留已渲染的文档/PDF 视图与滚动位置
    const head = curBox.querySelector('.pv-head');
    if (head) head.innerHTML = pvHeadHtml(pvFile, false, curBox.dataset.subKind || previewKind(pvFile.name));
  }
  return true;
}
// 回复对象、合作机构或开放状态变了：选择条和「可见范围」跟着更新（用户手动选过的值保留）
function refreshReply(p) {
  const wrap = root.querySelector(`[data-detail-page="${p.id}"]`);
  const form = wrap?.querySelector('[data-form=add-event]');
  if (form) form.querySelector('[data-reply-slot]').innerHTML = replySlotHtml(p);
  const slots = [['[data-vis-slot]', form && recordVisHtml(p, form.kind.value)], ['[data-file-vis-slot]', fileVisHtml(p)]];
  for (const [sel, html] of slots) {
    const slot = wrap?.querySelector(sel);
    if (!slot) continue;
    const old = slot.querySelector('select');
    const keep = old?.dataset.touched ? old.value : null;
    slot.innerHTML = html;
    const now = slot.querySelector('select');
    if (keep && now) { now.value = keep; now.dataset.touched = '1'; }
  }
}

// ---------- 文件预览 ----------
// activeKind 是框里正在显示的内容：看压缩包时是包内那个文件的类型，只影响缩放按钮；
// 「新标签页打开」针对的始终是文件本身
function pvHeadHtml(f, full, activeKind = previewKind(f.name)) {
  const files = filesOf(f.patent_id);
  const i = files.findIndex((x) => x.id === f.id);
  const t = typeLabel(f.name);
  return `<span class="ftype ${t.cls}">${esc(t.text)}</span>
    <span class="pv-name" title="${esc(f.name)}">${esc(f.name)}</span>
    ${files.length > 1 ? `<span class="pv-nav">
      <button class="icon-btn" data-action="pv-step" data-d="-1" title="上一个文件 (←)">${icon.back}</button>
      <span class="pv-count">${i + 1} / ${files.length}</span>
      <button class="icon-btn" data-action="pv-step" data-d="1" title="下一个文件 (→)">${icon.chevron}</button></span>` : ''}
    <span class="pv-zoom ${activeKind === 'pdf' || !activeKind ? 'off' : ''}" title="缩放">
      <button class="icon-btn" data-action="pv-zoom" data-d="-1" title="缩小">−</button>
      <button class="pv-zl" data-action="pv-zoom" data-d="0" title="恢复 100%">${Math.round(UI.zoom * 100)}%</button>
      <button class="icon-btn" data-action="pv-zoom" data-d="1" title="放大">+</button></span>
    ${opensInTab(f.name) ? `<button class="icon-btn" data-action="pv-open" data-id="${f.id}" title="在新标签页打开">${icon.external}</button>` : ''}
    ${full ? '' : `<button class="icon-btn" data-action="pv-full" title="全屏预览">${icon.expand}</button>`}
    <button class="icon-btn" data-action="dl-file" data-id="${f.id}" title="下载">${icon.download}</button>`;
}

function pvBoxHtml(f, full = false) {
  return `<div class="pv-box ${full ? 'full' : ''}" data-pv="${f.id}">
    <div class="pv-head">${pvHeadHtml(f, full)}</div>
    <div class="pv-body" style="--pvz:${UI.zoom};${full ? '' : `--pvh:${UI.pvHeight}px`}"><div class="pv-msg">加载预览…</div></div>
    ${full ? '' : '<div class="pv-resizer" data-pv-resize title="上下拖动调整预览高度"><i></i><span>拖动调高</span><i></i></div>'}
  </div>`;
}

// 在同一个预览框里换文件（不重绘整页）
function mountPreview(box, f) {
  box.dataset.pv = f.id;
  box.dataset.subKind = previewKind(f.name) || '';
  box.querySelector('.pv-head').innerHTML = pvHeadHtml(f, box.classList.contains('full'));
  fillPreview(box, f);
}

async function fillPreview(box, file, force = false) {
  const body = box.querySelector('.pv-body');
  const kind = previewKind(file.name);
  if (!kind) {
    body.innerHTML = `<div class="pv-msg">该格式暂不支持在线预览<br><span class="small">支持 PDF、Word（.docx / .doc）、压缩包（.zip）、图片、文本</span></div>`;
    return;
  }
  if (!force && !UI.pvForce.has(file.id) && file.size > PREVIEW_AUTO_MB * 1024 * 1024) {
    body.innerHTML = `<div class="pv-msg">文件较大（${fmtSize(file.size)}）<br><button class="btn sm" data-action="pv-load" data-id="${file.id}">加载预览</button></div>`;
    return;
  }
  body.innerHTML = `<div class="pv-msg"><div class="spinner sm"></div>加载预览…</div>`;
  try {
    const node = await buildPreview(file, () => api.fileBlob(file), {
      onKind(subKind) {
        if (!box.isConnected || box.dataset.pv !== file.id) return;
        box.dataset.subKind = subKind || '';
        const z = box.querySelector('.pv-zoom');
        if (z) z.classList.toggle('off', subKind === 'pdf' || !subKind);
      },
    });
    if (!box.isConnected || box.dataset.pv !== file.id) return;
    body.replaceChildren(node);
  } catch (e) {
    if (box.isConnected) body.innerHTML = `<div class="pv-msg">无法预览：${esc(e.message || e)}</div>`;
  }
}

function afterRender() {
  mountNetCanvases(root);
  const box = root.querySelector('[data-pv]');
  if (box) {
    const f = S.files.find((x) => x.id === box.dataset.pv);
    if (f) fillPreview(box, f);
  }
}

// 底部拖拽条调高（解决 PDF iframe 遮挡原生 resize 的问题）
document.addEventListener('pointerdown', (e) => {
  const handle = e.target.closest('[data-pv-resize]');
  if (!handle) return;
  const box = handle.closest('.pv-box');
  const body = box?.querySelector('.pv-body');
  if (!body) return;
  e.preventDefault();
  handle.classList.add('dragging');
  const startY = e.clientY;
  const startH = body.getBoundingClientRect().height;
  const iframes = box.querySelectorAll('iframe');
  iframes.forEach((f) => { f.style.pointerEvents = 'none'; });

  const onMove = (ev) => {
    const h = clamp(Math.round(startH + (ev.clientY - startY)), 260, Math.min(900, Math.round(window.innerHeight * 0.88)));
    UI.pvHeight = h;
    body.style.setProperty('--pvh', `${h}px`);
  };
  const onUp = () => {
    handle.classList.remove('dragging');
    iframes.forEach((f) => { f.style.pointerEvents = ''; });
    localStorage.setItem('pt_pv_height', UI.pvHeight);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
});

// ======================= 全部条目（支持排序 + 导出 CSV + 截止日期） =======================
const NO_FILTER = { q: '', owner: '', stage: '', kind: '', flag: '', agency: '', topic: '' };
const F = { ...NO_FILTER, sort: 'default', dir: 1 };
const FLAGS = [
  ['submitted', '已交专利中心', isSubmitted],
  ['filed', '受理 / 审查中', (p) => ['filed', 'oa'].includes(flagOf(p))],
  ['done', '已完成', isDone],
  ['notdone', '未完成', (p) => !isDone(p)],
  ['pending', '意见待回复', (p) => logic.pendingOf(p).length > 0],
  ['due', '临期 / 逾期', isDueAlert],
  ['blocked', '已提交但代理看不到', isBlocked],
];
const flagOk = (p) => { const f = FLAGS.find(([k]) => k === F.flag); return !f || f[2](p); };
const hasFilters = () => Object.keys(NO_FILTER).some((k) => F[k]);

const showTopics = () => topicsOn() && S.topics.length > 0;
function filteredPatents() {
  const order = new Map(S.profiles.map((p, i) => [p.id, i]));
  const q = F.q.trim().toLowerCase();
  const hit = (p) => [p.title, p.description, p.application_no, profile(p.owner_id)?.name, p.agency_id && agencyName(p.agency_id), topicOf(p)?.name]
    .some((x) => String(x || '').toLowerCase().includes(q));
  const list = S.patents.filter((p) => (!q || hit(p))
    && (!F.owner || p.owner_id === F.owner)
    && (!F.stage || p.stage === F.stage)
    && (!F.kind || p.kind === F.kind)
    && (!F.agency || (F.agency === '-' ? !p.agency_id : p.agency_id === F.agency))
    && (!F.topic || topicKey(p) === F.topic)
    && flagOk(p));

  // 空值永远排在最后，不受升降序影响
  const text = (get) => (a, b) => {
    const x = get(a) || ''; const y = get(b) || '';
    return !x || !y ? (x ? -1 : y ? 1 : 0) : x.localeCompare(y, 'zh-CN') * F.dir;
  };
  const num = (get) => (a, b) => (get(a) - get(b)) * F.dir;
  const by = {
    progress: num((p) => p.progress), stage: num((p) => stageRank(p.stage)), files: num((p) => filesOf(p.id).length),
    submit: text((p) => firstEvent(p.id, 'submit')?.happened_on), due: text((p) => p.due_date),
    owner: text((p) => profile(p.owner_id)?.name), agency: text((p) => p.agency_id && agencyName(p.agency_id)), topic: text((p) => topicOf(p)?.name),
  }[F.sort];
  return list.sort(by || ((a, b) => ((order.get(a.owner_id) ?? 0) - (order.get(b.owner_id) ?? 0)) || ts(a.created_at) - ts(b.created_at)));
}

function viewAll() {
  const sel = (key, opts, label) =>
    `<select data-filter="${key}"><option value="">${label}</option>${opts.map(([v, t]) => `<option value="${esc(v)}" ${F[key] === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  const owners = S.profiles.filter((p) => patentsOf(p.id).length || (!scoped() && boardMembers().includes(p)));
  const orgs = S.agencies.length > 0;
  const tops = showTopics();
  const sortTh = (key, label, cls = '') => {
    const on = F.sort === key;
    const sc = on ? (F.dir === 1 ? 'sort-asc' : 'sort-desc') : '';
    const arrow = on ? (F.dir === 1 ? '↑' : '↓') : '↕';
    return `<th class="sortable ${sc} ${cls}" data-action="sort-all" data-sort="${key}">${label}<span class="sort-ic">${arrow}</span></th>`;
  };
  return `
    <div class="page-head">
      <div><h1>全部条目</h1><p class="muted">共 ${S.patents.length} 条 · <span data-count></span></p></div>
      <div class="head-actions">
        <button class="btn" data-action="export-csv" title="导出当前筛选结果为 Excel CSV">${icon.export}导出表格</button>
        ${canCreate() ? `<button class="btn primary" data-action="new-patent">${icon.plus}新建条目</button>` : ''}
      </div>
    </div>
    <div class="filters">
      <label class="search">${icon.search}<input data-filter="q" placeholder="搜索名称、说明、撰写人、${tops ? '主题、' : ''}申请号" value="${esc(F.q)}"></label>
      ${tops ? sel('topic', [...myTopicList().map((x) => [x.id, x.name]), [NO_TOPIC, '未分类']], '全部主题') : ''}
      ${sel('owner', owners.map((p) => [p.id, p.name]), '全部撰写人')}
      ${sel('stage', STAGES.map((s) => [s.name, s.name]), '全部阶段')}
      ${sel('kind', KINDS.map((k) => [k, k]), '全部类型')}
      ${orgs ? sel('agency', [...S.agencies.map((a) => [a.id, a.name]), ['-', '未分配机构']], '全部机构') : ''}
      ${sel('flag', FLAGS.filter(([k]) => k !== 'blocked' || orgs), '全部状态')}
      <button class="btn ghost sm" data-action="clear-filters" ${hasFilters() ? '' : 'hidden'}>清空筛选</button>
    </div>
    <div class="card table-card"><table class="table ${tops ? 'with-topic' : ''}">
      <thead><tr>
        <th class="num">#</th>
        <th>名称</th>
        ${tops ? sortTh('topic', '主题') : ''}
        ${sortTh('owner', '撰写人')}
        ${sortTh('progress', '进度')}
        ${sortTh('stage', '阶段')}
        ${orgs ? sortTh('agency', '合作机构') : ''}
        ${sortTh('submit', '提交时间')}
        ${sortTh('due', '截止日期')}
        <th>最近意见</th>
        ${sortTh('files', '文件', 'num')}
      </tr></thead>
      <tbody data-table>${tableRows()}</tbody></table></div>`;
}

function tableRows() {
  const list = filteredPatents();
  const orgs = S.agencies.length > 0;
  const tops = showTopics();
  const none = '<span class="muted">—</span>';
  queueMicrotask(() => {
    const c = root.querySelector('[data-count]');
    if (c) c.textContent = `当前显示 ${list.length} 条`;
    const clr = root.querySelector('[data-action=clear-filters]');
    if (clr) clr.hidden = !hasFilters();
  });
  if (!list.length) return `<tr><td colspan="${9 + orgs + tops}" class="empty">没有匹配的条目</td></tr>`;
  return list.map((p, i) => {
    const sub = firstEvent(p.id, 'submit');
    const op = lastOpinion(p);
    return `<tr data-href="#/patent/${p.id}" class="${isDone(p) ? 'done' : ''}">
      <td class="num muted">${i + 1}</td>
      <td class="t-title">
        <span class="tag sm">${esc(p.kind)}</span>${isDone(p) ? `<span class="done-ic">${icon.check}</span>` : ''}<a class="t-title-link" href="#/patent/${p.id}">${esc(p.title)}</a> ${pendingBadge(p)}${noticeBadge(p)}
        ${p.application_no ? `<span class="t-sub">${esc(p.application_no)}</span>` : ''}
      </td>
      ${tops ? `<td class="t-topic">${topicOf(p) ? topicTag(topicOf(p)) : none}</td>` : ''}
      <td class="nowrap">${esc(profile(p.owner_id)?.name || '')}</td>
      <td class="t-prog">${bar(p.progress, 'thin')}<span>${p.progress}%</span></td>
      <td>${pill(p.stage)}</td>
      ${orgs ? `<td class="nowrap">${p.agency_id ? `${esc(agencyName(p.agency_id))}${p.agency_visible ? '' : ' <span class="vis">未开放</span>'}` : none}</td>` : ''}
      <td class="nowrap">${sub ? fmtDate(sub.happened_on) : none}</td>
      <td class="nowrap">${p.due_date ? dueAlertBadge(p) || fmtDate(p.due_date) : none}</td>
      <td class="t-fb">${op ? `<span class="nowrap">${fmtDate(itemDate(op))} · ${esc(authorName(op.raw))}</span><span class="muted fb-txt">${esc(itemText(op))}</span>` : none}</td>
      <td class="num">${filesOf(p.id).length || '<span class="muted">0</span>'}</td>
    </tr>`;
  }).join('');
}

// 以 = + - @ 开头的内容会被 Excel 当成公式执行，前面加单引号变成普通文本
const csvCell = (v) => {
  let s = String(v ?? '');
  if (typeof v !== 'number' && /^[\s\u200b\ufeff]*[=+\-@＝＋－＠\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
function exportCsv() {
  const list = filteredPatents();
  if (!list.length) return toast('当前没有可导出的条目', 'error');
  const orgs = S.agencies.length > 0;
  const cols = [
    ['序号', (p, i) => i + 1], ['类型', (p) => p.kind], ['名称', (p) => p.title],
    ...(showTopics() ? [['主题', (p) => topicOf(p)?.name || '']] : []), ['撰写人', (p) => profile(p.owner_id)?.name || ''],
    ['进度(%)', (p) => p.progress], ['阶段', (p) => p.stage],
    ...(orgs ? [['合作机构', (p) => (p.agency_id ? agencyName(p.agency_id) + (p.agency_visible ? '' : '（未开放）') : '')]] : []),
    ['申请号 / 登记号', (p) => p.application_no || ''],
    ['首次提交', (p) => firstEvent(p.id, 'submit')?.happened_on || ''], ['截止日期', (p) => p.due_date || ''], ['文件数', (p) => filesOf(p.id).length],
    ['最近意见', (p) => { const o = lastOpinion(p); return o ? `${fmtDate(itemDate(o))} ${authorName(o.raw)}：${itemText(o)}` : ''; }],
    ['说明', (p) => p.description || ''],
  ];
  const lines = [cols.map(([h]) => csvCell(h)), ...list.map((p, i) => cols.map(([, get]) => csvCell(get(p, i))))];
  const url = URL.createObjectURL(new Blob(['\uFEFF' + lines.map((l) => l.join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `专利进度_${today()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`已导出 ${list.length} 条记录`, 'ok');
}

// ======================= 管理 =======================
function viewAdmin(tab) {
  const tabs = [
    ...(can('manage') ? [['accounts', '账号', adminAccounts], ['roster', '人员名单', adminRoster], ['agencies', '合作机构', adminAgencies],
      ...(topicsOn() ? [['topics', '主题', adminTopics]] : []), ['roles', '角色与权限', adminRoles]] : []),
    ...(!can('manage') && isAnyLead() ? [['agencies', '合作机构', adminAgencies]] : []),
    ...(can('edit_all') ? [['trash', `回收站${S.trash.length ? ` ${S.trash.length}` : ''}`, adminTrash]] : []),
    ...(can('manage') ? [['settings', '设置', adminSettings]] : []),
  ];
  const cur = tabs.find(([k]) => k === tab) || tabs[0];
  if (tabs.length === 1) return `<div class="page-head"><div><h1>${cur[1]}</h1><p class="muted">修改后自动保存</p></div></div>${cur[2]()}`;
  return `<div class="page-head"><div><h1>管理</h1><p class="muted">修改后自动保存</p></div></div>
    <div class="tabs">${tabs.map(([k, l]) => `<a href="#/admin/${k}" class="${cur[0] === k ? 'on' : ''}">${l}</a>`).join('')}</div>${cur[2]()}`;
}

// 「身份」= 课题组里的某个角色，或某家合作机构的成员，用同一个下拉框选
const identityOf = (x) => (x.agency_id ? `agency:${x.agency_id}` : x.role);
const parseIdentity = (v) => (v.startsWith('agency:') ? { role: 'agency', agency_id: v.slice(7) } : { role: v, agency_id: null });
const identityLabel = (x) => (x.agency_id ? agencyName(x.agency_id) : roleOf(x).label);
function identitySelect(value, { orgs = true, attrs = '' } = {}) {
  const opt = (v, t) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(t)}</option>`;
  const list = S.agencies.filter((a) => a.is_active || value === `agency:${a.id}`);
  return `<select name="identity" ${attrs}><optgroup label="课题组">${S.roles.filter((r) => r.key !== 'agency').map((r) => opt(r.key, r.label)).join('')}</optgroup>
    ${orgs ? `<optgroup label="合作机构">${list.map((a) => opt(`agency:${a.id}`, a.name)).join('') || '<option disabled>先新建合作机构</option>'}</optgroup>` : ''}</select>`;
}

// 「老师」不再单独设角色：提醒管理员手动改，不自动升级（免得还挂在老师身份下的代理账号跟着变成管理员）
function oldTeacherHtml() {
  const role = IDX.roles.get('teacher');
  if (!role || !membersOn()) return '';
  const names = [...new Set([...S.profiles.filter((p) => p.role === 'teacher').map((p) => p.name), ...S.roster.filter((r) => r.role === 'teacher').map((r) => r.name)])];
  return `<div class="notice-bar">${icon.bell}<span>老师现在直接用「管理员」身份。${names.length
    ? `请把 ${esc(names.join('、'))} 改成管理员（如果是代理，改成对应的机构），还没注册的在「人员名单」里改；改完再到「角色与权限」删掉「${esc(role.label)}」。`
    : `「${esc(role.label)}」这个角色已经没人用，可以到 <a class="link" href="#/admin/roles">角色与权限</a> 删掉。`}</span></div>`;
}
function adminAccounts() {
  const rank = (p) => (p.is_active ? 0 : 2) + (p.agency_id ? 1 : 0);
  const list = S.profiles.slice().sort((a, b) => rank(a) - rank(b));
  return `${signupsHtml()}${oldTeacherHtml()}
    <div class="toolbar"><p class="muted small">「身份」决定能看什么、能做什么。选了合作机构的账号只能看到交给那家机构的条目。取消「首页显示」只是不显示成员卡片，条目仍在「全部条目」里。</p>
      <button class="btn primary" data-action="create-account">${icon.plus}新建账号</button></div>
    <div class="card table-card"><table class="table admin-table">
      <thead><tr><th></th><th>显示名</th><th>用户名</th><th>身份</th><th>首页显示</th><th>排序</th><th class="num">条目</th><th></th></tr></thead>
      <tbody>${list.map((p) => {
        const self = p.id === S.me.id;
        return `<tr data-profile="${p.id}" class="${p.is_active ? '' : 'off'}">
        <td>${avatar(p, 'sm')}</td>
        <td><input name="name" value="${esc(p.name)}"></td>
        <td class="muted nowrap">${esc(p.username || '—')}${p.is_active ? '' : ' <span class="status">已停用</span>'}</td>
        <td>${identitySelect(identityOf(p), { orgs: !self })}</td>
        <td>${p.agency_id ? '<span class="muted">—</span>' : `<input type="checkbox" name="show_on_board" ${p.show_on_board ? 'checked' : ''}>`}</td>
        <td>${p.agency_id ? '<span class="muted">—</span>' : `<input type="number" name="sort_order" value="${p.sort_order}" class="w-num">`}</td>
        <td class="num">${patentsOf(p.id).length || '<span class="muted">0</span>'}</td>
        <td class="nowrap">
          ${p.is_active ? `<button class="btn sm ghost" data-action="reset-pw" data-id="${p.id}">重置密码</button>` : `<button class="btn sm" data-action="enable-account" data-id="${p.id}">启用</button>`}
          ${self ? '' : `<button class="icon-btn subtle" data-action="del-member" data-id="${p.id}" title="停用 / 删除账号">${icon.trash}</button>`}</td>
      </tr>`;
      }).join('')}</tbody></table></div>`;
}

function adminRoster() {
  const list = S.roster.slice().sort((a, b) => (a.user_id ? 1 : 0) - (b.user_id ? 1 : 0) || String(a.created_at).localeCompare(String(b.created_at)));
  const status = (r) => {
    const acc = profile(r.user_id);
    if (acc) return `<span class="status ok">已注册</span> <a href="${acc.agency_id ? '#/admin/accounts' : `#/member/${acc.id}`}" class="muted small">${esc(acc.username || '')}${acc.name === r.name ? '' : ` · 显示名 ${esc(acc.name)}`}</a>`;
    if (r.locked) return '<span class="status lock">已锁定</span> <span class="muted small">不能自助注册</span>';
    return r.agency_id ? '<span class="status">待开通</span> <span class="muted small">只能由管理员开通</span>' : '<span class="status">未注册</span>';
  };
  return `${signupsHtml()}
    <div class="card roster-add">
      <form class="roster-form" data-form="roster-add">
        <input name="name" placeholder="姓名" required>
        <input name="aliases" placeholder="别名（可选，多个用逗号或空格分隔）">
        ${identitySelect('student')}
        <button class="btn primary" type="submit">${icon.plus}加入名单</button>
        <button class="btn" type="button" data-action="roster-import">批量导入</button>
      </form>
      <p class="muted small">课题组成员可以在登录页自己「注册账号」（输入姓名或任一别名即可匹配），也可以点「开通账号」由你直接设置用户名和密码。代理机构的人只能由你开通。账号被删除后，名单记录会自动锁定，防止对方自己重新注册。</p>
    </div>
    <div class="card table-card"><table class="table admin-table">
      <thead><tr><th>姓名</th><th>别名</th><th>身份</th><th>状态</th><th></th></tr></thead>
      <tbody>${list.map((r) => `<tr data-roster="${r.id}">
          <td><input name="name" value="${esc(r.name)}"></td>
          <td><input name="aliases" value="${esc(r.aliases.join('，'))}" placeholder="无"></td>
          <td>${r.user_id ? `<span class="nowrap">${esc(identityLabel(profile(r.user_id) || r))} <a class="link small" href="#/admin/accounts" title="已注册的人在「账号」里改身份">修改</a></span>` : identitySelect(identityOf(r))}</td>
          <td class="nowrap">${status(r)}</td>
          <td class="nowrap">${r.user_id ? '' : `${r.locked ? `<button class="btn sm ghost" data-action="unlock-roster" data-id="${r.id}">解除锁定</button>` : ''}
            <button class="btn sm" data-action="create-account" data-roster="${r.id}">开通账号</button>
            <button class="icon-btn subtle" data-action="del-roster" data-id="${r.id}" title="移出名单">${icon.trash}</button>`}</td>
        </tr>`).join('') || '<tr><td colspan="5" class="empty">名单为空</td></tr>'}</tbody></table></div>`;
}

function adminAgencies() {
  const mgr = can('manage');
  const people = (id) => S.profiles.filter((p) => p.agency_id === id);
  const items = (id) => S.patents.filter((p) => p.agency_id === id);
  const blocked = S.patents.filter((p) => canAssignItem(p) && isBlocked(p)).length;
  return `
    <div class="card perm-help">
      <b>怎么用</b>
      <ol>
        <li>新建合作机构，可以顺便给对接人开账号，把用户名和初始密码告诉对方。${mgr ? '对方已经有账号的，在「账号」里把「身份」改成这家机构。' : ''}</li>
        <li>点「分配条目」，把交给这家机构的条目选上。没分配的条目，任何代理都看不到。</li>
      </ol>
      <p class="muted small">机构之间互相看不到；机构也看不到备注、标为「仅内部」的内容、「说明」、主题和你们的成员名单。这里的联系方式和备注同样不会给机构看。${mgr ? '' : '你能修改自己建的机构；条目只能分配你负责的主题里的。'}</p>
    </div>
    <div class="toolbar"><span class="muted small">${blocked && S.agencies.length ? `还有 <a class="link" href="#/all/blocked">${blocked} 篇</a>已交专利中心但代理看不到` : ''}</span>
      <button class="btn primary" data-action="add-agency">${icon.plus}新建合作机构</button></div>
    <div class="card table-card"><table class="table admin-table">
      <thead><tr><th>机构名称</th><th>联系方式</th><th>内部备注</th><th>账号</th><th class="num">条目</th><th></th></tr></thead>
      <tbody>${S.agencies.map((a) => {
        const ps = people(a.id);
        const edit = canEditAgency(a);
        const used = ps.length || items(a.id).length || S.trash.some((p) => p.agency_id === a.id) || S.roster.some((r) => r.agency_id === a.id) || S.events.some((e) => e.agency_id === a.id);
        const cell = (k, ph = '') => (edit ? `<input name="${k}" value="${esc(a[k])}" placeholder="${ph}">` : esc(a[k]) || '<span class="muted">—</span>');
        return `<tr data-agency="${a.id}" class="${a.is_active ? '' : 'off'}">
          <td>${cell('name')}</td>
          <td>${cell('contact', '联系人 / 电话 / 邮箱')}</td>
          <td>${cell('note', '仅内部可见')}</td>
          <td class="ag-acc">${ps.map((p) => `<div><span class="tag">${esc(p.name)}${p.is_active ? '' : '（停用）'}</span>${!mgr && edit && p.is_active ? `<button class="link-btn" data-action="reset-pw" data-id="${p.id}">重置密码</button>` : ''}</div>`).join('') || '<span class="muted small">还没有账号</span>'}${a.is_active ? '' : '<span class="status">已停用</span>'}
            ${canOpenAccount(a) && a.is_active ? `<button class="link-btn" data-action="agency-account" data-id="${a.id}">${ps.length ? '再开一个账号' : '开账号'}</button>` : ''}</td>
          <td class="num">${items(a.id).length || '<span class="muted">0</span>'}</td>
          <td class="nowrap">
            ${a.is_active ? `<button class="btn sm" data-action="bulk-assign" data-id="${a.id}">分配条目</button>` : ''}
            ${mgr ? `<button class="btn sm ghost" data-action="toggle-agency" data-id="${a.id}">${a.is_active ? '停用' : '启用'}</button>
            ${used ? '' : `<button class="icon-btn subtle" data-action="del-agency" data-id="${a.id}" title="删除">${icon.trash}</button>`}` : ''}</td>
        </tr>`;
      }).join('') || '<tr><td colspan="6" class="empty">还没有合作机构</td></tr>'}</tbody></table></div>`;
}

function adminTopics() {
  return `${requestsHtml()}
    <div class="toolbar"><p class="muted small">${membersOn() ? '同主题的成员能互相看进度、下载文件，其他主题的条目看不到；管理员看全部。' : ''}意向机构只用来预选，不会自动分配；代理机构看不到主题。</p>
      <button class="btn primary" data-action="add-topic">${icon.plus}新建主题</button></div>
    <div class="card table-card"><table class="table admin-table">
      <thead><tr><th>颜色</th><th>名称</th><th>简单说明</th><th>意向机构</th><th>排序</th>${membersOn() ? '<th class="num">成员</th>' : ''}<th class="num">条目</th><th></th></tr></thead>
      <tbody>${S.topics.map((x) => {
        const n = inTopic(x.id).length;
        return `<tr data-topic="${x.id}">
          <td><input type="color" name="color" value="${safeColor(x.color)}" aria-label="主题色"></td>
          <td><input name="name" value="${esc(x.name)}" maxlength="60"></td>
          <td><input name="description" value="${esc(x.description)}" placeholder="研究方向 / 对应项目"></td>
          <td>${agencySelect('default_agency_id', x.default_agency_id)}</td>
          <td><input type="number" name="sort_order" value="${x.sort_order}" class="w-num"></td>
          ${membersOn() ? `<td class="num"><button class="link-btn" data-action="edit-topic" data-id="${x.id}" title="设置主题成员">${topicPeople(x.id).length} 人</button></td>` : ''}
          <td class="num"><a class="link" href="#/topic/${x.id}">${n}</a></td>
          <td class="nowrap"><button class="btn sm" data-action="topic-pick" data-id="${x.id}">归类条目</button>
            ${n ? `<button class="btn sm" data-action="topic-assign" data-id="${x.id}">分配机构</button>` : ''}
            <button class="icon-btn subtle" data-action="del-topic" data-id="${x.id}" title="删除主题">${icon.trash}</button></td>
        </tr>`;
      }).join('') || '<tr><td colspan="8" class="empty">还没有主题</td></tr>'}</tbody></table></div>`;
}
const agencySelect = (name, value, none = '不指定') => `<select name="${name}"><option value="">${none}</option>${S.agencies.filter((a) => a.is_active || a.id === value)
  .map((a) => `<option value="${a.id}" ${a.id === value ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>`;

function adminRoles() {
  return `
    <div class="card perm-help">
      <b>权限说明</b>（角色 = 若干权限的组合，可以自由新建，例如「老师（管理员）」= 可审核 + 可管理）
      <ul>${PERMS.map(([, l, d]) => `<li><b>${l}</b>：${d}</li>`).join('')}
        <li><b>能看到什么</b>：有「可审核」「可修改所有」「可管理」之一的看全部；其他成员只看得到自己的条目和所在主题的条目（只读，可下载文件），主题成员在「主题」里设置；<b>主题负责人</b>另外能改自己主题的说明、增减成员、分配机构、新建机构；<b>代理机构</b>只能看到交给它的条目里标为「共享」的内容</li></ul>
    </div>
    <div class="toolbar"><span></span><button class="btn primary" data-action="add-role">${icon.plus}新建角色</button></div>
    <div class="card table-card"><table class="table admin-table roles-table">
      <thead><tr><th>角色名称</th><th>说明</th>${PERMS.map(([, l]) => `<th class="c">${l}</th>`).join('')}<th class="c" title="新注册的账号默认在首页显示">默认上首页</th><th class="num">人数</th><th></th></tr></thead>
      <tbody>${S.roles.map((r) => {
        const n = S.profiles.filter((p) => p.role === r.key).length;
        const org = r.key === 'agency';   // 代理机构：权限由数据库锁死，只能决定能不能提意见
        return `<tr data-role="${esc(r.key)}">
          <td><input name="label" value="${esc(r.label)}"></td>
          <td><input name="description" value="${esc(r.description || '')}" placeholder="职责说明"></td>
          ${PERMS.map(([k]) => `<td class="c"><input type="checkbox" name="${k}" ${r[k] ? 'checked' : ''} ${org && k !== 'can_comment' ? 'disabled title="代理机构不能拥有这项权限"' : ''}></td>`).join('')}
          <td class="c"><input type="checkbox" name="on_board" ${r.on_board ? 'checked' : ''} ${org ? 'disabled' : ''}></td>
          <td class="num">${n}</td>
          <td>${org || n || S.roster.some((x) => x.role === r.key) ? '' : `<button class="icon-btn subtle" data-action="del-role" data-id="${esc(r.key)}" title="删除角色">${icon.trash}</button>`}</td>
        </tr>`;
      }).join('')}</tbody></table></div>`;
}

function adminTrash() {
  const list = S.trash.slice().sort((a, b) => ts(b.deleted_at) - ts(a.deleted_at));
  return `<div class="toolbar"><p class="muted small">删除的条目先放在这里，记录、意见和文件都还在，可以恢复。「彻底删除」会连同文件一起清掉，无法找回。</p></div>
    <div class="card table-card"><table class="table admin-table">
      <thead><tr><th>名称</th><th>撰写人</th><th>阶段</th><th>删除人</th><th>删除时间</th><th class="num">文件</th><th></th></tr></thead>
      <tbody>${list.map((p) => `<tr>
        <td class="t-title"><span class="tag sm">${esc(p.kind)}</span>${esc(p.title)}</td>
        <td class="nowrap">${esc(profile(p.owner_id)?.name || '')}</td><td>${pill(p.stage, 'sm')}</td>
        <td class="nowrap">${esc(profile(p.deleted_by)?.name || '—')}</td><td class="nowrap">${relTime(p.deleted_at)}</td>
        <td class="num">${filesOf(p.id).length}</td>
        <td class="nowrap"><button class="btn sm" data-action="restore" data-id="${p.id}">恢复</button>
          <button class="btn sm ghost danger-text" data-action="purge" data-id="${p.id}">彻底删除</button></td>
      </tr>`).join('') || '<tr><td colspan="7" class="empty">回收站是空的</td></tr>'}</tbody></table></div>`;
}

function adminSettings() {
  const code = setting('register_code');
  return `<div class="card settings-card">
    <form class="form" data-form="settings">
      <label class="field"><span>注册码</span>
        <input name="register_code" value="${esc(code)}" placeholder="留空 = 不需要注册码" autocomplete="off">
        <em class="hint ${code ? '' : 'bad'}">${code ? '' : '还没有设置。'}网站是公开的，设置后，注册和提交注册申请都要先填对这个码，防止外人试探名单或冒名注册。管理员直接开通账号不受影响。</em></label>
      <div><button class="btn primary" type="submit">保存</button></div>
    </form>
    <hr>
    <div class="svc-row"><div><b>账号服务</b><p class="muted small">注册、姓名登录、管理员建号、重置密码依赖 Supabase Edge Function「account」，部署方法见 README。</p></div>
      <button class="btn" data-action="check-service">检测</button></div>
    ${can('edit_all') ? `<hr>
    <div class="svc-row"><div><b>存储空间</b><p class="muted small" data-usage>查看已用空间，清理上传中断留下的残留文件。</p></div>
      <button class="btn" data-action="check-storage">查看</button></div>` : ''}
  </div>`;
}

// ======================= 弹窗表单 =======================
// 统一处理「提交 → 按钮变忙 → 成功后关闭」
function onSubmit(m, close, text, fn) {
  const form = m.querySelector('form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('[type=submit]');
    if (btn.disabled) return;
    busy(btn, true, text);
    let ok = false;
    try { ok = await fn(new FormData(form), form); } catch (err) { handleErr(err); }
    busy(btn, false);
    if (ok) close();
  });
}
const formActions = (ok, cls = 'primary') =>
  `<div class="modal-actions"><button type="button" class="btn ghost" data-close>取消</button><button class="btn ${cls}" type="submit">${ok}</button></div>`;

function patentForm(p = null, ownerId = null, topicId = '') {
  const owner = p?.owner_id || ownerId || S.me.id;
  const owners = S.profiles.filter((m) => canBeOwner(m) || m.id === owner);
  const ownerSel = can('edit_all')
    ? `<select name="owner_id">${owners.map((m) => `<option value="${m.id}" ${m.id === owner ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>`
    : `<select name="owner_id" disabled><option value="${S.me.id}">${esc(S.me.name)}</option></select>`;
  const orgs = !p && canAssign() ? activeAgencies() : [];
  const stage = p?.stage || STAGES[0].name;
  const tops = showTopics();
  const topic = p ? p.topic_id : topicId;
  openModal({
    title: p ? '编辑条目' : '新建条目',
    wide: true,
    body: `<form class="form">
      <label class="field"><span>名称</span><textarea name="title" rows="2" required>${esc(p?.title || '')}</textarea></label>
      ${tops ? `<label class="field"><span>所属主题</span><select name="topic_id"><option value="">未分类</option>${S.topics.filter((x) => joined(x.id) || x.id === topic).map((x) => `<option value="${x.id}" ${x.id === topic ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>${membersOn() ? `<em class="field-tip">${scoped() ? '只能选你已加入的主题；没有合适的，去总览申请加入或新建。' : ''}归入后，同主题的成员能看到这篇的进度和文件</em>` : ''}</label>` : ''}
      <div class="form-row">
        <label class="field"><span>类型</span><select name="kind">${KINDS.map((k) => `<option ${k === (p?.kind || KINDS[0]) ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></label>
        <label class="field"><span>撰写人</span>${ownerSel}</label>
        ${orgs.length ? `<label class="field"><span>合作机构</span><select name="agency_id"><option value="">先不分配</option>${orgs.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select></label>` : ''}
      </div>
      <div class="form-row">
        <label class="field"><span>撰写进度（%）</span><input type="number" name="progress" min="0" max="100" step="5" value="${p?.progress ?? 0}"></label>
        <label class="field"><span>当前阶段</span><select name="stage">${stageOf(stage).color && STAGES.some((s) => s.name === stage) ? '' : `<option selected>${esc(stage)}</option>`}${STAGES.map((s) => `<option ${s.name === stage ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
        <label class="field"><span>截止日期</span><input type="date" name="due_date" value="${p?.due_date || ''}"></label>
      </div>
      <label class="field"><span>申请号 / 登记号（受理后填写）</span><input name="application_no" maxlength="60" value="${esc(p?.application_no || '')}"></label>
      <label class="field"><span>说明（可选${S.agencies.length ? '，仅课题组可见' : ''}）</span><textarea name="description" rows="3" placeholder="例如：对应课题、合作单位、注意事项">${esc(p?.description || '')}</textarea></label>
      ${formActions(p ? '保存' : '创建')}
    </form>`,
    onMount(m, close) {
      onSubmit(m, close, '保存中…', async (fd) => {
        const data = {
          title: fd.get('title').trim(),
          kind: fd.get('kind'),
          owner_id: can('edit_all') ? fd.get('owner_id') : (p?.owner_id || S.me.id),
          progress: clamp(parseInt(fd.get('progress'), 10) || 0, 0, 100),
          stage: fd.get('stage'),
          due_date: fd.get('due_date') || null,
          application_no: fd.get('application_no').trim(),
          description: fd.get('description').trim(),
          ...(fd.get('agency_id') ? { agency_id: fd.get('agency_id') } : {}),
          ...(tops ? { topic_id: fd.get('topic_id') || null } : {}),
        };
        if (!data.title) { toast('请填写名称', 'error'); return false; }
        let created;
        const ok = await run(async () => {
          if (p) await api.updatePatent(p.id, data);
          else created = await api.createPatent(data);
        }, p ? '已保存' : '已创建', { softDetail: p?.id || null });
        if (ok && created) location.hash = `#/patent/${created.id}`;
        return ok;
      });
    },
  });
}

const visField = (p, value) => `<label class="field"><span>谁能看到</span>${visSelect(p, 'visibility', value)}</label>`;

function editEventForm(ev, p) {
  const kinds = kindsFor(p);
  const kindOpts = (kinds.includes(ev.kind) ? kinds : [ev.kind, ...kinds])
    .map((k) => `<option value="${k}" ${k === ev.kind ? 'selected' : ''}>${esc(kindInfo(k).label)}</option>`).join('');
  const vis = !isPartner() && p.agency_id && !ev.agency_id;
  openModal({
    title: '编辑进展记录',
    body: `<form class="form">
      <div class="form-row">
        <label class="field"><span>类型</span><select name="kind">${kindOpts}</select></label>
        <label class="field"><span>日期</span><input type="date" name="happened_on" value="${fmtDate(ev.happened_on)}" required></label>
      </div>
      <label class="field"><span>内容</span><textarea name="content" rows="4">${esc(ev.content || '')}</textarea></label>
      ${vis ? visField(p, ev.visibility) : ''}
      ${formActions('保存')}
    </form>`,
    onMount(m, close) {
      onSubmit(m, close, '保存中…', async (fd) => {
        const kind = fd.get('kind');
        const content = fd.get('content').trim();
        if (!content && kind !== 'submit') { toast('请填写内容', 'error'); return false; }
        return run(() => api.updateEvent(ev.id, {
          kind, content, happened_on: fd.get('happened_on') || today(), ...(vis ? { visibility: fd.get('visibility') } : {}),
        }), '记录已更新', { softDetail: p.id });
      });
    },
  });
}

function editFileForm(f) {
  const p = patent(f.patent_id);
  const vis = !isPartner() && p?.agency_id && !f.agency_id;
  openModal({
    title: vis ? '文件备注与可见范围' : '修改文件备注',
    body: `<form class="form">
      <p class="muted small" style="margin:0">${esc(f.name)}</p>
      <label class="field"><span>备注（如：说明书 v3 / 老师批注版 / 定稿）</span><input name="note" value="${esc(f.note || '')}" maxlength="120" placeholder="留空则清除备注"></label>
      ${vis ? visField(p, f.visibility) : ''}
      ${formActions('保存')}
    </form>`,
    onMount(m, close) {
      onSubmit(m, close, '保存中…', (fd) => run(() => api.updateFile(f.id, {
        note: fd.get('note').trim(), ...(vis ? { visibility: fd.get('visibility') } : {}),
      }), '已保存', { softDetail: f.patent_id }));
    },
  });
}

// ---- 分配合作机构 ----
const SHAREABLE = ['submit', 'revise', 'advisor', 'feedback'];
// 批量分配时可以一次共享的内容：课题组传的文件（随备注提交的除外）+ 除备注外的记录。只数现在还没共享的
function shareCount(ps) {
  let [files, events, had] = [0, 0, 0];
  for (const p of ps) {
    const notes = new Set(eventsOf(p.id).filter((e) => e.kind === 'note').map((e) => e.id));
    for (const f of filesOf(p.id)) if (!f.agency_id) { if (f.visibility === 'shared') had++; else if (!notes.has(f.event_id)) files++; }
    events += eventsOf(p.id).filter((e) => !e.agency_id && SHAREABLE.includes(e.kind) && e.visibility !== 'shared').length;
  }
  return { files, events, had };
}
const shareField = `<label class="check share-check"><input type="checkbox" name="share"><span>同时共享课题组的文件，以及提交、修改、老师批注记录<em data-share-n></em></span></label>`;
const OPEN_FIELD = '<label class="field"><span>什么时候开放</span><select name="open"><option value="1">现在就开放</option><option value="0">先分配，之后再逐篇开放</option></select></label>';
function shareNote(m, ps) {
  const c = shareCount(ps);
  const on = m.querySelector('[name=share]').checked;
  m.querySelector('[data-share-n]').textContent = !ps.length ? '' : on
    ? `会新共享 ${c.files} 个文件、${c.events} 条记录。备注不共享；有个别不想给对方看的，先选「之后再逐篇开放」，改成仅内部后再开放`
    : `不勾选的话，对方只能看到名称、进度、阶段${c.had ? `和已经标为共享的 ${c.had} 个文件` : '，看不到任何文件'}`;
}
function assignForm(p) {
  const files = filesOf(p.id).filter((f) => !f.agency_id);
  const evs = eventsOf(p.id).filter((e) => !e.agency_id && SHAREABLE.includes(e.kind));
  const evShared = evs.some((e) => e.visibility === 'shared');
  const orgs = S.agencies.filter((a) => a.is_active || a.id === p.agency_id);
  if (!orgs.length) { addAgencyForm(() => assignForm(patent(p.id))); return; }
  openModal({
    title: '分配合作机构',
    wide: true,
    body: `<form class="form">
      <p class="muted" style="margin:0">《${esc(p.title)}》</p>
      <div class="form-row">
        <label class="field"><span>合作机构</span><select name="agency"><option value="">不分配（收回）</option>${orgs.map((a) => `<option value="${a.id}" ${a.id === (p.agency_id || orgs[0].id) ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>
        <label class="field"><span>什么时候开放</span><select name="open"><option value="1">现在就开放</option><option value="0" ${p.agency_id && !p.agency_visible ? 'selected' : ''}>先分配，等审完再开放</option></select></label>
      </div>
      <div data-share>
        <p class="share-tip">对方能看到名称、类型、撰写人、进度、阶段、截止日期、申请号，以及下面勾选的内容。「说明」、备注、主题和成员名单<b>不会</b>给对方看。<span data-switch hidden><br>换了机构，之前给另一家看的内容已全部取消勾选，请重新选择。</span></p>
        <div class="pick-list">
          ${files.map((f) => `<label class="check"><input type="checkbox" name="file" value="${f.id}" data-was="${f.visibility === 'shared' ? 1 : ''}" ${f.visibility === 'shared' ? 'checked' : ''}><span>${esc(f.name)}<em>${esc(authorName(f))} · ${relTime(f.created_at)}${f.note ? ` · ${esc(f.note)}` : ''}</em></span></label>`).join('') || '<p class="muted small" style="margin:0">还没有文件</p>'}
          ${evs.length ? `<label class="check"><input type="checkbox" name="events" data-was="${evShared ? 1 : ''}" ${evShared ? 'checked' : ''}><span>以往的提交、修改、老师批注、专利中心意见记录<em>共 ${evs.length} 条</em></span></label>` : ''}
        </div>
      </div>
      <div data-recall hidden class="share-tip">收回后，对方立即看不到这篇；对方之前提的意见会保留在记录里。</div>
      ${formActions('确定')}
    </form>`,
    onMount(m, close) {
      const f = m.querySelector('form');
      const sync = () => {
        const id = f.agency.value;
        const switching = !!p.agency_id && !!id && id !== p.agency_id;
        m.querySelector('[data-share]').hidden = !id;
        m.querySelector('[data-recall]').hidden = !!id || !p.agency_id;
        m.querySelector('[data-switch]').hidden = !switching;
        f.open.disabled = !id;
        return switching;
      };
      f.agency.addEventListener('change', () => {
        const switching = sync();
        m.querySelectorAll('[data-was]').forEach((c) => { c.checked = !switching && !!c.dataset.was; });
      });
      sync();
      onSubmit(m, close, '保存中…', async (fd) => {
        const id = fd.get('agency') || null;
        if (!id && !p.agency_id) return true;
        const switching = !!p.agency_id && id !== p.agency_id;
        const box = f.querySelector('[name=events]');
        const same = !switching && box && box.checked === !!box.dataset.was;
        return run(() => api.assignAgency([p.id], id, {
          visible: id ? fd.get('open') === '1' : true, shareFiles: id ? fd.getAll('file') : null, shareEvents: id && box && !same ? box.checked : null,
        }), id ? `已分配给「${agencyName(id)}」` : '已收回', { softDetail: p.id });
      });
    },
  });
}

// 批量勾选条目的弹窗共用：rows 里每行带 data-row（类型）和 data-topic-row（主题），隐藏的行不算选中
function pickRows(m, onChange) {
  const rows = [...m.querySelectorAll('[data-row]')];
  const boxOf = (r) => r.querySelector('input');
  const chosen = () => rows.filter((r) => !r.hidden && boxOf(r).checked && !boxOf(r).disabled).map((r) => patent(boxOf(r).value));
  const update = () => {
    const ps = chosen();
    m.querySelector('[data-n]').textContent = `已选 ${ps.length} 篇`;
    m.querySelector('[data-empty]')?.toggleAttribute('hidden', rows.some((r) => !r.hidden));
    onChange?.(ps);
  };
  const show = (fn) => { rows.forEach((r) => { r.hidden = !fn(r); }); update(); };
  const check = (fn) => { rows.filter((r) => !r.hidden && !boxOf(r).disabled).forEach((r) => { boxOf(r).checked = fn(patent(boxOf(r).value)); }); update(); };
  return { rows, chosen, update, show, check };
}
const pickRowHtml = (p, extra, checked) => `<label class="check" data-row="${esc(p.kind)}" data-topic-row="${topicKey(p)}"><input type="checkbox" name="pid" value="${p.id}" ${checked ? 'checked' : ''}>
  <span>${esc(p.title)}<em>${esc(profile(p.owner_id)?.name || '')} · ${esc(p.kind)} · ${esc(p.stage)}${extra}</em></span></label>`;
const pickActions = (ok) => `<div class="modal-actions"><span class="muted small" data-n style="margin-right:auto"></span><button type="button" class="btn ghost" data-close>取消</button><button class="btn primary" type="submit">${ok}</button></div>`;

// 从「合作机构」进入：默认勾上「还没分配、已经交过专利中心」的条目
function bulkAssignForm(a) {
  const list = S.patents.filter((p) => !p.agency_id && canAssignItem(p));
  if (!list.length) { toast('没有等待分配的条目', 'ok'); return; }
  const kinds = [...new Set(list.map((p) => p.kind))];
  const tops = showTopics();
  openModal({
    title: `分配条目给「${a.name}」`,
    wide: true,
    body: `<form class="form">
      <p class="share-tip">下面是还没分配机构的条目，已经替你勾上了交过专利中心的。「说明」、备注、主题和成员名单不会给对方看。</p>
      <div class="pick-tools">${tops ? `<select data-pick-topic aria-label="按主题筛选"><option value="">全部主题</option>${S.topics.filter((x) => canAssignTopic(x.id)).map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}${canAssign() ? `<option value="${NO_TOPIC}">未分类</option>` : ''}</select>` : ''}
        ${kinds.map((k) => `<label class="check inline"><input type="checkbox" data-kind="${esc(k)}" checked><span>${esc(k)}</span></label>`).join('')}
        <span class="spacer"></span><button type="button" class="link-btn" data-all="1">全选</button><button type="button" class="link-btn" data-all="">全不选</button></div>
      <div class="pick-list tall">${list.map((p) => pickRowHtml(p, `${topicOf(p) ? ` · <i class="dot" style="background:${safeColor(topicOf(p).color)}"></i>${esc(topicOf(p).name)}` : ''} · 文件 ${filesOf(p.id).length} 个`, isSubmitted(p))).join('')}
        <p class="muted small" data-empty hidden>没有符合条件的条目</p></div>
      ${OPEN_FIELD}${shareField}
      ${pickActions('分配')}
    </form>`,
    onMount(m, close) {
      const pick = pickRows(m, (ps) => shareNote(m, ps));
      const filter = () => {
        const on = new Set([...m.querySelectorAll('[data-kind]')].filter((k) => k.checked).map((k) => k.dataset.kind));
        const topic = m.querySelector('[data-pick-topic]')?.value;
        pick.show((r) => on.has(r.dataset.row) && (!topic || r.dataset.topicRow === topic));
      };
      m.addEventListener('change', filter);
      m.querySelectorAll('[data-all]').forEach((b) => b.addEventListener('click', () => pick.check(() => !!b.dataset.all)));
      filter();
      onSubmit(m, close, '分配中…', (fd) => submitAssign(pick.chosen(), a, fd));
    },
  });
}
async function submitAssign(ps, a, fd) {
  if (!ps.length) { toast('还没有选条目', 'error'); return false; }
  const moved = ps.filter((p) => p.agency_id && p.agency_id !== a.id);
  if (moved.length && !await confirmDialog(`其中 ${moved.length} 篇现在归别的机构（${[...new Set(moved.map((p) => agencyName(p.agency_id)))].join('、')}）。改给「${a.name}」后，原机构立即看不到，之前共享给它的内容也会先收回。`, '改分配')) return false;
  const share = !!fd.get('share');
  return run(() => api.assignAgency(ps.map((p) => p.id), a.id, { visible: fd.get('open') === '1', shareTeamFiles: share, shareEvents: share ? true : null }),
    `已把 ${ps.length} 篇分配给「${a.name}」`);
}

// 从主题进入：机构可选，默认只勾未分配的；已经归别家的标出来，避免误改
const newOrgBtn = '<button type="button" class="link-btn new-org" data-new-org>没有合适的机构？新建一家</button>';
function topicAssignForm(key, pre = '') {
  const x = IDX.topics.get(key);
  const list = inTopic(key);
  const orgs = activeAgencies();
  if (!orgs.length) { addAgencyForm((id) => topicAssignForm(key, id)); return; }
  const first = pre || defaultAgency(x)?.id || orgs[0].id;
  openModal({
    title: `分配机构：${x?.name || '未分类条目'}`,
    wide: true,
    body: `<form class="form">
      <div class="form-row">
        <label class="field"><span>合作机构</span><select name="agency">${orgs.map((a) => `<option value="${a.id}" ${a.id === first ? 'selected' : ''}>${esc(a.name)}${a.id === x?.default_agency_id ? '（意向机构）' : ''}</option>`).join('')}</select>${newOrgBtn}</label>
        ${OPEN_FIELD}
      </div>
      <div class="pick-tools"><span class="muted small">已归其他机构的默认不勾</span><span class="spacer"></span>
        <button type="button" class="link-btn" data-all="none">仅选未分配</button><button type="button" class="link-btn" data-all="1">全选</button><button type="button" class="link-btn" data-all="">全不选</button></div>
      <div class="pick-list tall">${list.map((p) => pickRowHtml(p, ` · <b data-cur="${p.agency_id || ''}">${p.agency_id ? `当前：${esc(agencyName(p.agency_id))}` : '未分配'}</b>`, !p.agency_id)).join('')}</div>
      ${shareField}
      ${pickActions('分配')}
    </form>`,
    onMount(m, close) {
      const f = m.querySelector('form');
      const pick = pickRows(m, (ps) => shareNote(m, ps));
      // 已经在这家的不用重复分配，免得把单独收回的内容又放出去
      const lock = () => {
        pick.rows.forEach((r) => {
          const same = r.querySelector('[data-cur]').dataset.cur === f.agency.value;
          const box = r.querySelector('input');
          box.disabled = same; if (same) box.checked = false;
          r.classList.toggle('off', same);
        });
        pick.update();
      };
      f.agency.addEventListener('change', lock);
      m.addEventListener('change', pick.update);
      m.querySelectorAll('[data-all]').forEach((b) => b.addEventListener('click', () => pick.check((p) => (b.dataset.all === 'none' ? !p.agency_id : !!b.dataset.all))));
      lock();
      m.querySelector('[data-new-org]').addEventListener('click', (e) => { e.preventDefault(); close(); addAgencyForm((id) => topicAssignForm(key, id)); });
      onSubmit(m, close, '分配中…', (fd) => submitAssign(pick.chosen(), IDX.agencies.get(fd.get('agency')), fd));
    },
  });
}

// ---- 主题 ----
const TOPIC_COLORS = ['#0b5eb2', '#b4690e', '#5f3dc4', '#0b7285', '#7f5539', '#2b6a4d', '#c2410c', '#475569'];
// 「编辑主题」里的成员：已加入的在上，没加入的在下
function memberPicks(x, mgr) {
  const joinedList = x ? topicPeople(x.id) : [];
  const ids = new Set(joinedList.map(({ m }) => m?.id));
  const others = S.profiles.filter((u) => isInternal(u) && u.is_active && !ids.has(u.id) && !roleSeesAll(roleOf(u)))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const select = (u, now, opts) => `<select data-member="${u.id}" data-now="${now}" aria-label="${esc(u.name)}">${opts.map(([v, l]) =>
    `<option ${v === null ? 'disabled' : `value="${v}"`} ${v === now ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const row = (u, n, right, cls = '') => `<div class="mp-row ${cls}"><span class="mp-name">${esc(u?.name || '已删除成员')}${n ? ` <i>${n} 篇</i>` : ''}${u && !u.is_active ? ' <i>已停用</i>' : ''}</span>${right}</div>`;
  const fixed = (u, label, tip) => `<span class="mp-fixed" ${u ? `data-fixed="${u.id}"` : ''}><b>${label}</b>${tip ? `<em>${tip}</em>` : ''}</span>`;
  const right = (u, n) => {
    const lead = leadsOf(x.id).has(u?.id);
    if (!u) return fixed(u, '成员', '有条目，不可移出');
    if (alwaysSees(x.id, u)) return fixed(u, `${lead ? '负责人 · ' : ''}${esc(roleOf(u).label)} · 始终可见`);
    if (!mgr && lead) return fixed(u, '负责人', '由管理员指定');
    if (!mgr && n) return fixed(u, '成员', '有条目，不可移出');
    return select(u, lead ? 'lead' : 'member', [
      // 本来就能看全部的角色，只有当负责人才需要加入
      ...(n || !roleSeesAll(roleOf(u)) ? [['member', '成员']] : []), ...(mgr ? [['lead', '负责人']] : []),
      n ? [null, '移出需先移走名下条目'] : ['', '移出主题']]);
  };
  return `<div class="field member-field"><span>主题成员</span><div class="member-picks">
    ${x ? `<section class="mp-group on"><h4>已加入 <b>${joinedList.length} 人</b></h4>${joinedList.map(({ m, n }) => row(m, n, right(m, n))).join('') || '<p class="muted small">还没有成员</p>'}</section>` : ''}
    <section class="mp-group"><h4>${x ? '未加入，可添加' : '添加成员'}${others.length ? ` <b>${others.length} 人</b>` : ''}</h4>${others.map((u) =>
      row(u, 0, select(u, '', [['', '未加入'], ['member', '成员'], ...(mgr ? [['lead', '负责人']] : [])]))).join('') || '<p class="muted small">没有可添加的人</p>'}</section></div>
    <em class="field-tip mp-diff" hidden></em>
    <em class="field-tip">成员能看到这个主题的全部条目和文件；有条目的人自动加入。负责人还能增减成员、分配机构${mgr ? '' : '，由管理员指定'}。管理员始终看全部，不用添加</em></div>`;
}

function topicForm(x = null) {
  const free = TOPIC_COLORS.find((c) => !S.topics.some((y) => y.color.toLowerCase() === c)) || TOPIC_COLORS[0];
  const color = safeColor(x?.color || free);
  const mgr = can('manage');
  openModal({
    title: x ? '编辑主题' : '新建主题',
    body: `<form class="form">
      <label class="field"><span>名称</span><input name="name" required maxlength="60" value="${esc(x?.name || '')}"></label>
      <label class="field"><span>简单说明（可选）</span><textarea name="description" rows="3" placeholder="研究方向、对应项目">${esc(x?.description || '')}</textarea></label>
      <div class="field"><span>主题色</span><div class="swatches">${TOPIC_COLORS.map((c) => `<button type="button" class="swatch" style="--tc:${c}" data-color="${c}" aria-label="颜色 ${c}"></button>`).join('')}
        <input type="color" name="color" value="${color}" title="自定义颜色" aria-label="自定义颜色"></div></div>
      ${S.agencies.length ? `<label class="field"><span>意向机构（可选，只用来预选，不会自动分配）</span>${agencySelect('default_agency_id', x?.default_agency_id)}</label>` : ''}
      ${membersOn() ? memberPicks(x, mgr) : ''}
      ${formActions(x ? '保存' : '创建')}</form>`,
    onMount(m, close) {
      const f = m.querySelector('form');
      const mark = () => m.querySelectorAll('[data-color]').forEach((b) => { const on = b.dataset.color === f.color.value; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
      m.querySelectorAll('[data-color]').forEach((b) => b.addEventListener('click', () => { f.color.value = b.dataset.color; mark(); }));
      f.color.addEventListener('input', mark);
      mark();
      // 改动先不生效，写明保存后会怎样
      const diff = m.querySelector('.mp-diff');
      m.querySelector('.member-picks')?.addEventListener('change', () => {
        const changed = [...m.querySelectorAll('[data-member]')].filter((s) => s.value !== s.dataset.now);
        m.querySelectorAll('.mp-row').forEach((el) => el.classList.toggle('changed', changed.includes(el.querySelector('select'))));
        const [add, del] = [changed.filter((s) => !s.dataset.now).length, changed.filter((s) => !s.value).length];
        diff.hidden = !changed.length;
        diff.textContent = `保存后：${[add && `加入 ${add} 人`, del && `移出 ${del} 人`, changed.length - add - del && `调整身份 ${changed.length - add - del} 人`].filter(Boolean).join('，')}`;
      });
      onSubmit(m, close, '保存中…', async (fd) => {
        const row = { name: fd.get('name').trim(), description: fd.get('description').trim(), color: fd.get('color'),
          ...(S.agencies.length ? { default_agency_id: fd.get('default_agency_id') || null } : {}) };
        if (!row.name) { toast('请填写名称', 'error'); return false; }
        const picked = [...m.querySelectorAll('[data-member]')].filter((s) => s.value);
        // 不能改的行（管理员、别的负责人、有条目的成员）照原样带上；没有条目的管理员残留记录不再带，保存时自动清掉
        const fixed = [...m.querySelectorAll('[data-fixed]')].map((el) => el.dataset.fixed);
        const leads = [...picked.filter((s) => s.value === 'lead').map((s) => s.dataset.member), ...fixed.filter((id) => leadsOf(x?.id).has(id))];
        return run(async () => {
          const t = x ? await api.updateTopic(x.id, row) : await api.addTopic({ ...row, sort_order: Math.max(0, ...S.topics.map((y) => y.sort_order)) + 1 });
          if (membersOn()) await api.setTopicMembers(x?.id || t.id, [...picked.map((s) => s.dataset.member), ...fixed], mgr ? leads : null);
        },
          x ? '已保存' : `已创建「${row.name}」${S.patents.length ? '，接着点「归类条目」' : ''}`);
      });
    },
  });
}

// ---- 申请的弹窗 ----
function joinTopicForm(x) {
  openModal({
    title: `申请加入「${x.name}」`,
    body: `<form class="form"><label class="field"><span>理由（可选）</span><textarea name="reason" rows="3" maxlength="500" placeholder="例如：我负责的内容和这个方向相关"></textarea></label>
      <p class="muted small" style="margin:0">提交后由管理员或主题负责人处理，结果会显示在右上角铃铛和总览里。</p>${formActions('提交申请')}</form>`,
    onMount(m, close) { onSubmit(m, close, '提交中…', (fd) => run(() => api.requestTopic({ kind: 'join', topic_id: x.id, reason: fd.get('reason').trim() }), '已提交，等待处理')); },
  });
}
function askTopicForm() {
  openModal({
    title: '申请新建主题',
    body: `<form class="form"><label class="field"><span>主题名称</span><input name="name" required maxlength="60"></label>
      <label class="field"><span>简单说明</span><textarea name="description" rows="3" maxlength="1000" placeholder="研究方向、对应项目"></textarea></label>
      <label class="field"><span>理由（可选）</span><textarea name="reason" rows="2" maxlength="500"></textarea></label>
      <p class="muted small" style="margin:0">管理员通过后主题自动建好，你就是负责人，可以加成员、分配代理机构。</p>${formActions('提交申请')}</form>`,
    onMount(m, close) {
      onSubmit(m, close, '提交中…', (fd) => run(() => api.requestTopic({ kind: 'create', name: fd.get('name').trim(), description: fd.get('description').trim(), reason: fd.get('reason').trim() }), '已提交，等待管理员处理'));
    },
  });
}
function decideForm(r) {
  const make = r.kind === 'create';
  openModal({
    title: '处理申请',
    body: `<form class="form">
      <p style="margin:0">${who(profile(r.user_id))} 申请${reqTitle(r)}</p>
      ${r.reason ? `<p class="muted" style="margin:0">理由：${esc(r.reason)}</p>` : ''}
      ${make ? `<label class="field"><span>主题名称（可以修改）</span><input name="name" required maxlength="60" value="${esc(r.name)}"></label>
        <label class="field"><span>简单说明</span><textarea name="description" rows="3">${esc(r.description)}</textarea></label>` : ''}
      <label class="field"><span>回复（可选）</span><input name="reply" maxlength="500"></label>
      <p class="muted small" style="margin:0">${make ? '通过后主题自动建好，申请人成为负责人：能增减这个主题的成员、分配机构、新建机构，但看不到其他主题。' : '通过后，对方能看到这个主题的全部条目和文件。'}</p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-no style="margin-right:auto">不通过</button><button type="button" class="btn ghost" data-close>取消</button><button class="btn primary" type="submit">通过</button></div></form>`,
    onMount(m, close) {
      const f = m.querySelector('form');
      onSubmit(m, close, '处理中…', (fd) => run(() => api.decideRequest(r.id, true, { reply: fd.get('reply').trim(), ...(make ? { name: fd.get('name').trim(), description: fd.get('description').trim(),
        color: TOPIC_COLORS.find((c) => !S.topics.some((y) => y.color.toLowerCase() === c)) || TOPIC_COLORS[0] } : {}) }), '已通过'));
      m.querySelector('[data-no]').addEventListener('click', async (e) => {
        busy(e.target, true, '处理中…');
        if (await run(() => api.decideRequest(r.id, false, { reply: f.reply.value.trim() }), '已回绝')) close(); else busy(e.target, false);
      });
    },
  });
}

function decideSignupForm(q) {
  const key = q.name.toLowerCase();
  const old = S.roster.find((r) => [r.name, ...r.aliases].some((a) => a.toLowerCase() === key));   // 名单里锁定的、或还没开通的代理
  openModal({
    title: '处理注册申请',
    body: `<form class="form">
      <div class="form-row"><label class="field"><span>姓名（可以改正）</span><input name="name" required maxlength="40" value="${esc(q.name)}"></label>
        <label class="field"><span>用户名</span><input value="${esc(q.username)}" disabled></label></div>
      ${q.reason ? `<p class="rq-reason">${esc(q.reason)}</p>` : ''}
      ${old ? `<p class="share-tip">名单里已有「${esc(old.name)}」${old.locked ? '（账号删除后锁定）' : ''}，通过后会用这条记录。</p>` : ''}
      <label class="field"><span>身份</span>${identitySelect(old ? identityOf(old) : 'student')}</label>
      <label class="field"><span>不通过的原因（可选，对方登录时能看到）</span><input name="reply" maxlength="300"></label>
      <p class="muted small" style="margin:0">姓名是对方自己填的，请先确认是本人。通过后自动加入名单，对方用自己设的密码就能登录。</p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-no style="margin-right:auto">不通过</button><button type="button" class="btn ghost" data-close>取消</button><button class="btn primary" type="submit">通过</button></div></form>`,
    onMount(m, close) {
      const f = m.querySelector('form');
      onSubmit(m, close, '处理中…', (fd) => run(() => api.approveSignup(q.id, { name: fd.get('name').trim(), ...parseIdentity(fd.get('identity')) }), `已通过，${fd.get('name').trim()} 现在可以登录了`));
      m.querySelector('[data-no]').addEventListener('click', async (e) => {
        busy(e.target, true, '处理中…');
        if (await run(() => api.rejectSignup(q.id, f.reply.value.trim()), '已回绝')) close(); else busy(e.target, false);
      });
    },
  });
}

// ---- 使用说明：按身份显示不同内容；第一次登录自动弹出一次 ----
function guideForm() {
  const steps = (list) => `<ol class="guide">${list.map(([t1, d]) => `<li><b>${t1}</b><span>${d}</span></li>`).join('')}</ol>`;
  const writer = [
    ['新建条目', '点「新建条目」，写好名称，选所属主题。之后在条目里拖动进度、切换阶段、上传文件。'],
    ...(membersOn() ? [['没有合适的主题', '在「总览」点主题卡片上的「申请加入」；还没有这个主题的，点「申请新建主题」。通过后右上角铃铛会提醒你。']] : []),
    ['提交和回复', '交给专利中心时添加一条「提交」记录，顺手附上文件。收到意见会有提醒，修改后回复即可，提醒会自动消失。'],
  ];
  const lead = [
    ['加成员', '在主题卡片上点铅笔，把参与的人设为「成员」，他们就能把自己的条目归进来，也能互相看进度和文件。'],
    ['分配代理机构', '点「分配机构」，选一家，再勾选条目。要让对方看到文件，记得勾「同时共享」。'],
    ['机构不存在', '在分配窗口点「新建一家」，同时填对接人的用户名和初始密码，把它们告诉对方就能登录。'],
  ];
  const body = isPartner() ? steps([
    ['看待审的条目', '工作台「待审」里是等你们处理的条目，点进去查看共享的文件和记录。'],
    ['提意见', '在条目里写意见，可以附带批注文件，也可以建议调整阶段、填写申请号，由撰写人确认后生效。'],
    ['查看回复', '撰写人回复或提交新文件后，右上角铃铛会提醒你们。'],
    ['修改初始密码', '点右上角名字，选「修改密码」。'],
  ]) : can('manage') ? `${steps([
    ['让成员能注册', '在「管理 → 人员名单」加上姓名，对方就能自己注册。不在名单里的人会提交注册申请，右上角铃铛提醒你处理。老师请直接设为「管理员」。'],
    ['建主题', '在总览点「新建主题」，选好成员和负责人；用「归类条目」把已有的条目归进去。成员只看得到自己所在主题的条目。'],
    ['处理申请', '成员申请加入或新建主题时，右上角铃铛会提醒，点「处理」即可。'],
    ['交给代理机构', '在主题卡片上点「分配机构」。机构不存在就当场新建，并给对接人开账号。没分配的条目，代理看不到。'],
  ])}` : `${steps(writer)}${isAnyLead() ? `<h4 class="guide-h">你是主题负责人，还可以</h4>${steps(lead)}`
    : membersOn() && can('own') ? '<p class="share-tip">想自己建主题、分配代理机构？先「申请新建主题」，管理员通过后你就是负责人。</p>' : ''}`;
  openModal({ title: '使用说明', wide: true, body: `${body}<div class="modal-actions"><span class="muted small" style="margin-right:auto">以后可以点右上角的名字再打开</span><button class="btn primary" data-close>知道了</button></div>` });
}
function firstGuide() {
  const key = `pt_guide_${S.me.id}`;
  if (localStorage.getItem(key) || document.querySelector('.overlay')) return;
  localStorage.setItem(key, '1');
  guideForm();
}

// ---- 登录、注册没成功时的弹窗 ----
const canSignup = () => UI.regInfo?.version >= 6;   // 账号服务还是旧版时，不出现「提交申请」
const toTab = (tab) => root.querySelector(`[data-action=login-tab][data-tab=${tab}]`)?.click();
function loginHelp(err, reg, data) {
  const msg = err?.message || String(err);
  if (reg && err?.raw?.can_apply && canSignup()) { signupForm(data); return; }
  const state = err?.raw?.signup;
  const known = !state && (reg ? /名单|姓名|注册码/.test(msg) : /用户名或密码|停用|删除/.test(msg));
  const tips = state ? `<p>${state === 'pending' ? '通过后用现在的用户名和密码就能登录，不用重新注册。' : '如果填错了，可以重新注册一次，再提交申请。'}</p>`
    : !known ? '' : reg ? `<p>本系统仅限团队成员使用，姓名要先在名单里才能注册。请联系管理员把你加入名单，再回来注册。</p><p class="muted">代理机构的账号由课题组开通，不能自助注册。</p>`
      : `<ul class="help-list"><li><b>还没有账号</b>：先注册。不在名单里的，注册时可以提交申请，管理员通过后就能登录。</li><li><b>忘记密码</b>：请管理员重置。</li><li><b>代理机构</b>：账号由课题组开通，请联系对接的同学或老师。</li></ul>`;
  const m = openModal({ title: reg ? '没有注册成功' : state ? '还不能登录' : '没有登录成功', body: `<div class="login-help"><div class="form-alert">${esc(msg)}</div>${tips}
    <div class="modal-actions">${(known && !reg) || state === 'rejected' ? '<button class="btn ghost" data-go-reg>去注册</button>' : ''}<button class="btn primary" data-close>知道了</button></div></div>` });
  m.el.querySelector('.btn.primary').focus();
  m.el.querySelector('[data-go-reg]')?.addEventListener('click', () => { m.close(); toTab('register'); });
}
// 不在名单里：用刚才填的内容直接提交申请
function signupForm(data) {
  openModal({
    title: '提交注册申请',
    body: `<form class="form login-help">
      <div class="form-alert">「${esc(data.name)}」不在可以直接注册的名单里。</div>
      <p>提交申请后，管理员在系统里就能看到。通过后，用刚才填的用户名 <b>${esc(data.username)}</b> 和密码登录。</p>
      <label class="field"><span>说明你是谁（可选，方便管理员确认）</span><textarea name="reason" rows="2" maxlength="300" placeholder="例如：2026 级硕士，导师是谁，参与哪个方向"></textarea></label>
      <div class="form-alert" data-err hidden></div>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>返回修改</button><button class="btn primary" type="submit">提交申请</button></div></form>`,
    onMount(m, close) {
      const f = m.querySelector('form');
      const box = m.querySelector('[data-err]');
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = f.querySelector('[type=submit]');
        if (btn.disabled) return;
        busy(btn, true, '提交中…'); box.hidden = true;
        try { await api.submitSignup({ ...data, reason: f.reason.value.trim() }); } catch (err) {
          box.textContent = err.message; box.hidden = false; busy(btn, false); return;
        }
        close();
        toTab('login');
        const login = root.querySelector('[data-form=login] [name=login]');
        if (login) login.value = data.username;
        const ok = openModal({ title: '申请已提交', body: `<div class="login-help"><p>管理员通过后，用 <b>${esc(data.username)}</b> 和刚才设的密码就能登录。</p><p class="muted">想知道处理了没有，直接登录试一下，会告诉你结果。</p>
          <div class="modal-actions"><button class="btn primary" data-close>知道了</button></div></div>` });
        ok.el.querySelector('.btn.primary').focus();
      });
      f.reason.focus();
    },
  });
}

// 批量归类：默认只列未分类的，可以切到全部条目跨主题调整
function topicPickForm(key) {
  if (!S.topics.length) { toast(can('manage') ? '请先新建主题' : '还没有主题', 'error'); return; }
  const nLoose = inTopic(NO_TOPIC).length;
  const cur = IDX.topics.get(key);
  const list = S.patents.slice().sort((a, b) => ts(a.created_at) - ts(b.created_at));
  openModal({
    title: '归类条目',
    wide: true,
    body: `<form class="form">
      <label class="field"><span>归入主题</span><select name="topic">${cur ? '' : '<option value="">请选择</option>'}${S.topics.map((x) => `<option value="${x.id}" ${x.id === key ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="${NO_TOPIC}">移出主题（变回未分类）</option></select></label>
      <div class="pick-tools"><div class="seg mini"><button type="button" data-scope="loose">未分类 ${nLoose}</button><button type="button" data-scope="all">全部条目 ${list.length}</button></div>
        <input type="search" data-q placeholder="按名称或撰写人过滤" aria-label="按名称或撰写人过滤">
        <span class="spacer"></span><button type="button" class="link-btn" data-all="1">全选</button><button type="button" class="link-btn" data-all="">全不选</button></div>
      <div class="pick-list tall">${list.map((p) => pickRowHtml(p, ` · ${topicOf(p) ? `<i class="dot" style="background:${safeColor(topicOf(p).color)}"></i>${esc(topicOf(p).name)}` : '未分类'}`, false)).join('')}
        <p class="muted small" data-empty hidden>没有符合条件的条目</p></div>
      ${membersOn() ? '<p class="share-tip">归入后，撰写人自动成为主题成员，能看到这个主题的全部条目和文件。</p>' : ''}
      ${pickActions('归类')}
    </form>`,
    onMount(m, close) {
      const f = m.querySelector('form');
      const q = m.querySelector('[data-q]');
      let scope = nLoose ? 'loose' : 'all';
      const pick = pickRows(m);
      const text = new Map(list.map((p) => [p.id, `${p.title} ${profile(p.owner_id)?.name || ''}`.toLowerCase()]));
      const filter = () => {
        const s = q.value.trim().toLowerCase();
        m.querySelectorAll('[data-scope]').forEach((b) => b.classList.toggle('on', b.dataset.scope === scope));
        pick.rows.forEach((r) => {   // 已经在目标主题里的不用再选
          const box = r.querySelector('input');
          box.disabled = r.dataset.topicRow === f.topic.value; if (box.disabled) box.checked = false;
          r.classList.toggle('off', box.disabled);
        });
        pick.show((r) => (scope === 'all' || r.dataset.topicRow === NO_TOPIC) && text.get(r.querySelector('input').value).includes(s));
      };
      m.querySelectorAll('[data-scope]').forEach((b) => b.addEventListener('click', () => { scope = b.dataset.scope; filter(); }));
      f.topic.addEventListener('change', () => { if (f.topic.value === NO_TOPIC) scope = 'all'; filter(); });
      q.addEventListener('input', filter);
      q.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
      m.querySelector('.pick-list').addEventListener('change', pick.update);
      m.querySelectorAll('[data-all]').forEach((b) => b.addEventListener('click', () => pick.check(() => !!b.dataset.all)));
      filter();
      onSubmit(m, close, '归类中…', async (fd) => {
        const to = fd.get('topic');
        const ps = pick.chosen();
        if (!to) { toast('请选择要归入的主题', 'error'); return false; }
        if (!ps.length) { toast('还没有选条目', 'error'); return false; }
        return run(() => api.assignTopic(ps.map((p) => p.id), to === NO_TOPIC ? null : to), to === NO_TOPIC ? `已把 ${ps.length} 篇移出主题` : `已把 ${ps.length} 篇归入「${IDX.topics.get(to).name}」`);
      });
    },
  });
}

const accountFields = (req) => `<div class="form-row">
        <label class="field"><span>对接人姓名</span><input name="acc_name" maxlength="40" ${req}></label>
        <label class="field"><span>用户名</span><input name="acc_user" placeholder="小写字母 / 数字，如 zhou" autocomplete="off" ${req}></label>
        <label class="field"><span>初始密码</span><input name="acc_pw" minlength="6" autocomplete="new-password" ${req}></label></div>`;
const accountOf = (fd, agencyId) => ({ role: 'agency', agency_id: agencyId, aliases: [], name: fd.get('acc_name').trim(), username: fd.get('acc_user').trim().toLowerCase(), password: fd.get('acc_pw') });

// then：建好后接着做什么（从「分配机构」进来的，建完回到分配）
function addAgencyForm(then = null) {
  let made = null;   // 机构已建好、账号没开成时，再点一次只补开账号
  openModal({
    title: '新建合作机构',
    body: `<form class="form">
      <label class="field"><span>机构名称</span><input name="name" required maxlength="60"></label>
      <label class="field"><span>联系方式（可选）</span><input name="contact" placeholder="联系人 / 电话 / 邮箱"></label>
      <label class="field"><span>内部备注（可选，不会给机构看）</span><input name="note"></label>
      <p class="share-tip">给对接人开一个账号，对方才能登录查看。也可以先空着，之后在「合作机构」里点「开账号」。</p>
      ${accountFields('')}
      ${formActions('创建')}</form>`,
    onMount(m, close) {
      onSubmit(m, close, '创建中…', async (fd) => {
        const name = fd.get('name').trim();
        if (!name) return false;
        const acc = accountOf(fd);
        const filled = [acc.name, acc.username, acc.password].filter(Boolean).length;
        if (filled && filled < 3) { toast('开账号需要把姓名、用户名、初始密码都填上，或者都留空', 'error'); return false; }
        const ok = await run(async () => {
          made ||= await api.addAgency({ name, contact: fd.get('contact').trim(), note: fd.get('note').trim(), sort_order: S.agencies.length + 1 });
          m.querySelectorAll('[name=name], [name=contact], [name=note]').forEach((i) => { i.readOnly = true; });
          if (filled) await api.adminCreateAccount({ ...acc, agency_id: made.id });
        }, filled ? `已创建「${name}」和账号 ${acc.username}，把用户名和初始密码告诉对方` : `已创建「${name}」`);
        if (ok && then) setTimeout(() => then(made.id));
        return ok;
      });
    },
    onClose() { if (made) reload().then(softRender).catch(() => {}); },
  });
}

function agencyAccountForm(a) {
  openModal({
    title: `给「${a.name}」开账号`,
    body: `<form class="form">${accountFields('required')}
      <p class="muted small" style="margin:0">把用户名和初始密码告诉对方，并提醒对方登录后修改密码。</p>${formActions('创建')}</form>`,
    onMount(m, close) {
      onSubmit(m, close, '创建中…', (fd) => run(() => api.adminCreateAccount(accountOf(fd, a.id)), `已创建账号 ${fd.get('acc_user').trim().toLowerCase()}`));
    },
  });
}

function changePwForm() {
  openModal({
    title: '修改密码',
    body: `<form class="form">
      <p class="muted small" style="margin:0">修改后会退出所有设备上的登录，需要用新密码重新登录。</p>
      <label class="field"><span>新密码</span><input type="password" name="pw" minlength="6" required autocomplete="new-password"></label>
      <label class="field"><span>再输一次</span><input type="password" name="pw2" minlength="6" required autocomplete="new-password"></label>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>取消</button><button class="btn primary" type="submit">确定</button></div></form>`,
    onMount(m, close) {
      m.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        if (fd.get('pw') !== fd.get('pw2')) return toast('两次输入不一致', 'error');
        const btn = e.target.querySelector('[type=submit]');
        busy(btn, true, '修改中…');
        try {
          await api.changePassword(fd.get('pw'));
          close();
          await leave('global');
          renderLogin();
          toast('密码已修改，请用新密码重新登录', 'ok');
        } catch (err) { busy(btn, false); handleErr(err); }
      });
    },
  });
}

function renameSelfForm() {
  openModal({
    title: '修改显示名',
    body: `<form class="form"><label class="field"><span>显示名</span><input name="name" value="${esc(S.me.name)}" required maxlength="20"></label>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>取消</button><button class="btn primary" type="submit">保存</button></div></form>`,
    onMount(m, close) {
      m.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = new FormData(e.target).get('name').trim();
        const btn = e.target.querySelector('[type=submit]');
        if (!name) return;
        busy(btn, true, '保存中…');
        const ok = await run(() => api.updateProfile(S.me.id, { name }), '已保存');
        busy(btn, false);
        if (ok) close();
      });
    },
  });
}

function createAccountForm(rosterId) {
  const r = S.roster.find((x) => x.id === rosterId);
  openModal({
    title: r ? `开通账号：${r.name}` : '新建账号',
    body: `<form class="form" autocomplete="off">
      <div class="form-row">
        <label class="field"><span>姓名</span><input name="name" value="${esc(r?.name || '')}" required ${r ? 'readonly' : ''}></label>
        <label class="field"><span>身份</span>${identitySelect(r ? identityOf(r) : 'student')}</label>
      </div>
      ${r ? '' : `<label class="field"><span>别名（可选）</span><input name="aliases" placeholder="多个用逗号或空格分隔"></label>`}
      <div class="form-row">
        <label class="field"><span>用户名</span><input name="username" required placeholder="如 zhangsan" autocomplete="off"></label>
        <label class="field"><span>初始密码</span><input name="password" required minlength="6" autocomplete="new-password"></label>
      </div>
      <p class="muted small" style="margin:0">${r ? (r.locked ? '这条名单记录会同时解除锁定。' : '') : '姓名不在名单中会自动加入名单；已在名单里的，新填的别名会并进去。'}把用户名和初始密码告诉对方，登录后可自行修改密码。</p>
      ${formActions('创建')}
    </form>`,
    onMount(m, close) {
      onSubmit(m, close, '创建中…', (fd) => run(() => api.adminCreateAccount({
        ...parseIdentity(fd.get('identity')), roster_id: r?.id,
        name: fd.get('name').trim(), aliases: parseAliases(fd.get('aliases')),
        username: fd.get('username').trim().toLowerCase(), password: fd.get('password'),
      }), `已创建账号 ${fd.get('username').trim().toLowerCase()}`));
    },
  });
}

function resetPwForm(p) {
  openModal({
    title: `重置密码：${p.name}`,
    body: `<form class="form" autocomplete="off">
      <label class="field"><span>新密码</span><input name="password" required minlength="6" autocomplete="new-password"></label>
      <p class="muted small" style="margin:0">用户名 <b>${esc(p.username || '')}</b>。把新密码告诉对方，登录后可自行修改。</p>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>取消</button><button class="btn primary" type="submit">重置</button></div></form>`,
    onMount(m, close) {
      m.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector('[type=submit]');
        busy(btn, true, '提交中…');
        try {
          await api.adminResetPassword(p.id, new FormData(e.target).get('password'));
          toast('密码已重置', 'ok'); close();
        } catch (err) { busy(btn, false); handleErr(err); }
      });
    },
  });
}

function rosterImportForm() {
  openModal({
    title: '批量导入名单',
    wide: true,
    body: `<form class="form">
      <label class="field"><span>每行一个人：姓名，别名1，别名2 …（别名可省略）</span>
        <textarea name="lines" rows="8" placeholder="张三，三哥，zhangsan&#10;李四&#10;陈老师，陈明"></textarea></label>
      <label class="field"><span>身份</span>${identitySelect('student')}</label>
      ${formActions('导入')}</form>`,
    onMount(m, close) {
      onSubmit(m, close, '导入中…', async (fd) => {
        const rows = String(fd.get('lines')).split('\n').map(parseAliases).filter((x) => x.length);
        const existing = new Set(S.roster.map((r) => r.name.toLowerCase()));
        const bad = [];
        let added = 0;
        let skipped = 0;
        for (const [name, ...aliases] of rows) {
          if (existing.has(name.toLowerCase())) { skipped++; continue; }
          try { await api.addRoster({ name, aliases, ...parseIdentity(fd.get('identity')) }); existing.add(name.toLowerCase()); added++; }
          catch (e) { if (e.code) throw e; bad.push(`${name}：${e.message}`); }
        }
        await run(async () => {});
        toast(`已导入 ${added} 人${skipped ? `，跳过已有的 ${skipped} 人` : ''}`, 'ok');
        bad.forEach((t) => toast(t, 'error'));
        return !bad.length;
      });
    },
  });
}

function addRoleForm() {
  openModal({
    title: '新建角色',
    body: `<form class="form">
      <label class="field"><span>角色名称</span><input name="label" required placeholder="例如：老师（管理员）"></label>
      <label class="field"><span>说明</span><input name="description" placeholder="职责说明（可选）"></label>
      <div class="perm-checks">${PERMS.map(([k, l, d]) => `<label class="check"><input type="checkbox" name="${k}"><span><b>${l}</b><em>${d}</em></span></label>`).join('')}
        <label class="check"><input type="checkbox" name="on_board"><span><b>默认上首页</b><em>新账号默认在总览显示成员卡片</em></span></label></div>
      <div class="modal-actions"><button type="button" class="btn ghost" data-close>取消</button><button class="btn primary" type="submit">创建</button></div></form>`,
    onMount(m, close) {
      m.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        const row = { key: 'r_' + Date.now().toString(36), label: f.label.value.trim(), description: f.description.value.trim(),
          on_board: f.on_board.checked, sort_order: S.roles.length + 1 };
        PERMS.forEach(([k]) => { row[k] = f[k].checked; });
        if (!row.label) return;
        const btn = f.querySelector('[type=submit]');
        busy(btn, true, '创建中…');
        const ok = await run(() => api.addRole(row), '已创建角色');
        busy(btn, false);
        if (ok) close();
      });
    },
  });
}

// 本人只能注销（停用）自己；管理员可以停用，或删除登录账号并把条目转交出去。两种都不会删掉条目和记录
function memberForm(m) {
  const self = m.id === S.me.id;
  if (roleOf(m).can_manage && m.is_active && !activeManagers(m.id).length) {
    toast('这是唯一的管理员，请先把其他人设为管理员', 'error');
    return;
  }
  const list = [...patentsOf(m.id), ...S.trash.filter((p) => p.owner_id === m.id)];
  const heirs = S.profiles.filter((x) => x.id !== m.id && canBeOwner(x));
  const left = patentsOf(m.id).length;
  const body = self ? `
      <p class="confirm-text">注销后会立即退出，这个账号不能再登录。你的条目、记录和文件都会保留${left ? `（名下还有 <b>${left}</b> 篇，建议先告诉管理员由谁接手）` : ''}；以后想恢复，请管理员重新启用。</p>` : `
      ${m.is_active ? `<label class="check"><input type="radio" name="mode" value="off" checked><span><b>停用账号（推荐）</b><em>立即退出并且不能再登录；条目、记录、姓名全部保留，随时可以恢复${left ? `。TA 名下的 ${left} 篇可以在编辑里更换撰写人` : ''}</em></span></label>` : ''}
      <label class="check"><input type="radio" name="mode" value="remove" ${m.is_active ? '' : 'checked'}><span><b>删除登录账号</b><em>TA 写过的记录和文件保留并继续显示姓名；名单记录会锁定，不能自己重新注册</em></span></label>
      ${list.length ? `<label class="field" data-heir><span>TA 名下的 ${list.length} 篇条目转交给</span><select name="to">${heirs.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('') || '<option value="">没有可以接手的成员</option>'}</select></label>` : ''}`;
  openModal({
    title: self ? '注销我的账号' : `停用 / 删除账号：${m.name}`,
    body: `<form class="form">${body}
      <label class="field"><span>请输入「${esc(m.name)}」确认</span><input name="confirm" autocomplete="off"></label>
      ${formActions(self ? '注销' : '确定', 'danger')}</form>`,
    onMount(md, close) {
      const heir = md.querySelector('[data-heir]');
      const sync = () => { if (heir) heir.hidden = md.querySelector('[name=mode]:checked')?.value !== 'remove'; };
      md.addEventListener('change', sync);
      sync();
      onSubmit(md, close, '处理中…', async (fd) => {
        if (fd.get('confirm').trim() !== m.name) { toast('输入的名字不一致', 'error'); return false; }
        if (self) {
          await api.setAccountActive(m.id, false);
          close();
          await leave();
          UI.loginMsg = '账号已注销。如需恢复，请联系管理员';
          renderLogin();
          return true;
        }
        const ok = await run(() => (fd.get('mode') === 'remove' ? api.removeAccount(m.id, list.length ? fd.get('to') || null : null) : api.setAccountActive(m.id, false)),
          fd.get('mode') === 'remove' ? `已删除账号 ${m.name}` : `已停用 ${m.name}`);
        if (ok && location.hash.includes(m.id)) location.hash = '#/';
        return ok;
      });
    },
  });
}

// 退出登录并清掉内存里的数据
async function leave(scope = 'local') {
  await api.signOut(scope);
  clearPreviewCache();
  Object.assign(S, { loaded: false, me: null, who: null, roles: [], profiles: [], agencies: [], roster: [], settings: [], patents: [], trash: [], events: [], files: [], marks: [] });
  rebuildIndex();
  Object.assign(UI, { booted: false, loginTab: 'login', loginMsg: '', reply: {}, homeTab: null, wsTab: null, sysSeen: new Set() });
  if (location.hash && location.hash !== '#/') location.hash = '#/';
}

// ======================= 文件上传（带实时进度 + 异常恢复） =======================
function tooBig(files) {
  const big = files.filter((f) => f.size > cfg.MAX_FILE_MB * 1024 * 1024);
  if (big.length) toast(`${big.map((f) => f.name).join('、')} 超过 ${cfg.MAX_FILE_MB} MB`, 'error');
  return big;
}
async function uploadFiles(pid, fileList) {
  const files = [...fileList];
  const big = tooBig(files);
  const ok = files.filter((f) => !big.includes(f));
  if (!ok.length) return;
  const p = patent(pid);
  const noteInput = root.querySelector('[data-file-note]');
  const visInput = root.querySelector('[name=file_visibility]');
  const pendingLanes = p.owner_id === S.me.id ? logic.pendingLanes(p).length : 0;
  const meta = { note: noteInput?.value.trim() || '', reply_to: replyIds(p), ...(visInput ? { visibility: visInput.value } : {}) };
  const zone = root.querySelector('.dropzone');
  const label = zone?.querySelector('[data-drop-label]');
  const progBox = zone?.querySelector('.upload-prog');
  const progBar = zone?.querySelector('.upload-prog-bar');
  const origLabel = label?.textContent || '';
  zone?.classList.add('uploading');
  if (progBox) progBox.hidden = false;

  let uploaded = 0;
  let freshPreviewId = null;
  const show = async () => {
    if (freshPreviewId) UI.preview[pid] = freshPreviewId;
    delete UI.reply[pid];
    await reload();
    if (!refreshDetailSoft(pid)) await render();
    else updateTopbarNotices();
  };
  try {
    for (const f of ok) {
      const at = (pct) => {
        if (label) label.textContent = `上传中 ${uploaded + 1}/${ok.length}：${f.name} (${pct}%)`;
        if (progBar) progBar.style.width = `${pct}%`;
      };
      at(0);
      const saved = await api.uploadFile(pid, f, meta, at);
      uploaded++;
      if (!freshPreviewId && saved?.id && previewKind(f.name)) freshPreviewId = saved.id;
    }
    if (noteInput) noteInput.value = '';
    await show();
    toast(`已上传 ${uploaded} 个文件${pendingLanes > 1 && !meta.reply_to.length ? '。还有意见没处理：在记录框上方选这次在回复谁，或点「知道了」' : ''}`, 'ok');
  } catch (e) {
    handleErr(e);
    if (uploaded > 0) try { await show(); } catch { /* ignore */ }
  } finally {
    if (zone?.isConnected) {
      zone.classList.remove('uploading');
      if (label) label.textContent = origLabel;
      if (progBox) progBox.hidden = true;
      if (progBar) progBar.style.width = '0%';
    }
  }
}

// ======================= 管理页自动保存 =======================
async function saveProfileField(t) {
  const id = t.closest('tr[data-profile]').dataset.profile;
  const old = profile(id);
  if (t.name === 'identity') return saveIdentity(t, old);
  let patch;
  if (t.name === 'name') {
    const name = t.value.trim();
    if (!name) { t.value = old.name; return toast('显示名不能为空', 'error'); }
    if (name === old.name) return;
    patch = { name };
  } else if (t.name === 'show_on_board') patch = { show_on_board: t.checked };
  else if (t.name === 'sort_order') patch = { sort_order: parseInt(t.value, 10) || 0 };
  else return;
  await run(() => api.updateProfile(id, patch), `已保存：${patch.name || old.name}`, true);
}

async function saveIdentity(t, old) {
  const next = parseIdentity(t.value);
  const back = () => { t.value = identityOf(old); };
  const next_ = IDX.roles.get(next.role);
  if (t.value === identityOf(old)) return;
  if (roleOf(old).can_manage && old.is_active && !next_?.can_manage) {
    if (!activeManagers(old.id).length) { back(); return toast('这是最后一位管理员，不能取消管理权限', 'error'); }
    if (old.id === S.me.id && !await confirmDialog('确定取消自己的管理权限？取消后将无法再进入管理页面。', '确定')) return back();
  }
  if (next.agency_id || old.agency_id) {
    const n = S.events.filter((e) => e.author_id === old.id && !SYSTEM_KINDS[e.kind] && (next.agency_id ? !e.agency_id : e.agency_id === old.agency_id)).length;
    const text = next.agency_id
      ? `把「${old.name}」归到「${agencyName(next.agency_id)}」？TA 将只能看到交给这家机构的条目。${n ? `TA 以前以课题组身份留下的 ${n} 条意见会改记到机构名下，并对这家机构可见。` : ''}`
      : `把「${old.name}」从「${agencyName(old.agency_id)}」转为课题组的「${roleOf({ role: next.role }).label}」？TA 将能看到全部条目${n ? `；TA 以前的 ${n} 条意见会变成仅内部可见` : ''}。`;
    if (!await confirmDialog(text, '确定')) return back();
    await run(() => api.setAccountAgency(old.id, next.agency_id, next.agency_id ? null : next.role), `已保存：${old.name}`, true);
    return;
  }
  await run(() => api.updateProfile(old.id, { role: next.role }), `已保存：${old.name}`, true);
}

async function saveRosterField(t) {
  const id = t.closest('tr[data-roster]').dataset.roster;
  const old = S.roster.find((r) => r.id === id);
  let patch;
  if (t.name === 'name') {
    const name = t.value.trim();
    if (!name) { t.value = old.name; return toast('姓名不能为空', 'error'); }
    if (name === old.name) return;
    patch = { name };
  } else if (t.name === 'aliases') patch = { aliases: parseAliases(t.value) };
  else if (t.name === 'identity') patch = parseIdentity(t.value);
  else return;
  await run(async () => {
    await api.updateRoster(id, patch);
    // 显示名原本和名单一致的，跟着改；自己另外起过显示名的不动
    const acc = profile(old.user_id);
    if (patch.name && acc && acc.name === old.name) await api.updateProfile(acc.id, { name: patch.name });
  }, `名单已保存：${patch.name || old.name}`, true);
}

async function saveTopicField(t) {
  const old = IDX.topics.get(t.closest('tr[data-topic]').dataset.topic);
  const v = t.value.trim();
  if (t.name === 'name' && !v) { t.value = old.name; return toast('主题名称不能为空', 'error'); }
  const patch = { [t.name]: t.name === 'sort_order' ? parseInt(v, 10) || 0 : t.name === 'default_agency_id' ? v || null : v };
  if (patch[t.name] === old[t.name]) return;
  await run(() => api.updateTopic(old.id, patch), `已保存：${patch.name || old.name}`, true);
}

async function saveAgencyField(t) {
  const old = IDX.agencies.get(t.closest('tr[data-agency]').dataset.agency);
  const v = t.value.trim();
  if (v === (old[t.name] || '')) return;
  if (t.name === 'name' && !v) { t.value = old.name; return toast('机构名称不能为空', 'error'); }
  await run(() => api.updateAgency(old.id, { [t.name]: v }), `已保存：${t.name === 'name' ? v : old.name}`, true);
}

async function saveRoleField(t) {
  const key = t.closest('tr[data-role]').dataset.role;
  const old = IDX.roles.get(key);
  let patch;
  if (t.name === 'label') {
    const label = t.value.trim();
    if (!label) { t.value = old.label; return toast('名称不能为空', 'error'); }
    patch = { label };
  } else if (t.name === 'description') patch = { description: t.value.trim() };
  else if (t.type === 'checkbox') {
    if (t.name === 'can_manage' && !t.checked
      && !S.profiles.some((p) => p.is_active && p.role !== key && roleOf(p).can_manage)) {
      t.checked = true; return toast('至少需要保留一位拥有「管理」权限的成员', 'error');
    }
    patch = { [t.name]: t.checked };
  } else return;
  await run(() => api.updateRole(key, patch), `角色已保存：${patch.label || old.label}`, true);
}

// ======================= 事件绑定 =======================
const softRender = () => {
  const r = parseRoute();
  if (r.name === 'patent' && patent(r.id) && refreshDetailSoft(r.id)) updateTopbarNotices();
  else render();
};
const actions = {
  menu(el) { const m = el.nextElementSibling; m.hidden = !m.hidden; },
  bell(el) { const m = el.nextElementSibling; m.hidden = !m.hidden; },
  async refresh(el) {
    el.classList.add('spin');
    try {
      await reload();
      softRender();
      toast('已同步最新数据', 'ok');
    } catch (e) { handleErr(e); }
    finally { el.classList.remove('spin'); }
  },
  retry() { S.loaded = false; render(); },
  async dismiss(el) {
    const pid = el.dataset.id;
    await run(() => api.markSeen([pid]), '已忽略', { softDetail: parseRoute().name === 'patent' ? pid : null });
  },
  // 只确认某一方的意见，其他人的未读意见不受影响
  async ack(el) {
    const pid = el.dataset.id;
    await run(() => api.markSeen([pid], el.dataset.lane), '已标为已读', { softDetail: pid });
  },
  'reply-lane'(el) {
    const p = patent(el.dataset.id);
    UI.reply[p.id] = new Set([el.dataset.lane]);
    refreshReply(p);
    const form = root.querySelector('[data-form=add-event]');
    form?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    form?.content.focus({ preventScroll: true });
  },
  'toggle-reply'(el) {
    const p = patent(el.dataset.id);
    const on = new Set(replyLanes(p));
    if (!on.delete(el.dataset.lane)) on.add(el.dataset.lane);
    UI.reply[p.id] = on;
    refreshReply(p);
  },
  async adopt(el) {
    const e = S.events.find((x) => x.id === el.dataset.id);
    const p = patent(e?.patent_id);
    if (!p) return;
    const patch = suggestDiff(p, e.suggest);
    if (patch.stage && !STAGES.some((s) => s.name === patch.stage)) delete patch.stage;
    if (!Object.keys(patch).length) return toast('建议的阶段已经不在阶段列表里，请手动修改', 'error');
    await run(async () => {
      await api.updatePatent(p.id, patch);
      if (p.owner_id === S.me.id && e.agency_id) await api.markSeen([p.id], `a:${e.agency_id}`);
      else if (p.owner_id === S.me.id) await api.markSeen([p.id], e.author_id ? `u:${e.author_id}` : `x:${e.author_name || ''}`);   // 账号已删除的审核人按姓名记
    }, '已采纳建议', { softDetail: p.id });
  },
  'home-tab'(el) { UI.homeTab = el.dataset.tab; render(); },
  'ws-tab'(el) { UI.wsTab = el.dataset.tab; render(); },
  'cm-filter'(el) { UI.cmPendingOnly = el.dataset.v === 'pending'; UI.moreComments = UI.cmPendingOnly; render(); },
  async 'dismiss-all'(el) {
    const ids = myNotices().map((n) => n.p).filter((p) => !el.dataset.topic || topicKey(p) === el.dataset.topic).map((p) => p.id);   // 专题页只忽略本主题的
    if (ids.length) await run(() => api.markSeen(ids), `已忽略 ${ids.length} 篇的新动态`);
  },
  async logout() {
    await leave();
    renderLogin();
  },
  'login-tab'(el) {
    UI.loginTab = el.dataset.tab;
    UI.loginMsg = '';
    renderLogin();
    if (UI.loginTab === 'register') loadRegInfo();
  },
  'change-pw': changePwForm,
  'rename-self': renameSelfForm,
  async 'reset-demo'() {
    if (await confirmDialog('将清空本浏览器中的演示数据并恢复示例数据，确定？', '重置')) {
      clearPreviewCache();
      api.resetDemo();
      location.hash = '#/';
      location.reload();
    }
  },
  'toggle-card'(el) {
    const id = el.dataset.id;
    if (UI.expanded.has(id)) UI.expanded.delete(id); else UI.expanded.add(id);
    el.closest('.member-card').classList.toggle('expanded', UI.expanded.has(id));
  },
  'more-comments'() { UI.moreComments = !UI.moreComments; render(); },
  'home-view'(el) { UI.homeView = el.dataset.v; localStorage.setItem('pt_home_view', UI.homeView); render(); },
  'open-notices'() { UI.homeTab = 'notices'; UI.homeView = 'member'; render(); window.scrollTo(0, 0); },   // 只看这一次，不改默认视图
  guide() { root.querySelectorAll('.user-menu .menu').forEach((m) => { m.hidden = true; }); guideForm(); },
  'join-topic'(el) { joinTopicForm(IDX.topics.get(el.dataset.id)); },
  'ask-topic'() { askTopicForm(); },
  'decide-signup'(el) { decideSignupForm(S.signups.find((r) => r.id === el.dataset.id)); },
  'decide-request'(el) { decideForm(S.requests.find((r) => r.id === el.dataset.id)); },
  async 'close-request'(el) {
    const r = S.requests.find((x) => x.id === el.dataset.id);
    if (r.status === 'pending' && !await confirmDialog('撤回这条申请？', '撤回')) return;
    await run(() => api.closeRequest(r.id), r.status === 'pending' ? '已撤回' : '');
  },
  'add-topic'() { topicForm(); },
  'edit-topic'(el) { topicForm(IDX.topics.get(el.dataset.id)); },
  'topic-pick'(el) { topicPickForm(el.dataset.id); },
  'topic-assign'(el) { topicAssignForm(el.dataset.id); },
  async 'del-topic'(el) {
    const x = IDX.topics.get(el.dataset.id);
    const n = inTopic(x.id).length;
    if (await confirmDialog(`删除主题「${x.name}」？${n ? `其中 ${n} 篇条目不会删除，会变回未分类。` : ''}`)) await run(() => api.deleteTopic(x.id), '已删除主题');
  },
  'new-patent'(el) { patentForm(null, el.dataset.owner, el.dataset.topic); },
  'edit-patent'(el) { patentForm(patent(el.dataset.id)); },
  async 'del-patent'(el) {
    const p = patent(el.dataset.id);
    if (!await confirmDialog(`删除「${p.title}」？会先移到回收站，记录和文件都保留，管理员可以恢复${p.agency_id && p.agency_visible ? `；「${agencyName(p.agency_id)}」会立即看不到这篇` : ''}。`, '删除')) return;
    const ownerId = p.owner_id;
    if (await run(() => api.trashPatent(p.id), '已移到回收站')) location.hash = `#/member/${ownerId}`;
  },
  async restore(el) {
    const p = S.trash.find((x) => x.id === el.dataset.id);
    if (p) await run(() => api.restorePatent(p.id), `已恢复「${p.title}」`);
  },
  async purge(el) {
    const p = S.trash.find((x) => x.id === el.dataset.id);
    const fs = p ? filesOf(p.id) : [];
    if (!p || !await confirmDialog(`彻底删除「${p.title}」？全部进展记录和 ${fs.length} 个文件会一起清除，无法恢复。`, '彻底删除')) return;
    await run(async () => { await api.purgePatent(p.id); fs.forEach((f) => invalidatePreview(f.id)); }, '已彻底删除', true);
  },
  assign(el) { assignForm(patent(el.dataset.id)); },
  async 'toggle-open'(el) {
    const p = patent(el.dataset.id);
    const org = agencyName(p.agency_id);
    const nf = filesOf(p.id).filter((f) => f.visibility === 'shared').length;
    const ne = eventsOf(p.id).filter((e) => e.visibility === 'shared' && !SYSTEM_KINDS[e.kind]).length;
    const text = p.agency_visible ? `暂停开放后，「${org}」会立即看不到这篇，随时可以再开放。`
      : `开放后，「${org}」能看到这篇的名称、进度、阶段、截止日期，以及标为「共享」的 ${nf} 个文件和 ${ne} 条记录。${nf ? '' : '目前没有共享的文件，可以在文件列表里点编辑改成共享。'}`;
    if (await confirmDialog(text, p.agency_visible ? '暂停开放' : '开放')) {
      await run(() => (canEdit(p) ? api.updatePatent(p.id, { agency_visible: !p.agency_visible }) : api.assignAgency([p.id], p.agency_id, { visible: !p.agency_visible })), p.agency_visible ? '已暂停开放' : `已开放给「${org}」`, { softDetail: p.id });
    }
  },
  'edit-event'(el) {
    const ev = S.events.find((x) => x.id === el.dataset.id);
    if (ev && patent(ev.patent_id)) editEventForm(ev, patent(ev.patent_id));
  },
  async 'del-event'(el) {
    const ev = S.events.find((x) => x.id === el.dataset.id);
    const n = filesOf(ev?.patent_id).filter((f) => f.event_id === ev.id).length;
    if (ev && await confirmDialog(`删除这条记录？${n ? `随它提交的 ${n} 个文件会保留在文件列表里。` : ''}`)) {
      await run(() => api.deleteEvent(ev.id), '已删除', { softDetail: ev.patent_id });
    }
  },
  'clear-attach'(el) {
    const form = el.closest('form');
    form.attach.value = '';
    form.querySelector('[data-attach-name]').textContent = '';
    el.hidden = true;
  },
  'edit-file'(el) {
    const f = S.files.find((x) => x.id === el.dataset.id);
    if (f) editFileForm(f);
  },
  async 'del-file'(el) {
    const f = S.files.find((x) => x.id === el.dataset.id);
    if (f && await confirmDialog(`删除文件「${f.name}」？`)) {
      await run(async () => {
        await api.deleteFile(f);
        invalidatePreview(f.id);
      }, '已删除', { softDetail: f.patent_id });
    }
  },
  async 'dl-file'(el) {
    const f = S.files.find((x) => x.id === el.dataset.id);
    if (!f) return;
    try {
      const url = await api.fileUrl(f, true);
      const a = document.createElement('a');
      a.href = url; a.download = f.name; a.target = '_blank'; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
    } catch (e) { handleErr(e); }
  },
  async 'pv-open'(el) {
    const f = S.files.find((x) => x.id === el.dataset.id);
    if (!f || !opensInTab(f.name)) return;
    try {
      let url = await api.fileUrl(f, false);
      if (url.startsWith('data:')) {
        url = URL.createObjectURL(safeBlob(f.name, await api.fileBlob(f)));
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      window.open(url, '_blank', 'noopener');
    } catch (e) { handleErr(e); }
  },
  'pv-wide'(el) {
    UI.widePv = !UI.widePv;
    localStorage.setItem('pt_pv_wide', UI.widePv ? '1' : '0');
    el.classList.toggle('active', UI.widePv);
    el.title = UI.widePv ? '切换回左右分栏' : '切换为宽屏预览';
    root.querySelector('[data-detail-grid]')?.classList.toggle('wide-pv', UI.widePv);
  },
  'pv-file'(el) {
    const f = S.files.find((x) => x.id === el.dataset.id);
    if (!f) return;
    UI.preview[f.patent_id] = f.id;
    const box = root.querySelector('.pv-box:not(.full)');
    if (!box) return render();
    root.querySelectorAll('.file-item').forEach((li) => li.classList.toggle('on', li.contains(el)));
    mountPreview(box, f);
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  },
  'pv-load'(el) {
    UI.pvForce.add(el.dataset.id);
    const box = el.closest('[data-pv]');
    fillPreview(box, S.files.find((x) => x.id === el.dataset.id), true);
  },
  'pv-full'(el) {
    const f = S.files.find((x) => x.id === el.closest('[data-pv]').dataset.pv);
    if (!f) return;
    openModal({
      title: '文件预览', wide: true, cls: 'xl',
      body: pvBoxHtml(f, true),
      onMount(m) { fillPreview(m.querySelector('[data-pv]'), f, true); },
    });
  },
  'pv-step'(el) {
    const box = el.closest('[data-pv]');
    const cur = S.files.find((x) => x.id === box?.dataset.pv);
    if (!cur) return;
    const files = filesOf(cur.patent_id);
    if (files.length < 2) return;
    const i = files.findIndex((x) => x.id === cur.id);
    const next = files[(i + +el.dataset.d + files.length) % files.length];
    if (!box.classList.contains('full')) {
      UI.preview[cur.patent_id] = next.id;
      root.querySelectorAll('.file-item').forEach((li) =>
        li.classList.toggle('on', li.querySelector('[data-action=pv-file]')?.dataset.id === next.id));
    }
    mountPreview(box, next);
  },
  'pv-zoom'(el) {
    const d = +el.dataset.d;
    UI.zoom = d === 0 ? 1 : clamp(Math.round((UI.zoom + d * 0.1) * 10) / 10, 0.5, 2);
    localStorage.setItem('pt_pv_zoom', UI.zoom);
    document.querySelectorAll('.pv-body').forEach((b) => b.style.setProperty('--pvz', UI.zoom));
    document.querySelectorAll('.pv-zl').forEach((b) => { b.textContent = Math.round(UI.zoom * 100) + '%'; });
  },
  'sort-all'(el) {
    const key = el.dataset.sort;
    if (F.sort === key) F.dir = -F.dir;
    else { F.sort = key; F.dir = key === 'progress' || key === 'files' ? -1 : 1; }
    render();
  },
  'clear-filters'() {
    Object.assign(F, NO_FILTER);
    render();
  },
  'export-csv': exportCsv,
  // ---- 管理 ----
  'del-member'(el) { memberForm(profile(el.dataset.id)); },
  async 'enable-account'(el) {
    const p = profile(el.dataset.id);
    if (await confirmDialog(`重新启用「${p.name}」？TA 可以用原来的用户名和密码登录，身份仍是「${identityLabel(p)}」。`, '启用')) await run(() => api.setAccountActive(p.id, true), `已启用 ${p.name}`);
  },
  'create-account'(el) { createAccountForm(el.dataset.roster); },
  'reset-pw'(el) { resetPwForm(profile(el.dataset.id)); },
  'roster-import': rosterImportForm,
  async 'unlock-roster'(el) {
    const r = S.roster.find((x) => x.id === el.dataset.id);
    if (await confirmDialog(`解除「${r.name}」的锁定？${r.agency_id ? '之后可以重新开通账号。' : 'TA 将可以自己重新注册。'}`, '解除锁定')) await run(() => api.updateRoster(r.id, { locked: false }), '已解除锁定');
  },
  async 'del-roster'(el) {
    const r = S.roster.find((x) => x.id === el.dataset.id);
    if (await confirmDialog(`把「${r.name}」移出名单？TA 将不能再自助注册。`, '移出')) await run(() => api.deleteRoster(r.id), '已移出名单');
  },
  'add-agency'() { addAgencyForm(); },
  'agency-account'(el) { agencyAccountForm(IDX.agencies.get(el.dataset.id)); },
  'bulk-assign'(el) { bulkAssignForm(IDX.agencies.get(el.dataset.id)); },
  async 'toggle-agency'(el) {
    const a = IDX.agencies.get(el.dataset.id);
    if (a.is_active && !await confirmDialog(`停用「${a.name}」？这家机构的所有账号会立即失去访问权限，条目和往来记录保留。`, '停用')) return;
    await run(() => api.updateAgency(a.id, { is_active: !a.is_active }), a.is_active ? `已停用「${a.name}」` : `已启用「${a.name}」`);
  },
  async 'del-agency'(el) {
    const a = IDX.agencies.get(el.dataset.id);
    if (await confirmDialog(`删除合作机构「${a.name}」？`)) await run(() => api.deleteAgency(a.id), '已删除');
  },
  'add-role': addRoleForm,
  async 'del-role'(el) {
    const r = IDX.roles.get(el.dataset.id);
    if (await confirmDialog(`删除角色「${r.label}」？`)) await run(() => api.deleteRole(r.key), '已删除角色');
  },
  async 'check-service'(el) {
    busy(el, true, '检测中…');
    try {
      const d = await api.registrationInfo();
      if (!(d.version >= 6)) toast('账号服务还是旧版，请在 Supabase → Edge Functions → account 里替换为最新代码并重新部署', 'error');
      else toast(`账号服务正常${d.code_required ? '（已启用注册码）' : ''}`, 'ok');
    } catch (e) { handleErr(e); }
    busy(el, false);
  },
  async 'check-storage'(el) {
    busy(el, true, '查询中…');
    try {
      const u = await api.storageUsage();
      const size = u.orphans.reduce((n, o) => n + o.size, 0);
      UI.orphans = u.orphans.map((o) => o.name);
      root.querySelector('[data-usage]').innerHTML = `共 ${u.files} 个文件，占用 ${fmtSize(u.bytes)}。${u.orphans.length
        ? `其中 ${u.orphans.length} 个（${fmtSize(size)}）是没有登记的残留文件，网页里看不到。<button class="link-btn" data-action="clean-orphans">清理</button>` : '没有残留文件。'}`;
    } catch (e) { handleErr(e); }
    busy(el, false);
  },
  async 'clean-orphans'() {
    const names = UI.orphans || [];
    if (!names.length || !await confirmDialog(`清理 ${names.length} 个残留文件？它们没有对应任何条目，清理后无法恢复。`, '清理')) return;
    try {
      await api.removeOrphans(names);
      toast(`已清理 ${names.length} 个残留文件`, 'ok');
      root.querySelector('[data-action=check-storage]')?.click();
    } catch (e) { handleErr(e); }
  },
};

root.addEventListener('click', (e) => {
  const a = e.target.closest('[data-action]');
  if (a) { e.preventDefault(); actions[a.dataset.action]?.(a, e); return; }
  // 表格行点击：保留原生 <a> 的中键 / Ctrl 新标签打开能力
  if (e.target.closest('a')) return;
  const tr = e.target.closest('[data-href]');
  if (tr) location.hash = tr.dataset.href;
});
document.addEventListener('click', (e) => {
  const a = e.target.closest('.overlay [data-action]');
  if (a) { e.preventDefault(); actions[a.dataset.action]?.(a, e); }
  if (!e.target.closest('.user-menu')) root.querySelectorAll('.user-menu .menu').forEach((m) => { m.hidden = true; });
  if (!e.target.closest('.bell-wrap') || e.target.closest('.nt-main')) root.querySelectorAll('.bell-menu').forEach((m) => { m.hidden = true; });
});

// 预览快捷键：左右方向键切换上一个 / 下一个文件
document.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
  const box = document.querySelector('.overlay [data-pv]') || root.querySelector('[data-pv]');
  if (!box) return;
  const stepBtn = box.querySelector(`[data-action=pv-step][data-d="${e.key === 'ArrowLeft' ? -1 : 1}"]`);
  if (stepBtn) { e.preventDefault(); actions['pv-step'](stepBtn); }
});

root.addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.change === 'progress') {
    t.style.setProperty('--v', t.value + '%');
    root.querySelector('[data-progress-label]').textContent = t.value + '%';
  }
  if (t.dataset.filter) {
    F[t.dataset.filter] = t.value;
    root.querySelector('[data-table]').innerHTML = tableRows();
  }
});

root.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.closest('tr[data-profile]')) return saveProfileField(t);
  if (t.closest('tr[data-roster]')) return saveRosterField(t);
  if (t.closest('tr[data-role]')) return saveRoleField(t);
  if (t.closest('tr[data-agency]')) return saveAgencyField(t);
  if (t.closest('tr[data-topic]')) return saveTopicField(t);
  if ('vis' in t.dataset) t.dataset.touched = '1';
  const c = t.dataset.change;
  if (c === 'progress') await run(() => api.updatePatent(t.dataset.id, { progress: +t.value }), '进度已更新', { refreshOnError: true, softDetail: t.dataset.id });
  else if (c === 'stage') await run(() => api.updatePatent(t.dataset.id, { stage: t.value }), '阶段已更新', { refreshOnError: true, softDetail: t.dataset.id });
  else if (c === 'upload') { await uploadFiles(t.dataset.id, t.files); t.value = ''; }
  else if (c === 'ev-attach') {
    const fs = [...t.files];
    t.form.querySelector('[data-attach-name]').textContent = !fs.length ? '' : fs.length === 1 ? `${fs[0].name} (${fmtSize(fs[0].size)})` : `${fs.length} 个文件 (${fmtSize(fs.reduce((n, f) => n + f.size, 0))})`;
    t.form.querySelector('[data-action=clear-attach]').hidden = !fs.length;
  } else if (c === 'event-kind') {
    if (t.form.stage_sync) t.form.stage_sync.value = stageByFlag(EVENT_KINDS[t.value]?.flag);
    refreshReply(patent(t.form.dataset.id));
  }
});

// 注册时实时校验姓名（设了注册码的，先填对注册码才会回答）
root.addEventListener('focusout', async (e) => {
  if (!e.target.matches('[data-check-name], [data-check-code]')) return;
  const form = e.target.form;
  const name = form.elements.name.value.trim();
  if (!name) return;
  const hint = form.querySelector('[data-name-hint]');
  try {
    const d = await api.checkName(name, form.elements.code?.value || '');
    hint.textContent = { ok: `✓ 名单匹配：${d.name}`, taken: `「${d.name}」已经注册过账号，忘记密码请联系管理员`,
      not_found: canSignup() ? '名单中没有这个姓名，填好后点「注册」可以提交申请' : '名单中没有这个姓名，请联系管理员添加', ambiguous: '匹配到多条名单记录，请联系管理员',
      admin_only: canSignup() ? '这个姓名不能直接注册，填好后点「注册」可以提交申请' : '这个姓名不能自助注册，请联系管理员开通账号', need_code: '请先填写正确的注册码，再核对姓名' }[d.status];
    hint.className = 'hint ' + (d.status === 'ok' ? 'good' : 'bad');
  } catch (err) {
    hint.textContent = err.message; hint.className = 'hint bad';
  }
});

root.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('.admin-table tr input')) e.target.blur();
});

// 没进得去：弹窗说明原因和怎么办；已经登录成功、只是后面读数据出错的，按普通错误处理
function loginFailed(err, reg, data) {
  if (api.getSession()) { handleErr(err); return; }
  console.error(err);
  checkVersion(true);
  loginHelp(err, reg, data);
}

async function enter(login) {
  await login();
  UI.loginMsg = '';
  UI.loginTab = 'login';
  S.loaded = false;
  await reload();
  UI.booted = true;
  location.hash = isWriterOnly() ? `#/member/${S.me.id}` : '#/';
  await render();
  firstGuide();
}

root.addEventListener('submit', async (e) => {
  const f = e.target;
  const kind = f.dataset.form;
  if (!kind) return;
  e.preventDefault();
  const fd = new FormData(f);
  const btn = f.querySelector('[type=submit]');
  if (btn.disabled) return;

  if (kind === 'login') {
    busy(btn, true, '登录中…');
    try { await enter(() => api.signIn(fd.get('login'), fd.get('password'))); } catch (err) { busy(btn, false); loginFailed(err, false); }
  }

  if (kind === 'register') {
    if (fd.get('password') !== fd.get('password2')) return toast('两次输入的密码不一致', 'error');
    busy(btn, true, '注册中…');
    const data = { name: fd.get('name').trim(), username: fd.get('username').trim().toLowerCase(), password: fd.get('password'), code: fd.get('code') || '' };
    try {
      await enter(() => api.register(data));
      toast('注册成功，欢迎！', 'ok');
    } catch (err) { busy(btn, false); loginFailed(err, true, data); }
  }

  if (kind === 'add-event') await submitRecord(f, fd, btn);

  if (kind === 'roster-add') {
    const name = fd.get('name').trim();
    if (!name) return;
    busy(btn, true, '添加中…');
    await run(() => api.addRoster({ name, aliases: parseAliases(fd.get('aliases')), ...parseIdentity(fd.get('identity')) }), `已把 ${name} 加入名单`);
    busy(btn, false);
  }

  if (kind === 'settings') {
    busy(btn, true, '保存中…');
    await run(() => api.setSetting('register_code', fd.get('register_code').trim()), '设置已保存');
    busy(btn, false);
  }
});

async function submitRecord(f, fd, btn) {
  const p = patent(f.dataset.id);
  const mine = p.owner_id === S.me.id;
  const content = fd.get('content').trim();
  const kind = fd.get('kind');
  const files = [...(f.attach?.files || [])];
  const suggest = { stage: fd.get('s_stage') || '', due_date: fd.get('s_due') || '', application_no: (fd.get('s_no') || '').trim() };
  const hasSuggest = Object.values(suggest).some(Boolean);
  if (!content && kind !== 'submit' && !files.length && !hasSuggest) return toast('请填写内容或附带文件', 'error');
  if (tooBig(files).length) return;

  const visibility = fd.get('visibility') || undefined;
  const stage = fd.get('stage_sync');
  const patch = {
    ...(visibility === 'shared' && p.agency_id && !p.agency_visible && canEdit(p) ? { agency_visible: true } : {}),
    ...(stage && p.stage !== stage ? { stage } : {}),
  };
  const waiting = mine ? logic.pendingLanes(p).length : 0;
  const reply_to = replyIds(p);
  let warn = '';
  busy(btn, true, '提交中…');
  const ok = await run(async () => {
    const saved = await api.addRecord({
      patent_id: p.id, kind, content: content || (files.length ? `上传附件：${files.map((x) => x.name).join('、')}` : ''),
      happened_on: fd.get('happened_on') || today(), visibility, reply_to, suggest: hasSuggest ? suggest : null,
    }, files, (i, pct) => { btn.textContent = `上传 ${files.length > 1 ? `${i + 1}/${files.length} ` : ''}${pct}%`; });
    delete UI.reply[p.id];
    UI.attachOf = saved?.id;
    // 记录已经写进去了：后面这步失败只提示，不让人重复提交一遍
    if (Object.keys(patch).length) await api.updatePatent(p.id, patch).catch((e) => { warn = e.message; });
  }, null, { softDetail: p.id });
  busy(btn, false);
  if (!ok) return;
  if (warn) toast(`记录已添加，但阶段没有改成功：${warn}`, 'error');
  else toast(!mine ? '意见已提交，已同步到撰写人的进展记录'
    : waiting > 1 && !reply_to.length ? '已添加记录。还有意见没处理：在记录框上方选这次在回复谁，或点「知道了」' : '已添加记录', 'ok');
  f.content.value = '';
  if (f.attach) f.attach.value = '';
  f.querySelector('[data-attach-name]').textContent = '';
  f.querySelector('[data-action=clear-attach]').hidden = true;
  const d = f.querySelector('.ef-suggest');
  if (d) { d.open = false; d.querySelectorAll('select, input').forEach((x) => { x.value = ''; }); }
  delete f.visibility?.dataset.touched;
  // 刚附带的文件直接显示在预览框
  const fresh = files.length && filesOf(p.id).filter((x) => x.event_id === UI.attachOf && previewKind(x.name)).pop();   // 最先选的那个
  if (fresh) { UI.preview[p.id] = fresh.id; refreshDetailSoft(p.id); } else refreshReply(patent(p.id) || p);
}

// 记住「全部动态」展开状态（toggle 事件不冒泡，用捕获）
root.addEventListener('toggle', (e) => {
  if (e.target.matches?.('[data-feed]')) localStorage.setItem('pt_feed_open', e.target.open ? '1' : '0');
}, true);

// 拖拽上传
root.addEventListener('dragover', (e) => {
  const z = e.target.closest('[data-drop]');
  if (z) { e.preventDefault(); z.classList.add('over'); }
});
root.addEventListener('dragleave', (e) => { e.target.closest('[data-drop]')?.classList.remove('over'); });
root.addEventListener('drop', (e) => {
  const z = e.target.closest('[data-drop]');
  if (!z) return;
  e.preventDefault();
  z.classList.remove('over');
  uploadFiles(z.dataset.drop, e.dataTransfer.files);
});

render().then(() => { if (S.loaded && S.me && api.getSession()) firstGuide(); });
checkVersion();
