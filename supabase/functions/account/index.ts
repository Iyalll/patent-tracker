// =====================================================================
//  Supabase Edge Function: account（v6）
//  负责所有「需要管理员密钥」的账号操作（密钥只存在 Supabase 服务器上，不会出现在网页里）：
//    info       （公开）是否需要注册码、服务版本
//    check      （公开）姓名 / 别名能不能注册；设了注册码时必须先给对注册码才回答，防止外人试出名单
//    register   （公开）名单内的课题组成员自助注册：姓名 + 用户名 + 密码（+ 注册码）
//    signup     （公开）不在名单里的人提交注册申请，管理员通过前不会产生账号
//    login      （公开）用姓名 / 别名登录：解析和验证都在服务端完成，不对外返回用户名
//    create     （管理员；主题负责人限给自己建的机构开账号）直接创建账号，姓名不在名单中会自动加入名单；代理机构的账号只能走这里
//    approve_signup （管理员）通过注册申请：加入名单，并用对方申请时设的密码建好账号
//    reset      （管理员）重置某个成员的密码，并踢出该账号已有的登录
//
//  部署：Supabase 控制台 → Edge Functions → account → Code，用本文件全部内容替换 → Deploy
//        （第一次部署：Deploy a new function → Via Editor，函数名填 account）
//        然后在该函数的 Details/Settings 里关闭「Verify JWT / Enforce JWT verification」
//        （函数内部会自行校验管理员身份）
//  注意：先在 SQL Editor 里运行最新的 supabase/schema.sql，再部署本文件。
//
//  可选的 Secrets（Edge Functions → Secrets）：
//    EMAIL_DOMAIN      config.js 里的 EMAIL_DOMAIN 不是 team.local 时必填，保持一致
//    ALLOWED_ORIGINS   只允许哪些网站调用，多个用逗号分隔，例如 https://xxx.github.io（不带结尾斜杠和路径）
// =====================================================================

const VERSION = 6;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SERVICE_ROLE_KEY') ?? '';
const EMAIL_DOMAIN = Deno.env.get('EMAIL_DOMAIN') ?? 'team.local';
const ALLOWED_ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

const BAD_LOGIN = '用户名或密码错误';

