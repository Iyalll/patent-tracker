// 演示后端：所有数据存在当前浏览器 localStorage，用于本地预览界面与权限逻辑
// 权限规则与 supabase/schema.sql 保持一致；人名、机构名均为虚构
// config.js 里填好 SUPABASE_URL / SUPABASE_KEY 后会自动切换到真实后端

const DB_KEY = 'pt_demo_db_v8';
const SES_KEY = 'pt_demo_session_v7';

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Math.random().toString(36).slice(2) + Date.now().toString(36));
const now = () => new Date().toISOString();
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString();
const dateAgo = (n) => daysAgo(n).slice(0, 10);
const norm = (s) => String(s ?? '').trim().toLowerCase();
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const COMMENT_KINDS = ['feedback', 'advisor', 'note'];
const SYSTEM_KINDS = ['stage', 'assign'];

const DEFAULT_ROLES = [
  { key: 'student', label: '学生', description: '撰写自己的条目、上报进度；同主题的条目只读，看不到其他主题的条目',
    can_own: true, can_comment: false, can_edit_all: false, can_manage: false, on_board: true, sort_order: 1 },
  { key: 'admin', label: '管理员', description: '管理账号、名单、合作机构、角色；可修改所有条目',
    can_own: true, can_comment: true, can_edit_all: true, can_manage: true, on_board: true, sort_order: 3 },
  { key: 'agency', label: '代理机构', description: '只能看到交给本机构的条目，可提意见、传文件；看不到其他条目和人员',
    can_own: false, can_comment: true, can_edit_all: false, can_manage: false, on_board: false, sort_order: 9 },
];

function seed() {
  const [u1, u2, u3, u4, u5, u6, g1, g2, t1, t2, t3] = Array.from({ length: 11 }, uid);
  const P = (id, name, username, role, sort, o = {}) => ({ id, name, username, role, show_on_board: role !== 'agency',
    sort_order: sort, agency_id: null, is_active: true, created_at: daysAgo(40), ...o });
  const profiles = [
    P(u1, '张三', 'zhangsan', 'admin', 1), P(u2, '李四', 'lisi', 'student', 2), P(u3, '王五', 'wangwu', 'student', 3),
    P(u4, '陈老师', 'chen', 'admin', 9, { show_on_board: false, created_at: daysAgo(20) }),
    P(u5, '周经办', 'zhou', 'agency', 20, { agency_id: g1, created_at: daysAgo(18) }),
    P(u6, '吴经办', 'wu', 'agency', 21, { agency_id: g2, created_at: daysAgo(10) }),
  ];
  const accounts = profiles.map((p) => ({ username: p.username, password: '123456', userId: p.id }));
  const agencies = [
    { id: g1, name: '示例代理甲', contact: '周经办 · 演示用联系方式', note: '演示数据', is_active: true, sort_order: 1, created_at: daysAgo(40) },
    { id: g2, name: '示例代理乙', contact: '', note: '用来体验：两家机构互相看不到', is_active: true, sort_order: 2, created_at: daysAgo(12) },
  ];
  const topics = [
    { id: t1, name: '装备退化建模与健康预测', description: '围绕维修事件时间不确定、非运行事件等情形，研究训练样本构建、阈值自适应和健康状态继承方法。', color: '#0b5eb2', default_agency_id: g1, sort_order: 1, created_at: daysAgo(35) },
    { id: t2, name: '故障检索与多模态证据对齐', description: '跨型号、跨文档的故障语义检索，把维修文本、图像和传感器数据对应到同一次维修事件。', color: '#b4690e', default_agency_id: null, sort_order: 2, created_at: daysAgo(34) },
    { id: t3, name: '检查与维修联合决策', description: '根因不确定时，如何安排检查、维修动作和故障追溯。', color: '#5f3dc4', default_agency_id: g2, sort_order: 3, created_at: daysAgo(33) },
  ];
  const R = (name, aliases, role, user_id = null, agency_id = null) => ({ id: uid(), name, aliases, role, user_id, agency_id, locked: false, note: '', created_at: daysAgo(40) });
  const roster = [
    R('张三', ['三哥'], 'admin', u1), R('李四', ['小李'], 'student', u2), R('王五', [], 'student', u3),
    R('陈老师', ['dr.chen'], 'admin', u4), R('周经办', [], 'agency', u5, g1), R('吴经办', [], 'agency', u6, g2),
    R('赵六', ['小赵', 'zhaoliu'], 'student'),
  ];
  const T = (owner, title, progress, stage, o = {}) => ({
    id: uid(), title, kind: '发明专利', owner_id: owner, progress, stage, due_date: null, description: '', agency_id: null, agency_visible: true, topic_id: null,
    application_no: '', deleted_at: null, deleted_by: null, created_by: owner, created_at: daysAgo(o.age || 20), updated_at: daysAgo(Math.max(1, (o.age || 20) - 12)), ...o,
  });
  const inDays = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const patents = [
    T(u1, '一种基于维修事件时间不确定性的装备退化训练样本构建方法', 100, '交专利中心审核', { age: 30, due_date: inDays(5), description: '航空装备智能运维专项', agency_id: g1, topic_id: t1 }),
    T(u1, '一种基于故障语义锚点的跨型号装备故障理解与检索方法', 45, '撰写中', { age: 20, due_date: inDays(18), description: '国家自然基金面上项目', topic_id: t2 }),
    T(u1, '一种根因不确定条件下的装备检查与维修联合决策方法', 20, '撰写中', { age: 18, topic_id: t3 }),
    T(u1, '一种面向部件流转的装备健康状态迁移与一致性校验方法', 0, '撰写中', { age: 15, topic_id: t1 }),
    T(u2, '一种非运行事件后装备健康预测模型的适用性判定方法', 60, '导师审核', { age: 22, due_date: inDays(3), description: '重点研发子课题', topic_id: t1 }),
    T(u2, '一种基于检查反馈的装备告警事件级阈值自适应方法', 10, '撰写中', { age: 14, topic_id: t1 }),
    T(u2, '设备维护跨文档条件检索系统', 100, '已授权/登记', { kind: '软件著作权', age: 60, description: '已完成软著登记', application_no: '示例登记号 0001' }),
    T(u3, '一种面向航空发动机维修事件的异步多模态证据对齐与检索方法', 100, '返回修改', { age: 32, due_date: dateAgo(3), description: '航空发动机 PHM 项目', agency_id: g1, topic_id: t2 }),
    T(u3, '一种基于发动机构型与维修文档适用性约束的多模态检索方法', 35, '撰写中', { age: 19, topic_id: t2 }),
    T(u3, '一种基于诊断不确定性与检查信息增益的航空发动机故障追溯方法', 100, 'OA 答辩', { age: 90, due_date: inDays(12), agency_id: g1, topic_id: t3, application_no: '示例申请号 0002' }),
    T(u3, '一种考虑故障不确定性与维修恢复效果的航空发动机维修动作联合优化方法', 100, '交专利中心审核', { age: 25, agency_id: g2, topic_id: t3 }),
    T(u3, '一种基于部件谱系与构型变更的航空发动机健康状态继承方法', 0, '暂停', { age: 25 }),
  ];
  const E = (p, kind, content, d, author, o = {}) => ({
    id: uid(), patent_id: p.id, kind, content, happened_on: dateAgo(d), author_id: author, created_at: daysAgo(d), agency_id: null, author_name: null,
    visibility: p.agency_id && kind !== 'note' ? 'shared' : 'internal', reply_to: [], suggest: null, ...o,
  });
  const A1 = { agency_id: g1, visibility: 'shared' };
  const fb = E(patents[7], 'feedback', '技术交底检索：权利要求 2–4 与对比文件 D1 重合度较高，需要修改后重新提交。', 3, u5, { ...A1, suggest: { stage: '返回修改', due_date: inDays(4) } });
  const events = [
    E(patents[0], 'submit', '交底书 v3 + 说明书初稿提交专利中心', 13, u1),
    E(patents[0], 'feedback', '技术交底检索：与现有退化建模方法的区别需进一步说明，建议在权利要求 1 中突出时间不确定性的处理步骤。', 5, u5, A1),
    E(patents[0], 'advisor', '阈值的具体取值先不要写进说明书，等论文录用后再定。', 4, u4, { visibility: 'internal' }),
    E(patents[4], 'advisor', '实施例部分再补一组对比实验，第 3 节公式符号与正文统一。', 2, u4),
    E(patents[6], 'submit', '软著申请材料（源代码 + 说明书）提交', 40, u2),
    E(patents[7], 'submit', '说明书 + 权利要求书提交', 14, u3),
    fb,
    E(patents[7], 'revise', '已按意见修改权利要求 2–4，说明书 v4 已上传，请再看一下。', 1, u3, { reply_to: [fb.id] }),
    E(patents[9], 'feedback', '收到第一次审查意见通知书，主要针对创造性，答复期限见截止日期。', 2, u5, A1),
    E(patents[10], 'submit', '交底书与附图提交', 2, u3),
    E(patents[1], 'submit', '交底书初稿提交，请老师先看一下整体思路。', 0, u1),
  ];
  patents[7].updated_at = daysAgo(1);
  const topic_members = [{ topic_id: t2, user_id: u2, by_item: false, is_lead: false }, { topic_id: t3, user_id: u3, by_item: false, is_lead: true }];   // 王五是「联合决策」的负责人
  const requests = [{ id: uid(), kind: 'join', user_id: u2, topic_id: t3, name: '', description: '', reason: '我这篇的阈值方法和这个方向有关，想参考一下', status: 'pending', reply: '', decided_by: null, decided_at: null, seen_at: null, created_at: daysAgo(1) }];
  const signups = [{ id: uid(), name: '孙七', username: 'sunqi', reason: '2026 级硕士，跟陈老师做健康预测', password: '123456', status: 'pending', reply: '', created_at: daysAgo(1) }];
  patents.forEach((p) => { if (p.topic_id && !topic_members.some((m) => m.topic_id === p.topic_id && m.user_id === p.owner_id)) topic_members.push({ topic_id: p.topic_id, user_id: p.owner_id, by_item: true, is_lead: false }); });
  return { roles: DEFAULT_ROLES, agencies, topics, topic_members, requests, signups, profiles, accounts, roster, settings: [{ key: 'register_code', value: '' }], patents, events, files: [], marks: [] };
}

