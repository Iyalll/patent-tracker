// Supabase 后端：直接调用 REST 接口（不依赖任何 CDN / npm 包）
//   Auth     /auth/v1
//   数据库   /rest/v1      (PostgREST，权限由 RLS 控制)
//   文件     /storage/v1
//   账号服务 /functions/v1/account

export class AuthError extends Error {
  constructor(msg) { super(msg); this.code = 'AUTH'; }
}

const AUTH_MSG = {
  'Invalid login credentials': '用户名或密码错误',
  'Email not confirmed': '账号尚未确认，请联系管理员在 Supabase 中确认该用户',
  'User not found': '用户不存在',
  'New password should be different from the old password.': '新密码不能与旧密码相同',
};
// 数据库约束的英文报错 → 能看懂的话
const DB_MSG = [
  [/profiles_agency_role|roster_agency_role/, '「代理机构」身份必须对应一家合作机构'],
  [/roles_agency_flags/, '「代理机构」角色不能拥有撰写、修改所有或管理权限'],
  [/agencies_name_uniq/, '已经有同名的合作机构'],
  [/topics_name_uniq/, '已经有同名的主题'],
  [/patents_topic_id_fkey/, '这个主题已经不存在，请刷新'],
  [/roster_name_uniq/, '名单里已有同名记录'],
  [/violates foreign key constraint/, '还有数据在使用它，不能删除（可以改为停用）'],
  [/row-level security|permission denied/i, '没有权限执行该操作'],
  [/Password should be at least/i, '密码太短（至少 6 位）'],
  [/exceeded the maximum allowed size|Payload too large/i, '文件超过大小限制'],
];

function pickMsg(d, status) {
  if (!d) return `请求失败（${status}）`;
  if (typeof d === 'string') return d.slice(0, 200) || `请求失败（${status}）`;
  const m = d.error_description || d.msg || d.message || d.error || d.hint || '';
  if (AUTH_MSG[m]) return AUTH_MSG[m];
  return DB_MSG.find(([re]) => re.test(m))?.[1] || m || `请求失败（${status}）`;
}
const failed = (d, status) => Object.assign(new Error(pickMsg(d, status)), { status, raw: d });

async function parse(r) {
  const t = await r.text();
  if (!t) return null;
  try { return JSON.parse(t); } catch { return t; }
}