class Fail extends Error {
  status: number;
  extra: Record<string, unknown>;   // 一并返回给网页的附加信息
  constructor(msg: string, status = 400, extra: Record<string, unknown> = {}) {
    super(msg);
    this.status = status;
    this.extra = extra;
  }
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  return {
    'Access-Control-Allow-Origin': !ALLOWED_ORIGINS.length ? '*' : ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
}

function adminHeaders(extra: Record<string, string> = {}) {
  const h: Record<string, string> = { apikey: SERVICE_KEY, 'Content-Type': 'application/json', ...extra };
  if (SERVICE_KEY.startsWith('eyJ') && !h.Authorization) h.Authorization = `Bearer ${SERVICE_KEY}`;
  return h;
}

async function call(path: string, init: RequestInit = {}) {
  const r = await fetch(SUPABASE_URL + path, {
    ...init,
    headers: adminHeaders((init.headers as Record<string, string>) ?? {}),
  });
  const text = await r.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) {
    const msg = (data && (data.msg || data.message || data.error_description || data.error)) || `HTTP ${r.status}`;
    throw new Fail(String(msg), r.status);
  }
  return data;
}
const rpc = (name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) =>
  call(`/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(args) });

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------- 限流 ----------
// 计数放在数据库里，函数重启、多实例都有效；数据库没升级时退回到内存计数。
// 除了按 IP，还按「被尝试的名字」和总量限制，这两项和来源地址无关，伪造请求头绕不过去
const memoryHits = new Map<string, number[]>();
function memoryLimit(bucket: string, max: number, windowSec: number) {
  const now = Date.now();
  const list = (memoryHits.get(bucket) ?? []).filter((t) => now - t < windowSec * 1000);
  if (list.length >= max) return false;
  list.push(now);
  memoryHits.set(bucket, list);
  if (memoryHits.size > 500) memoryHits.delete(memoryHits.keys().next().value as string);
  return true;
}
async function limit(bucket: string, max: number, windowSec: number) {
  let ok: boolean;
  try {
    ok = (await rpc('hit_rate_limit', { p_bucket: bucket, p_max: max, p_window: windowSec })) !== false;
  } catch {
    ok = memoryLimit(bucket, max, windowSec);
  }
  if (!ok) throw new Fail('尝试次数过多，请稍后再试', 429);
}
function clientIp(req: Request) {
  return req.headers.get('cf-connecting-ip')?.trim()
    || req.headers.get('x-real-ip')?.trim()
    || req.headers.get('x-forwarded-for')?.split(',')[0].trim()
    || 'unknown';
}

function safeEqual(a: string, b: string) {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

// ---------- 名单 ----------
type Roster = {
  id: string; name: string; aliases: string[]; role: string;
  user_id: string | null; agency_id: string | null; locked: boolean;
};
const ROSTER_COLS = 'id,name,aliases,role,user_id,agency_id,locked';

async function findRoster(name: unknown): Promise<Roster[]> {
  const n = norm(name);
  if (!n) return [];
  const all: Roster[] = await call(`/rest/v1/roster?select=${ROSTER_COLS}`);
  return all.filter((r) => norm(r.name) === n || (r.aliases ?? []).some((a) => norm(a) === n));
}

// 不能自助注册、但可以提交申请的名单记录：账号被删后锁定的、代理机构的
const needsApproval = (r: Roster) => r.locked || !!r.agency_id;

const oldDb = (e: unknown): never => {
  if ((e as Fail).status === 404) throw new Fail('数据库还是旧版，请管理员在 Supabase 的 SQL Editor 运行最新的 schema.sql', 409);
  throw e;
};

async function registerCode(): Promise<string> {
  const rows = await call('/rest/v1/app_settings?select=value&key=eq.register_code');
  return String(rows?.[0]?.value ?? '').trim();
}

// 用调用者自己的令牌去问数据库「我是谁」：停用、被踢出、没有管理权限的一律不通过。
// 给了 agency 时，主题负责人也可能有权限（只限自己建的机构），由数据库的 can_open_account 判断。返回是不是管理员
async function requireManager(req: Request, agency: string | null = null, target: string | null = null): Promise<boolean> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token || token.startsWith('sb_')) throw new Fail('请先登录', 401);
  let me: any;
  try {
    me = await rpc('whoami', {}, { Authorization: `Bearer ${token}` });
  } catch (e) {
    if ((e as Fail).status === 401) throw new Fail('登录已过期，请重新登录', 401);
    if ((e as Fail).status === 404) throw new Fail('数据库还是旧版，请先在 Supabase 的 SQL Editor 运行最新的 schema.sql', 409);
    throw e;
  }
  if (me?.can_manage) return true;
  if (me?.is_active && agency && UUID_RE.test(agency)
      && await rpc('can_open_account', { p_agency: agency, p_target: target }, { Authorization: `Bearer ${token}` })) return false;
  throw new Fail(agency ? '只能给自己建的机构开账号、重置密码；这家机构如果还接了别的主题，请联系管理员' : '只有管理员可以执行此操作', 403);
}

function checkUsername(username: string) {
  if (!USERNAME_RE.test(username)) throw new Fail('用户名只能用小写字母、数字和 . _ -，2～32 位，且以字母或数字开头');
}
function checkPassword(pw: unknown) {
  if (typeof pw !== 'string' || pw.length < 6) throw new Fail('密码至少 6 位');
}

type Secret = { password: string } | { password_hash: string };   // 注册申请只存了密码的加密值
async function createUser(username: string, secret: Secret, name: string, rosterId: string, byAdmin: boolean, signupId = '') {
  try {
    return await call('/auth/v1/admin/users', {
      method: 'POST',
      body: JSON.stringify({
        email: `${username}@${EMAIL_DOMAIN}`,
        ...secret,
        email_confirm: true,
        user_metadata: { name, roster_id: rosterId, by_admin: byAdmin, ...(signupId ? { signup_id: signupId } : {}) },
      }),
    });
  } catch (e) {
    const msg = (e as Error).message;
    if (/already|exists|registered/i.test(msg)) throw new Fail('该用户名已被占用，请换一个');
    if (/database error/i.test(msg)) throw new Fail('创建失败：这条名单记录可能刚刚被注册或锁定，请刷新后重试', 409);
    throw e;
  }
}

// 建账号（管理员建号、负责人给机构开号、通过注册申请共用）：身份取自 body.role / agencyId，名单里没有这个人就自动加上
async function openAccount({ name, username, agencyId, isManager, body, secret, signupId = '' }: {
  name: string; username: string; agencyId: string | null; isManager: boolean; body: any; secret: Secret; signupId?: string;
}) {
  const role = agencyId ? 'agency' : String(body.role ?? 'student');
  if (!agencyId && role === 'agency') throw new Fail('请选择归属的合作机构');
  if (agencyId) {
    if (!UUID_RE.test(agencyId)) throw new Fail('合作机构不存在');
    const rows = await call(`/rest/v1/agencies?select=id,is_active&id=eq.${agencyId}`);
    if (!rows?.[0]?.is_active) throw new Fail('合作机构不存在或已停用');
  }
  const validRoles = await call(`/rest/v1/roles?select=key&key=eq.${encodeURIComponent(role)}`);
  if (!Array.isArray(validRoles) || !validRoles.length) throw new Fail('角色不存在');
  const aliases: string[] = Array.isArray(body.aliases) ? body.aliases.map((a: unknown) => String(a).trim()).filter(Boolean) : [];

  let hits: Roster[];
  if (isManager && body.roster_id && UUID_RE.test(String(body.roster_id))) {
    hits = await call(`/rest/v1/roster?select=${ROSTER_COLS}&id=eq.${body.roster_id}`);
    if (!hits.length) throw new Fail('这条名单记录已经不存在，请刷新');
  } else hits = await findRoster(name);
  if (hits.length > 1) throw new Fail('这个姓名匹配到多条名单记录，请先在名单里处理');
  const prev = hits[0];
  if (prev?.user_id) throw new Fail('这个姓名已经有账号了');
  // 负责人不能借建号改动名单里已有的人（比如把还没注册的同学变成机构账号）
  if (prev && !isManager && prev.agency_id !== agencyId) throw new Fail('这个姓名已经在名单里，请换一个或联系管理员');

  // 名单里已有这个人：更新身份、并入新填的别名、解除锁定；没有则新增。建号失败时恢复原状
  let entry: Roster;
  let undo: () => Promise<unknown>;
  if (prev) {
    const had = new Set((prev.aliases ?? []).map(norm));
    const merged = [...(prev.aliases ?? []), ...aliases.filter((a) => !had.has(norm(a)) && norm(a) !== norm(prev.name))];
    const patch = (row: Record<string, unknown>) =>
      call(`/rest/v1/roster?id=eq.${prev.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(row) });
    await patch({ role, agency_id: agencyId, aliases: merged, locked: false });
    entry = prev;
    undo = () => patch({ role: prev.role, agency_id: prev.agency_id, aliases: prev.aliases ?? [], locked: prev.locked });
  } else {
    const rows = await call('/rest/v1/roster', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ name, aliases, role, agency_id: agencyId }),
    });
    entry = rows[0];
    undo = () => call(`/rest/v1/roster?id=eq.${entry.id}`, { method: 'DELETE' });
  }
  try {
    await createUser(username, secret, entry.name, entry.id, true, signupId);
  } catch (e) {
    await undo().catch(() => {});
    throw e;
  }
}

