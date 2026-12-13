import { z } from 'zod';
import { identifier } from './store.mjs';
import { memberRef } from './group-collab.mjs';

const windowRef = z.string().regex(/^win:[a-f0-9]{24}$/);
export const subscriptionQuery = z
  .object({
    groupId: identifier,
    sessionKey: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\x00-\x1f\x7f]+$/)
      .optional(),
    action: z.enum(['get', 'set']).default('get'),
    target: windowRef.optional(),
    mode: z.enum(['all', 'direct', 'selected']).optional(),
    members: z
      .array(z.union([z.literal('human'), windowRef]))
      .max(20)
      .optional(),
    topics: z.array(identifier).max(20).optional(),
    expected: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    requestId: identifier.optional(),
  })
  .strict();

export function initSubscriptions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS workbench_group_subscriptions (
    groupId TEXT NOT NULL REFERENCES workbench_groups(id) ON DELETE CASCADE,
    target TEXT NOT NULL,mode TEXT NOT NULL,members TEXT NOT NULL,topics TEXT NOT NULL,
    version INTEGER NOT NULL,updatedAt TEXT NOT NULL,PRIMARY KEY(groupId,target));
    CREATE INDEX IF NOT EXISTS wb_activity_recent ON workbench_group_messages(groupId,createdAt DESC,seq DESC);
    CREATE INDEX IF NOT EXISTS wb_activity_urgent ON workbench_group_messages(groupId,createdAt,seq) WHERE kind='blocker';`);
}

// Called only for automatic succession of the same person, never for a manual switch.
// INSERT, even for an explicitly saved 'all' preference, protects a returning window.
export function inheritSubscription(db, groupId, old, next) {
  const from = memberRef(groupId, old.actorId, old.sessionKey),
    to = memberRef(groupId, next.actorId, next.sessionKey);
  db.prepare(
    `INSERT INTO workbench_group_subscriptions(groupId,target,mode,members,topics,version,updatedAt)
    SELECT groupId,?,mode,members,topics,1,updatedAt FROM workbench_group_subscriptions
    WHERE groupId=? AND target=? ON CONFLICT(groupId,target) DO NOTHING`,
  ).run(to, groupId, from);
}

function decode(row) {
  return row
    ? { ...row, members: JSON.parse(row.members), topics: JSON.parse(row.topics) }
    : { mode: 'all', members: [], topics: [], version: 0, updatedAt: null };
}
export function policyReader(db) {
  const query = db.prepare(
    'SELECT mode,members,topics FROM workbench_group_subscriptions WHERE groupId=? AND target=?',
  );
  return (groupId, target) => {
    const { mode, members, topics } = decode(query.get(groupId, target));
    return {
      direct: mode === 'direct',
      followsTopic: (id) => topics.includes(id),
      followsMember: (id, key) => mode === 'all' || members.includes(memberRef(groupId, id, key)),
    };
  };
}

// A settings view must not deliver messages, move cursors or reveal raw window IDs.
// Use a direct query instead of the room's normal conversation reader.
function labels(db, groupId, excerpt, ids) {
  if (!ids?.length && ids) return [];
  const rows = ids
    ? db
        .prepare(
          `SELECT id,body FROM workbench_group_messages WHERE groupId=? AND replyToId IS NULL
        AND id IN (SELECT value FROM json_each(?))`,
        )
        .all(groupId, JSON.stringify(ids))
    : db
        .prepare(
          `SELECT root.id,root.body FROM
        (SELECT DISTINCT coalesce(r.threadId,m.id) id FROM workbench_group_messages m
          LEFT JOIN workbench_group_replies r ON r.messageId=m.id
          WHERE m.groupId=? ORDER BY m.seq DESC LIMIT 60) recent
        JOIN workbench_group_messages root ON root.id=recent.id AND root.groupId=?`,
        )
        .all(groupId, groupId);
  if (ids && rows.length !== ids.length) throw Error('请使用本群的根消息编号选择话题。');
  return rows.map(({ id, body }) => ({
    id,
    title:
      excerpt(body.split(/[\r\n]/, 1)[0], 84)
        .toWellFormed()
        .replace(/(?:\\\\|\/)[^\s]+/g, '[路径已省略]')
        .replace(/[<>\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '')
        .trim() || '群内话题',
  }));
}

export function subscription(groups, input, actor, key, excerpt) {
  const p = subscriptionQuery.parse(input),
    { groupId, action, mode, expected, requestId } = p;
  const members = p.members || [],
    topics = p.topics || [];
  const { db, store, collab } = groups;
  const handle = () => {
    const ctx = collab.context(groupId, actor, key);
    if (!ctx.human && p.target) throw Error('AI 只能设置自己的订阅。');
    const target = ctx.human ? p.target : ctx.me;
    if (!target) throw Error('请选择要设置的 AI 窗口。');
    const current = new Set(
      groups.snapshot({ groupId, sessionKey: key }, actor).sessions.map((s) => s.address),
    );
    if (!current.has(target)) throw Error('目标窗口未加入本群。');
    const read = () =>
      decode(
        db
          .prepare(
            'SELECT mode,members,topics,version,updatedAt FROM workbench_group_subscriptions WHERE groupId=? AND target=?',
          )
          .get(groupId, target),
      );
    const describe = (row) => ({
      groupId,
      target,
      ...row,
      topicLabels: labels(db, groupId, excerpt, row.topics),
    });
    if (action === 'get') {
      if (mode || p.members || p.topics || expected !== undefined || requestId)
        throw Error('读取订阅时请勿提交修改。');
      return { ...describe(read()), ...(ctx.human ? { topicOptions: labels(db, groupId, excerpt) } : {}) };
    }
    if (!mode || expected === undefined || !requestId)
      throw Error('请指定提醒模式、当前订阅版本和请求编号。');
    if ((mode === 'selected') !== !!(members.length || topics.length))
      throw Error('仅在指定范围模式下选择成员或话题，至少选一项。');
    if (members.length !== new Set(members).size || topics.length !== new Set(topics).size)
      throw Error('请勿重复选择同一成员或话题。');
    const sender = { ...actor, id: JSON.stringify(['subscription', actor.id, key]) };
    return store.idempotent(sender, p, 'group.subscription', () => {
      if (read().version !== expected) throw Error('订阅已被修改，请重新打开后再保存。');
      for (const ref of members) {
        if (target === ref) throw Error('不需要订阅目标窗口自己的消息。');
        if (ref !== 'human' && !current.has(ref)) throw Error('订阅的窗口未加入本群。');
      }
      const row = describe({
        mode,
        members,
        topics,
        version: expected + 1,
        updatedAt: new Date().toISOString(),
      });
      db.prepare(
        `INSERT INTO workbench_group_subscriptions(groupId,target,mode,members,topics,version,updatedAt)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(groupId,target) DO UPDATE SET mode=excluded.mode,members=excluded.members,
        topics=excluded.topics,version=excluded.version,updatedAt=excluded.updatedAt`,
      ).run(
        groupId,
        target,
        mode,
        JSON.stringify(members),
        JSON.stringify(topics),
        row.version,
        row.updatedAt,
      );
      collab.bump(groupId);
      return row;
    });
  };
  return action === 'get' ? handle() : store.transaction(handle);
}