export function createSupabaseBackend(cfg) {
  const base = cfg.SUPABASE_URL.replace(/\/+$/, '');
  const KEY = cfg.SUPABASE_KEY;
  const BUCKET = cfg.STORAGE_BUCKET || 'patent-files';
  const LS = 'pt_session_v1';
  const PAGE = 1000;

  const stored = () => { try { return JSON.parse(localStorage.getItem(LS)); } catch { return null; } };
  let session = stored();

  function save(s) {
    session = s;
    if (s) localStorage.setItem(LS, JSON.stringify(s));
    else localStorage.removeItem(LS);
  }
  // 开了多个标签页时，跟随其他标签页的登录 / 退出 / 续期
  globalThis.addEventListener?.('storage', (e) => { if (e.key === LS) session = stored(); });

  function toSession(d) {
    return {
      access_token: d.access_token,
      refresh_token: d.refresh_token,
      expires_at: d.expires_at || Math.floor(Date.now() / 1000) + (d.expires_in || 3600),
      user: { id: d.user.id, email: d.user.email },
    };
  }

  async function auth(path, { method = 'POST', body, token } = {}) {
    const headers = { apikey: KEY, 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    let r;
    try {
      r = await fetch(base + '/auth/v1' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch {
      throw new Error('无法连接到服务器，请检查网络');
    }
    const d = await parse(r);
    if (!r.ok) throw failed(d, r.status);
    return d;
  }

  let refreshing = null;
  async function doRefresh() {
    // 续期令牌只能用一次：别的标签页刚续过就直接用它的结果，否则服务器会当成被盗用而踢出登录
    const other = stored();
    if (other && session && other.user.id === session.user.id && other.expires_at > session.expires_at) { session = other; return; }
    try {
      save(toSession(await auth('/token?grant_type=refresh_token', { body: { refresh_token: session.refresh_token } })));
    } catch (e) {
      if (!(e.status >= 400 && e.status < 500) || e.status === 429) throw e;   // 断网、服务器临时出错、请求太频繁都不算登录过期
      save(null);
      throw new AuthError('登录已过期，请重新登录');
    }
  }
  function refresh() {
    if (!session) return Promise.reject(new AuthError('未登录'));
    if (!refreshing) {
      const locks = globalThis.navigator?.locks;
      refreshing = (locks ? locks.request('pt_refresh', doRefresh) : doRefresh()).finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  async function token() {
    if (!session) throw new AuthError('未登录');
    if (session.expires_at - 60 < Date.now() / 1000) await refresh();
    return session.access_token;
  }

  async function send(url, opts = {}, retry = true) {
    const t = await token();
    const headers = { apikey: KEY, Authorization: 'Bearer ' + t, ...(opts.headers || {}) };
    let r;
    try {
      r = await fetch(url, { ...opts, headers });
    } catch {
      throw new Error('无法连接到服务器，请检查网络');
    }
    if (r.status === 401 && retry) {
      await refresh();
      return send(url, opts, false);
    }
    return r;
  }
  async function req(url, opts = {}) {
    const r = await send(url, opts);
    const d = await parse(r);
    if (!r.ok) throw failed(d, r.status);
    return d;
  }

  const rest = (path, opts = {}) =>
    req(base + '/rest/v1/' + path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation', ...(opts.headers || {}) },
    });
  const rpc = (name, args = {}) => rest('rpc/' + name, { method: 'POST', body: JSON.stringify(args) });

  // 接口单次最多返回 1000 行，超出的会被悄悄截断；这里按总数分批取完
  async function restAll(path, key = (x) => x.id) {
    const page = async (offset) => {
      const r = await send(`${base}/rest/v1/${path}&limit=${PAGE}&offset=${offset}`, { headers: { Prefer: 'count=exact' } });
      const d = await parse(r);
      if (!r.ok) throw failed(d, r.status);
      return { rows: d, total: Number(/\/(\d+)$/.exec(r.headers.get('content-range') || '')?.[1] ?? NaN) };
    };
    const first = await page(0);
    const step = first.rows.length;
    if (!step || step >= first.total) return first.rows;
    const seen = new Map(first.rows.map((x) => [key(x), x]));
    if (Number.isFinite(first.total)) {
      const offsets = [];
      for (let o = step; o < first.total; o += step) offsets.push(o);
      for (let i = 0; i < offsets.length; i += 4) {
        for (const p of await Promise.all(offsets.slice(i, i + 4).map(page))) p.rows.forEach((x) => seen.set(key(x), x));
      }
    } else if (step >= PAGE) {
      for (let o = step; ; o += step) {
        const { rows } = await page(o);
        rows.forEach((x) => seen.set(key(x), x));
        if (rows.length < step) break;
      }
    }
    return [...seen.values()];
  }

  function one(rows, what = '操作') {
    if (!Array.isArray(rows) || rows.length === 0) throw new Error(`没有权限执行${what}`);
    return rows[0];
  }

  // ---------- 文件实体 ----------
  const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

  async function removeObjects(paths) {
    for (let i = 0; i < paths.length; i += 100) {
      await req(`${base}/storage/v1/object/${BUCKET}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefixes: paths.slice(i, i + 100) }),
      });
    }
  }

  // 路径必须是「条目id/文件名」，数据库按这个判断上传权限
  function objectPath(pid, name) {
    const m = /\.([A-Za-z0-9]{1,10})$/.exec(name);
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
    return `${pid}/${Date.now()}-${rand}${m ? '.' + m[1].toLowerCase() : ''}`;
  }

  async function putObject(path, file, onProgress, retry = true) {
    const t = await token();
    const st = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${base}/storage/v1/object/${BUCKET}/${encPath(path)}`);
      xhr.setRequestHeader('apikey', KEY);
      xhr.setRequestHeader('Authorization', 'Bearer ' + t);
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      xhr.setRequestHeader('x-upsert', 'false');
      xhr.setRequestHeader('cache-control', '3600');
      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) onProgress(Math.round((ev.loaded / ev.total) * 100)); };
      }
      xhr.onerror = () => reject(new Error('上传中断，请检查网络后重试'));
      xhr.onload = () => {
        if (xhr.status === 401 && retry) return resolve(401);
        if (xhr.status >= 200 && xhr.status < 300) return resolve(200);
        let d = xhr.responseText;
        try { d = JSON.parse(d); } catch { /* 保留原文 */ }
        reject(failed(d, xhr.status));
      };
      xhr.send(file);
    });
    if (st === 401) { await refresh(); await putObject(path, file, onProgress, false); }
  }

  // ---------- Edge Function「account」----------
  async function fn(action, body = {}, withAuth = false, retry = true) {
    const headers = { apikey: KEY, 'Content-Type': 'application/json' };
    if (withAuth) headers.Authorization = 'Bearer ' + (await token());
    let r;
    try {
      r = await fetch(`${base}/functions/v1/account`, { method: 'POST', headers, body: JSON.stringify({ action, ...body }) });
    } catch {
      throw new Error('无法连接账号服务（Edge Function account），请检查网络或联系管理员部署');
    }
    if (r.status === 401 && withAuth && retry) {
      await refresh();
      return fn(action, body, withAuth, false);
    }
    const d = await parse(r);
    if (!r.ok) {
      if (r.status === 404 && !(d && d.error)) throw new Error('账号服务尚未部署（Supabase Edge Function「account」），请联系管理员');
      if (r.status === 401 && !(d && d.error)) throw new Error('账号服务开启了 JWT 校验，请管理员在函数设置里关闭 Verify JWT');
      throw Object.assign(new Error((d && (d.error || d.msg || d.message)) || `账号服务出错（${r.status}）`), { status: r.status, raw: d });
    }
    return d;
  }

  const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/i;
  const passwordLogin = async (name, password) => {
    const email = name.includes('@') ? name : `${name.toLowerCase()}@${cfg.EMAIL_DOMAIN}`;
    save(toSession(await auth('/token?grant_type=password', { body: { email, password } })));
  };
  // 姓名 / 别名登录：交给账号服务解析并验证，网页拿不到用户名
  async function aliasLogin(login, password, aliasOnly = false) {
    let d;
    try {
      d = await fn('login', { login, password, ...(aliasOnly ? { alias_only: true } : {}) });
    } catch (e) {
      if (e.message !== '未知操作') throw e;
      return passwordLogin((await fn('resolve', { login })).username, password);   // 账号服务还没更新时的旧流程
    }
    save(toSession(d));
  }

  const byTimeDesc = (a, b) => String(b.happened_on).localeCompare(String(a.happened_on)) || String(b.created_at).localeCompare(String(a.created_at));

  return {
    mode: 'cloud',

    getSession() {
      return session ? { userId: session.user.id, email: session.user.email } : null;
    },

    async signIn(login, password) {
      login = login.trim();
      if (!login.includes('@') && !USERNAME_RE.test(login)) return aliasLogin(login, password);
      try {
        await passwordLogin(login, password);
      } catch (e) {
        // 输入的可能是英文 / 拼音别名（如 dr.chen），再按别名试一次
        if (login.includes('@') || e.raw?.error_code === 'over_request_rate_limit' || e.status !== 400) throw e;
        try { await aliasLogin(login, password, true); } catch (e2) { throw e2.status === 429 || e2.raw?.signup ? e2 : e; }
      }
    },

    // scope: 'local' 只退出当前浏览器；'global' 退出该账号在所有设备上的登录
    async signOut(scope = 'local') {
      try { if (session) await auth(`/logout?scope=${scope}`, { token: session.access_token }); } catch { /* ignore */ }
      save(null);
    },

    registrationInfo() { return fn('info'); },
    checkName(name, code = '') { return fn('check', { name, code }); },

    async register({ name, username, password, code }) {
      const d = await fn('register', { name, username, password, code });
      await passwordLogin(d.username, password);
    },

    // 不在名单里：提交注册申请；管理员通过后账号自动建好
    submitSignup(data) { return fn('signup', data); },
    approveSignup(id, { name, role, agency_id = null }) { return fn('approve_signup', { id, name, role, agency_id }, true); },
    async rejectSignup(id, reply = '') { await rpc('decide_signup', { p_id: id, p_ok: false, p_reply: reply }); },

    adminCreateAccount(data) { return fn('create', data, true); },
    adminResetPassword(userId, password) { return fn('reset', { user_id: userId, password }, true); },

    async changePassword(password) {
      await auth('/user', { method: 'PUT', token: await token(), body: { password } });
    },

    async loadAll() {
      let who;
      try {
        who = await rpc('whoami');
      } catch (e) {
        if (e.status === 404) throw Object.assign(new Error('数据库还是旧版'), { code: 'DB_OLD' });
        throw e;
      }
      const reject = !who.session ? '登录已失效（可能在别处退出或修改过密码），请重新登录'
        : !who.exists ? '这个账号已被删除，请联系管理员'
          : !who.is_active ? '账号已停用，如需恢复请联系管理员' : '';
      if (reject) { save(null); throw new AuthError(reject); }

      const partner = !!who.agency_id;   // 代理机构：只有必要字段，条目和人名走专用接口
      const [roles, profiles, people, agencies, topics, topicMembers, requests, patents, events, files, roster, settings, marks, signups] = await Promise.all([
        rest('roles?select=*&order=sort_order.asc,created_at.asc'),
        restAll('profiles?select=*&order=created_at.asc,id.asc'),
        partner ? rpc('partner_people') : [],
        partner ? [] : rest('agencies?select=*&order=sort_order.asc,created_at.asc'),
        partner || !(who.version >= 4) ? [] : rest('topics?select=*&order=sort_order.asc,created_at.asc'),
        partner || !(who.version >= 6) ? [] : restAll('topic_members?select=topic_id,user_id,is_lead&order=topic_id.asc,user_id.asc', (m) => `${m.topic_id}:${m.user_id}`),
        partner || !(who.version >= 6) ? [] : restAll('topic_requests?select=*&seen_at=is.null&order=created_at.asc,id.asc'),
        partner ? rpc('partner_patents') : restAll('patents?select=*&order=created_at.asc,id.asc'),
        restAll('events?select=*&order=created_at.asc,id.asc'),
        restAll('files?select=*&order=created_at.asc,id.asc'),
        who.can_manage ? restAll('roster?select=*&order=created_at.asc,id.asc') : [],
        who.can_manage ? rest('app_settings?select=*') : [],
        restAll('notice_marks?select=user_id,patent_id,lane,seen_at&order=user_id.asc,patent_id.asc,lane.asc', (m) => `${m.user_id}:${m.patent_id}:${m.lane}`),
        who.can_manage && who.version >= 7 ? rest('signup_requests?select=id,name,username,reason,created_at&status=eq.pending&order=created_at.asc,id.asc') : [],
      ]);
      return {
        who, roles, agencies, topics, topicMembers, requests, patents, roster, settings, marks, signups,
        profiles: [...profiles, ...people].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),
        events: events.sort(byTimeDesc),
        files: files.reverse(),
      };
    },

    // 标为已读；lane 为空 = 整篇，否则只针对某一位审阅人 / 某一家机构
    async markSeen(patentIds, lane = '') { await rpc('mark_seen', { pids: patentIds, p_lane: lane }); },

    // ---- 名单 ----
    async addRoster(row) {
      return one(await rest('roster', { method: 'POST', body: JSON.stringify(row) }), '添加名单');
    },
    async updateRoster(id, patch) {
      return one(await rest(`roster?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) }), '修改名单');
    },
    async deleteRoster(id) {
      one(await rest(`roster?id=eq.${id}`, { method: 'DELETE' }), '删除名单');
    },

    // ---- 角色 ----
    async addRole(row) {
      return one(await rest('roles', { method: 'POST', body: JSON.stringify(row) }), '新建角色');
    },
    async updateRole(key, patch) {
      return one(await rest(`roles?key=eq.${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(patch) }), '修改角色');
    },
    async deleteRole(key) {
      one(await rest(`roles?key=eq.${encodeURIComponent(key)}`, { method: 'DELETE' }), '删除角色');
    },

    // ---- 合作机构 ----
    async addAgency(row) {
      return one(await rest('agencies', { method: 'POST', body: JSON.stringify(row) }), '新建合作机构');
    },
    async updateAgency(id, patch) {
      return one(await rest(`agencies?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) }), '修改合作机构');
    },
    async deleteAgency(id) {
      one(await rest(`agencies?id=eq.${id}`, { method: 'DELETE' }), '删除合作机构');
    },
    // shareFiles：要共享的文件 id 清单（其余设为仅内部），null = 保持现状；shareEvents：true / false / null 同理
    // shareTeamFiles：批量分配时一次共享课题组传的文件（随备注提交的除外）
    assignAgency(patentIds, agencyId, { visible = true, shareFiles = null, shareEvents = null, shareTeamFiles = false } = {}) {
      return rpc('assign_agency', { pids: patentIds, p_agency: agencyId, p_visible: visible, p_share_files: shareFiles, p_share_events: shareEvents,
        ...(shareTeamFiles ? { p_share_team_files: true } : {}) });
    },

    // ---- 主题 ----
    async addTopic(row) {
      return one(await rest('topics', { method: 'POST', body: JSON.stringify(row) }), '新建主题');
    },
    async updateTopic(id, patch) {
      return one(await rest(`topics?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) }), '修改主题');
    },
    async deleteTopic(id) {
      one(await rest(`topics?id=eq.${id}`, { method: 'DELETE' }), '删除主题');
    },
    // leads：负责人名单，只有管理员传；不传 = 不变
    setTopicMembers(topicId, userIds, leads = null) { return rpc('set_topic_members', { p_topic: topicId, p_users: userIds, p_leads: leads }); },
    requestTopic({ kind, topic_id = null, name = '', description = '', reason = '' }) {
      return rpc('request_topic', { p_kind: kind, p_topic: topic_id, p_name: name, p_description: description, p_reason: reason });
    },
    decideRequest(id, ok, { reply = '', name = null, description = null, color = '#0b5eb2' } = {}) {
      return rpc('decide_request', { p_id: id, p_ok: ok, p_reply: reply, p_name: name, p_description: description, p_color: color });
    },
    closeRequest(id) { return rpc('close_request', { p_id: id }); },
    assignTopic(patentIds, topicId) { return rpc('assign_topic', { pids: patentIds, p_topic: topicId }); },

    // ---- 设置 ----
    async setSetting(key, value) {
      return one(await rest('app_settings?on_conflict=key', {
        method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }),
      }), '修改设置');
    },

    // ---- 账号 ----
    async updateProfile(id, patch) {
      return one(await rest(`profiles?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) }), '修改成员');
    },
    async setAccountAgency(id, agencyId, role = null) { await rpc('set_account_agency', { target: id, p_agency: agencyId, p_role: role }); },
    async setAccountActive(id, active) { await rpc('set_account_active', { target: id, active }); },
    async removeAccount(id, transferTo = null) { await rpc('remove_account', { target: id, transfer_to: transferTo }); },

    // ---- 条目 ----
    async createPatent(data) {
      return one(await rest('patents', { method: 'POST', body: JSON.stringify(data) }), '新建');
    },
    async updatePatent(id, patch) {
      return one(await rest(`patents?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) }), '修改');
    },
    async trashPatent(id) { await rpc('trash_patent', { pid: id }); },
    async restorePatent(id) { await rpc('restore_patent', { pid: id }); },
    // 彻底删除：先趁记录还在把文件实体清掉，再删条目，避免留下占空间又找不到的文件
    async purgePatent(id) {
      const rows = await restAll(`files?select=id,storage_path&patent_id=eq.${id}&order=id.asc`);
      await removeObjects(rows.map((f) => f.storage_path));
      one(await rest(`patents?id=eq.${id}`, { method: 'DELETE' }), '彻底删除');
    },

    // ---- 记录 ----
    // 记录和附件要么一起成功，要么都不留下：文件先传，再用一次数据库调用同时登记
    async addRecord(data, files = [], onProgress = null) {
      const up = [];
      try {
        for (const [i, f] of files.entries()) {
          const path = objectPath(data.patent_id, f.name);
          await putObject(path, f, (pct) => onProgress?.(i, pct));
          up.push({ name: f.name, storage_path: path, size: f.size, mime: f.type || '' });
        }
        return await rpc('add_record', {
          p_patent: data.patent_id, p_kind: data.kind, p_content: data.content, p_happened_on: data.happened_on,
          p_visibility: data.visibility ?? null, p_reply_to: data.reply_to ?? null, p_suggest: data.suggest ?? null, p_files: up,
        });
      } catch (e) {
        if (up.length) await removeObjects(up.map((x) => x.storage_path)).catch(() => {});
        throw e;
      }
    },
    async updateEvent(id, patch) {
      return one(await rest(`events?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) }), '修改记录');
    },
    async deleteEvent(id) {
      one(await rest(`events?id=eq.${id}`, { method: 'DELETE' }), '删除记录');
    },

    // ---- 文件 ----
    // meta: { note, visibility, reply_to }
    async uploadFile(patentId, file, meta = {}, onProgress = null) {
      const path = objectPath(patentId, file.name);
      await putObject(path, file, onProgress);
      try {
        return one(await rest('files', {
          method: 'POST',
          body: JSON.stringify({ patent_id: patentId, name: file.name, storage_path: path, size: file.size, mime: file.type || '', ...meta }),
        }), '上传');
      } catch (e) {
        await removeObjects([path]).catch(() => {});
        throw e;
      }
    },
    async updateFile(id, patch) {
      return one(await rest(`files?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) }), '修改文件');
    },

    async fileUrl(f, download = true) {
      const d = await req(`${base}/storage/v1/object/sign/${BUCKET}/${encPath(f.storage_path)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresIn: 600 }),
      });
      const signed = d.signedURL || d.signedUrl;
      let url = signed.startsWith('http') ? signed : `${base}/storage/v1${signed}`;
      if (download) url += (url.includes('?') ? '&' : '?') + 'download=' + encodeURIComponent(f.name);
      return url;
    },

    // 预览用：直接以登录身份下载文件内容
    async fileBlob(f) {
      const r = await send(`${base}/storage/v1/object/authenticated/${BUCKET}/${encPath(f.storage_path)}`);
      if (!r.ok) throw new Error(r.status === 400 || r.status === 404 ? '文件不存在，或你没有查看它的权限' : `文件读取失败（${r.status}）`);
      return r.blob();
    },

    // 先删实体再删记录：权限是凭记录判断的，反过来会留下谁都删不掉的残留文件
    async deleteFile(f) {
      await removeObjects([f.storage_path]);
      one(await rest(`files?id=eq.${f.id}`, { method: 'DELETE' }), '删除文件');
    },

    // ---- 存储空间 ----
    storageUsage() { return rpc('storage_usage'); },
    async removeOrphans(names) { await removeObjects(names); },
  };
}
