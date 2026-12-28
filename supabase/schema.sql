-- =====================================================================
--  专利进度看板 · Supabase 数据库初始化 / 升级脚本（v7：注册申请 + 主题负责人与申请 + 按主题限定可见范围 + 多代理机构隔离）
--  用法：Supabase 控制台 → SQL Editor → New query → 粘贴全部 → Run
--  可重复执行：新项目直接建表；旧版本会自动迁移，不会清空数据
--
--  权限模型
--    课题组成员（agency_id 为空）  能看全部条目；能改什么由角色决定
--    代理机构成员（agency_id 非空）只能看「分配给本机构、且已开放」的条目，
--                                  并且只能看其中标为「对外共享」的记录和文件；
--                                  只能提意见 / 备注 / 传文件，不能改条目；看不到主题
--    课题组成员：管理员、老师（有「可审核」「可修改所有」「管理」之一）看全部；
--                其他人只看得到自己的条目，以及自己所在主题里的条目（只读，可下载文件）
--    主题负责人（某个主题的成员里标了 is_lead 的人）：只管自己负责的主题——改名称说明、增减成员、分配机构，
--                也能新建合作机构并给它开账号；看不到其他主题，不能改别人的条目，不能管课题组账号
--    不在名单里的人：在注册页提交申请（signup_requests），管理员通过后自动进名单、建好账号
--    新建主题、加入主题：成员提申请（topic_requests），管理员通过；加入某个主题的申请，它的负责人也能处理
--    主题和主题成员由管理员定；撰写人只能把自己的条目归到已加入的主题，防止自己挂一篇进去就看到整个主题
--    账号停用、机构停用、会话被踢出  旧令牌立即什么都读不到
-- =====================================================================

-- ---------- 0. 准备：内部函数放在不对外暴露的 private 里 ----------
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;

-- 先拆掉旧版的策略、触发器、函数。策略之间是「或」的关系，
-- 只要残留一条旧的「登录即可读」，后面的隔离就全部失效，所以按表整体清掉再重建
do $$
declare
  r record;
  f text;
begin
  for r in
    select schemaname, tablename, policyname from pg_policies
    where (schemaname = 'public' and tablename in
            ('roles','agencies','topics','topic_members','topic_requests','signup_requests','profiles','roster','app_settings','patents','events','files','notice_marks'))
       or (schemaname = 'storage' and tablename = 'objects'
            and (coalesce(qual, '') || coalesce(with_check, '')) like '%patent-files%')
  loop
    execute format('drop policy %I on %I.%I', r.policyname, r.schemaname, r.tablename);
  end loop;

  for r in
    select t.tgname, c.relname from pg_trigger t
    join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal and n.nspname = 'public'
      and t.tgname in ('guard_profile_update','profiles_keep_manager','roles_keep_manager','patents_touch',
                       'guard_event_update','guard_file_update',
                       'pt_guard','pt_roster_sync','pt_touch','pt_log_stage','pt_agency_changed','pt_owner_changed','pt_keep_manager','pt_keep_name','pt_join_topic')
  loop
    execute format('drop trigger %I on public.%I', r.tgname, r.relname);
  end loop;

  foreach f in array array[
    'public.is_admin()', 'public.perm(text)', 'public.can_write_patent_path(text)', 'public.can_write_patent(uuid)',
    'public.guard_profile_update()', 'public.guard_event_update()', 'public.guard_file_update()',
    'public.ensure_manager_exists()', 'public.touch_updated_at()',
    'public.mark_seen(uuid[])', 'public.delete_member(uuid,uuid)',
    'public.assign_agency(uuid[],uuid,boolean,uuid[],boolean)', 'public.resolve_login(text)',
    'public.set_topic_members(uuid,uuid[])']   -- 这几个加了参数，旧的不删会重名
  loop
    begin
      execute 'drop function if exists ' || f;
    exception when dependent_objects_still_exist then
      raise notice '旧函数 % 仍被其他对象引用，已保留', f;
    end;
  end loop;
end $$;

-- ---------- 1. 角色（权限模板，管理员可在网页「管理 → 角色与权限」里修改） ----------
create table if not exists public.roles (
  key          text primary key,                 -- 内部标识，建好后不再修改
  label        text not null,                    -- 显示名称
  description  text not null default '',
  can_own      boolean not null default false,   -- 可撰写：新建 / 修改 / 删除自己名下的条目，上报进度
  can_comment  boolean not null default false,   -- 可审核：对看得到的条目提出意见、批注、备注，上传批注文件
  can_edit_all boolean not null default false,   -- 可修改所有人的条目（含删除别人的记录和文件、管理回收站）
  can_manage   boolean not null default false,   -- 可管理账号、名单、合作机构、角色和设置
  on_board     boolean not null default false,   -- 新账号默认在首页显示成员卡片
  sort_order   int not null default 0,
  created_at   timestamptz not null default now()
);

insert into public.roles (key, label, description, can_own, can_comment, can_edit_all, can_manage, on_board, sort_order) values
  ('student', '学生',        '撰写自己的条目、上报进度；同主题的条目只读，看不到其他主题的条目', true,  false, false, false, true,  1),
  ('admin',   '管理员',      '管理账号、名单、合作机构、角色；可修改所有条目',                   true,  true,  true,  true,  true,  3),
  ('agency',  '代理机构',    '只能看到交给本机构的条目，可提意见、传文件；看不到其他条目和人员', false, true,  false, false, false, 9)
on conflict (key) do nothing;

-- 旧版把导师和专利中心混在同一个角色里，现在拆开（只改没被手动改过的默认名称）
-- （全新安装不再有「老师」角色，老师直接用管理员；旧库里的保留，管理员把账号改完后可以在网页上删掉，重跑脚本不会再加回来）
update public.roles set label = '老师 / 导师', description = '对所有条目提出批注和意见；不能修改或删除别人的条目'
where key = 'teacher' and label = '老师 / 专利中心';

update public.roles set description = '撰写自己的条目、上报进度；同主题的条目只读，看不到其他主题的条目'
where key = 'student' and description = '撰写自己的条目、上报进度；可查看所有人的进度（只读）';

-- 「代理机构」角色永远不能带撰写 / 修改所有 / 管理权限
update public.roles set can_own = false, can_edit_all = false, can_manage = false, on_board = false
where key = 'agency' and (can_own or can_edit_all or can_manage or on_board);
alter table public.roles drop constraint if exists roles_agency_flags;
alter table public.roles add constraint roles_agency_flags
  check (key <> 'agency' or not (can_own or can_edit_all or can_manage));

-- ---------- 2. 合作机构（专利代理机构） ----------
create table if not exists public.agencies (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (btrim(name) <> ''),
  contact    text not null default '',           -- 联系方式（仅课题组内部可见）
  note       text not null default '',           -- 内部备注（仅课题组内部可见）
  is_active  boolean not null default true,      -- 停用后，该机构所有账号立即失去访问权限
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);
alter table public.agencies add column if not exists created_by uuid;   -- 谁建的：主题负责人只能改自己建的机构
create unique index if not exists agencies_name_uniq on public.agencies (lower(btrim(name)));

-- ---------- 2b. 研究主题（一组相关条目，仅课题组内部可见） ----------
create table if not exists public.topics (
  id                uuid primary key default gen_random_uuid(),
  name              text not null check (btrim(name) <> ''),
  description       text not null default '',
  color             text not null default '#0b5eb2',
  default_agency_id uuid references public.agencies(id) on delete set null,   -- 意向机构：只用来预选，不会自动分配
  sort_order        int not null default 0,
  created_at        timestamptz not null default now()
);
create unique index if not exists topics_name_uniq on public.topics (lower(btrim(name)));
alter table public.topics drop constraint if exists topics_color_check;
alter table public.topics add constraint topics_color_check check (color ~ '^#[0-9a-fA-F]{6}$');

-- ---------- 3. 成员（与登录账号一一对应） ----------
create table if not exists public.profiles (
  id            uuid primary key references auth.users(id) on delete cascade,
  name          text not null,
  username      text,
  role          text not null default 'student' references public.roles(key) on update cascade,
  show_on_board boolean not null default true,
  sort_order    int not null default 0,
  created_at    timestamptz not null default now()
);
alter table public.profiles add column if not exists username  text;
alter table public.profiles add column if not exists agency_id uuid references public.agencies(id) on delete restrict;
alter table public.profiles add column if not exists is_active boolean not null default true;
create index if not exists profiles_agency_idx on public.profiles(agency_id);

-- 更早版本迁移：角色由固定的 admin/member 改为引用 roles 表
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles alter column role set default 'student';
update public.profiles set role = 'student' where role = 'member' or role not in (select key from public.roles);
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_role_fkey') then
    alter table public.profiles
      add constraint profiles_role_fkey foreign key (role) references public.roles(key) on update cascade;
  end if;
end $$;
update public.profiles p set username = split_part(u.email, '@', 1)
from auth.users u where u.id = p.id and p.username is null;

-- 「代理机构」角色 ⇔ 归属某家机构，两边必须一致，避免误配成越权账号
alter table public.profiles drop constraint if exists profiles_agency_role;
alter table public.profiles add constraint profiles_agency_role check ((role = 'agency') = (agency_id is not null));

-- ---------- 4. 人员名单（名单里的课题组成员可以自助注册；一个人可有多个别名） ----------
create table if not exists public.roster (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  aliases    text[] not null default '{}',
  role       text not null default 'student' references public.roles(key) on update cascade,  -- 注册后的初始角色
  user_id    uuid unique references public.profiles(id) on delete set null,                  -- 已注册的账号
  note       text not null default '',
  created_at timestamptz not null default now()
);
alter table public.roster add column if not exists agency_id uuid references public.agencies(id) on delete restrict;
alter table public.roster add column if not exists locked    boolean not null default false;  -- 账号被删除后自动锁定，禁止自助重新注册
create unique index if not exists roster_name_uniq on public.roster (lower(name));
alter table public.roster drop constraint if exists roster_agency_role;
alter table public.roster add constraint roster_agency_role check ((role = 'agency') = (agency_id is not null));

-- 已有账号自动补进名单
insert into public.roster (name, role, user_id, agency_id)
select p.name, p.role, p.id, p.agency_id from public.profiles p
where not exists (select 1 from public.roster r where r.user_id = p.id)
  and not exists (select 1 from public.roster r where lower(r.name) = lower(p.name))
on conflict do nothing;

-- 已注册的人，名单里的身份以账号为准（以前在「账号」里改身份时，名单没有跟着变）
update public.roster r set role = p.role, agency_id = p.agency_id
from public.profiles p
where p.id = r.user_id and (r.role, r.agency_id) is distinct from (p.role, p.agency_id)
  and (p.role = 'agency') = (p.agency_id is not null);

-- ---------- 5. 站点设置（注册码等） ----------
create table if not exists public.app_settings (
  key        text primary key,
  value      text not null default '',
  updated_at timestamptz not null default now()
);
insert into public.app_settings (key, value) values ('register_code', '') on conflict (key) do nothing;

