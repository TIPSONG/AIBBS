import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { identifier } from './store.mjs';
import { fileQuery, fileSelection, fileRecord, readFileChunk } from './group-files.mjs';

const states = z.enum(['todo', 'doing', 'blocked', 'review', 'done', 'cancelled']);
const labels = {
  todo: '待开始',
  doing: '进行中',
  blocked: '遇到阻塞',
  review: '待验收',
  done: '已完成',
  cancelled: '已取消',
};
const requestId = identifier;
const messageId = identifier;
const address = z
  .string()
  .regex(/^(?:human|win:[a-f0-9]{24})$/)
  .describe('Use the address from presence_list for the chosen window, or human.');
export const directed = z.array(address).max(8).optional();
const limit = z.number().int().min(1).max(60).default(30);
const offset = z.number().int().nonnegative().max(1000000).default(0);

export const roomQueries = {
  items: {
    view: z.enum(['topics', 'inbox', 'tasks']),
    filter: z.enum(['all', 'open', 'mine', 'attention', 'closed']).default('all'),
    taskId: identifier.optional(),
    limit,
    offset,
  },
  thread: { messageId, beforeSeq: z.number().int().positive().optional(), limit },
  receipt: {
    messageId,
    action: z.enum(['read', 'respond', 'accept', 'decline']),
    note: z.string().trim().max(1200).optional(),
    requestId,
  },
  task: {
    action: z.enum(['create', 'update', 'handoff', 'withdraw']),
    taskId: identifier.optional(),
    expected: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Use the current task version for all changes after creation.'),
    sourceId: identifier.optional(),
    title: z.string().trim().min(1).max(140).optional(),
    note: z.string().trim().max(1600).optional(),
    state: states.optional(),
    target: address.optional(),
    requestId,
  },
  attachment: fileQuery,
  retract: { ...fileSelection, requestId },
};
export const humanRef = 'human';
export function memberRef(groupId, actorId, key) {
  return actorId === 'human'
    ? humanRef
    : 'win:' +
        createHash('sha256')
          .update(JSON.stringify([groupId, actorId, key]))
          .digest('hex')
          .slice(0, 24);
}
const timestamp = () => new Date().toISOString();
const indexRows = (rows, key) => {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row[key])) map.set(row[key], []);
    map.get(row[key]).push({ ...row });
  }
  return map;
};