async function handle(req: Request, body: any) {
  const action = body?.action;
  const ip = clientIp(req);

  if (action === 'info') {
    return { code_required: (await registerCode()) !== '', version: VERSION };
  }

  if (action === 'check') {
    await limit(`check:ip:${ip}`, 20, 60);
    await limit('check:all', 200, 300);
    const code = await registerCode();
    if (code && !safeEqual(String(body.code ?? '').trim(), code)) return { status: 'need_code' };
    const hits = await findRoster(body.name);
    if (!hits.length) return { status: 'not_found' };
    if (hits.length > 1) return { status: 'ambiguous' };
    if (hits[0].user_id) return { status: 'taken', name: hits[0].name };
    if (needsApproval(hits[0])) return { status: 'admin_only' };
    return { status: 'ok', name: hits[0].name };
  }

  if (action === 'login') {
    const started = Date.now();
    const login = norm(body.login);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!login || !password || login.length > 64 || password.length > 256) throw new Fail(BAD_LOGIN);
    await limit(`login:ip:${ip}`, 30, 60);
    await limit(`login:name:${login}`, 10, 600);
    await limit('login:all', 300, 300);
    // alias_only：网页已经按用户名试过密码，这里只按姓名 / 别名找，避免输错一次密码算两次
    const username: string | null = await rpc('resolve_login', { p_login: login, ...(body.alias_only ? { p_skip_exact: true } : {}) });
    let session: any = null;
    if (username) {
      const r = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        // Sb-Forwarded-For：在控制台 Authentication → Rate Limits 打开 IP address forwarding 后，按真实来源限流；没打开时会被忽略
        headers: { apikey: SERVICE_KEY, 'Content-Type': 'application/json', ...(ip === 'unknown' ? {} : { 'Sb-Forwarded-For': ip }) },
        body: JSON.stringify({ email: `${username}@${EMAIL_DOMAIN}`, password }),
      });
      const d: any = await r.json().catch(() => null);
      if (r.ok && d?.access_token) session = d;
      else if (r.status === 429) throw new Fail('尝试次数过多，请稍后再试', 429);
      else if (r.status >= 500) throw new Fail('登录服务暂时不可用，请稍后再试', 502);
    }
    if (!session) {
      const apply: any = await rpc('signup_status', { p_login: login, p_password: password }).catch(() => null);
      if (apply) {
        throw new Fail(apply.status === 'pending' ? '你的注册申请还在等管理员处理' : `你的注册申请没有通过${apply.reply ? `：${apply.reply}` : ''}`, 403, { signup: apply.status });
      }
      // 名字不存在和密码错误的回答、耗时都一样，看不出名单里有没有这个人
      await new Promise((done) => setTimeout(done, Math.max(0, 1000 - (Date.now() - started))));
      throw new Fail(BAD_LOGIN);
    }
    return {
      access_token: session.access_token, refresh_token: session.refresh_token,
      expires_in: session.expires_in, expires_at: session.expires_at,
      user: { id: session.user.id, email: session.user.email },
    };
  }

  // 旧版网页会先来换用户名再登录；现在不再对外返回用户名
  if (action === 'resolve') throw new Fail('网页版本过旧，请按 Ctrl + F5 刷新页面后再登录', 410);

  if (action === 'register') {
    await limit(`register:ip:${ip}`, 10, 60);
    await limit('register:all', 60, 300);
    const username = norm(body.username);
    checkUsername(username);
    checkPassword(body.password);
    const code = await registerCode();
    if (code && !safeEqual(String(body.code ?? '').trim(), code)) throw new Fail('注册码不正确');
    const hits = await findRoster(body.name);
    if (!hits.length) throw new Fail('名单中没有这个姓名，请联系管理员添加', 400, { can_apply: true });
    if (hits.length > 1) throw new Fail('这个姓名匹配到多条名单记录，请联系管理员');
    if (hits[0].user_id) throw new Fail('这个姓名已经注册过账号；忘记密码请联系管理员重置');
    if (needsApproval(hits[0])) throw new Fail('这个姓名不能自助注册，请联系管理员开通账号', 400, { can_apply: true });
    await createUser(username, { password: body.password }, hits[0].name, hits[0].id, false);
    return { ok: true, username };
  }

  if (action === 'reset') {
    const uid = String(body.user_id ?? '');
    if (!UUID_RE.test(uid)) throw new Fail('无效的 user_id');
    const target = await call(`/rest/v1/profiles?select=agency_id&id=eq.${uid}`).catch(() => null);   // 旧库没有这一列，让下面去提示先升级
    await requireManager(req, target?.[0]?.agency_id ?? null, uid);
    checkPassword(body.password);
    await call(`/auth/v1/admin/users/${uid}`, { method: 'PUT', body: JSON.stringify({ password: body.password }) });
    await rpc('revoke_user_sessions', { target: uid }).catch(() => {});   // 改密码时 Supabase 自己也会踢出旧登录，这里只是双保险
    return { ok: true };
  }

  if (action === 'create') {
    const agencyId = body.agency_id ? String(body.agency_id) : null;
    const isManager = await requireManager(req, agencyId);
    const name = String(body.name ?? '').trim();
    if (!name) throw new Fail('请填写姓名');
    const username = norm(body.username);
    checkUsername(username);
    checkPassword(body.password);

    await openAccount({ name, username, agencyId, isManager, body, secret: { password: body.password } });
    return { ok: true, username };
  }

  if (action === 'signup') {
    await limit(`signup:ip:${ip}`, 20, 3600);
    await limit('signup:all', 60, 86400);
    const username = norm(body.username);
    checkUsername(username);
    checkPassword(body.password);
    const code = await registerCode();
    if (code && !safeEqual(String(body.code ?? '').trim(), code)) throw new Fail('注册码不正确');
    const hits = await findRoster(body.name);
    if (hits.length > 1) throw new Fail('这个姓名匹配到多条名单记录，请联系管理员');
    if (hits[0]?.user_id) throw new Fail('这个姓名已经注册过账号；忘记密码请联系管理员重置');
    if (hits[0] && !needsApproval(hits[0])) throw new Fail('这个姓名已经在名单里，直接注册就行');
    await rpc('submit_signup', { p_name: String(body.name ?? ''), p_username: username, p_password: body.password, p_reason: String(body.reason ?? '') }).catch(oldDb);
    return { ok: true, username };
  }

  if (action === 'approve_signup') {
    await requireManager(req);
    const id = String(body.id ?? '');
    if (!UUID_RE.test(id)) throw new Fail('无效的申请');
    const hash: string | null = await rpc('signup_secret', { p_id: id }).catch(oldDb);
    const rows = await call(`/rest/v1/signup_requests?select=name,username&id=eq.${id}&status=eq.pending`);
    if (!hash || !rows?.length) throw new Fail('这条申请已经处理过了，请刷新', 409);
    const name = String(body.name ?? '').trim() || rows[0].name;
    const agencyId = body.agency_id ? String(body.agency_id) : null;
    await openAccount({ name, username: rows[0].username, agencyId, isManager: true, body: { role: body.role }, secret: { password_hash: hash }, signupId: id });
    // 建号时数据库已经把申请标为通过，这里只补记是谁处理的，失败不影响结果
    await rpc('decide_signup', { p_id: id, p_ok: true }, { Authorization: req.headers.get('Authorization') ?? '' }).catch(() => {});
    return { ok: true, username: rows[0].username };
  }

  throw new Fail('未知操作');
}

Deno.serve(async (req) => {
  const cors = corsHeaders(req);
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const origin = req.headers.get('Origin');
  if (ALLOWED_ORIGINS.length && origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: '不允许从这个网站调用' }, 403);
  if (!SERVICE_KEY) return json({ error: '函数缺少 SUPABASE_SERVICE_ROLE_KEY 环境变量' }, 500);
  try {
    const body = await req.json().catch(() => ({}));
    return json(await handle(req, body));
  } catch (e) {
    const status = e instanceof Fail ? e.status : 500;
    return json({ ...(e instanceof Fail ? e.extra : {}), error: (e as Error).message || '服务器错误' }, status);
  }
});