-- ---------- 6. 条目（专利 / 软著 等） ----------
create table if not exists public.patents (
  id          uuid primary key default gen_random_uuid(),
  title       text not null,
  kind        text not null default '发明专利',
  owner_id    uuid not null references public.profiles(id) on delete restrict,
  progress    int  not null default 0 check (progress between 0 and 100),
  stage       text not null default '撰写中',
  due_date    date,
  description text not null default '',
  created_by  uuid default auth.uid() references public.profiles(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
alter table public.patents add column if not exists agency_id      uuid references public.agencies(id) on delete restrict;  -- 空 = 不对任何代理机构开放
alter table public.patents add column if not exists agency_visible boolean not null default true;   -- 已分配但暂不开放时为 false
alter table public.patents add column if not exists application_no text not null default '';        -- 申请号 / 登记号
alter table public.patents add column if not exists deleted_at     timestamptz;                     -- 回收站
alter table public.patents add column if not exists deleted_by     uuid references public.profiles(id) on delete set null;
create index if not exists patents_owner_idx  on public.patents(owner_id);
create index if not exists patents_agency_idx on public.patents(agency_id);
alter table public.patents add column if not exists topic_id uuid;                                  -- 空 = 未分类；主题被删时自动变回未分类
alter table public.patents drop constraint if exists patents_topic_id_fkey;
alter table public.patents add constraint patents_topic_id_fkey foreign key (topic_id) references public.topics(id) on delete set null;
create index if not exists patents_topic_idx on public.patents(topic_id);

-- 主题成员：决定能不能看到这个主题里别人的条目。在主题里有条目的人一定是成员
create table if not exists public.topic_members (
  topic_id uuid not null references public.topics(id) on delete cascade,
  user_id  uuid not null references public.profiles(id) on delete cascade,
  by_item  boolean not null default false,   -- 因为有条目而自动加入的；条目被管理员移走后自动退出
  primary key (topic_id, user_id)
);
alter table public.topic_members add column if not exists is_lead boolean not null default false;   -- 主题负责人
alter table public.agencies drop constraint if exists agencies_created_by_fkey;
alter table public.agencies add constraint agencies_created_by_fkey foreign key (created_by) references public.profiles(id) on delete set null;

-- 申请：join 加入主题 / create 新建主题（通过后申请人就是负责人）
create table if not exists public.topic_requests (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('join', 'create')),
  user_id     uuid not null references public.profiles(id) on delete cascade,
  topic_id    uuid references public.topics(id) on delete cascade,     -- 新建类申请通过后，记下建好的主题
  name        text not null default '',
  description text not null default '',
  reason      text not null default '',
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reply       text not null default '',
  decided_by  uuid references public.profiles(id) on delete set null,
  decided_at  timestamptz,
  seen_at     timestamptz,                                             -- 申请人看过结果的时间
  created_at  timestamptz not null default now()
);
create unique index if not exists topic_requests_join_uniq on public.topic_requests (user_id, topic_id) where kind = 'join' and status = 'pending';
create index if not exists topic_requests_status_idx on public.topic_requests(status);
create index if not exists topic_members_user_idx on public.topic_members(user_id);

-- 注册申请：不在名单里的人自己提交，管理员通过后才建账号。只有管理员看得到；密码的加密值单独放在 private.signup_secrets
create table if not exists public.signup_requests (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  username    text not null,
  reason      text not null default '',
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reply       text not null default '',
  decided_by  uuid references public.profiles(id) on delete set null,
  decided_at  timestamptz,
  created_at  timestamptz not null default now()
);
create unique index if not exists signup_requests_name_uniq on public.signup_requests (lower(name)) where status = 'pending';
create unique index if not exists signup_requests_username_uniq on public.signup_requests (username) where status = 'pending';

insert into public.topic_members (topic_id, user_id, by_item)
select distinct p.topic_id, p.owner_id, true from public.patents p
where p.topic_id is not null and p.deleted_at is null
on conflict do nothing;

-- ---------- 7. 进展记录 ----------
create table if not exists public.events (
  id          uuid primary key default gen_random_uuid(),
  patent_id   uuid not null references public.patents(id) on delete cascade,
  kind        text not null,
  content     text not null default '',
  happened_on date not null default (now() at time zone 'Asia/Shanghai')::date,
  author_id   uuid default auth.uid() references public.profiles(id) on delete set null,
  created_at  timestamptz not null default now()
);
alter table public.events add column if not exists agency_id uuid references public.agencies(id) on delete restrict;  -- 作者当时所属的机构（空 = 课题组）
alter table public.events add column if not exists reply_to    uuid[];   -- 撰写人这条记录在回复哪几条意见（意见或文件的 id）；空值 = 旧数据，视为回复了此前全部意见
alter table public.events add column if not exists suggest     jsonb;    -- 审核人的建议：阶段 / 申请号 / 截止日期，由撰写人或管理员采纳
alter table public.events add column if not exists author_name text;     -- 作者账号被删除时留下的姓名
alter table public.events alter column happened_on set default (now() at time zone 'Asia/Shanghai')::date;
-- submit 提交专利中心 | feedback 专利中心意见 | advisor 老师批注 | revise 修改/新版本 | note 备注
-- stage 阶段变更、assign 分配变更（合作机构 / 撰写人）由系统自动记录，不能手工添加
alter table public.events drop constraint if exists events_kind_check;
alter table public.events add constraint events_kind_check
  check (kind in ('submit', 'feedback', 'advisor', 'revise', 'note', 'stage', 'assign'));
create index if not exists events_patent_idx on public.events(patent_id);
create index if not exists events_patent_order_idx on public.events(patent_id, happened_on desc, created_at desc);
create index if not exists events_author_idx on public.events(author_id);

-- ---------- 8. 文件（实体在 Storage 的 patent-files 桶） ----------
create table if not exists public.files (
  id           uuid primary key default gen_random_uuid(),
  patent_id    uuid not null references public.patents(id) on delete cascade,
  name         text not null,
  storage_path text not null unique,
  size         bigint not null default 0,
  mime         text not null default '',
  note         text not null default '',
  uploaded_by  uuid default auth.uid() references public.profiles(id) on delete set null,
  created_at   timestamptz not null default now()
);
alter table public.files add column if not exists agency_id     uuid references public.agencies(id) on delete restrict;
alter table public.files add column if not exists event_id      uuid references public.events(id) on delete set null;  -- 随哪条记录一起提交的附件
alter table public.files add column if not exists reply_to      uuid[];   -- 含义同 events.reply_to
alter table public.files add column if not exists uploader_name text;     -- 上传者账号被删除时留下的姓名
create index if not exists files_event_idx on public.files(event_id);
create index if not exists files_patent_idx on public.files(patent_id);
create index if not exists files_uploader_idx on public.files(uploaded_by);
-- 存储路径必须是「本条目id/文件名」，不能把别处的文件登记到自己名下
alter table public.files drop constraint if exists files_path_matches_patent;
alter table public.files add constraint files_path_matches_patent
  check (storage_path ~ ('^' || patent_id::text || '/[^/]+$')) not valid;

-- 可见范围：internal 仅课题组 | shared 合作机构也能看
-- 存量数据只在第一次加这一列时判断一次，以后重跑脚本不会再动：
--   已经交过专利中心的条目 → 对外共享（备注除外）；其余 → 仅内部
do $$
declare
  handed uuid[];
begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'events' and column_name = 'visibility') then
    select coalesce(array_agg(p.id), '{}') into handed from public.patents p
    where p.stage in ('交专利中心审核', '返回修改', '已提交受理', '已授权/登记')
       or exists (select 1 from public.events e where e.patent_id = p.id and e.kind in ('submit', 'feedback'));

    alter table public.events add column visibility text;
    update public.events set visibility =
      case when kind <> 'note' and patent_id = any (handed) then 'shared' else 'internal' end;
    alter table public.events alter column visibility set not null;

    alter table public.files add column visibility text;
    update public.files set visibility = case when patent_id = any (handed) then 'shared' else 'internal' end;
    alter table public.files alter column visibility set not null;
  end if;
end $$;
alter table public.events drop constraint if exists events_visibility_check;
alter table public.events add constraint events_visibility_check check (visibility in ('internal', 'shared'));
alter table public.files drop constraint if exists files_visibility_check;
alter table public.files add constraint files_visibility_check check (visibility in ('internal', 'shared'));

-- 从 v3 升上来的库只执行一次：v3 曾把老师批注一律设为仅内部、把课题组的备注一起共享，按现在的规则改过来。
-- 之后在网页上单条改过的可见范围，重跑脚本不会再动
do $$
begin
  if not exists (select 1 from public.app_settings where key = 'v4_visibility') then
    with hit as (
      update public.events e set visibility = 'shared'
      from public.patents p
      where p.id = e.patent_id and e.kind = 'advisor' and e.agency_id is null and e.visibility = 'internal'
        and (p.stage in ('交专利中心审核', '返回修改', '已提交受理', '实质审查', 'OA 答辩', '已授权/登记')
             or (p.agency_id is not null and p.agency_visible)
             or exists (select 1 from public.events x where x.patent_id = p.id and x.kind in ('submit', 'feedback')))
      returning e.id)
    update public.files f set visibility = 'shared' from hit where f.event_id = hit.id;
    with hit as (
      update public.events set visibility = 'internal'
      where kind = 'note' and agency_id is null and visibility = 'shared' returning id)
    update public.files f set visibility = 'internal' from hit where f.event_id = hit.id and f.agency_id is null;
    insert into public.app_settings (key, value) values ('v4_visibility', 'done');
  end if;
end $$;

-- ---------- 9. 已读标记（每人一份；lane 为空 = 整篇，否则只针对某一位审阅人 / 某一家机构） ----------
create table if not exists public.notice_marks (
  user_id   uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  patent_id uuid not null references public.patents(id) on delete cascade,
  seen_at   timestamptz not null default now(),
  primary key (user_id, patent_id)
);
do $$
begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'notice_marks' and column_name = 'lane') then
    alter table public.notice_marks add column lane text not null default '';
    alter table public.notice_marks drop constraint notice_marks_pkey;
    alter table public.notice_marks add primary key (user_id, patent_id, lane);
  end if;
end $$;

-- =====================================================================
--  判断权限用的内部函数
-- =====================================================================

-- 当前会话是否仍然有效：退出登录、改密码、被踢出后，旧令牌立即失效，不用等它自然过期
-- 万一数据库角色看不到 auth.sessions（没有权限，或行被 RLS 挡住），就退回只看账号是否启用，不会把所有人锁在外面
create or replace function private.session_alive()
returns boolean
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_sid text := auth.jwt() ->> 'session_id';
begin
  if v_sid is null or row_security_active('auth.sessions') then return true; end if;
  return exists (select 1 from auth.sessions s where s.id = v_sid::uuid);
exception when insufficient_privilege or undefined_table or undefined_column or invalid_text_representation then
  return true;
