// 「谁的意见还没处理」「我有哪些没看」的全部判断。只依赖数据、不碰页面，可以单独测试。
//
//   意见    撰写人以外的人留下的意见 / 批注 / 备注，或单独上传的批注文件
//   来源    一位内部审阅人是一个来源；一家合作机构整体是一个来源（同机构换经办人不会重复提醒）
//   已处理  撰写人针对某个来源回复过（添加记录、上传文件），或对它点过「知道了」。
//           各来源互不影响：回复了老师，代理的未读意见还在
//
// 记录和文件上的 reply_to：在回复哪几条意见；空数组 = 不是回复；null = 旧数据，视为回复了此前全部意见

const ts = (x) => (x ? Date.parse(x) || 0 : 0);
const SYSTEM = ['stage', 'assign'];

// ctx: { eventsOf(pid), filesOf(pid), markOf(uid, pid, lane) → 时间字符串, flagOf(p), me() , can(flag) }
export function createLogic(ctx) {
  let memo = new Map();
  const cached = (key, make) => { if (!memo.has(key)) memo.set(key, make()); return memo.get(key); };
  const mark = (uid, pid, lane) => ts(ctx.markOf(uid, pid, lane));

  // 记录和文件统一成一种结构，方便一起比较
  function itemsOf(p) {
    return cached(`i:${p.id}`, () => {
      const lane = (by, agency, name) => (agency ? `a:${agency}` : by ? `u:${by}` : `x:${name || ''}`);
      const evs = ctx.eventsOf(p.id);
      const evIds = new Set(evs.map((e) => e.id));
      return [
        ...evs.map((e) => ({ type: 'event', id: e.id, kind: e.kind, at: ts(e.created_at), by: e.author_id, agency: e.agency_id || null,
          lane: lane(e.author_id, e.agency_id, e.author_name), replyTo: e.reply_to ?? null, raw: e })),
        ...ctx.filesOf(p.id).map((f) => ({ type: 'file', id: f.id, kind: 'file', at: ts(f.created_at), by: f.uploaded_by, agency: f.agency_id || null,
          lane: lane(f.uploaded_by, f.agency_id, f.uploader_name), replyTo: f.reply_to ?? null, raw: f,
          attached: !!f.event_id && evIds.has(f.event_id) })),   // 随记录一起提交的附件，算在那条记录里，不重复提醒
      ];
    });
  }

  const byOwner = (it, p) => !it.agency && !!it.by && it.by === p.owner_id;
  const isReply = (it) => !!it.replyTo?.length;

  function isOpinion(it, p) {
    if (it.attached || byOwner(it, p) || isReply(it)) return false;
    const mine = ctx.me()?.agency_id;
    if (mine && it.agency !== mine) return false;   // 代理看得到老师的批注，但那是给撰写人的：代理这边只跟踪自己的意见处理到哪了
    if (it.type === 'file') return !!(it.by || it.agency);
    // 作者账号已删除时，正式意见仍然算数；普通备注分不清是不是原撰写人写的，不算
    return ['feedback', 'advisor'].includes(it.kind) || (it.kind === 'note' && !!(it.by || it.agency));
  }
  const opinionsOf = (p) => cached(`o:${p.id}`, () => itemsOf(p).filter((it) => isOpinion(it, p)).sort((a, b) => b.at - a.at));

  // 这条记录 / 文件回复到了哪些来源
  function repliesTo(it, p, lane) {
    if (SYSTEM.includes(it.kind)) return false;
    if (it.replyTo === null) return byOwner(it, p);
    if (!it.replyTo.length) return false;
    const targets = cached(`r:${it.id}`, () => new Set(itemsOf(p).filter((x) => it.replyTo.includes(x.id)).map((x) => x.lane)));
    return targets.has(lane);
  }
  function handledAt(p, lane) {
    return cached(`h:${p.id}:${lane}`, () => {
      let t = Math.max(mark(p.owner_id, p.id, ''), mark(p.owner_id, p.id, lane));
      for (const it of itemsOf(p)) if (it.at > t && repliesTo(it, p, lane)) t = it.at;
      return t;
    });
  }

  // 'pending' 还没处理 | 'replied' 撰写人回复过 | 'read' 只点了「知道了」
  function opinionState(it, p) {
    if (it.at > handledAt(p, it.lane)) return 'pending';
    return itemsOf(p).some((x) => x.at > it.at && repliesTo(x, p, it.lane)) ? 'replied' : 'read';
  }
  const pendingOf = (p) => cached(`p:${p.id}`, () => opinionsOf(p).filter((it) => it.at > handledAt(p, it.lane)));
  function pendingLanes(p) {
    const m = new Map();
    for (const it of pendingOf(p)) { if (!m.has(it.lane)) m.set(it.lane, []); m.get(it.lane).push(it); }
    return [...m].map(([lane, items]) => ({ lane, items }));
  }

  // ---- 撰写人：别人替我改了阶段 / 提交了材料（不是意见，不用回复，知道就行）；分配机构多是批量操作，不提醒 ----
  function updatesForOwner(p) {
    const me = ctx.me();
    if (p.owner_id !== me.id) return [];
    let base = Math.max(mark(me.id, p.id, ''), mark(me.id, p.id, 'sys'), ts(me.created_at));   // 'sys' = 只确认这类动态，不影响未读意见
    for (const it of itemsOf(p)) if (byOwner(it, p)) base = Math.max(base, it.at);
    return itemsOf(p).filter((it) => it.at > base && it.kind !== 'assign' && !byOwner(it, p) && !it.attached && !isOpinion(it, p)).sort((a, b) => b.at - a.at);
  }

  // ---- 审核人 ----
  // 课题组内部审核人写的批注、备注（不含撰写人自己的）
  const isComment = (it, p) => !it.agency && !byOwner(it, p) && ['advisor', 'note'].includes(it.kind);
  // 这篇现在是不是正等着我这一方审：导师审核 → 课题组审核人；交专利中心审核 → 合作机构
  function awaitingReview(p) {
    const me = ctx.me();
    const flag = ctx.flagOf(p);
    if (!ctx.can('comment') || p.owner_id === me.id || flag !== (me.agency_id ? 'agency' : 'mentor')) return 0;
    let answered = 0;
    let handed = 0;
    for (const it of itemsOf(p)) {
      if (it.kind === 'assign') continue;
      const ours = me.agency_id ? it.agency === me.agency_id : !it.agency && !byOwner(it, p);
      if (!ours) { if (!isComment(it, p)) handed = Math.max(handed, it.at); }   // 老师批注不算重新送审
      else if (it.type === 'file' || ['feedback', 'advisor'].includes(it.kind)) answered = Math.max(answered, it.at);   // 只写「收到」不算审完
      else if (it.kind === 'stage') handed = Math.max(handed, it.at);
    }
    return !answered || handed > answered ? Math.max(handed, ts(p.created_at)) : 0;
  }

  // 我（代理则是整个机构）最后一次处理这篇的时间
  function myHandledAt(p) {
    const me = ctx.me();
    let t = mark(me.id, p.id, '');
    for (const it of itemsOf(p)) {
      if (it.kind !== 'assign' && (me.agency_id ? it.agency === me.agency_id : it.by === me.id)) t = Math.max(t, it.at);
    }
    return t;
  }
  function concernsMe(it, p) {
    const me = ctx.me();
    if (it.attached || it.kind === 'assign') return false;
    if (me.agency_id) return it.agency !== me.agency_id && !isComment(it, p);
    if (it.by === me.id) return false;
    if (it.agency || byOwner(it, p)) return true;                       // 代理的新意见；撰写人的提交、文件、阶段变更
    return it.type === 'file' || ['submit', 'revise'].includes(it.kind);  // 其他老师 / 管理员替撰写人传的材料；他们自己的批注不打扰
  }
  // 在我上次处理之后，这篇有哪些新动态
  function noticesFor(p) {
    return cached(`n:${p.id}`, () => {
      const me = ctx.me();
      if (!ctx.can('comment') || p.owner_id === me.id) return [];
      const waiting = awaitingReview(p);
      const handled = myHandledAt(p);
      // 新账号不翻旧账，但正等着我审的不能漏
      const base = waiting ? handled : Math.max(handled, ts(me.created_at));
      const list = itemsOf(p).filter((it) => it.at > base && concernsMe(it, p)).sort((a, b) => b.at - a.at);
      if (!list.length && waiting > handled) list.push({ type: 'await', id: `await:${p.id}`, kind: 'await', at: waiting });
      return list;
    });
  }

  return { reset() { memo = new Map(); }, itemsOf, isOpinion, opinionsOf, opinionState, pendingOf, pendingLanes, updatesForOwner, awaitingReview, noticesFor };
}