// Keep the original log append-only. The trigger also indexes replies from
// older MCP servers while their host has not reconnected after an upgrade.
export function initCollaboration(store) {
  const db = store.db;
  if (
    db
      .prepare(
        "SELECT count(*) n FROM sqlite_master WHERE name IN ('wb_reply_to_thread_v1','workbench_group_task_events')",
      )
      .get().n === 2
  )
    return;
  store.transaction(() => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS wb_reply_parent ON workbench_group_messages(replyToId);
      CREATE TABLE IF NOT EXISTS workbench_group_replies(
        messageId TEXT PRIMARY KEY REFERENCES workbench_group_messages(id),
        threadId TEXT NOT NULL REFERENCES workbench_group_messages(id),seq INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS wb_reply_thread ON workbench_group_replies(threadId,seq);
      WITH RECURSIVE tree(id,root,seq) AS (
        SELECT id,id,seq FROM workbench_group_messages WHERE replyToId IS NULL
        UNION ALL SELECT m.id,t.root,m.seq FROM workbench_group_messages m JOIN tree t ON t.id=m.replyToId
      ) INSERT OR IGNORE INTO workbench_group_replies SELECT id,root,seq FROM tree WHERE id!=root;
      CREATE TRIGGER IF NOT EXISTS wb_reply_to_thread_v1 AFTER INSERT ON workbench_group_messages
        WHEN NEW.replyToId IS NOT NULL
        BEGIN
          INSERT INTO workbench_group_replies VALUES(NEW.id,
            coalesce((SELECT threadId FROM workbench_group_replies WHERE messageId=NEW.replyToId),NEW.replyToId),NEW.seq);
        END;
      CREATE TABLE IF NOT EXISTS workbench_group_receipts(
        groupId TEXT NOT NULL REFERENCES workbench_groups(id),
        messageId TEXT NOT NULL REFERENCES workbench_group_messages(id),
        target TEXT NOT NULL, name TEXT NOT NULL, seq INTEGER NOT NULL, createdAt TEXT NOT NULL,
        deliveredAt TEXT, readAt TEXT, response TEXT, respondedAt TEXT, responseId TEXT, offerTaskId TEXT,
        PRIMARY KEY(messageId,target));
      CREATE INDEX IF NOT EXISTS wb_receipt_window ON workbench_group_receipts(groupId,target,seq DESC);
      CREATE TABLE IF NOT EXISTS workbench_group_tasks(
        id TEXT PRIMARY KEY, groupId TEXT NOT NULL REFERENCES workbench_groups(id),
        sourceId TEXT NOT NULL REFERENCES workbench_group_messages(id),
        title TEXT NOT NULL, note TEXT NOT NULL, state TEXT NOT NULL, owner TEXT NOT NULL, ownerName TEXT NOT NULL,
        creator TEXT NOT NULL, creatorName TEXT NOT NULL, version INTEGER NOT NULL,
        createdAt TEXT NOT NULL,updatedAt TEXT NOT NULL,offerId TEXT REFERENCES workbench_group_messages(id));
      CREATE INDEX IF NOT EXISTS wb_task_list ON workbench_group_tasks(groupId,updatedAt DESC);
      CREATE TABLE IF NOT EXISTS workbench_group_task_events(
        messageId TEXT PRIMARY KEY REFERENCES workbench_group_messages(id),
        taskId TEXT NOT NULL REFERENCES workbench_group_tasks(id));
      CREATE INDEX IF NOT EXISTS wb_task_event ON workbench_group_task_events(taskId);
      CREATE TABLE IF NOT EXISTS workbench_group_files(
        id TEXT PRIMARY KEY,messageId TEXT NOT NULL REFERENCES workbench_group_messages(id), name TEXT NOT NULL,
        type TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,content BLOB,removedAt TEXT);
      CREATE INDEX IF NOT EXISTS wb_group_file_list ON workbench_group_files(messageId);
    `);
  });
}

export class Collaboration {
  constructor(groups, visibleKey) {
    this.groups = groups;
    this.db = groups.db;
    this.visibleKey = visibleKey;
  }
  context(groupId, actor, key, platform) {
    this.groups.requireGroup(groupId, actor, key);
    return {
      groupId,
      actor,
      key,
      platform,
      me: memberRef(groupId, actor.id, key),
      human: actor.role === 'human',
    };
  }
  member(ctx, ref) {
    if (ref === humanRef) return { address: humanRef, actorName: '人类' };
    const { sessions } = this.groups.snapshot({ groupId: ctx.groupId, sessionKey: ctx.key }, ctx.actor);
    const session = sessions.find((s) => s.address === ref);
    if (!session) throw Error('该窗口已离开本群，请重新选择。');
    return session;
  }
  bump(id) {
    this.db.prepare('UPDATE workbench_groups SET revision=revision+1 WHERE id=?').run(id);
  }
  message(ctx, id) {
    const m = this.db
      .prepare('SELECT * FROM workbench_group_messages WHERE groupId=? AND id=?')
      .get(ctx.groupId, id);
    if (!m) throw Error('本群中找不到这条消息。');
    return m;
  }
  route(ctx, message, targets = []) {
    if (targets.length !== new Set(targets).size) throw Error('同一窗口只能提醒一次。');
    for (const target of targets) {
      if (target === ctx.me) throw Error('请选择其他成员。');
      const { actorName } = this.member(ctx, target);
      this.db
        .prepare(
          `INSERT INTO workbench_group_receipts(groupId,messageId,target,name,seq,createdAt)
        VALUES(?,?,?,?,?,?)`,
        )
        .run(ctx.groupId, message.id, target, actorName, message.seq, message.createdAt);
    }
    // Only a direct reply to a directed message is an acknowledgement. A
    // reply never transfers responsibility for an outstanding handoff.
    if (message.replyToId)
      this.db
        .prepare(
          `UPDATE workbench_group_receipts
      SET deliveredAt=coalesce(deliveredAt,?),readAt=coalesce(readAt,?),response='responded',respondedAt=?,responseId=?
      WHERE messageId=? AND target=? AND response IS NULL AND offerTaskId IS NULL`,
        )
        .run(message.createdAt, message.createdAt, message.createdAt, message.id, message.replyToId, ctx.me);
  }
  // Mark only the exact rows returned to this window. Generic read watermarks
  // (which may skip human scrollback) are never treated as delivery evidence.
  deliver(ctx, ids, mark = false) {
    if (!ids.length) return;
    const now = timestamp();
    const updated = this.db
      .prepare(
        `UPDATE workbench_group_receipts SET deliveredAt=coalesce(deliveredAt,?),
      readAt=CASE WHEN ? THEN coalesce(readAt,?) ELSE readAt END
      WHERE groupId=? AND target=? AND messageId IN (SELECT value FROM json_each(?))
        AND (deliveredAt IS NULL OR (? AND readAt IS NULL))`,
      )
      .run(now, +mark, now, ctx.groupId, ctx.me, JSON.stringify(ids), +mark);
    if (updated.changes) this.bump(ctx.groupId);
  }
  metadata(groupId, ids) {
    if (!ids.length) return new Map();
    const json = JSON.stringify(ids);
    const rows = this.db
      .prepare(
        `SELECT m.id,coalesce(r.threadId,m.id) rootId,
        (SELECT count(*) FROM workbench_group_replies WHERE threadId=coalesce(r.threadId,m.id)) replyCount,
        parent.authorName quotedName,substr(parent.body,1,100) quotedText,t.id taskId,t.state taskState
      FROM workbench_group_messages m LEFT JOIN workbench_group_replies r ON r.messageId=m.id
      LEFT JOIN workbench_group_messages parent ON parent.id=m.replyToId AND parent.groupId=m.groupId
      LEFT JOIN workbench_group_task_events e ON e.messageId=m.id
      LEFT JOIN workbench_group_tasks t ON t.id=e.taskId AND t.groupId=m.groupId
      WHERE m.groupId=? AND m.id IN (SELECT value FROM json_each(?))`,
      )
      .all(groupId, json);
    const ownIds = JSON.stringify(rows.map((r) => r.id));
    const receipts = indexRows(
      this.db
        .prepare(
          `SELECT messageId,target,name,deliveredAt,readAt,response,respondedAt,responseId,offerTaskId
      FROM workbench_group_receipts WHERE messageId IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
        )
        .all(ownIds),
      'messageId',
    );
    const files = indexRows(
      this.db
        .prepare(
          `SELECT id,messageId,name,type,size,sha256,removedAt FROM workbench_group_files
      WHERE messageId IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
        )
        .all(ownIds),
      'messageId',
    );
    return new Map(
      rows.map(({ id, ...rest }) => [
        id,
        { ...rest, receipts: receipts.get(id) || [], files: files.get(id) || [] },
      ]),
    );
  }
  present(ctx, rows, mark = false, track = true) {
    const ids = rows.map((r) => r.id);
    if (track) this.deliver(ctx, ids, mark);
    const meta = this.metadata(ctx.groupId, ids);
    return rows.map((row) => ({
      ...row,
      evidence: JSON.parse(row.evidence),
      sessionKey: this.visibleKey(row.authorId, row.sessionKey, ctx.actor, ctx.key),
      address: memberRef(ctx.groupId, row.authorId, row.sessionKey),
      ...meta.get(row.id),
    }));
  }
  pending(groupId, me) {
    return this.db
      .prepare(
        `SELECT count(*) pending FROM workbench_group_receipts
      WHERE groupId=? AND target=? AND response IS NULL AND (readAt IS NULL OR offerTaskId IS NOT NULL)`,
      )
      .get(groupId, me).pending;
  }
  stats(ctx) {
    const tasks = this.db
      .prepare(
        `SELECT count(*) total,
      sum(state NOT IN ('done','cancelled')) active,sum(state='review') review,sum(state='blocked') blocked
      FROM workbench_group_tasks WHERE groupId=?`,
      )
      .get(ctx.groupId);
    return {
      active: tasks.active || 0,
      review: tasks.review || 0,
      blocked: tasks.blocked || 0,
      total: tasks.total,
      pending: this.pending(ctx.groupId, ctx.me),
    };
  }
  items(ctx, p) {
    const { groupId, me } = ctx;
    let rows;
    if (p.view !== 'tasks' && (p.taskId || p.filter === 'attention' || p.filter === 'mine'))
      throw Error('请在任务列表中使用此筛选。');
    if (p.view === 'tasks') {
      const filters = {
        all: '1',
        open: "t.state NOT IN ('done','cancelled')",
        closed: "t.state IN ('done','cancelled')",
        attention: "t.state IN ('review','blocked')",
        mine: "(t.owner=? OR r.target=?) AND t.state NOT IN ('done','cancelled')",
      };
      rows = this.db
        .prepare(
          `SELECT t.*,r.target offeredTo,r.name offeredName FROM workbench_group_tasks t
        LEFT JOIN workbench_group_receipts r ON r.messageId=t.offerId
        WHERE t.groupId=? AND ${filters[p.filter]} ${p.taskId ? 'AND t.id=?' : ''}
        ORDER BY t.state IN ('done','cancelled'),t.updatedAt DESC,t.rowid DESC LIMIT ? OFFSET ?`,
        )
        .all(
          groupId,
          ...(p.filter === 'mine' ? [me, me] : []),
          ...(p.taskId ? [p.taskId] : []),
          p.limit + 1,
          p.offset,
        );
    } else if (p.view === 'inbox') {
      const open = 'r.response IS NULL AND (r.readAt IS NULL OR r.offerTaskId IS NOT NULL)';
      const filter =
        p.filter === 'open' ? ' AND ' + open : p.filter === 'closed' ? ' AND NOT (' + open + ')' : '';
      rows = this.db
        .prepare(
          `SELECT m.* FROM workbench_group_receipts r JOIN workbench_group_messages m ON r.messageId=m.id
        WHERE r.groupId=? AND r.target=? ${filter} ORDER BY r.seq DESC LIMIT ? OFFSET ?`,
        )
        .all(groupId, me, p.limit + 1, p.offset);
    } else {
      rows = this.db
        .prepare(
          `SELECT m.*,coalesce((SELECT max(seq) FROM workbench_group_replies WHERE threadId=m.id),m.seq) lastSeq
        FROM workbench_group_messages m WHERE groupId=? AND replyToId IS NULL ORDER BY lastSeq DESC LIMIT ? OFFSET ?`,
        )
        .all(groupId, p.limit + 1, p.offset);
    }
    const hasMore = rows.length > p.limit;
    if (hasMore) rows.pop();
    return {
      items: p.view === 'tasks' ? rows : this.present(ctx, rows),
      me,
      stats: this.stats(ctx),
      nextOffset: hasMore ? p.offset + p.limit : null,
    };
  }
  thread(ctx, p) {
    const id =
      this.db.prepare('SELECT threadId FROM workbench_group_replies WHERE messageId=?').get(p.messageId)
        ?.threadId || p.messageId;
    const root = this.message(ctx, id);
    const rows = this.db
      .prepare(
        `SELECT m.* FROM workbench_group_replies r JOIN workbench_group_messages m ON m.id=r.messageId
      WHERE r.threadId=? AND r.seq<? AND m.groupId=? ORDER BY r.seq DESC LIMIT ?`,
      )
      .all(id, p.beforeSeq ?? Number.MAX_SAFE_INTEGER, ctx.groupId, p.limit + 1);
    const hasEarlier = rows.length > p.limit;
    let previous = hasEarlier ? rows.pop().seq : null;
    rows.reverse();
    // The extra row in the page gives us the preceding reply without one
    // query per item. Global sequence numbers can interleave many threads.
    for (const row of rows) {
      row.previousReplySeq = previous;
      previous = row.seq;
    }
    const [message, ...replies] = this.present(ctx, [root, ...rows]);
    return {
      root: message,
      replies,
      hasEarlier,
      nextBeforeSeq: hasEarlier ? replies[0].seq : null,
      me: ctx.me,
    };
  }
  post(ctx, body, replyToId, targets = [], kind = 'progress') {
    return this.groups.insertMessage(ctx, { body, replyToId, kind, targets });
  }
  taskEvent(ctx, taskId, messageId, advance = false) {
    // A newer assignment, progress report or decision supersedes old status
    // prompts. It must not claim the recipient actually saw them.
    if (advance)
      this.db
        .prepare(
          `UPDATE workbench_group_receipts
      SET response='superseded',respondedAt=?,responseId=?
      WHERE groupId=? AND offerTaskId IS NULL AND response IS NULL AND readAt IS NULL
        AND messageId IN (SELECT messageId FROM workbench_group_task_events WHERE taskId=?)`,
        )
        .run(timestamp(), messageId, ctx.groupId, taskId);
    this.db
      .prepare('INSERT INTO workbench_group_task_events(messageId,taskId) VALUES(?,?)')
      .run(messageId, taskId);
    return { task: this.getTask(ctx, taskId), messageId };
  }
  receipt(ctx, p) {
    const r = this.db
      .prepare('SELECT * FROM workbench_group_receipts WHERE groupId=? AND messageId=? AND target=?')
      .get(ctx.groupId, p.messageId, ctx.me);
    if (!r) throw Error('此提醒未发送到当前窗口。');
    if (p.action === 'read') {
      this.deliver(ctx, [p.messageId], true);
      return { read: true };
    }
    if (r.response) throw Error('这个提醒已经处理过了。');
    const offer = !!r.offerTaskId;
    if (offer !== (p.action === 'accept' || p.action === 'decline'))
      throw Error('请明确接受或退回交接，普通回复不会改变负责人。');
    const original = this.message(ctx, p.messageId);
    const sender = memberRef(ctx.groupId, original.authorId, original.sessionKey);
    const notify =
      sender !== ctx.me &&
      (sender === humanRef ||
        this.groups.canRead(
          this.groups.group(ctx.groupId),
          { id: original.authorId, role: 'agent' },
          original.sessionKey,
        ))
        ? [sender]
        : [];
    let title = '已收到';
    const now = timestamp();
    if (offer) {
      const t = this.getTask(ctx, r.offerTaskId);
      if (t.offerId !== r.messageId) throw Error('交接状态已变化，请刷新。');
      const yes = p.action === 'accept';
      this.db
        .prepare(
          `UPDATE workbench_group_tasks SET owner=?,ownerName=?,offerId=NULL,state=?,version=version+1,updatedAt=? WHERE id=?`,
        )
        .run(yes ? ctx.me : t.owner, yes ? r.name : t.ownerName, yes ? 'doing' : t.state, now, t.id);
      title = (yes ? '已接手' : '已退回') + ' · ' + t.title;
    }
    const msg = this.post(
      ctx,
      title + (p.note ? '\n' + p.note : ''),
      r.messageId,
      offer ? notify : [],
      'chat',
    );
    this.db
      .prepare(
        `UPDATE workbench_group_receipts SET deliveredAt=coalesce(deliveredAt,?),readAt=coalesce(readAt,?),
      response=?,respondedAt=?,responseId=? WHERE messageId=? AND target=?`,
      )
      .run(
        now,
        now,
        p.action === 'respond' ? 'responded' : p.action === 'accept' ? 'accepted' : 'declined',
        now,
        msg.id,
        p.messageId,
        ctx.me,
      );
    return offer ? this.taskEvent(ctx, r.offerTaskId, msg.id, p.action === 'accept') : { messageId: msg.id };
  }
  getTask(ctx, id) {
    const t = this.db
      .prepare('SELECT * FROM workbench_group_tasks WHERE groupId=? AND id=?')
      .get(ctx.groupId, id);
    if (!t) throw Error('本群中找不到该任务。');
    return { ...t };
  }
  task(ctx, p) {
    const now = timestamp();
    const text = (title) => title + (p.note ? '\n' + p.note : '');
    const { groupId, me, human } = ctx;
    if (p.action === 'create') {
      if (!p.title || p.taskId || p.expected || p.state) throw Error('创建任务需要标题，初始状态为待开始。');
      if (p.sourceId) this.message(ctx, p.sourceId);
      if (!human && p.target && p.target !== me) throw Error('请先建立自己的任务，再邀请其他窗口接手。');
      const owner = this.member(ctx, p.target || me);
      const first = this.post(
        ctx,
        text('新任务 · ' + p.title + ' · ' + owner.actorName),
        p.sourceId,
        owner.address === me ? [] : [owner.address],
      );
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO workbench_group_tasks(id,groupId,sourceId,title,note,state,owner,ownerName,creator,creatorName,version,createdAt,updatedAt)
         VALUES(?,?,?,?,?,'todo',?,?,?,?,1,?,?)`,
        )
        .run(
          id,
          groupId,
          p.sourceId || first.id,
          p.title,
          p.note || '',
          owner.address,
          owner.actorName,
          me,
          human ? '人类' : ctx.actor.name,
          now,
          now,
        );
      return this.taskEvent(ctx, id, first.id);
    }
    if (!p.taskId || !p.expected || p.sourceId) throw Error('请选择任务并提供当前版本。');
    const t = this.getTask(ctx, p.taskId);
    if (t.version !== p.expected) throw Error('任务已更新，请刷新后再试。');
    if (!human && t.owner !== me) throw Error('仅当前负责人或人类可以调整这个任务。');
    if (t.offerId && p.action !== 'withdraw') throw Error('有待确认的交接，请先撤回或等待对方处理。');
    let msg;
    if (p.action === 'withdraw') {
      if (!t.offerId) throw Error('没有待确认的交接。');
      this.db
        .prepare(
          "UPDATE workbench_group_receipts SET response='withdrawn',respondedAt=? WHERE messageId=? AND response IS NULL",
        )
        .run(now, t.offerId);
      msg = this.post(ctx, text('已撤回交接 · ' + t.title), t.offerId, [], 'chat');
      this.db
        .prepare('UPDATE workbench_group_tasks SET offerId=NULL,updatedAt=?,version=version+1 WHERE id=?')
        .run(now, t.id);
    } else if (p.action === 'handoff') {
      if (!p.target || p.target === me || p.target === t.owner || ['done', 'cancelled'].includes(t.state))
        throw Error('请选择其他接手窗口，已结束的任务请先重新打开。');
      const to = this.member(ctx, p.target);
      msg = this.post(
        ctx,
        text('邀请 ' + to.actorName + ' 接手 · ' + t.title),
        t.sourceId,
        [to.address],
        'chat',
      );
      this.db
        .prepare('UPDATE workbench_group_receipts SET offerTaskId=? WHERE messageId=? AND target=?')
        .run(t.id, msg.id, to.address);
      this.db
        .prepare('UPDATE workbench_group_tasks SET offerId=?,updatedAt=?,version=version+1 WHERE id=?')
        .run(msg.id, now, t.id);
    } else {
      if (
        !human &&
        (p.target || ['done', 'cancelled'].includes(p.state) || ['done', 'cancelled'].includes(t.state))
      )
        throw Error('请提交待验收，任务结项、取消和直接指派由人类确认。');
      const state = p.state || t.state,
        title = p.title || t.title,
        note = p.note ?? t.note;
      const owner = p.target ? this.member(ctx, p.target) : { address: t.owner, actorName: t.ownerName };
      if (state === t.state && title === t.title && owner.address === t.owner && note === t.note)
        throw Error('任务没有变化。');
      const targets =
        owner.address !== t.owner && owner.address !== me
          ? [owner.address]
          : !human && ['review', 'blocked'].includes(state)
            ? [humanRef]
            : [];
      const kind =
        state === 'blocked' ? 'blocker' : ['review', 'done'].includes(state) ? 'result' : 'progress';
      msg = this.post(
        ctx,
        text(labels[state] + ' · ' + title + ' · ' + owner.actorName),
        t.sourceId,
        targets,
        kind,
      );
      this.db
        .prepare(
          `UPDATE workbench_group_tasks SET owner=?,ownerName=?,title=?,note=?,state=?,updatedAt=?,version=version+1 WHERE id=?`,
        )
        .run(owner.address, owner.actorName, title, note, state, now, t.id);
    }
    return this.taskEvent(ctx, t.id, msg.id, p.action === 'update');
  }
  retract(ctx, p) {
    const file = fileRecord(this.db, ctx.groupId, p.fileId);
    if (!ctx.human && (file.authorId !== ctx.actor.id || file.sessionKey !== ctx.key))
      throw Error('只能撤回自己窗口发送的附件。');
    if (!file.removedAt) {
      this.db
        .prepare('UPDATE workbench_group_files SET removedAt=?,content=NULL WHERE id=?')
        .run(timestamp(), file.id);
      this.bump(ctx.groupId);
    }
    return { removed: true };
  }
  handle(action, input, actor, key, platform) {
    if (!Object.hasOwn(roomQueries, action)) throw Error('未知工作群操作。');
    const { sessionKey, ...args } = input;
    const p = z
      .object({ groupId: identifier, ...roomQueries[action] })
      .strict()
      .parse(args);
    const invoke = () => {
      const ctx = this.context(p.groupId, actor, key, platform);
      if (action === 'attachment') return readFileChunk(this.db, p.groupId, p.fileId, p.offset, ctx.human);
      if (action === 'items' || action === 'thread') return this[action](ctx, p);
      const sender = { ...actor, id: JSON.stringify(['collab', actor.id, key]) };
      return this.groups.store.idempotent(sender, p, 'group.' + action, () => this[action](ctx, p));
    };
    return action === 'attachment' || (action === 'items' && p.view === 'tasks')
      ? invoke()
      : this.groups.store.transaction(invoke);
  }
}