end;
$$;

-- 账号在用（本人未停用，所属机构也未停用）
create or replace function private.is_active_user()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p left join public.agencies a on a.id = p.agency_id
    where p.id = auth.uid() and p.is_active and coalesce(a.is_active, true)
  ) and private.session_alive();
$$;

-- 当前用户所属机构；课题组成员和失效账号返回空
create or replace function private.my_agency_id()
returns uuid
language sql stable security definer set search_path = ''
as $$
  select p.agency_id from public.profiles p where p.id = auth.uid() and private.is_active_user();
$$;

create or replace function private.is_internal()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.is_active_user()
     and exists (select 1 from public.profiles p where p.id = auth.uid() and p.agency_id is null);
$$;

-- 当前用户是否拥有某项权限：own / comment / edit_all / manage
create or replace function private.perm(flag text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.is_active_user() and coalesce((
    select case flag
      when 'own'      then r.can_own
      when 'comment'  then r.can_comment
      when 'edit_all' then r.can_edit_all
      when 'manage'   then r.can_manage
      else false end
    from public.profiles p join public.roles r on r.key = p.role
    where p.id = auth.uid()), false);
$$;

-- 看全部条目的人：管理员、老师
create or replace function private.sees_all()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.is_internal() and (private.perm('comment') or private.perm('edit_all') or private.perm('manage'));
$$;

-- 我加入的主题
create or replace function private.my_topics()
returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select m.topic_id from public.topic_members m where m.user_id = auth.uid() and private.is_internal();
$$;

-- 我负责的主题
create or replace function private.my_leads()
returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select m.topic_id from public.topic_members m where m.user_id = auth.uid() and m.is_lead and private.is_internal();
$$;

create or replace function private.can_read_patent(pid uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.patents p where p.id = pid and (
    (private.is_internal() and (p.deleted_at is null or private.perm('edit_all'))
      and (private.sees_all() or p.owner_id = auth.uid() or p.topic_id in (select private.my_topics())))
    or (p.deleted_at is null and p.agency_visible and p.agency_id = private.my_agency_id())));
$$;

-- 已经开放给我所属机构的条目（课题组成员得到空集）
create or replace function private.my_agency_patents()
returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select p.id from public.patents p
  where p.deleted_at is null and p.agency_visible and p.agency_id = private.my_agency_id();
$$;

create or replace function private.owner_of(pid uuid)
returns uuid
language sql stable security definer set search_path = ''
as $$ select p.owner_id from public.patents p where p.id = pid; $$;

-- 能改条目：「可修改所有」，或「可撰写」且是撰写人本人（回收站里的不能改）
create or replace function private.can_write_patent(pid uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.patents p where p.id = pid and p.deleted_at is null
    and (private.perm('edit_all') or (private.perm('own') and p.owner_id = auth.uid())));
$$;

-- 能提意见：有「可审核」，并且看得到这篇
create or replace function private.can_comment_patent(pid uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.perm('comment') and private.can_read_patent(pid)
     and exists (select 1 from public.patents p where p.id = pid and p.deleted_at is null);
$$;

-- 没有指定可见范围时的默认值：代理写的 → 共享；备注 → 仅内部；其余（含老师批注）看这篇是否已对机构开放
create or replace function private.default_visibility(pid uuid, p_kind text, p_agency uuid)
returns text
language sql stable security definer set search_path = ''
as $$
  select case
    when p_agency is not null then 'shared'
    when p_kind = 'note' then 'internal'
    when exists (select 1 from public.patents p where p.id = pid and p.agency_id is not null and p.agency_visible) then 'shared'
    else 'internal' end;
$$;

-- 阶段是否在网页配置的列表里（管理员打开网页时会自动把 config.js 的阶段同步到 app_settings；没同步过就不限制）
create or replace function private.stage_ok(s text)
returns boolean
language plpgsql stable security definer set search_path = ''
as $$
declare
  v text;
begin
  select value into v from public.app_settings where key = 'stages';
  if coalesce(v, '') = '' then return true; end if;
  return v::jsonb ? s;
exception when others then
  return true;
end;
$$;

-- 显示名不能和别人的姓名、别名、显示名相同（防冒充，也避免按姓名登录时认错人）
create or replace function private.name_taken(p_name text, p_uid uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.profiles p where p.id <> p_uid and lower(btrim(p.name)) = lower(btrim(p_name)))
      or exists (select 1 from public.roster r where r.user_id is distinct from p_uid
                 and (lower(btrim(r.name)) = lower(btrim(p_name))
                      or exists (select 1 from unnest(r.aliases) a where lower(btrim(a)) = lower(btrim(p_name)))));
$$;

-- 存储里的文件是谁传的：missing 不存在 | mine 本人 | other 别人
create or replace function private.object_state(p_path text)
returns text
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_owner text;
begin
  select coalesce(o.owner_id, auth.uid()::text) into v_owner
  from storage.objects o where o.bucket_id = 'patent-files' and o.name = p_path;
  if not found then return 'missing'; end if;
  return case when v_owner = auth.uid()::text then 'mine' else 'other' end;
exception when insufficient_privilege or undefined_column then
  return 'mine';
end;
$$;

create or replace function private.is_valid_owner(uid uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.profiles p join public.roles r on r.key = p.role
    where p.id = uid and p.is_active and p.agency_id is null and (r.can_own or r.can_edit_all));
$$;

-- 审核人的建议只保留三个字段，其余丢弃
create or replace function private.clean_suggest(s jsonb)
returns jsonb
language plpgsql immutable set search_path = ''
as $$
declare
  r jsonb := '{}'::jsonb;
  v text;
begin
  if s is null or jsonb_typeof(s) <> 'object' then return null; end if;
  v := btrim(coalesce(s ->> 'stage', ''));
  if v <> '' then r := r || jsonb_build_object('stage', left(v, 30)); end if;
  v := btrim(coalesce(s ->> 'application_no', ''));
  if v <> '' then r := r || jsonb_build_object('application_no', left(v, 60)); end if;
  v := btrim(coalesce(s ->> 'due_date', ''));
  if v ~ '^\d{4}-\d{2}-\d{2}$' then r := r || jsonb_build_object('due_date', v); end if;
  return nullif(r, '{}'::jsonb);
end;
$$;

-- =====================================================================
--  触发器：防止绕过网页直接篡改
--  约定：只有登录用户直接写表时（current_user = authenticated）才套用限制；
--        SQL Editor、账号服务、下面的管理函数属于可信来源，直接放行
-- =====================================================================

-- ---------- 成员 ----------
create or replace function private.guard_profile()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if current_user <> 'authenticated' then return new; end if;
  if new.id is distinct from old.id or new.username is distinct from old.username or new.created_at is distinct from old.created_at then
    raise exception '不能修改账号标识';
  end if;
  if new.agency_id is distinct from old.agency_id or new.is_active is distinct from old.is_active then
    raise exception '归属机构和停用状态请在「管理」页修改';
  end if;
  if not private.perm('manage') then
    if new.role is distinct from old.role or new.show_on_board is distinct from old.show_on_board
       or new.sort_order is distinct from old.sort_order then
      raise exception '只有管理员可以修改角色、显示与排序';
    end if;
    if old.agency_id is not null and new.name is distinct from old.name then
      raise exception '代理机构账号的显示名由管理员维护';
    end if;
  end if;
  if new.name is distinct from old.name then
    new.name := btrim(new.name);
    if new.name = '' then raise exception '显示名不能为空'; end if;
    if private.name_taken(new.name, new.id) then raise exception '「%」已经有人在用，请换一个', new.name; end if;
  end if;
  return new;
end;
$$;
create trigger pt_guard before update on public.profiles
  for each row execute function private.guard_profile();

-- 在「账号」里改了身份，名单里的那一行跟着改（否则换下来的角色会一直被名单占着，删不掉）
create or replace function private.sync_roster_role()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  update public.roster set role = new.role, agency_id = new.agency_id
  where user_id = new.id and (role, agency_id) is distinct from (new.role, new.agency_id);
  return null;
end;
$$;
create trigger pt_roster_sync after update of role, agency_id on public.profiles
  for each row execute function private.sync_roster_role();

-- 账号被删除前，把姓名留在 TA 写过的记录和文件上，意见不会变成“无名氏”
create or replace function private.keep_name()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  update public.events set author_name = old.name where author_id = old.id;
  update public.files set uploader_name = old.name where uploaded_by = old.id;
  return old;
end;
$$;
create trigger pt_keep_name before delete on public.profiles
  for each row execute function private.keep_name();

-- 至少保留一位在用的管理员
create or replace function private.keep_manager()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if exists (select 1 from public.profiles) and not exists (
    select 1 from public.profiles p join public.roles r on r.key = p.role where r.can_manage and p.is_active
  ) then
    raise exception '至少需要保留一位在用的、拥有「管理」权限的成员';
  end if;
  return null;
end;
$$;
create trigger pt_keep_manager after update of role, is_active or delete on public.profiles
  for each row execute function private.keep_manager();
create trigger pt_keep_manager after update or delete on public.roles
  for each row execute function private.keep_manager();

-- ---------- 名单：别名去重、不允许和别人撞名；账号被删后自动锁定 ----------
create or replace function private.guard_roster()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_keys text[];
  v_hit  text;
  v_who  text;
begin
  new.name := btrim(new.name);
  if new.name = '' then raise exception '姓名不能为空'; end if;
  new.aliases := coalesce((
    select array_agg(x.a order by x.ord) from (
      select distinct on (lower(btrim(t.a))) btrim(t.a) as a, t.ord
      from unnest(coalesce(new.aliases, '{}')) with ordinality as t(a, ord)
      where btrim(t.a) <> '' and lower(btrim(t.a)) <> lower(new.name)
      order by lower(btrim(t.a)), t.ord) x), '{}');
  if tg_op = 'UPDATE' and old.user_id is not null and new.user_id is null then
    new.locked := true;
  end if;
  if tg_op = 'INSERT' or new.name is distinct from old.name or new.aliases is distinct from old.aliases then
    v_keys := array(select lower(k) from unnest(array_append(new.aliases, new.name)) k);
    select k.key, r.name into v_hit, v_who
    from public.roster r cross join lateral unnest(array_append(r.aliases, r.name)) as k(key)
    where r.id <> new.id and lower(k.key) = any (v_keys) limit 1;
    if v_hit is not null then
      raise exception '「%」已经是名单里「%」的姓名或别名', v_hit, v_who;
    end if;
    -- 也不能和别人改过的显示名相同，否则两个人都没法用姓名登录（只查这次新填的，不翻旧账）
    if tg_op = 'UPDATE' then
      v_keys := array(select k from unnest(v_keys) k where k <> all (array(select lower(o) from unnest(array_append(old.aliases, old.name)) o)));
    end if;
    select p.name into v_hit from public.profiles p
    where p.id is distinct from new.user_id and lower(btrim(p.name)) = any (v_keys) limit 1;
    if v_hit is not null then
      raise exception '「%」已经是另一位成员的显示名', v_hit;
    end if;
  end if;
  return new;
end;
$$;
create trigger pt_guard before insert or update on public.roster
  for each row execute function private.guard_roster();

-- ---------- 条目 ----------
create or replace function private.guard_patent()
returns trigger
language plpgsql set search_path = ''
as $$
declare
  v_admin boolean;
  v_mgr   boolean;
begin
  new.stage := btrim(new.stage);
  if new.stage = '' or char_length(new.stage) > 30 or new.stage ~ '[[:cntrl:]]' then
    raise exception '阶段名称不合法';
  end if;
  if current_user <> 'authenticated' then return new; end if;

  if (tg_op = 'INSERT' or new.stage is distinct from old.stage) and not private.stage_ok(new.stage) then
    raise exception '「%」不在阶段列表里；如果刚改过 config.js，请管理员先打开一次网页同步', new.stage;
  end if;
  v_admin := private.perm('edit_all');
  v_mgr   := v_admin or private.perm('manage');

  if tg_op = 'INSERT' then
    new.created_by := auth.uid();
    new.created_at := now();
    new.updated_at := now();
    new.deleted_at := null;
    new.deleted_by := null;
    if new.agency_id is not null and not v_mgr then
      raise exception '合作机构由管理员分配';
    end if;
  else
    if new.id is distinct from old.id or new.created_by is distinct from old.created_by
       or new.created_at is distinct from old.created_at then
      raise exception '不能修改创建人和创建时间';
    end if;
    if new.deleted_at is distinct from old.deleted_at or new.deleted_by is distinct from old.deleted_by then
      raise exception '请使用「删除 / 恢复」操作';
    end if;
    if new.agency_id is distinct from old.agency_id and not v_mgr then   -- 「是否开放」撰写人自己也能切换
      raise exception '合作机构由管理员分配';
    end if;
    if new.owner_id is distinct from old.owner_id and not v_admin then
      raise exception '只有管理员可以更换撰写人';
    end if;
  end if;

  if (tg_op = 'INSERT' or new.owner_id is distinct from old.owner_id) and not private.is_valid_owner(new.owner_id) then
    raise exception '撰写人必须是在用的课题组成员';
  end if;
  if new.topic_id is not null and (tg_op = 'INSERT' or new.topic_id is distinct from old.topic_id) then
    if not exists (select 1 from public.topics t where t.id = new.topic_id) then
      raise exception '这个主题已经不存在，请刷新';
    end if;
    if not private.sees_all() and new.topic_id not in (select private.my_topics()) then
      raise exception '只能归到自己已加入的主题，需要加入请联系管理员';
    end if;
  end if;
  return new;
end;
$$;
create trigger pt_guard before insert or update on public.patents
  for each row execute function private.guard_patent();

create or replace function private.touch_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at = now();
  return new;
end;
$$;
create trigger pt_touch before update of title, kind, owner_id, progress, stage, due_date, description, application_no on public.patents
  for each row execute function private.touch_updated_at();

-- 主题负责人能改主题的名称、说明、颜色、意向机构，不能动排序
create or replace function private.guard_topic()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if current_user <> 'authenticated' or private.perm('manage') then return new; end if;
  if new.id is distinct from old.id or new.created_at is distinct from old.created_at or new.sort_order is distinct from old.sort_order then
    raise exception '只有管理员可以调整主题排序';
  end if;
  return new;
end;
$$;
create trigger pt_guard before update on public.topics for each row execute function private.guard_topic();

-- 合作机构：创建人由服务器记录；负责人能改自己建的机构的名称和联系方式，停用、排序仍归管理员
create or replace function private.guard_agency()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if current_user <> 'authenticated' then return new; end if;
  if tg_op = 'INSERT' then
    new.created_by := auth.uid();
    new.created_at := now();
    if not private.perm('manage') then new.is_active := true; end if;
    return new;
  end if;
  if new.id is distinct from old.id or new.created_by is distinct from old.created_by or new.created_at is distinct from old.created_at then
    raise exception '不能修改创建人和创建时间';
  end if;
  if not private.perm('manage') and (new.is_active is distinct from old.is_active or new.sort_order is distinct from old.sort_order) then
    raise exception '只有管理员可以停用合作机构';
  end if;
  return new;
end;
$$;
create trigger pt_guard before insert or update on public.agencies for each row execute function private.guard_agency();

-- 归到主题的条目，撰写人自动成为主题成员；管理员把条目移走（或换撰写人）后，只因为这篇才加入的人自动退出。
-- 撰写人自己移动条目时不退出，否则移错了就再也选不回来
create or replace function private.join_topic()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.topic_id is not distinct from old.topic_id and new.owner_id = old.owner_id
       and new.deleted_at is not distinct from old.deleted_at then return null; end if;
    if old.topic_id is not null and (private.perm('manage') or private.perm('edit_all')) then
      delete from public.topic_members m
      where m.topic_id = old.topic_id and m.user_id = old.owner_id and m.by_item and not m.is_lead
        and not exists (select 1 from public.patents p
                        where p.topic_id = old.topic_id and p.owner_id = old.owner_id and p.deleted_at is null);
    end if;
  end if;
  if new.topic_id is not null and new.deleted_at is null then
    insert into public.topic_members (topic_id, user_id, by_item) values (new.topic_id, new.owner_id, true)
    on conflict do nothing;
  end if;
  return null;
end;
$$;
create trigger pt_join_topic after insert or update of topic_id, owner_id, deleted_at on public.patents
  for each row execute function private.join_topic();

-- 阶段每次变化都自动留一条记录：谁、什么时候、从哪改到哪。审核人的提醒也靠它
create or replace function private.log_stage()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.events (patent_id, kind, content, author_id)
  values (new.id, 'stage', old.stage || ' → ' || new.stage, auth.uid());
  return null;
end;
$$;
create trigger pt_log_stage after update of stage on public.patents
  for each row when (old.stage is distinct from new.stage) execute function private.log_stage();

-- 换机构 / 收回机构：课题组之前共享给旧机构的内容先全部收回为「仅内部」，
-- 避免新机构看到和旧机构的往来；要给新机构看什么，由管理员重新勾选。每次变更都留一条内部记录
create or replace function private.agency_changed()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_old text := coalesce((select a.name from public.agencies a where a.id = old.agency_id), '未分配');
  v_new text := coalesce((select a.name from public.agencies a where a.id = new.agency_id), '未分配');
begin
  if new.agency_id is distinct from old.agency_id then
    if old.agency_id is not null then
      update public.events set visibility = 'internal'
      where patent_id = new.id and agency_id is null and visibility = 'shared';
      update public.files set visibility = 'internal'
      where patent_id = new.id and agency_id is null and visibility = 'shared';
    end if;
    insert into public.events (patent_id, kind, content, author_id, visibility)
    values (new.id, 'assign', '合作机构：' || v_old || ' → ' || v_new
            || case when new.agency_id is not null and not new.agency_visible then '（暂未开放）' else '' end, auth.uid(), 'internal');
  else
    insert into public.events (patent_id, kind, content, author_id, visibility)
    values (new.id, 'assign', case when new.agency_visible then '已开放给 ' else '暂停开放给 ' end || v_new, auth.uid(), 'internal');
  end if;
  return null;
end;
$$;
create trigger pt_agency_changed after update of agency_id, agency_visible on public.patents
  for each row when (new.agency_id is distinct from old.agency_id
                     or (new.agency_id is not null and new.agency_visible is distinct from old.agency_visible))
  execute function private.agency_changed();

-- 更换撰写人：留一条记录；原撰写人已经处理过的意见，不会在新撰写人那里重新变成“新意见”
create or replace function private.owner_changed()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_at timestamptz;
begin
  select max(t.at) into v_at from (
    select e.created_at as at from public.events e
    where e.patent_id = new.id and e.author_id = old.owner_id and e.reply_to is null and e.kind not in ('stage', 'assign')
    union all select f.created_at from public.files f
    where f.patent_id = new.id and f.uploaded_by = old.owner_id and f.reply_to is null) t;
  insert into public.notice_marks (user_id, patent_id, lane, seen_at)
  select new.owner_id, new.id, x.lane, max(x.at) from (
    select '' as lane, v_at as at where v_at is not null
    union all select m.lane, m.seen_at from public.notice_marks m where m.patent_id = new.id and m.user_id = old.owner_id) x
  group by x.lane
  on conflict (user_id, patent_id, lane) do update set seen_at = greatest(public.notice_marks.seen_at, excluded.seen_at);
  insert into public.events (patent_id, kind, content, author_id, visibility)
  values (new.id, 'assign', '撰写人：' || coalesce((select p.name from public.profiles p where p.id = old.owner_id), '—')
          || ' → ' || coalesce((select p.name from public.profiles p where p.id = new.owner_id), '—'), auth.uid(), 'internal');
  return null;
end;
$$;
create trigger pt_owner_changed after update of owner_id on public.patents
  for each row when (old.owner_id is distinct from new.owner_id) execute function private.owner_changed();

-- ---------- 进展记录 ----------
create or replace function private.guard_event()
returns trigger
language plpgsql set search_path = ''
as $$
declare
  c_editable constant text[] := array['kind', 'content', 'happened_on', 'visibility'];
begin
  if tg_op = 'INSERT' then
    if current_user = 'authenticated' then
      new.author_id   := auth.uid();     -- 作者、时间、机构一律以服务器为准，不接受客户端传入
      new.author_name := null;
      new.created_at  := now();
      new.agency_id   := private.my_agency_id();
      new.suggest     := private.clean_suggest(new.suggest);
      new.reply_to    := new.reply_to[1:50];
      if new.agency_id is not null then
        if new.kind not in ('feedback', 'note') then
          raise exception '代理机构只能提交「专利中心意见」或「备注」';
        end if;
        new.visibility := 'shared';
      end if;
    elsif new.agency_id is null and new.author_id is not null then
      new.agency_id := (select p.agency_id from public.profiles p where p.id = new.author_id);
    end if;
    if new.visibility is null then
      new.visibility := private.default_visibility(new.patent_id, new.kind, new.agency_id);
    end if;
    return new;
  end if;

  if current_user <> 'authenticated' then return new; end if;
  if (to_jsonb(new) - c_editable) is distinct from (to_jsonb(old) - c_editable) then
    raise exception '不能修改记录的作者、时间或所属条目';
  end if;
  if (new.kind in ('stage', 'assign') or old.kind in ('stage', 'assign')) and new.kind <> old.kind then
    raise exception '不能改成或改掉系统记录';
  end if;
  if old.agency_id is not null and (new.visibility <> 'shared' or new.kind not in ('feedback', 'note')) then
    raise exception '代理机构的意见只能是「专利中心意见」或「备注」，且始终双方可见';
  end if;
  return new;
end;
$$;
create trigger pt_guard before insert or update on public.events
  for each row execute function private.guard_event();

-- ---------- 文件 ----------
create or replace function private.guard_file()
returns trigger
language plpgsql set search_path = ''
as $$
declare
  c_editable constant text[] := array['note', 'visibility'];
  v_state text;
begin
  if tg_op = 'INSERT' then
    if current_user = 'authenticated' then
      v_state := private.object_state(new.storage_path);
      if v_state = 'missing' then raise exception '文件没有上传成功，请重试'; end if;
      if v_state = 'other' then raise exception '不能登记别人上传的文件'; end if;
      new.uploaded_by   := auth.uid();
      new.uploader_name := null;
      new.created_at    := clock_timestamp();   -- 同一条记录带多个附件时也能分出先后，保持选择的顺序
      new.agency_id     := private.my_agency_id();
      new.reply_to      := new.reply_to[1:50];
      if new.agency_id is not null then new.visibility := 'shared'; end if;
    elsif new.agency_id is null and new.uploaded_by is not null then
      new.agency_id := (select p.agency_id from public.profiles p where p.id = new.uploaded_by);
    end if;
    if new.visibility is null then
      new.visibility := private.default_visibility(new.patent_id, '', new.agency_id);
    end if;
    return new;
  end if;

  if current_user <> 'authenticated' then return new; end if;
  if (to_jsonb(new) - c_editable) is distinct from (to_jsonb(old) - c_editable) then
    raise exception '只能修改文件备注和可见范围';
  end if;
  if old.agency_id is not null and new.visibility <> 'shared' then
    raise exception '代理机构上传的文件始终双方可见';
  end if;
  return new;
end;
$$;
create trigger pt_guard before insert or update on public.files
  for each row execute function private.guard_file();

-- ---------- 已读标记：时间以服务器为准 ----------
create or replace function private.guard_mark()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_user = 'authenticated' then
    new.seen_at := now();
    new.lane := left(coalesce(new.lane, ''), 60);
  end if;
  return new;
end;
$$;
create trigger pt_guard before insert or update on public.notice_marks
  for each row execute function private.guard_mark();

-- ---------- 新登录账号 → 成员记录 ----------
-- 只有账号服务（注册 / 管理员建号）创建的账号带有名单编号，会直接启用；
-- 其他途径冒出来的账号（比如控制台忘了关公开注册）一律先停用，等管理员在「管理 → 账号」里启用
create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_rid  uuid;
  r      public.roster%rowtype;
  v_name text := coalesce(nullif(btrim(new.raw_user_meta_data ->> 'name'), ''), split_part(new.email, '@', 1));
begin
  begin
    v_rid := nullif(new.raw_user_meta_data ->> 'roster_id', '')::uuid;
  exception when invalid_text_representation then
    v_rid := null;
  end;

  if v_rid is not null then
    select * into r from public.roster where id = v_rid for update;
    if r.id is null or r.user_id is not null then
      raise exception '该名单记录已注册或不存在';
    end if;
    if r.locked then
      raise exception '该名单记录已锁定，请管理员先解除锁定';
    end if;
    if r.agency_id is not null and coalesce(new.raw_user_meta_data ->> 'by_admin', '') <> 'true' then
      raise exception '代理机构的账号只能由管理员开通';
    end if;
    insert into public.profiles (id, name, username, role, agency_id, show_on_board)
    values (new.id, r.name, split_part(new.email, '@', 1), r.role, r.agency_id,
            coalesce((select x.on_board from public.roles x where x.key = r.role), true) and r.agency_id is null)
    on conflict (id) do nothing;
    update public.roster set user_id = new.id where id = r.id;
    -- 账号有了，对应的注册申请就算处理完（不管是通过申请、自己注册还是管理员直接建的），密码的加密值随之删除
    with q as (
      update public.signup_requests set status = 'approved', decided_at = now()
      where status = 'pending' and (id::text = new.raw_user_meta_data ->> 'signup_id' or lower(name) = lower(r.name))
      returning id)
    delete from private.signup_secrets x using q where x.request_id = q.id;
  else
    insert into public.profiles (id, name, username, role, is_active)
    values (new.id, v_name, split_part(new.email, '@', 1),
            coalesce((select x.key from public.roles x where x.key = 'student'),
                     (select x.key from public.roles x where not x.can_manage and not x.can_edit_all and x.key <> 'agency' order by x.sort_order limit 1)),
            not exists (select 1 from public.profiles))   -- 全新项目的第一个账号直接启用
    on conflict (id) do nothing;
  end if;
  return new;
end;
$$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 先建账号、后跑脚本的情况：补建成员记录（已经有成员时，补进来的先停用）
insert into public.profiles (id, name, username, is_active)
select u.id, coalesce(nullif(u.raw_user_meta_data ->> 'name', ''), split_part(u.email, '@', 1)), split_part(u.email, '@', 1),
       not exists (select 1 from public.profiles)
from auth.users u
where not exists (select 1 from public.profiles p where p.id = u.id)
on conflict (id) do nothing;

-- =====================================================================
--  行级权限（RLS）
-- =====================================================================
revoke all on public.roles, public.agencies, public.topics, public.topic_members, public.topic_requests, public.signup_requests, public.profiles, public.roster, public.app_settings,
              public.patents, public.events, public.files, public.notice_marks from anon, authenticated;
-- 新版 Supabase 对新建的表不再默认授权，登录用户和账号服务（service_role）都要显式授予
grant select, insert, update, delete on public.roles, public.agencies, public.topics, public.topic_members, public.topic_requests, public.profiles, public.roster, public.app_settings,
              public.patents, public.events, public.files, public.notice_marks to authenticated, service_role;
grant usage on schema public to authenticated, service_role;

alter table public.roles        enable row level security;
alter table public.agencies     enable row level security;
alter table public.topics       enable row level security;
alter table public.topic_members enable row level security;
alter table public.topic_requests enable row level security;
alter table public.signup_requests enable row level security;
grant select on public.signup_requests to authenticated;
grant all on public.signup_requests to service_role;
alter table public.profiles     enable row level security;
alter table public.roster       enable row level security;
alter table public.app_settings enable row level security;
alter table public.patents      enable row level security;
alter table public.events       enable row level security;
alter table public.files        enable row level security;
alter table public.notice_marks enable row level security;

-- 角色：课题组可读全部；代理只看得到自己那一种
create policy roles_select on public.roles for select to authenticated
  using ((select private.is_internal()) or (key = 'agency' and (select private.my_agency_id()) is not null));
create policy roles_write on public.roles for all to authenticated
  using ((select private.perm('manage'))) with check ((select private.perm('manage')));

create policy roles_keep_agency on public.roles as restrictive for delete to authenticated using (key <> 'agency');

-- 合作机构：只有课题组能读（联系方式、内部备注都不能让机构自己看到；机构名通过 whoami 返回）
create policy agencies_select on public.agencies for select to authenticated
  using ((select private.is_internal()));
create policy agencies_write on public.agencies for all to authenticated
  using ((select private.perm('manage'))) with check ((select private.perm('manage')));

-- 主题负责人可以新建机构，并修改自己建的
create policy agencies_lead_insert on public.agencies for insert to authenticated
  with check (created_by = (select auth.uid()) and exists (select private.my_leads()));
create policy agencies_lead_update on public.agencies for update to authenticated
  using (created_by = (select auth.uid()) and exists (select private.my_leads()))
  with check (created_by = (select auth.uid()) and exists (select private.my_leads()));

-- 主题：名称和说明课题组都能读；管理员能建、改、删，负责人能改自己负责的
create policy topics_select on public.topics for select to authenticated
  using ((select private.is_internal()));
create policy topics_write on public.topics for all to authenticated
  using ((select private.perm('manage'))) with check ((select private.perm('manage')));

create policy topics_lead_update on public.topics for update to authenticated
  using (id in (select private.my_leads())) with check (id in (select private.my_leads()));

-- 申请：本人、管理员看得到；加入主题的申请，该主题的负责人也看得到。提交和处理都走下面的函数，不开放直接写
-- 注册申请：只有管理员能看；提交走账号服务，处理走 decide_signup() 和账号服务
create policy signup_requests_select on public.signup_requests for select to authenticated using ((select private.perm('manage')));
create policy topic_requests_select on public.topic_requests for select to authenticated using (
  (user_id = (select auth.uid()) and (select private.is_internal())) or (select private.perm('manage'))
  or (kind = 'join' and topic_id in (select private.my_leads())));

-- 主题成员：只看得到自己所在主题的名单；增减走 set_topic_members()，不开放直接写
create policy topic_members_select on public.topic_members for select to authenticated using (
  (select private.sees_all()) or topic_id in (select private.my_topics()));

-- 成员：课题组可读全部；代理只看得到同机构同事（合作条目的撰写人通过 partner_people 返回姓名）
create policy profiles_select on public.profiles for select to authenticated
  using ((select private.is_internal()) or agency_id = (select private.my_agency_id()));
create policy profiles_update on public.profiles for update to authenticated
  using ((id = (select auth.uid()) and (select private.is_active_user())) or (select private.perm('manage')))
  with check ((id = (select auth.uid()) and (select private.is_active_user())) or (select private.perm('manage')));

-- 名单、站点设置：仅管理者
create policy roster_manage on public.roster for all to authenticated
  using ((select private.perm('manage'))) with check ((select private.perm('manage')));
create policy settings_manage on public.app_settings for all to authenticated
  using ((select private.perm('manage'))) with check ((select private.perm('manage')));

-- 条目：管理员、老师看全部；其他成员看自己的和所在主题的。记录、文件、已读标记都跟着条目走。
-- 代理机构不能直接读这张表（「说明」里常有课题、合作单位等内部信息），改用 partner_patents() 拿必要字段
create policy patents_select on public.patents for select to authenticated using (
  (select private.is_internal()) and (deleted_at is null or (select private.perm('edit_all')))
  and ((select private.sees_all()) or owner_id = (select auth.uid()) or topic_id in (select private.my_topics())));
create policy patents_insert on public.patents for insert to authenticated with check (
  (select private.perm('edit_all')) or ((select private.perm('own')) and owner_id = (select auth.uid())));
create policy patents_update on public.patents for update to authenticated
  using (deleted_at is null and ((select private.perm('edit_all'))
         or ((select private.perm('own')) and owner_id = (select auth.uid()))))
  with check (deleted_at is null and ((select private.perm('edit_all'))
         or ((select private.perm('own')) and owner_id = (select auth.uid()))));
-- 彻底删除只能针对回收站里的条目，且只有「可修改所有」的人可以
create policy patents_purge on public.patents for delete to authenticated
  using (deleted_at is not null and (select private.perm('edit_all')));

-- 进展记录：先得看得到条目；代理只能看共享的，且看不到其他机构写的
create policy events_select on public.events for select to authenticated using (
  ((select private.is_internal()) and patent_id in (select p.id from public.patents p))
  or (visibility = 'shared' and (agency_id is null or agency_id = (select private.my_agency_id()))
      and patent_id in (select private.my_agency_patents())));
create policy events_insert on public.events for insert to authenticated with check (
  author_id = (select auth.uid()) and kind not in ('stage', 'assign')
  and (private.can_write_patent(patent_id)
       or (private.can_comment_patent(patent_id) and kind in ('feedback', 'advisor', 'note')))
  and ((select private.is_internal())
       or (kind in ('feedback', 'note') and visibility = 'shared' and agency_id = (select private.my_agency_id()))));
create policy events_update on public.events for update to authenticated
  using (kind not in ('stage', 'assign') and ((select private.perm('edit_all')) or (author_id = (select auth.uid())
         and (private.can_write_patent(patent_id) or private.can_comment_patent(patent_id)))))
  with check (kind not in ('stage', 'assign') and ((select private.perm('edit_all')) or (author_id = (select auth.uid())
         and (private.can_write_patent(patent_id)
              or (private.can_comment_patent(patent_id) and kind in ('feedback', 'advisor', 'note'))))));
create policy events_delete on public.events for delete to authenticated using (
  (select private.perm('edit_all')) or (kind not in ('stage', 'assign') and author_id = (select auth.uid())
    and (private.can_write_patent(patent_id) or private.can_comment_patent(patent_id))));

-- 文件：规则同上
create policy files_select on public.files for select to authenticated using (
  ((select private.is_internal()) and patent_id in (select p.id from public.patents p))
  or (visibility = 'shared' and (agency_id is null or agency_id = (select private.my_agency_id()))
      and patent_id in (select private.my_agency_patents())));
create policy files_insert on public.files for insert to authenticated with check (
  uploaded_by = (select auth.uid())
  and (private.can_write_patent(patent_id) or private.can_comment_patent(patent_id))
  and ((select private.is_internal()) or (visibility = 'shared' and agency_id = (select private.my_agency_id()))));
create policy files_update on public.files for update to authenticated
  using ((select private.perm('edit_all')) or (uploaded_by = (select auth.uid())
         and (private.can_write_patent(patent_id) or private.can_comment_patent(patent_id))))
  with check ((select private.perm('edit_all')) or (uploaded_by = (select auth.uid())
         and (private.can_write_patent(patent_id) or private.can_comment_patent(patent_id))));
create policy files_delete on public.files for delete to authenticated using (
  (select private.perm('edit_all')) or (uploaded_by = (select auth.uid())
    and (private.can_write_patent(patent_id) or private.can_comment_patent(patent_id))));

-- 已读标记：课题组可读全部；代理只能读自己、同事、以及撰写人针对本机构的（用来显示「已读 / 已回复」）
create policy marks_select on public.notice_marks for select to authenticated using (
  ((select private.is_internal()) and patent_id in (select p.id from public.patents p))
  or (patent_id in (select private.my_agency_patents())
      and (user_id in (select c.id from public.profiles c)
           or (lane in ('', 'a:' || (select private.my_agency_id())::text) and user_id = private.owner_of(patent_id)))));
create policy marks_insert on public.notice_marks for insert to authenticated
  with check (user_id = (select auth.uid()) and private.can_read_patent(patent_id));
create policy marks_update on public.notice_marks for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()) and private.can_read_patent(patent_id));
create policy marks_delete on public.notice_marks for delete to authenticated
  using (user_id = (select auth.uid()) and (select private.is_active_user()));