function load() {
  try {
    const d = JSON.parse(localStorage.getItem(DB_KEY));
    if (d && d.profiles && d.requests && d.signups) return d;
  } catch { /* ignore */ }
  const d = seed();
  localStorage.setItem(DB_KEY, JSON.stringify(d));
  return d;
}

const delay = (v) => new Promise((r) => setTimeout(() => r(v), 50));
const clone = (v) => JSON.parse(JSON.stringify(v));
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));

export function createDemoBackend(cfg = {}) {
  let db = load();
  let session = null;
  try { session = JSON.parse(localStorage.getItem(SES_KEY)); } catch { session = null; }
  const persist = () => {
    try { localStorage.setItem(DB_KEY, JSON.stringify(db)); }
    catch { throw new Error('浏览器本地存储已满（演示模式下文件内容存在浏览器里）'); }
  };
  // 出错时恢复到操作前的样子，不留下半成品
  const atomic = (fn) => {
    const before = JSON.stringify(db);
    try { const r = fn(); persist(); return delay(r === undefined ? undefined : clone(r)); } catch (e) { db = JSON.parse(before); throw e; }
  };
  const deny = (msg = '没有权限执行该操作') => { throw new Error(msg); };

  // ---- 权限（对应 schema.sql 里的 private.*） ----
  const agencyOf = (id) => db.agencies.find((a) => a.id === id);
  const activeUser = (p) => !!p && p.is_active && (!p.agency_id || agencyOf(p.agency_id)?.is_active);
  const me = () => db.profiles.find((p) => p.id === session?.userId);
  const roleOf = (p) => db.roles.find((r) => r.key === p?.role) || {};
  const perm = (flag) => activeUser(me()) && !!roleOf(me())['can_' + flag];
  const internal = () => activeUser(me()) && !me().agency_id;
  const myAgency = () => (activeUser(me()) ? me().agency_id : null);
  const pat = (id) => db.patents.find((p) => p.id === id);
  const seesAll = () => internal() && (perm('comment') || perm('edit_all') || perm('manage'));
  const leads = (id) => internal() && db.topic_members.some((m) => m.topic_id === id && m.user_id === session.userId && m.is_lead);
  const isAnyLead = () => internal() && db.topic_members.some((m) => m.user_id === session.userId && m.is_lead);
  // 与数据库的 can_open_account 一致
  const canOpenAccount = (aid) => perm('manage') || (isAnyLead() && agencyOf(aid)?.is_active && agencyOf(aid).created_by === session.userId
    && !db.patents.some((p) => p.agency_id === aid && !leads(p.topic_id)));
  // 能看全部的人（管理员）不靠成员身份：在主题里没有条目时，不留成员记录。没有管理权限的角色当了负责人的除外
  const dropIdleSeers = (id) => {
    db.topic_members = db.topic_members.filter((m) => {
      const r = m.topic_id === id && roleOf(db.profiles.find((p) => p.id === m.user_id));
      return !r || !(r.can_manage || ((r.can_comment || r.can_edit_all) && !m.is_lead))
        || db.patents.some((p) => p.topic_id === id && p.owner_id === m.user_id && !p.deleted_at);
    });
  };
  const inMyTopics = (id) => !!id && db.topic_members.some((m) => m.topic_id === id && m.user_id === session.userId);
  const canRead = (p) => !!p && ((internal() && (!p.deleted_at || perm('edit_all')) && (seesAll() || p.owner_id === session.userId || inMyTopics(p.topic_id)))
    || (!p.deleted_at && p.agency_visible && !!p.agency_id && p.agency_id === myAgency()));
  const canWrite = (p) => !!p && !p.deleted_at && (perm('edit_all') || (perm('own') && p.owner_id === session.userId));
  const canComment = (p) => !!p && !p.deleted_at && perm('comment') && canRead(p);
  const canSee = (x) => canRead(pat(x.patent_id)) && (internal() || (x.visibility === 'shared' && (!x.agency_id || x.agency_id === myAgency())));
  const mineOrAdmin = (x, by) => perm('edit_all') || (by === session.userId && (canWrite(pat(x.patent_id)) || canComment(pat(x.patent_id))));
  const validOwner = (id) => { const p = db.profiles.find((x) => x.id === id); return !!p && p.is_active && !p.agency_id && (roleOf(p).can_own || roleOf(p).can_edit_all); };
  const managerLeft = () => db.profiles.some((p) => p.is_active && roleOf(p).can_manage);
  const needManager = () => { if (!managerLeft()) throw new Error('至少需要保留一位在用的、拥有「管理」权限的成员'); };
  const canApply = (msg) => Object.assign(new Error(msg), { raw: { can_apply: true } });
  const findRoster = (name) => db.roster.filter((r) => norm(r.name) === norm(name) || r.aliases.some((a) => norm(a) === norm(name)));

  const defaultVisibility = (p, kind) => (myAgency() ? 'shared' : kind === 'note' ? 'internal' : p.agency_id && p.agency_visible ? 'shared' : 'internal');
  const sysEvent = (p, kind, content, visibility) => db.events.push({ id: uid(), patent_id: p.id, kind, content, happened_on: dateAgo(0),
    author_id: session?.userId || null, author_name: null, created_at: now(), agency_id: null, visibility: visibility || defaultVisibility(p, kind), reply_to: [], suggest: null });

  function checkRoster(row) {
    row.name = row.name.trim();
    if (!row.name) throw new Error('姓名不能为空');
    const seen = new Set([norm(row.name)]);
    row.aliases = (row.aliases || []).map((a) => a.trim()).filter((a) => a && !seen.has(norm(a)) && seen.add(norm(a)));
    if ((row.role === 'agency') !== !!row.agency_id) throw new Error('「代理机构」身份必须对应一家合作机构');
    for (const r of db.roster) {
      if (r.id === row.id) continue;
      const hit = [r.name, ...r.aliases].find((k) => seen.has(norm(k)));
      if (hit) throw new Error(`「${hit}」已经是名单里「${r.name}」的姓名或别名`);
    }
    const taken = db.profiles.find((p) => p.id !== row.user_id && seen.has(norm(p.name)));
    if (taken) throw new Error(`「${taken.name}」已经是另一位成员的显示名`);
  }
  const checkTopic = (t) => {
    t.name = String(t.name).trim();
    if (!t.name) throw new Error('主题名称不能为空');
    if (db.topics.some((x) => x.id !== t.id && norm(x.name) === norm(t.name))) throw new Error('已经有同名的主题');
    return t;
  };
  const needTopic = (id) => { if (id && !db.topics.some((t) => t.id === id)) throw new Error('这个主题已经不存在，请刷新'); };
  const mayUseTopic = (id) => { needTopic(id); if (id && !seesAll() && !inMyTopics(id)) throw new Error('只能归到自己已加入的主题，需要加入请联系管理员'); };
  // 与数据库的 join_topic 一致：归入即加入；管理员移走后，只因条目加入的人自动退出
  const joinTopic = (p, oldTopic, oldOwner) => {
    if (p.topic_id === oldTopic && p.owner_id === oldOwner) return;
    const hasItem = (t, u) => db.patents.some((x) => x.topic_id === t && x.owner_id === u && !x.deleted_at);
    if (oldTopic && (perm('manage') || perm('edit_all')) && !hasItem(oldTopic, oldOwner)) {
      db.topic_members = db.topic_members.filter((m) => !(m.by_item && !m.is_lead && m.topic_id === oldTopic && m.user_id === oldOwner));
    }
    if (p.topic_id && !db.topic_members.some((m) => m.topic_id === p.topic_id && m.user_id === p.owner_id)) db.topic_members.push({ topic_id: p.topic_id, user_id: p.owner_id, by_item: true, is_lead: false });
  };
  const nameTaken = (name, id) => db.profiles.some((p) => p.id !== id && norm(p.name) === norm(name))
    || db.roster.some((r) => r.user_id !== id && [r.name, ...r.aliases].some((k) => norm(k) === norm(name)));

  function createAccount(entry, username, password) {
    username = norm(username);
    if (!USERNAME_RE.test(username)) throw new Error('用户名只能用小写字母、数字和 . _ -，2～32 位，且以字母或数字开头');
    if (!password || password.length < 6) throw new Error('密码至少 6 位');
    if (db.accounts.some((a) => a.username === username)) throw new Error('该用户名已被占用，请换一个');
    const id = uid();
    const role = db.roles.find((r) => r.key === entry.role) || db.roles[0];
    db.profiles.push({ id, name: entry.name, username, role: role.key, show_on_board: role.on_board && !entry.agency_id, agency_id: entry.agency_id || null, is_active: true,
      sort_order: db.profiles.length + 1, created_at: now() });
    db.accounts.push({ username, password, userId: id });
    entry.user_id = id;
    entry.locked = false;
    return username;
  }

  async function readFile(file) {
    if (file.size > 1.5 * 1024 * 1024) return null;
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(file);
    });
  }
  const fileRow = (pid, file, data, o) => {
    const id = uid();
    return { id, patent_id: pid, name: file.name, storage_path: `${pid}/${id}`, size: file.size, mime: file.type || '', note: '', uploaded_by: session.userId,
      uploader_name: null, created_at: now(), agency_id: myAgency(), event_id: null, reply_to: null, data, ...o };
  };
  const meta = ({ data, ...f }) => ({ ...f, _hasData: !!data });

  return {
    mode: 'demo',

    getSession() { return session; },

    async signIn(login, password) {
      const name = login.trim().split('@')[0];
      let a = db.accounts.find((x) => x.username === norm(name));
      if (!a) {
        const ids = new Set([...findRoster(name).map((r) => r.user_id), ...db.profiles.filter((p) => norm(p.name) === norm(name)).map((p) => p.id)].filter(Boolean));
        if (ids.size === 1) a = db.accounts.find((x) => ids.has(x.userId));
      }
      if (!a || a.password !== password) {
        const q = db.signups.filter((x) => x.status !== 'approved' && [x.username, norm(x.name)].includes(norm(name)) && x.password === password).pop();
        if (q) throw Object.assign(new Error(q.status === 'pending' ? '你的注册申请还在等管理员处理' : `你的注册申请没有通过${q.reply ? `：${q.reply}` : ''}`), { raw: { signup: q.status } });
        throw new Error('用户名或密码错误');
      }
      session = { userId: a.userId, email: `${a.username}@demo` };
      localStorage.setItem(SES_KEY, JSON.stringify(session));
      return delay();
    },

    async signOut() { session = null; localStorage.removeItem(SES_KEY); },

    async changePassword(pw) {
      db.accounts.find((x) => x.userId === session.userId).password = pw;
      persist(); return delay();
    },

    async registrationInfo() { return delay({ code_required: !!db.settings.find((s) => s.key === 'register_code')?.value, version: 6 }); },

    async checkName(name, code = '') {
      const need = db.settings.find((s) => s.key === 'register_code')?.value;
      if (need && String(code).trim() !== need) return { status: 'need_code' };
      const hits = findRoster(name);
      if (!hits.length) return { status: 'not_found' };
      if (hits.length > 1) return { status: 'ambiguous' };
      if (hits[0].user_id) return { status: 'taken', name: hits[0].name };
      if (hits[0].locked || hits[0].agency_id) return { status: 'admin_only' };
      return { status: 'ok', name: hits[0].name };
    },

    async register({ name, username, password, code }) {
      const need = db.settings.find((s) => s.key === 'register_code')?.value;
      if (need && String(code || '').trim() !== need) throw new Error('注册码不正确');
      const hits = findRoster(name);
      if (!hits.length) throw canApply('名单中没有这个姓名，请联系管理员添加');
      if (hits.length > 1) throw new Error('这个姓名匹配到多条名单记录，请联系管理员');
      if (hits[0].user_id) throw new Error('这个姓名已经注册过账号；忘记密码请联系管理员重置');
      if (hits[0].locked || hits[0].agency_id) throw canApply('这个姓名不能自助注册，请联系管理员开通账号');
      const u = await atomic(() => createAccount(hits[0], username, password));
      await this.signIn(u, password);
    },

    async submitSignup({ name, username, password, code, reason = '' }) {
      const need = db.settings.find((s) => s.key === 'register_code')?.value;
      if (need && String(code || '').trim() !== need) throw new Error('注册码不正确');
      name = name.trim(); username = norm(username);
      if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(username)) throw new Error('用户名只能用小写字母、数字和 . _ -，2～32 位，且以字母或数字开头');
      if (!password || password.length < 6) throw new Error('密码至少 6 位');
      const hits = findRoster(name);
      if (hits.length > 1) throw new Error('这个姓名匹配到多条名单记录，请联系管理员');
      if (hits[0]?.user_id) throw new Error('这个姓名已经注册过账号；忘记密码请联系管理员重置');
      if (hits[0] && !hits[0].locked && !hits[0].agency_id) throw new Error('这个姓名已经在名单里，直接注册就行');
      const open = db.signups.filter((x) => x.status === 'pending');
      if (open.some((x) => norm(x.name) === norm(name))) throw new Error('这个姓名已经提交过申请，请等管理员处理');
      if (open.some((x) => x.username === username) || db.accounts.some((a) => a.username === username)) throw new Error('该用户名已被占用，请换一个');
      return atomic(() => {
        db.signups = db.signups.filter((x) => x.status === 'pending' || (norm(x.name) !== norm(name) && x.username !== username));
        db.signups.push({ id: uid(), name, username, password, reason: reason.trim(), status: 'pending', reply: '', created_at: now() });
        return { ok: true, username };
      });
    },
    async approveSignup(id, { name, role, agency_id = null }) {
      if (!perm('manage')) deny('只有管理员可以处理注册申请');
      const q = db.signups.find((x) => x.id === id && x.status === 'pending');
      if (!q) throw new Error('这条申请已经处理过了，请刷新');
      const d = await this.adminCreateAccount({ name: name || q.name, role, agency_id, username: q.username, password: q.password });
      atomic(() => { const x = db.signups.find((y) => y.id === id); x.status = 'approved'; delete x.password; });
      return d;
    },
    async rejectSignup(id, reply = '') {
      if (!perm('manage')) deny('只有管理员可以处理注册申请');
      return atomic(() => {
        const q = db.signups.find((x) => x.id === id && x.status === 'pending');
        if (!q) throw new Error('这条申请已经处理过了，请刷新');
        Object.assign(q, { status: 'rejected', reply: reply.trim() });
      });
    },

    async adminCreateAccount({ name, aliases = [], role, agency_id = null, roster_id, username, password }) {
      const mgr = perm('manage');
      if (!mgr && !(agency_id && canOpenAccount(agency_id))) deny(agency_id ? '只能给自己建的机构开账号、重置密码；这家机构如果还接了别的主题，请联系管理员' : '只有管理员可以执行此操作');
      if (agency_id) role = 'agency';
      return atomic(() => {
        const hits = roster_id ? db.roster.filter((r) => r.id === roster_id) : findRoster(name);
        if (hits.length > 1) throw new Error('这个姓名匹配到多条名单记录，请先在名单里处理');
        let entry = hits[0];
        if (entry?.user_id) throw new Error('这个姓名已经有账号了');
        if (entry && !mgr && entry.agency_id !== agency_id) throw new Error('这个姓名已经在名单里，请换一个或联系管理员');
        if (entry) Object.assign(entry, { role, agency_id, aliases: [...entry.aliases, ...aliases], locked: false });
        else db.roster.push(entry = { id: uid(), name, aliases, role, agency_id, user_id: null, locked: false, note: '', created_at: now() });
        checkRoster(entry);
        return { ok: true, username: createAccount(entry, username, password) };
      });
    },

    async adminResetPassword(userId, password) {
      const aid = db.profiles.find((p) => p.id === userId)?.agency_id;
      if (!perm('manage') && !(aid && canOpenAccount(aid))) deny(aid ? '只能给自己建的机构开账号、重置密码；这家机构如果还接了别的主题，请联系管理员' : '只有管理员可以执行此操作');
      if (!password || password.length < 6) throw new Error('密码至少 6 位');
      return atomic(() => { db.accounts.find((a) => a.userId === userId).password = password; });
    },

    async loadAll() {
      db = load();
      const u = me();
      if (!activeUser(u)) {
        session = null; localStorage.removeItem(SES_KEY);
        throw Object.assign(new Error(u ? '账号已停用，如需恢复请联系管理员' : '这个账号已被删除，请联系管理员'), { code: 'AUTH' });
      }
      const mgr = perm('manage');
      const patents = db.patents.filter(canRead);
      const events = db.events.filter(canSee).sort((a, b) => (b.happened_on + b.created_at).localeCompare(a.happened_on + a.created_at));
      const files = db.files.filter(canSee).sort((a, b) => b.created_at.localeCompare(a.created_at)).map(meta);
      const mine = myAgency();
      const known = new Set([...patents.map((p) => p.owner_id), ...events.map((e) => e.author_id), ...files.map((f) => f.uploaded_by)]);
      const profiles = [...db.profiles].sort((a, b) => a.sort_order - b.sort_order);
      return delay(clone({
        who: { version: 7, exists: true, session: true, is_active: true, can_manage: mgr, agency_id: mine, agency_name: agencyOf(mine)?.name || null },
        roles: [...db.roles].sort((a, b) => a.sort_order - b.sort_order).filter((r) => !mine || r.key === 'agency'),
        agencies: mine ? [] : db.agencies,
        topics: mine ? [] : [...db.topics].sort((a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at)),
        topicMembers: mine ? [] : db.topic_members.filter((m) => seesAll() || inMyTopics(m.topic_id)),
        signups: mgr ? db.signups.filter((x) => x.status === 'pending').map(({ password, ...x }) => x) : [],
        requests: mine ? [] : db.requests.filter((r) => (r.status === 'pending' || !r.seen_at) && (r.user_id === session.userId || mgr || (r.kind === 'join' && leads(r.topic_id)))),
        profiles: mine ? [...profiles.filter((p) => p.agency_id === mine), ...profiles.filter((p) => !p.agency_id && known.has(p.id)).map(({ id, name }) => ({ id, name }))] : profiles,
        patents: mine ? patents.map(({ description, created_by, deleted_at, deleted_by, topic_id, ...p }) => p) : patents,
        events, files,
        roster: mgr ? db.roster : [],
        settings: mgr ? db.settings : [],
        marks: db.marks.filter((m) => canRead(pat(m.patent_id)) && (!mine || db.profiles.find((p) => p.id === m.user_id)?.agency_id === mine
          || (m.user_id === pat(m.patent_id).owner_id && ['', `a:${mine}`].includes(m.lane)))),
      }));
    },

    async markSeen(patentIds, lane = '') {
      return atomic(() => {
        for (const pid of patentIds) {
          if (!canRead(pat(pid))) deny();
          const m = db.marks.find((x) => x.user_id === session.userId && x.patent_id === pid && x.lane === lane);
          if (m) m.seen_at = now(); else db.marks.push({ user_id: session.userId, patent_id: pid, lane, seen_at: now() });
        }
      });
    },

    // ---- 名单 / 角色 / 设置 ----
    async addRoster(row) {
      if (!perm('manage')) deny();
      return atomic(() => {
        const r = { id: uid(), aliases: [], role: 'student', agency_id: null, user_id: null, locked: false, note: '', created_at: now(), ...row };
        checkRoster(r); db.roster.push(r); return r;
      });
    },
    async updateRoster(id, patch) {
      if (!perm('manage')) deny();
      return atomic(() => { const r = Object.assign(db.roster.find((x) => x.id === id), patch); checkRoster(r); return r; });
    },
    async deleteRoster(id) {
      if (!perm('manage')) deny();
      return atomic(() => { db.roster = db.roster.filter((r) => r.id !== id); });
    },
    async addRole(row) {
      if (!perm('manage')) deny();
      return atomic(() => {
        const r = { description: '', can_own: false, can_comment: false, can_edit_all: false, can_manage: false, on_board: false, sort_order: db.roles.length + 1, ...row };
        db.roles.push(r); return r;
      });
    },
    async updateRole(key, patch) {
      if (!perm('manage')) deny();
      return atomic(() => {
        const r = Object.assign(db.roles.find((x) => x.key === key), patch);
        if (key === 'agency' && (r.can_own || r.can_edit_all || r.can_manage)) throw new Error('「代理机构」角色不能拥有撰写、修改所有或管理权限');
        needManager();
      });
    },
    async deleteRole(key) {
      if (!perm('manage') || key === 'agency') deny();
      if (db.profiles.some((p) => p.role === key) || db.roster.some((r) => r.role === key)) throw new Error('还有成员或名单在使用这个角色，不能删除');
      return atomic(() => { db.roles = db.roles.filter((r) => r.key !== key); });
    },
    async setSetting(key, value) {
      if (!perm('manage')) deny();
      return atomic(() => {
        const s = db.settings.find((x) => x.key === key);
        if (s) s.value = value; else db.settings.push({ key, value });
      });
    },

    // ---- 合作机构 ----
    async addAgency(row) {
      if (!perm('manage') && !isAnyLead()) deny();
      return atomic(() => {
        if (db.agencies.some((a) => norm(a.name) === norm(row.name))) throw new Error('已经有同名的合作机构');
        const a = { id: uid(), contact: '', note: '', is_active: true, sort_order: db.agencies.length + 1, ...row, created_at: now(), created_by: session.userId };
        db.agencies.push(a); return a;
      });
    },
    async updateAgency(id, patch) {
      if (!perm('manage') && !(isAnyLead() && agencyOf(id)?.created_by === session.userId && !('is_active' in patch) && !('sort_order' in patch))) deny();
      return atomic(() => {
        if (patch.name && db.agencies.some((a) => a.id !== id && norm(a.name) === norm(patch.name))) throw new Error('已经有同名的合作机构');
        Object.assign(agencyOf(id), patch);
      });
    },
    async deleteAgency(id) {
      if (!perm('manage')) deny();
      if ([db.profiles, db.patents, db.events, db.files, db.roster].some((l) => l.some((x) => x.agency_id === id))) throw new Error('还有数据在使用它，不能删除（可以改为停用）');
      return atomic(() => {
        db.agencies = db.agencies.filter((a) => a.id !== id);
        db.topics.forEach((t) => { if (t.default_agency_id === id) t.default_agency_id = null; });
      });
    },
    async assignAgency(patentIds, agencyId, { visible = true, shareFiles = null, shareEvents = null, shareTeamFiles = false } = {}) {
      if (!perm('manage') && !perm('edit_all') && !(patentIds.length && patentIds.every((id) => leads(pat(id)?.topic_id)))) deny('只有管理员和该主题的负责人可以分配合作机构');
      if (agencyId && !agencyOf(agencyId)?.is_active) throw new Error('合作机构不存在或已停用');
      return atomic(() => {
        for (const p of db.patents.filter((x) => patentIds.includes(x.id) && !x.deleted_at)) {
          const own = (l) => l.filter((x) => x.patent_id === p.id && !x.agency_id && !SYSTEM_KINDS.includes(x.kind));
          if (p.agency_id !== agencyId) {
            if (p.agency_id) [...db.events, ...db.files].forEach((x) => { if (x.patent_id === p.id && !x.agency_id) x.visibility = 'internal'; });
            sysEvent(p, 'assign', `合作机构：${agencyOf(p.agency_id)?.name || '未分配'} → ${agencyOf(agencyId)?.name || '未分配'}${agencyId && !visible ? '（暂未开放）' : ''}`, 'internal');
          } else if (agencyId && p.agency_visible !== visible) sysEvent(p, 'assign', `${visible ? '已开放给 ' : '暂停开放给 '}${agencyOf(agencyId).name}`, 'internal');
          Object.assign(p, { agency_id: agencyId, agency_visible: visible });
          if (agencyId && shareFiles) own(db.files).forEach((f) => { f.visibility = shareFiles.includes(f.id) ? 'shared' : 'internal'; });
          else if (agencyId && shareTeamFiles) own(db.files).forEach((f) => { if (db.events.find((e) => e.id === f.event_id)?.kind !== 'note') f.visibility = 'shared'; });
          if (agencyId && shareEvents !== null) own(db.events).forEach((e) => { e.visibility = shareEvents && ['submit', 'revise', 'advisor', 'feedback'].includes(e.kind) ? 'shared' : 'internal'; });
        }
        return patentIds.length;
      });
    },

    // ---- 主题 ----
    async addTopic(row) {
      if (!perm('manage')) deny();
      return atomic(() => {
        const t = { id: uid(), description: '', color: '#0b5eb2', default_agency_id: null, sort_order: db.topics.length + 1, created_at: now(), ...row };
        checkTopic(t); db.topics.push(t); return t;
      });
    },
    async updateTopic(id, patch) {
      if (!perm('manage') && !(leads(id) && !('sort_order' in patch))) deny();
      return atomic(() => checkTopic(Object.assign(db.topics.find((t) => t.id === id), patch)));
    },
    async deleteTopic(id) {
      if (!perm('manage')) deny();
      return atomic(() => {
        db.topics = db.topics.filter((t) => t.id !== id);
        db.topic_members = db.topic_members.filter((m) => m.topic_id !== id);
        db.requests = db.requests.filter((r) => r.topic_id !== id);
        db.patents.forEach((p) => { if (p.topic_id === id) p.topic_id = null; });
      });
    },
    async setTopicMembers(topicId, userIds, newLeads = null) {
      const mgr = perm('manage');
      if (!mgr && !leads(topicId)) deny('只有管理员和该主题的负责人可以设置主题成员');
      if (!mgr && newLeads) deny('只有管理员可以指定负责人');
      needTopic(topicId);
      return atomic(() => {
        const add = [...new Set([...userIds, ...(newLeads || [])])];
        const keep = new Set([...add, ...db.patents.filter((p) => p.topic_id === topicId && !p.deleted_at).map((p) => p.owner_id)]);
        db.topic_members = db.topic_members.filter((m) => m.topic_id !== topicId || keep.has(m.user_id) || (m.is_lead && !newLeads));
        add.forEach((u) => { if (!db.topic_members.some((m) => m.topic_id === topicId && m.user_id === u)) db.topic_members.push({ topic_id: topicId, user_id: u, by_item: false, is_lead: false }); });
        if (newLeads) db.topic_members.forEach((m) => { if (m.topic_id === topicId) m.is_lead = newLeads.includes(m.user_id); });
        dropIdleSeers(topicId);
      });
    },
    async requestTopic({ kind, topic_id = null, name = '', description = '', reason = '' }) {
      if (!internal()) deny();
      const mineOpen = db.requests.filter((r) => r.user_id === session.userId && r.kind === kind && r.status === 'pending');
      if (kind === 'join') {
        needTopic(topic_id);
        if (seesAll() || inMyTopics(topic_id)) throw new Error('你已经能看到这个主题');
        if (mineOpen.some((r) => r.topic_id === topic_id)) throw new Error('已经申请过了，请等待处理');
      } else {
        if (perm('manage')) throw new Error('你可以直接新建主题，不用申请');
        if (!name.trim()) throw new Error('请填写主题名称');
        if (db.topics.some((t) => norm(t.name) === norm(name))) throw new Error('已经有同名的主题，可以直接申请加入');
        if (mineOpen.length >= 3) throw new Error('你已有 3 个新建申请在等待处理，请先等结果');
      }
      return atomic(() => { db.requests.push({ id: uid(), kind, user_id: session.userId, topic_id, name: name.trim(), description, reason, status: 'pending', reply: '', decided_by: null, decided_at: null, seen_at: null, created_at: now() }); });
    },
    async decideRequest(id, ok, { reply = '', name = null, description = null, color = '#0b5eb2' } = {}) {
      const r = db.requests.find((x) => x.id === id);
      if (!r || !(perm('manage') || (r.kind === 'join' && leads(r.topic_id)))) deny('没有权限处理这条申请');
      if (r.status !== 'pending') throw new Error('这条申请已经处理过了，请刷新');
      return atomic(() => {
        if (ok) {
          const u = db.profiles.find((p) => p.id === r.user_id);
          if (!u?.is_active || u.agency_id) throw new Error('申请人的账号已停用，不能通过');
          if (r.kind === 'create') {
            const t = { id: uid(), name: name || r.name, description: description ?? r.description, color, default_agency_id: null, sort_order: Math.max(0, ...db.topics.map((x) => x.sort_order)) + 1, created_at: now() };
            checkTopic(t); db.topics.push(t); r.topic_id = t.id;
          }
          if (!db.topic_members.some((m) => m.topic_id === r.topic_id && m.user_id === r.user_id)) db.topic_members.push({ topic_id: r.topic_id, user_id: r.user_id, by_item: false, is_lead: r.kind === 'create' });
        }
        Object.assign(r, { status: ok ? 'approved' : 'rejected', reply, decided_by: session.userId, decided_at: now() });
      });
    },
    async closeRequest(id) {
      return atomic(() => {
        const r = db.requests.find((x) => x.id === id && x.user_id === session.userId);
        if (r?.status === 'pending') db.requests = db.requests.filter((x) => x !== r); else if (r) r.seen_at = now();
      });
    },
    async assignTopic(patentIds, topicId) {
      if (!perm('manage') && !perm('edit_all')) deny('只有管理员可以批量归类');
      needTopic(topicId);
      return atomic(() => {
        const list = db.patents.filter((p) => patentIds.includes(p.id) && !p.deleted_at && p.topic_id !== topicId);
        list.forEach((p) => { const old = p.topic_id; p.topic_id = topicId; joinTopic(p, old, p.owner_id); });
        return list.length;
      });
    },

    // ---- 账号 ----
    async updateProfile(id, patch) {
      if (id !== session.userId && !perm('manage')) deny();
      if ('username' in patch || 'agency_id' in patch || 'is_active' in patch || 'id' in patch) deny('不能修改账号标识、归属或停用状态');
      if (!perm('manage') && ['role', 'show_on_board', 'sort_order'].some((k) => k in patch)) deny('只有管理员可以修改角色、显示与排序');
      return atomic(() => {
        const p = db.profiles.find((x) => x.id === id);
        if (patch.name && norm(patch.name) !== norm(p.name)) {
          if (p.agency_id && !perm('manage')) deny('代理机构账号的显示名由管理员维护');
          if (nameTaken(patch.name, id)) throw new Error(`「${patch.name}」已经有人在用，请换一个`);
        }
        Object.assign(p, patch);
        if ((p.role === 'agency') !== !!p.agency_id) throw new Error('「代理机构」身份必须对应一家合作机构');
        const row = db.roster.find((x) => x.user_id === id);
        if (row) Object.assign(row, { role: p.role, agency_id: p.agency_id || null });
        needManager();
      });
    },
    async setAccountAgency(id, agencyId, role = null) {
      if (!perm('manage')) deny('只有管理员可以修改账号归属');
      if (id === session.userId) throw new Error('不能修改自己的归属');
      return atomic(() => {
        const p = db.profiles.find((x) => x.id === id);
        const r = db.roster.find((x) => x.user_id === id);
        const old = p.agency_id;
        const mine = (l, k) => l.filter((x) => x[k] === id);
        if (agencyId) {
          if (!agencyOf(agencyId)?.is_active) throw new Error('合作机构不存在或已停用');
          if (db.patents.some((x) => x.owner_id === id)) throw new Error('该账号名下还有条目（含回收站），请先转交给课题组成员');
          Object.assign(p, { role: 'agency', agency_id: agencyId, show_on_board: false });
          if (r) Object.assign(r, { role: 'agency', agency_id: agencyId });
          mine(db.events, 'author_id').filter((e) => !e.agency_id && !SYSTEM_KINDS.includes(e.kind))
            .forEach((e) => Object.assign(e, { agency_id: agencyId, visibility: 'shared', kind: ['feedback', 'note'].includes(e.kind) ? e.kind : 'feedback' }));
          mine(db.files, 'uploaded_by').filter((f) => !f.agency_id).forEach((f) => Object.assign(f, { agency_id: agencyId, visibility: 'shared' }));
        } else {
          if (!role || role === 'agency') throw new Error('请选择转回课题组后的角色');
          Object.assign(p, { role, agency_id: null });
          if (r) Object.assign(r, { role, agency_id: null });
          if (old) [...mine(db.events, 'author_id'), ...mine(db.files, 'uploaded_by')].filter((x) => x.agency_id === old).forEach((x) => Object.assign(x, { agency_id: null, visibility: 'internal' }));
        }
        needManager();
      });
    },
    async setAccountActive(id, active) {
      if (!perm('manage') && !(id === session.userId && !active)) deny('只有管理员可以停用或启用他人的账号');
      return atomic(() => { db.profiles.find((p) => p.id === id).is_active = active; needManager(); });
    },
    async removeAccount(id, transferTo = null) {
      if (!perm('manage')) deny('只有管理员可以删除账号');
      if (id === session.userId) throw new Error('不能删除自己的账号，请让其他管理员操作');
      return atomic(() => {
        const target = db.profiles.find((p) => p.id === id);
        const list = db.patents.filter((p) => p.owner_id === id);
        if (list.length && (!transferTo || transferTo === id || !validOwner(transferTo))) throw new Error('该账号名下还有条目，请选择一位在用的课题组成员接手');
        list.forEach((p) => changeOwner(p, transferTo));
        db.events.forEach((e) => { if (e.author_id === id) Object.assign(e, { author_id: null, author_name: target.name }); });
        db.files.forEach((f) => { if (f.uploaded_by === id) Object.assign(f, { uploaded_by: null, uploader_name: target.name }); });
        db.roster.forEach((r) => { if (r.user_id === id) Object.assign(r, { user_id: null, locked: true }); });
        db.marks = db.marks.filter((m) => m.user_id !== id);
        db.profiles = db.profiles.filter((p) => p.id !== id);
        db.accounts = db.accounts.filter((a) => a.userId !== id);
        needManager();
      });
    },

    // ---- 条目 ----
    async createPatent(data) {
      if (!(perm('edit_all') || (perm('own') && data.owner_id === session.userId))) deny();
      if (data.agency_id && !perm('manage') && !perm('edit_all')) deny('合作机构由管理员分配');
      if (!validOwner(data.owner_id)) throw new Error('撰写人必须是在用的课题组成员');
      mayUseTopic(data.topic_id);
      return atomic(() => {
        const p = { id: uid(), description: '', topic_id: null, due_date: null, progress: 0, stage: cfg.STAGES?.[0]?.name || '撰写中', kind: '发明专利', agency_id: null, agency_visible: true,
          application_no: '', deleted_at: null, deleted_by: null, ...data, created_by: session.userId, created_at: now(), updated_at: now() };
        db.patents.push(p); joinTopic(p); return p;
      });
    },
    async updatePatent(id, patch) {
      const p = pat(id);
      if (!canWrite(p)) deny();
      if ('agency_id' in patch && patch.agency_id !== p.agency_id) deny('合作机构由管理员分配');
      const next = pick(patch, ['title', 'kind', 'owner_id', 'progress', 'stage', 'due_date', 'description', 'application_no', 'agency_visible', 'topic_id']);
      if ('topic_id' in next && next.topic_id !== p.topic_id) mayUseTopic(next.topic_id);
      if (next.owner_id && next.owner_id !== p.owner_id) {
        if (!perm('edit_all')) deny('只有管理员可以更换撰写人');
        if (!validOwner(next.owner_id)) throw new Error('撰写人必须是在用的课题组成员');
      }
      return atomic(() => {
        if (next.owner_id && next.owner_id !== p.owner_id) changeOwner(p, next.owner_id);
        if (next.stage && next.stage !== p.stage) sysEvent(p, 'stage', `${p.stage} → ${next.stage}`);
        if (p.agency_id && 'agency_visible' in next && next.agency_visible !== p.agency_visible) sysEvent(p, 'assign', `${next.agency_visible ? '已开放给 ' : '暂停开放给 '}${agencyOf(p.agency_id).name}`, 'internal');
        const oldTopic = p.topic_id;
        Object.assign(p, next, Object.keys(next).some((k) => k !== 'topic_id' && k !== 'agency_visible') ? { updated_at: now() } : {});
        joinTopic(p, oldTopic, p.owner_id);
      });
    },
    async trashPatent(id) {
      if (!canWrite(pat(id))) deny('没有权限删除该条目');
      return atomic(() => { Object.assign(pat(id), { deleted_at: now(), deleted_by: session.userId }); });
    },
    async restorePatent(id) {
      if (!perm('edit_all')) deny('只有管理员可以恢复条目');
      return atomic(() => { Object.assign(pat(id), { deleted_at: null, deleted_by: null }); joinTopic(pat(id)); });
    },
    async purgePatent(id) {
      if (!perm('edit_all') || !pat(id)?.deleted_at) deny();
      return atomic(() => {
        db.patents = db.patents.filter((x) => x.id !== id);
        for (const k of ['events', 'files', 'marks']) db[k] = db[k].filter((x) => x.patent_id !== id);
      });
    },

    // ---- 记录 ----
    async addRecord(data, files = [], onProgress = null) {
      const p = pat(data.patent_id);
      if (SYSTEM_KINDS.includes(data.kind) || !(canWrite(p) || (canComment(p) && COMMENT_KINDS.includes(data.kind)))) deny();
      if (myAgency() && !['feedback', 'note'].includes(data.kind)) deny('代理机构只能提交「专利中心意见」或「备注」');
      const blobs = [];
      for (const [i, f] of files.entries()) { onProgress?.(i, 40); blobs.push(await readFile(f)); onProgress?.(i, 100); }
      return atomic(() => {
        const e = { id: uid(), suggest: null, reply_to: null, ...data, author_id: session.userId, author_name: null, created_at: now(), agency_id: myAgency(),
          visibility: myAgency() ? 'shared' : data.visibility || defaultVisibility(p, data.kind) };
        db.events.push(e);
        files.forEach((f, i) => db.files.push(fileRow(p.id, f, blobs[i], { visibility: e.visibility, event_id: e.id, reply_to: e.reply_to })));
        return e;
      });
    },
    async updateEvent(id, patch) {
      const e = db.events.find((x) => x.id === id);
      if (!e) throw new Error('记录不存在');
      if (SYSTEM_KINDS.includes(e.kind) || !mineOrAdmin(e, e.author_id)) deny();
      const next = pick(patch, ['kind', 'content', 'happened_on', 'visibility']);
      if (SYSTEM_KINDS.includes(next.kind) || (next.kind && !canWrite(pat(e.patent_id)) && !COMMENT_KINDS.includes(next.kind))) deny();
      if (e.agency_id && ((next.kind && !['feedback', 'note'].includes(next.kind)) || (next.visibility && next.visibility !== 'shared'))) deny('代理机构的意见只能是「专利中心意见」或「备注」，且始终双方可见');
      return atomic(() => Object.assign(e, next));
    },
    async deleteEvent(id) {
      const e = db.events.find((x) => x.id === id);
      if (!(perm('edit_all') || (!SYSTEM_KINDS.includes(e.kind) && mineOrAdmin(e, e.author_id)))) deny();
      return atomic(() => {
        db.events = db.events.filter((x) => x.id !== id);
        db.files.forEach((f) => { if (f.event_id === id) f.event_id = null; });
      });
    },

    // ---- 文件 ----
    async uploadFile(patentId, file, info = {}, onProgress = null) {
      const p = pat(patentId);
      if (!(canWrite(p) || canComment(p))) deny();
      onProgress?.(30);
      const data = await readFile(file);
      onProgress?.(100);
      return atomic(() => {
        const f = fileRow(p.id, file, data, { ...pick(info, ['note', 'reply_to']), visibility: myAgency() ? 'shared' : info.visibility || defaultVisibility(p, '') });
        db.files.push(f); return meta(f);
      });
    },
    async updateFile(id, patch) {
      const f = db.files.find((x) => x.id === id);
      if (!f) throw new Error('文件不存在');
      if (!mineOrAdmin(f, f.uploaded_by)) deny();
      if (f.agency_id && patch.visibility && patch.visibility !== 'shared') deny('代理机构上传的文件始终双方可见');
      return atomic(() => meta(Object.assign(f, pick(patch, ['note', 'visibility']))));
    },
    async fileUrl(f) {
      const full = db.files.find((x) => x.id === f.id);
      if (!full || !canSee(full)) deny('文件不存在，或你没有查看它的权限');
      if (!full.data) throw new Error('演示模式下仅保存 1.5 MB 以内文件的内容，此文件只有记录');
      return full.data;
    },
    async fileBlob(f) {
      const url = await this.fileUrl(f);
      return (await fetch(url)).blob();
    },
    async deleteFile(f) {
      const x = db.files.find((y) => y.id === f.id);
      if (!mineOrAdmin(x, x.uploaded_by)) deny();
      return atomic(() => { db.files = db.files.filter((y) => y.id !== f.id); });
    },

    async storageUsage() {
      return delay(perm('edit_all') ? { files: db.files.length, bytes: db.files.reduce((n, f) => n + f.size, 0), orphans: [] } : null);
    },
    async removeOrphans() { return delay(); },

    resetDemo() { localStorage.removeItem(DB_KEY); localStorage.removeItem(SES_KEY); },
  };

  // 新撰写人接手：原撰写人处理过的意见不重新提醒
  function changeOwner(p, to) {
    const from = p.owner_id;
    const nameOf = (id) => db.profiles.find((x) => x.id === id)?.name || '—';
    const times = [...db.events.filter((e) => e.patent_id === p.id && e.author_id === from && e.reply_to == null && !SYSTEM_KINDS.includes(e.kind)),
      ...db.files.filter((f) => f.patent_id === p.id && f.uploaded_by === from && f.reply_to == null)].map((x) => x.created_at);
    const inherit = [...times.map((t) => ['', t]), ...db.marks.filter((m) => m.patent_id === p.id && m.user_id === from).map((m) => [m.lane, m.seen_at])];
    for (const [lane, at] of inherit) {
      const m = db.marks.find((x) => x.user_id === to && x.patent_id === p.id && x.lane === lane);
      if (!m) db.marks.push({ user_id: to, patent_id: p.id, lane, seen_at: at });
      else if (at > m.seen_at) m.seen_at = at;
    }
    p.owner_id = to;
    joinTopic(p, p.topic_id, from);
    sysEvent(p, 'assign', `撰写人：${nameOf(from)} → ${nameOf(to)}`, 'internal');
  }
}