-- ---------- 文件存储桶（私有；下载 / 预览用 10 分钟有效的临时链接） ----------
insert into storage.buckets (id, name, public, file_size_limit)
values ('patent-files', 'patent-files', false, 52428800)   -- 单文件 50 MB（免费版上限）
on conflict (id) do nothing;

-- 从存储路径「条目id/文件名」取出条目 id，格式不对返回空
create or replace function private.storage_pid(objname text)
returns uuid
language sql immutable set search_path = ''
as $$
  select case when objname ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}/[^/]+$'
    then split_part(objname, '/', 1)::uuid end;
$$;

-- 能不能读存储里的某个文件，完全由 files 表里对应的那条记录决定
create or replace function private.storage_can_read(objname text, obj_owner text, obj_created timestamptz)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.is_active_user() and (
    private.perm('edit_all')
    or exists (
      select 1 from public.files f where f.storage_path = objname and private.can_read_patent(f.patent_id)
        and (private.is_internal()
             or (f.visibility = 'shared' and (f.agency_id is null or f.agency_id = private.my_agency_id()))))
    -- 刚传上去、还没登记成功的文件，允许上传者本人清理
    or (obj_owner = auth.uid()::text and obj_created > now() - interval '1 hour'
        and not exists (select 1 from public.files f where f.storage_path = objname)));
$$;

create or replace function private.storage_can_upload(objname text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.can_write_patent(private.storage_pid(objname)) or private.can_comment_patent(private.storage_pid(objname));
$$;

create or replace function private.storage_can_delete(objname text, obj_owner text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.is_active_user() and (
    private.perm('edit_all')
    or exists (select 1 from public.files f where f.storage_path = objname and f.uploaded_by = auth.uid()
               and (private.can_write_patent(f.patent_id) or private.can_comment_patent(f.patent_id)))
    or (obj_owner = auth.uid()::text and not exists (select 1 from public.files f where f.storage_path = objname)));
$$;

create policy "pt read patent-files" on storage.objects for select to authenticated
  using (bucket_id = 'patent-files' and private.storage_can_read(name, owner_id, created_at));
create policy "pt upload patent-files" on storage.objects for insert to authenticated
  with check (bucket_id = 'patent-files' and private.storage_can_upload(name));
create policy "pt delete patent-files" on storage.objects for delete to authenticated
  using (bucket_id = 'patent-files' and private.storage_can_delete(name, owner_id));

-- =====================================================================
--  网页调用的函数
-- =====================================================================

-- 我是谁：账号状态、所属机构、数据库版本（停用的账号也能调用，用来给出明确提示）
create or replace function public.whoami()
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'version', 7, 'exists', p.id is not null, 'session', private.session_alive(),
    'is_active', coalesce(p.is_active and coalesce(a.is_active, true), false),
    'can_manage', private.perm('manage'),
    'agency_id', p.agency_id, 'agency_name', a.name)
  from (select auth.uid() as uid) me
  left join public.profiles p on p.id = me.uid
  left join public.agencies a on a.id = p.agency_id;
$$;

-- 代理机构用：开放给本机构的条目，只返回需要的字段（不含「说明」、创建人等内部信息）
create or replace function public.partner_patents()
returns table (id uuid, title text, kind text, owner_id uuid, progress integer, stage text, due_date date,
               application_no text, agency_id uuid, agency_visible boolean, created_at timestamptz, updated_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select p.id, p.title, p.kind, p.owner_id, p.progress, p.stage, p.due_date,
         p.application_no, p.agency_id, p.agency_visible, p.created_at, p.updated_at
  from public.patents p where p.id in (select private.my_agency_patents())
  order by p.created_at, p.id;
$$;

-- 代理机构用：合作条目的撰写人、共享记录 / 文件的作者。只给姓名，不给用户名和角色
create or replace function public.partner_people()
returns table (id uuid, name text)
language sql stable security definer set search_path = ''
as $$
  with mine as (select t.id, t.owner_id from public.patents t where t.id in (select private.my_agency_patents()))
  select p.id, p.name from public.profiles p
  where p.agency_id is null and p.id in (
    select owner_id from mine
    union select e.author_id from public.events e join mine on mine.id = e.patent_id where e.visibility = 'shared'
    union select f.uploaded_by from public.files f join mine on mine.id = f.patent_id where f.visibility = 'shared');
$$;

-- 标为已读（lane 为空 = 整篇）
create or replace function public.mark_seen(pids uuid[], p_lane text default '')
returns void
language sql security invoker set search_path = ''
as $$
  insert into public.notice_marks (user_id, patent_id, lane, seen_at)
  select auth.uid(), x.pid, coalesce(p_lane, ''), now() from unnest(pids) as x(pid)
  on conflict (user_id, patent_id, lane) do update set seen_at = excluded.seen_at;
$$;

-- 添加记录，可同时带附件：记录和附件要么一起成功，要么都不写入（文件实体需先传到存储）
create or replace function public.add_record(
  p_patent uuid, p_kind text, p_content text default '', p_happened_on date default null,
  p_visibility text default null, p_reply_to uuid[] default null, p_suggest jsonb default null, p_files jsonb default null)
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  e public.events%rowtype;
  f jsonb;
begin
  insert into public.events (patent_id, kind, content, happened_on, visibility, reply_to, suggest)
  values (p_patent, p_kind, coalesce(p_content, ''), coalesce(p_happened_on, (now() at time zone 'Asia/Shanghai')::date),
          p_visibility, p_reply_to, p_suggest)
  returning * into e;
  for f in select value from jsonb_array_elements(coalesce(p_files, '[]'::jsonb)) loop
    insert into public.files (patent_id, name, storage_path, size, mime, note, visibility, event_id, reply_to)
    values (p_patent, f ->> 'name', f ->> 'storage_path', coalesce((f ->> 'size')::bigint, 0),
            coalesce(f ->> 'mime', ''), coalesce(f ->> 'note', ''), e.visibility, e.id, e.reply_to);
  end loop;
  return to_jsonb(e);
end;
$$;

-- 删除条目 = 移入回收站（撰写人本人或「可修改所有」）；别人留下的审核意见不会因此消失
create or replace function public.trash_patent(pid uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not private.can_write_patent(pid) then raise exception '没有权限删除该条目'; end if;
  update public.patents set deleted_at = now(), deleted_by = auth.uid() where id = pid;
end;
$$;

create or replace function public.restore_patent(pid uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not private.perm('edit_all') then raise exception '只有管理员可以恢复条目'; end if;
  update public.patents set deleted_at = null, deleted_by = null where id = pid;
end;
$$;

-- 分配 / 更换 / 收回合作机构（可一次处理多篇）
--   p_visible      是否立即对机构开放
--   p_share_files  要共享的文件清单，课题组其余文件设为「仅内部」；传空值 = 保持现状
--   p_share_events true = 共享已有的「提交 / 修改 / 老师批注 / 专利中心意见」记录；false = 课题组的记录都设为仅内部；空值 = 保持现状
--   p_share_team_files 批量分配用（此时不给 p_share_files）：共享课题组传的文件，随「备注」一起提交的除外
create or replace function public.assign_agency(
  pids uuid[], p_agency uuid, p_visible boolean default true,
  p_share_files uuid[] default null, p_share_events boolean default null, p_share_team_files boolean default false)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  n integer;
begin
  if not (private.perm('manage') or private.perm('edit_all')) and (coalesce(cardinality(pids), 0) = 0
     or exists (select 1 from unnest(pids) x where not exists (
          select 1 from public.patents p where p.id = x and p.topic_id in (select private.my_leads())))) then
    raise exception '只有管理员和该主题的负责人可以分配合作机构';
  end if;
  if p_agency is not null and not exists (select 1 from public.agencies a where a.id = p_agency and a.is_active) then
    raise exception '合作机构不存在或已停用';
  end if;
  update public.patents set agency_id = p_agency, agency_visible = coalesce(p_visible, true)
  where id = any (pids) and deleted_at is null;
  get diagnostics n = row_count;
  if p_agency is not null and p_share_files is not null then
    update public.files set visibility = case when id = any (p_share_files) then 'shared' else 'internal' end
    where patent_id = any (pids) and agency_id is null;
  elsif p_agency is not null and p_share_team_files then
    update public.files f set visibility = 'shared' from public.patents p
    where p.id = f.patent_id and p.id = any (pids) and p.deleted_at is null and f.agency_id is null
      and not exists (select 1 from public.events e where e.id = f.event_id and e.kind = 'note');
  end if;
  if p_agency is not null and p_share_events is not null then
    update public.events set visibility =
      case when p_share_events and kind in ('submit', 'revise', 'advisor', 'feedback') then 'shared' else 'internal' end
    where patent_id = any (pids) and agency_id is null and kind not in ('stage', 'assign');
  end if;
  return n;
end;
$$;

-- 批量归类：把条目归到某个主题；p_topic 为空 = 移出主题。不算条目内容变动，不刷新「更新时间」
create or replace function public.assign_topic(pids uuid[], p_topic uuid)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  n integer;
begin
  if not (private.perm('manage') or private.perm('edit_all')) then raise exception '只有管理员可以批量归类'; end if;
  if p_topic is not null and not exists (select 1 from public.topics t where t.id = p_topic) then
    raise exception '这个主题已经不存在，请刷新';
  end if;
  update public.patents set topic_id = p_topic
  where id = any (pids) and deleted_at is null and topic_id is distinct from p_topic;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- 能看全部的人（管理员）不靠成员身份：在主题里没有条目时，不留成员记录。没有管理权限的角色当了负责人的除外。
-- 不加 security definer：只在 set_topic_members() 和本脚本里有权限真正删除
create or replace function private.drop_idle_seers(p_topic uuid default null)
returns void
language sql set search_path = ''
as $$
  delete from public.topic_members m using public.profiles p, public.roles r
  where p.id = m.user_id and r.key = p.role and (p_topic is null or m.topic_id = p_topic)
    and (r.can_manage or ((r.can_comment or r.can_edit_all) and not m.is_lead))
    and not exists (select 1 from public.patents t where t.topic_id = m.topic_id and t.owner_id = m.user_id and t.deleted_at is null);
$$;

-- 设置主题成员（整份名单）。在主题里有条目的人始终保留
--   p_leads 负责人名单，只有管理员能传；空值 = 负责人不变
create or replace function public.set_topic_members(p_topic uuid, p_users uuid[], p_leads uuid[] default null)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_mgr boolean := private.perm('manage');
begin
  if not v_mgr and p_topic not in (select private.my_leads()) then raise exception '只有管理员和该主题的负责人可以设置主题成员'; end if;
  if not v_mgr and p_leads is not null then raise exception '只有管理员可以指定负责人'; end if;
  if not exists (select 1 from public.topics t where t.id = p_topic) then raise exception '这个主题已经不存在，请刷新'; end if;
  delete from public.topic_members m
  where m.topic_id = p_topic and m.user_id <> all (coalesce(p_users, '{}') || coalesce(p_leads, '{}'))
    and (p_leads is not null or not m.is_lead)
    and not exists (select 1 from public.patents p where p.topic_id = p_topic and p.owner_id = m.user_id and p.deleted_at is null);
  insert into public.topic_members (topic_id, user_id)
  select p_topic, p.id from public.profiles p
  where p.id = any (coalesce(p_users, '{}') || coalesce(p_leads, '{}')) and p.agency_id is null and p.is_active
  on conflict do nothing;
  if p_leads is not null then
    update public.topic_members set is_lead = (user_id = any (p_leads))
    where topic_id = p_topic and is_lead <> (user_id = any (p_leads));
  end if;
  perform private.drop_idle_seers(p_topic);
  return (select count(*) from public.topic_members m where m.topic_id = p_topic);
end;
$$;

-- 提交申请：p_kind = join（加入 p_topic）/ create（新建主题 p_name）
create or replace function public.request_topic(
  p_kind text, p_topic uuid default null, p_name text default '', p_description text default '', p_reason text default '')
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_id uuid;
begin
  if not private.is_internal() then raise exception '没有权限执行该操作'; end if;
  perform pg_advisory_xact_lock(hashtext('topic_request:' || auth.uid()::text));
  if p_kind = 'join' then
    if not exists (select 1 from public.topics t where t.id = p_topic) then raise exception '这个主题已经不存在，请刷新'; end if;
    if private.sees_all() or p_topic in (select private.my_topics()) then raise exception '你已经能看到这个主题'; end if;
    if exists (select 1 from public.topic_requests r where r.user_id = auth.uid() and r.kind = 'join' and r.topic_id = p_topic and r.status = 'pending') then
      raise exception '已经申请过了，请等待处理';
    end if;
  elsif p_kind = 'create' then
    if private.perm('manage') then raise exception '你可以直接新建主题，不用申请'; end if;
    if coalesce(btrim(p_name), '') = '' then raise exception '请填写主题名称'; end if;
    if exists (select 1 from public.topics t where lower(btrim(t.name)) = lower(btrim(p_name))) then raise exception '已经有同名的主题，可以直接申请加入'; end if;
    if (select count(*) from public.topic_requests r where r.user_id = auth.uid() and r.kind = 'create' and r.status = 'pending') >= 3 then
      raise exception '你已有 3 个新建申请在等待处理，请先等结果';
    end if;
  else raise exception '未知的申请类型';
  end if;
  insert into public.topic_requests (kind, user_id, topic_id, name, description, reason)
  values (p_kind, auth.uid(), case when p_kind = 'join' then p_topic end,
          case when p_kind = 'create' then left(btrim(p_name), 60) else '' end,
          left(btrim(coalesce(p_description, '')), 1000), left(btrim(coalesce(p_reason, '')), 500))
  returning id into v_id;
  return v_id;
end;
$$;

-- 处理申请。新建类只有管理员能处理，通过后主题建好、申请人成为负责人；p_name / p_description 可以在通过时改
create or replace function public.decide_request(
  p_id uuid, p_ok boolean, p_reply text default '', p_name text default null, p_description text default null, p_color text default '#0b5eb2')
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  r public.topic_requests%rowtype;
begin
  select * into r from public.topic_requests where id = p_id for update;
  if r.id is null or not (private.perm('manage') or (r.kind = 'join' and r.topic_id in (select private.my_leads()))) then
    raise exception '没有权限处理这条申请';
  end if;
  if r.status <> 'pending' then raise exception '这条申请已经处理过了，请刷新'; end if;
  if p_ok then
    if not exists (select 1 from public.profiles p where p.id = r.user_id and p.is_active and p.agency_id is null) then
      raise exception '申请人的账号已停用，不能通过';
    end if;
    if r.kind = 'create' then
      insert into public.topics (name, description, color, sort_order)
      values (coalesce(nullif(btrim(p_name), ''), r.name), coalesce(p_description, r.description), p_color,
              coalesce((select max(t.sort_order) from public.topics t), 0) + 1)
      returning id into r.topic_id;
    end if;
    insert into public.topic_members (topic_id, user_id, is_lead) values (r.topic_id, r.user_id, r.kind = 'create')
    on conflict (topic_id, user_id) do nothing;
  end if;
  update public.topic_requests set status = case when p_ok then 'approved' else 'rejected' end, topic_id = r.topic_id,
    reply = left(btrim(coalesce(p_reply, '')), 500), decided_by = auth.uid(), decided_at = now()
  where id = p_id;
  return r.topic_id;
end;
$$;

-- 申请人：还没处理的 → 撤回；已有结果的 → 标为看过
create or replace function public.close_request(p_id uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not private.is_internal() then raise exception '没有权限执行该操作'; end if;
  delete from public.topic_requests where id = p_id and user_id = auth.uid() and status = 'pending';
  update public.topic_requests set seen_at = now() where id = p_id and user_id = auth.uid() and status <> 'pending';
end;
$$;

-- 能不能给这家机构开账号、重置密码（账号服务会来问）。管理员都可以；负责人限自己建的机构，
-- 并且这家机构手上只有他负责的主题的条目，否则他可以借机构账号看到别的主题
create or replace function public.can_open_account(p_agency uuid, p_target uuid default null)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.perm('manage') or (
    exists (select private.my_leads())
    and exists (select 1 from public.agencies a where a.id = p_agency and a.is_active and a.created_by = auth.uid())
    and (p_target is null or exists (select 1 from public.profiles p where p.id = p_target and p.agency_id = p_agency))
    and not exists (select 1 from public.patents p where p.agency_id = p_agency
                    and (p.topic_id is null or p.topic_id not in (select private.my_leads()))));
$$;

-- 账号归属：归到某家机构（p_agency 非空），或转回课题组（p_agency 为空，需给出新角色）
create or replace function public.set_account_agency(target uuid, p_agency uuid, p_role text default null)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_old uuid;
begin
  if not private.perm('manage') then raise exception '只有管理员可以修改账号归属'; end if;
  if target = auth.uid() then raise exception '不能修改自己的归属'; end if;
  select agency_id into v_old from public.profiles where id = target;
  if not found then raise exception '账号不存在'; end if;

  if p_agency is not null then
    if not exists (select 1 from public.agencies a where a.id = p_agency and a.is_active) then
      raise exception '合作机构不存在或已停用';
    end if;
    if exists (select 1 from public.patents where owner_id = target) then
      raise exception '该账号名下还有条目（含回收站），请先转交给课题组成员';
    end if;
    update public.profiles set role = 'agency', agency_id = p_agency, show_on_board = false where id = target;
    update public.roster set role = 'agency', agency_id = p_agency where user_id = target;
    -- 以前以「老师」身份留下的意见和文件，改记到机构名下（在其他机构时留下的不动）
    update public.events set agency_id = p_agency, visibility = 'shared',
      kind = case when kind in ('feedback', 'note') then kind else 'feedback' end
    where author_id = target and agency_id is null and kind not in ('stage', 'assign');
    update public.files set agency_id = p_agency, visibility = 'shared'
    where uploaded_by = target and agency_id is null;
  else
    if p_role is null or p_role = 'agency' or not exists (select 1 from public.roles where key = p_role) then
      raise exception '请选择转回课题组后的角色';
    end if;
    update public.profiles set role = p_role, agency_id = null where id = target;
    update public.roster set role = p_role, agency_id = null where user_id = target;
    -- 归错机构时可以撤回：TA 的内容重新变成课题组内部
    if v_old is not null then
      update public.events set agency_id = null, visibility = 'internal' where author_id = target and agency_id = v_old;
      update public.files set agency_id = null, visibility = 'internal' where uploaded_by = target and agency_id = v_old;
    end if;
  end if;
end;
$$;

-- 停用 / 启用账号。本人只能停用自己；管理员可以停用、启用任何人。数据全部保留
create or replace function public.set_account_active(target uuid, active boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not private.is_active_user() then raise exception '未登录或账号已停用'; end if;
  if not private.perm('manage') and not (target = auth.uid() and not active) then
    raise exception '只有管理员可以停用或启用他人的账号';
  end if;
  update public.profiles set is_active = active where id = target;
  if not found then raise exception '账号不存在'; end if;
  if not active then
    begin
      delete from auth.sessions where user_id = target;
    exception when insufficient_privilege or undefined_table then null;   -- 踢不掉会话也没关系，停用状态已经挡住一切读写
    end;
  end if;
end;
$$;

-- 删除登录账号（仅管理员）。名下有条目时必须指定转交给谁；名单记录会锁定，防止对方自己重新注册
create or replace function public.remove_account(target uuid, transfer_to uuid default null)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not private.perm('manage') then raise exception '只有管理员可以删除账号'; end if;
  if target = auth.uid() then raise exception '不能删除自己的账号，请让其他管理员操作'; end if;
  if not exists (select 1 from public.profiles where id = target) then raise exception '账号不存在'; end if;
  if exists (select 1 from public.patents where owner_id = target) then
    if transfer_to is null or transfer_to = target or not private.is_valid_owner(transfer_to) then
      raise exception '该账号名下还有条目，请选择一位在用的课题组成员接手';
    end if;
    update public.patents set owner_id = transfer_to where owner_id = target;
  end if;
  update public.roster set locked = true where user_id = target;
  delete from auth.users where id = target;   -- 成员记录随之删除，TA 留下的记录和文件保留
end;
$$;

-- 存储用量，以及没有登记的残留文件（上传中断、旧版本删除不彻底留下的）
create or replace function public.storage_usage()
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select case when private.perm('edit_all') then (
    select jsonb_build_object(
      'files', count(*), 'bytes', coalesce(sum((o.metadata ->> 'size')::bigint), 0),
      'orphans', coalesce(jsonb_agg(jsonb_build_object('name', o.name, 'size', coalesce((o.metadata ->> 'size')::bigint, 0)))
                 filter (where f.id is null and o.created_at < now() - interval '1 hour'), '[]'::jsonb))
    from storage.objects o left join public.files f on f.storage_path = o.name
    where o.bucket_id = 'patent-files') end;
$$;

-- ---------- 仅账号服务（Edge Function，service_role）可调用 ----------
create or replace function public.revoke_user_sessions(target uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  delete from auth.sessions where user_id = target;
end;
$$;

-- 登录时输入的姓名 / 别名 / 显示名 → 用户名；用户名完全相同的优先，匹配不到或匹配到多人时返回空
-- p_skip_exact：网页已经按用户名试过密码了，只再按姓名 / 别名找，找到的还是同一个账号就不必重试
create or replace function public.resolve_login(p_login text, p_skip_exact boolean default false)
returns text
language sql stable security definer set search_path = ''
as $$
  with k as (select lower(btrim(p_login)) as v), m as (
    select r.user_id as id from public.roster r, k
    where r.user_id is not null
      and (lower(btrim(r.name)) = k.v or exists (select 1 from unnest(r.aliases) a where lower(btrim(a)) = k.v))
    union
    select p.id from public.profiles p, k where lower(btrim(p.name)) = k.v)
  select coalesce(
    (select p.username from public.profiles p, k where not p_skip_exact and p.username = k.v limit 1),
    (select p.username from public.profiles p, k where (select count(*) from m) = 1 and p.id = (select id from m)
      and not (p_skip_exact and p.username = k.v)));
$$;

-- 防爆破计数：同一个 bucket 在 p_window 秒内超过 p_max 次返回 false
create table if not exists private.rate_hits (bucket text not null, at timestamptz not null default now());
create index if not exists rate_hits_idx on private.rate_hits (bucket, at);
alter table private.rate_hits enable row level security;   -- 没有任何策略 = 只有下面的函数能碰
create or replace function public.hit_rate_limit(p_bucket text, p_max integer, p_window integer)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  n integer;
begin
  perform pg_advisory_xact_lock(hashtext(p_bucket));
  delete from private.rate_hits where at < now() - interval '1 day';
  select count(*) into n from private.rate_hits where bucket = p_bucket and at > now() - make_interval(secs => p_window);
  if n >= p_max then return false; end if;
  insert into private.rate_hits (bucket) values (p_bucket);
  return true;
end;
$$;

-- ---------- 注册申请 ----------
-- 密码只存加密后的值（bcrypt，和 Supabase 自己存密码的方式一样），放在接口访问不到的 private 里，处理完就删
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create table if not exists private.signup_secrets (
  request_id uuid primary key references public.signup_requests(id) on delete cascade,
  pw_hash    text not null
);
alter table private.signup_secrets enable row level security;
revoke all on private.signup_secrets from public, anon, authenticated;

-- 以下三个只给账号服务用
create or replace function public.submit_signup(p_name text, p_username text, p_password text, p_reason text default '')
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_user text := lower(btrim(coalesce(p_username, '')));
  v_id   uuid;
begin
  if v_name = '' or char_length(v_name) > 40 or v_name ~ '[[:cntrl:]]' then raise exception '姓名不合法'; end if;
  if octet_length(coalesce(p_password, '')) not between 6 and 72 then raise exception '密码要 6～72 位'; end if;
  perform pg_advisory_xact_lock(hashtext('signup'));
  delete from public.signup_requests where status <> 'pending' and decided_at < now() - interval '30 days';
  if exists (select 1 from public.signup_requests q where q.status = 'pending' and lower(q.name) = lower(v_name)) then
    raise exception '这个姓名已经提交过申请，请等管理员处理';
  end if;
  if exists (select 1 from public.profiles p where p.username = v_user)
     or exists (select 1 from public.signup_requests q where q.status = 'pending' and q.username = v_user) then
    raise exception '该用户名已被占用，请换一个';
  end if;
  if (select count(*) from public.signup_requests q where q.status = 'pending') >= 50 then
    raise exception '等待处理的申请太多，请直接联系管理员';
  end if;
  delete from public.signup_requests q where q.status = 'rejected' and (lower(q.name) = lower(v_name) or q.username = v_user);
  insert into public.signup_requests (name, username, reason)
  values (v_name, v_user, left(btrim(coalesce(p_reason, '')), 300)) returning id into v_id;
  insert into private.signup_secrets (request_id, pw_hash) values (v_id, extensions.crypt(p_password, extensions.gen_salt('bf', 10)));
  return v_id;
end;
$$;

-- 登录没成功时查一下是不是还在申请中；密码对得上才回答，外人问不出谁申请过
create or replace function public.signup_status(p_login text, p_password text)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('status', q.status, 'reply', q.reply)
  from (select * from public.signup_requests x
        where x.status <> 'approved' and lower(btrim(p_login)) in (x.username, lower(x.name))
        order by x.created_at desc limit 3) q
  join private.signup_secrets k on k.request_id = q.id
  where k.pw_hash = extensions.crypt(p_password, k.pw_hash)
  order by q.created_at desc limit 1;
$$;

create or replace function public.signup_secret(p_id uuid)
returns text
language sql stable security definer set search_path = ''
as $$
  select k.pw_hash from private.signup_secrets k join public.signup_requests q on q.id = k.request_id
  where q.id = p_id and q.status = 'pending';
$$;

-- 管理员处理。不通过：直接调用；通过：由账号服务先建好账号，再来补记是谁通过的
create or replace function public.decide_signup(p_id uuid, p_ok boolean, p_reply text default '')
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  q public.signup_requests%rowtype;
begin
  if not private.perm('manage') then raise exception '只有管理员可以处理注册申请'; end if;
  select * into q from public.signup_requests where id = p_id for update;
  if p_ok then
    if q.status is distinct from 'approved' then raise exception '账号还没有建好，请重试'; end if;
    update public.signup_requests set decided_by = auth.uid() where id = p_id and decided_by is null;
    return;
  end if;
  if q.status is distinct from 'pending' then raise exception '这条申请已经处理过了，请刷新'; end if;
  update public.signup_requests set status = 'rejected', reply = left(btrim(coalesce(p_reply, '')), 300),
    decided_by = auth.uid(), decided_at = now() where id = p_id;
end;
$$;

-- ---------- 函数授权 ----------
revoke execute on all functions in schema private from public, anon;
grant  execute on all functions in schema private to authenticated, service_role;

revoke execute on function
  public.whoami(), public.partner_patents(), public.partner_people(), public.mark_seen(uuid[], text),
  public.add_record(uuid, text, text, date, text, uuid[], jsonb, jsonb), public.trash_patent(uuid), public.restore_patent(uuid),
  public.assign_agency(uuid[], uuid, boolean, uuid[], boolean, boolean), public.assign_topic(uuid[], uuid), public.set_topic_members(uuid, uuid[], uuid[]),
  public.request_topic(text, uuid, text, text, text), public.decide_request(uuid, boolean, text, text, text, text), public.close_request(uuid),
  public.can_open_account(uuid, uuid), public.set_account_agency(uuid, uuid, text),
  public.set_account_active(uuid, boolean), public.remove_account(uuid, uuid), public.storage_usage(),
  public.revoke_user_sessions(uuid), public.resolve_login(text, boolean), public.hit_rate_limit(text, integer, integer),
  public.submit_signup(text, text, text, text), public.signup_status(text, text), public.signup_secret(uuid), public.decide_signup(uuid, boolean, text)
from public, anon, authenticated;
grant execute on function
  public.whoami(), public.partner_patents(), public.partner_people(), public.mark_seen(uuid[], text),
  public.add_record(uuid, text, text, date, text, uuid[], jsonb, jsonb), public.trash_patent(uuid), public.restore_patent(uuid),
  public.assign_agency(uuid[], uuid, boolean, uuid[], boolean, boolean), public.assign_topic(uuid[], uuid), public.set_topic_members(uuid, uuid[], uuid[]),
  public.request_topic(text, uuid, text, text, text), public.decide_request(uuid, boolean, text, text, text, text), public.close_request(uuid),
  public.can_open_account(uuid, uuid), public.set_account_agency(uuid, uuid, text),
  public.set_account_active(uuid, boolean), public.remove_account(uuid, uuid), public.storage_usage(),
  public.decide_signup(uuid, boolean, text)
to authenticated;
grant execute on function
  public.revoke_user_sessions(uuid), public.resolve_login(text, boolean), public.hit_rate_limit(text, integer, integer),
  public.submit_signup(text, text, text, text), public.signup_status(text, text), public.signup_secret(uuid)
to service_role;

-- 清掉以前留下的、没有条目的管理员成员记录（重复执行没有影响）
do $$ begin perform private.drop_idle_seers(); end $$;

-- 让接口立刻识别新的表和函数
notify pgrst, 'reload schema';

-- =====================================================================
--  常用管理语句（按需单独执行）
-- =====================================================================
-- 把某人设为管理员：
--   update public.profiles set role = 'admin', is_active = true where username = 'zhangsan';
