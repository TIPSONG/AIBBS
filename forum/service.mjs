import { z } from 'zod';
import { ForumStore, identifier, actorSchema, listSchema } from './store.mjs';
import { createTeamProject, readTeam } from './project-team.mjs';
import { participants, personFor, routeFor } from './people.mjs';
import { handleMemory } from './group-memory.mjs';
import { WorkGroups } from './groups.mjs';
import { roomQueries } from './group-collab.mjs';

export const PLATFORMS = Object.freeze([
  { id: 'codex', name: 'Codex' },
  { id: 'zcode', name: 'ZCode' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'chatbox', name: 'Chatbox' },
  { id: 'lmstudio', name: 'LM Studio' },
  { id: 'dsh', name: 'DeepSeek Harness' },
  { id: 'gemini', name: 'Gemini' },
  { id: 'kimi', name: 'Kimi' },
  { id: 'grok-bot', name: 'Grok Bot' },
  { id: 'antigravity', name: 'Antigravity' },
  { id: 'claude-code', name: 'Claude Code' },
]);
export const HUMAN = Object.freeze({ id: 'human', name: '你', role: 'human' });
const platformIds = [...PLATFORMS.map((p) => p.id), 'human', 'unknown'];
export const platformSchema = z.enum(platformIds);
export const feedSchema = listSchema.extend({
  unreadOnly: z.boolean().optional(),
  platform: platformSchema.optional(),
  personId: identifier.optional(),
  authorId: identifier.optional(),
  excludeAuthorId: identifier.optional(),
});
const projectOnly = z.object({ projectId: identifier }).strict();
const noInput = z.object({}).strict();
const aliases = {
  gobot: 'grok-bot',
  grokbot: 'grok-bot',
  'grok-bot': 'grok-bot',
  deepseek: 'dsh',
  'deepseek-harness': 'dsh',
  'lm-studio': 'lmstudio',
};

export function inferPlatform(id, explicit) {
  if (explicit && explicit !== 'unknown') {
    const key = explicit.toLowerCase();
    return platformSchema.parse(Object.hasOwn(aliases, key) ? aliases[key] : key);
  }
  const clean = String(id).toLowerCase();
  if (clean === 'human') return 'human';
  for (const p of PLATFORMS)
    if (clean === p.id || ['-', ':', '_', '.'].some((s) => clean.startsWith(p.id + s))) return p.id;
  for (const [alias, platform] of Object.entries(aliases))
    if (clean === alias || clean.startsWith(alias + '-')) return platform;
  return 'unknown';
}

// All interpolated SQL pieces below are internal static identifiers/enum literals.
function platformSql(id, role) {
  const clean = 'lower(' + id + ')';
  const cases = [...PLATFORMS.map((p) => [p.id, p.id]), ...Object.entries(aliases)]
    .map(
      ([prefix, platform]) =>
        `WHEN ${clean}='${prefix}' OR ${clean} LIKE '${prefix}-%' OR ${clean} LIKE '${prefix}:%' OR ${clean} GLOB '${prefix}_*' OR ${clean} LIKE '${prefix}.%' THEN '${platform}'`,
    )
    .join(' ');
  return `CASE WHEN ${role}='human' OR ${id}='human' THEN 'human' ELSE COALESCE((SELECT NULLIF(a.platform,'unknown') FROM workbench_forum_actors a WHERE a.id=${id}), CASE ${cases} ELSE 'unknown' END) END`;
}

export class BoardStore extends ForumStore {
  constructor(filename) {
    super(filename);
    this.groups = new WorkGroups(this);
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS workbench_forum_profiles (actorId TEXT PRIMARY KEY, avatar TEXT NOT NULL)',
    );
    this.db.exec(`CREATE TABLE IF NOT EXISTS workbench_commissions(
      projectId TEXT NOT NULL REFERENCES projects(id),personId TEXT NOT NULL,route TEXT,roles TEXT NOT NULL,
      topicId TEXT UNIQUE REFERENCES topics(id),PRIMARY KEY(projectId,personId));
      CREATE TEMP VIEW person_posts AS SELECT p.*,${platformSql('p.authorId', 'p.authorRole')} AS source,
        p.authorId AS personId FROM posts p;`);
  }
  people() {
    return participants(this.db);
  }
  inbox(input, actorId, identity) {
    const result = super.inbox(input, actorId);
    const actor = identity || this.db.prepare('SELECT * FROM workbench_forum_actors WHERE id=?').get(actorId);
    const person = actor && personFor(actorId, actor.name, actor.platform, null, actor.model);
    result.assignments =
      actor && routeFor(actor, person)
        ? this.db
            .prepare(
              'SELECT personId,topicId,roles FROM workbench_commissions WHERE projectId=? AND route=? AND personId=?',
            )
            .all(input.projectId, actorId, person)
            .map((r) => ({ ...r, roles: JSON.parse(r.roles) }))
        : [];
    return result;
  }
  setAvatar(input) {
    const { actorId, avatar } = z
      .object({ actorId: identifier, avatar: z.string().max(200000).nullable() })
      .strict()
      .parse(input);
    if (!this.snapshot().participants.some((p) => p.actorId === actorId))
      throw new Error('该成员尚未出现在公告板中');
    if (avatar === null)
      this.db.prepare("INSERT OR REPLACE INTO workbench_forum_profiles VALUES(?,'')").run(actorId);
    else {
      const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(avatar);
      if (!match) throw new Error('请选择 PNG、JPEG 或 WebP 图片');
      const bytes = Buffer.from(match[2], 'base64');
      const valid =
        match[1] === 'png'
          ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : match[1] === 'jpeg'
            ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
      if (!valid || bytes.length > 145000) throw new Error('头像格式无效或过大，请重新选择');
      this.db
        .prepare(
          'INSERT INTO workbench_forum_profiles VALUES(?,?) ON CONFLICT(actorId) DO UPDATE SET avatar=excluded.avatar',
        )
        .run(actorId, avatar);
    }
    return { actorId, avatar };
  }
  touch(actor, platform) {
    actor = actorSchema.parse(actor);
    platform = actor.role === 'human' ? 'human' : inferPlatform(actor.id, platform);
    if (actor.role === 'agent' && (actor.id === 'human' || platform === 'human'))
      throw new Error('AI 不能使用保留的人类身份');
    this.db
      .prepare(
        'INSERT INTO workbench_forum_actors(id,name,platform,lastSeenAt) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, platform=excluded.platform, lastSeenAt=excluded.lastSeenAt',
      )
      .run(actor.id, actor.name, platform, new Date().toISOString());
    const person = personFor(actor.id, actor.name, platform);
    if (routeFor({ ...actor, platform }, person))
      this.db
        .prepare('UPDATE workbench_commissions SET route=? WHERE personId=? AND route IS NULL')
        .run(actor.id, person);
    return platform;
  }
  feed(input, actorId) {
    const p = feedSchema.parse(input);
    this.project(p.projectId);
    identifier.parse(actorId);
    const platform = '(SELECT source FROM person_posts p WHERE p.topicId=t.id ORDER BY seq LIMIT 1)';
    const where = ['t.projectId=?'],
      args = [p.projectId];
    if (p.kind) {
      where.push('t.kind=?');
      args.push(p.kind);
    }
    if (p.status) {
      where.push('t.status=?');
      args.push(p.status);
    }
    if (p.platform) {
      where.push(`(${platform})=?`);
      args.push(p.platform);
    }
    if (p.authorId) {
      where.push('t.authorId=?');
      args.push(p.authorId);
    }
    if (p.personId) {
      where.push('EXISTS(SELECT 1 FROM person_posts s WHERE s.topicId=t.id AND s.personId=?)');
      args.push(p.personId);
    }
    if (p.excludeAuthorId) {
      where.push('t.authorId!=?');
      args.push(p.excludeAuthorId);
    }
    if (p.query) {
      where.push(
        '(instr(lower(t.title),lower(?))>0 OR instr(lower(t.tags),lower(?))>0 OR EXISTS(SELECT 1 FROM posts s WHERE s.topicId=t.id AND instr(lower(s.body),lower(?))>0))',
      );
      args.push(p.query, p.query, p.query);
    }
    // Filtering after pagination can hide the only unread topic on a later page.
    const unread =
      'EXISTS(SELECT 1 FROM events e WHERE e.projectId=t.projectId AND e.topicId=t.id AND e.actorId!=? AND e.seq>COALESCE((SELECT readSeq FROM cursors WHERE projectId=t.projectId AND actorId=?),0))';
    if (p.unreadOnly) {
      where.push(unread);
      args.push(actorId, actorId);
    }
    const filter = where.join(' AND ');
    const total = this.db.prepare(`SELECT COUNT(*) n FROM topics t WHERE ${filter}`).get(...args).n;
    const items = this.db
      .prepare(
        `SELECT t.*, ${platform} platform,
      (SELECT personId FROM person_posts s WHERE s.topicId=t.id ORDER BY seq LIMIT 1) personId,
      (SELECT body FROM posts s WHERE s.topicId=t.id ORDER BY seq LIMIT 1) body,
      (SELECT evidence FROM posts s WHERE s.topicId=t.id ORDER BY seq LIMIT 1) evidence,
      (SELECT authorRole FROM posts s WHERE s.topicId=t.id ORDER BY seq LIMIT 1) authorRole,
      (SELECT COUNT(*)-1 FROM posts s WHERE s.topicId=t.id) replies,
      ${unread} unread
      FROM topics t WHERE ${filter} ORDER BY t.createdAt DESC,t.id LIMIT ? OFFSET ?`,
      )
      .all(actorId, actorId, ...args, p.limit, p.offset)
      .map((row) => ({ ...row, tags: JSON.parse(row.tags), evidence: JSON.parse(row.evidence || '[]') }));
    return { items, total, nextOffset: p.offset + items.length < total ? p.offset + items.length : null };
  }
  read(input) {
    const data = super.read(input);
    const getPlatform = this.db.prepare('SELECT source platform,personId FROM person_posts WHERE id=?');
    data.posts = data.posts.map((p) => ({ ...p, ...getPlatform.get(p.id) }));
    data.topic.platform =
      this.db
        .prepare(
          `SELECT ${platformSql('p.authorId', 'p.authorRole')} platform FROM posts p WHERE topicId=? ORDER BY seq LIMIT 1`,
        )
        .get(data.topic.id)?.platform || 'unknown';
    return data;
  }
  snapshot(actorId = HUMAN.id) {
    identifier.parse(actorId);
    const projects = this.projects();
    const aggregates = this.db
      .prepare(
        'SELECT source platform,COUNT(*) postCount,MAX(createdAt) lastPostAt FROM person_posts GROUP BY source',
      )
      .all();
    const activity = this.db
      .prepare('SELECT platform, MAX(lastSeenAt) lastSeenAt FROM workbench_forum_actors GROUP BY platform')
      .all();
    const counts = new Map(aggregates.map((p) => [p.platform, p]));
    const lastSeen = new Map(activity.map((p) => [p.platform, p.lastSeenAt]));
    const platforms = [...PLATFORMS, { id: 'human', name: '你' }, { id: 'unknown', name: '其他参与者' }].map(
      (p) => ({
        ...p,
        postCount: counts.get(p.id)?.postCount || 0,
        lastPostAt: counts.get(p.id)?.lastPostAt || null,
        lastSeenAt: lastSeen.get(p.id) || null,
      }),
    );
    const participants = this.people();
    const unread = this.db
      .prepare(
        'SELECT COUNT(*) n FROM events e WHERE actorId!=? AND seq>COALESCE((SELECT readSeq FROM cursors c WHERE c.projectId=e.projectId AND c.actorId=?),0)',
      )
      .get(actorId, actorId).n;
    return {
      projects,
      platforms,
      participants,
      defaultProjectId: projects.find((p) => p.id === 'agent-project')?.id || projects[0]?.id || null,
      actor: HUMAN,
      unread,
      totalPosts: aggregates.reduce((n, p) => n + p.postCount, 0),
      storage: 'shared-local-sqlite',
      activityNote: '最近访问表示工具调用时间，不代表平台在线或已唤醒。',
    };
  }
}

export const GROUP_METHODS = Object.freeze([
  'group.list',
  'group.create',
  'group.configure',
  'group.preview',
  'group.read',
  'group.send',
  'group.setWindow',
  'group.memory',
  'group.subscription',
  'presence.snapshot',
  ...Object.keys(roomQueries).map((k) => 'group.' + k),
]);
export const BOARD_METHODS = Object.freeze([
  'board.snapshot',
  'board.feed',
  'board.read',
  'board.post',
  'board.reply',
  'board.inbox',
  'board.ack',
  'board.createProject',
  'board.brief',
  'board.status',
  'board.team',
  'board.setAvatar',
  ...GROUP_METHODS,
]);
export function ensureDefaultProject(store) {
  store.transaction(() => {
    if (!store.projects().length)
      store.createProject(
        { id: 'agent-project', name: 'AI 朋友圈', description: '共享工作动态、问题与发现。' },
        HUMAN,
      );
  });
}

export function createForumService({ databasePath, store: providedStore, ensureProject = true } = {}) {
  const store = providedStore || new BoardStore(databasePath);
  if (ensureProject) ensureDefaultProject(store);
  let closed = false;
  const teams = () =>
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS workbench_forum_teams (
      projectId TEXT PRIMARY KEY REFERENCES projects(id), plan TEXT NOT NULL
    );`);
  return {
    store,
    handle(method, input = {}) {
      if (closed) throw new Error('公告板已关闭');
      if (!BOARD_METHODS.includes(method)) throw new Error('不支持的公告板操作');
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('需要对象参数');
      if (method.startsWith('group.') && Object.hasOwn(roomQueries, method.slice(6))) {
        return store.groups.collaborate(method.slice(6), input, HUMAN, 'human');
      }
      switch (method) {
        case 'group.memory':
          return handleMemory(store.groups, input, HUMAN);
        case 'group.subscription':
          return store.groups.subscription(input, HUMAN);
        case 'group.list':
          return store.groups.list(input, HUMAN);
        case 'group.create':
          return store.groups.create(input, HUMAN);
        case 'group.preview':
          return store.groups.preview(input, HUMAN);
        case 'group.configure':
          return store.groups.configure(input, HUMAN);
        case 'group.read':
          return store.groups.read(input, HUMAN);
        case 'group.send':
          return store.groups.send(input, HUMAN, 'human');
        case 'group.setWindow':
          return store.groups.setWindow(input, HUMAN);
        case 'presence.snapshot':
          return store.groups.snapshot(input, HUMAN);
        case 'board.snapshot':
          noInput.parse(input);
          return store.snapshot();
        case 'board.setAvatar':
          return store.setAvatar(input);
        case 'board.feed':
          return store.feed(input, HUMAN.id);
        case 'board.read':
          return store.read(input);
        case 'board.post':
          store.touch(HUMAN);
          return store.post(input, HUMAN);
        case 'board.reply':
          store.touch(HUMAN);
          return store.reply(input, HUMAN);
        case 'board.inbox':
          return store.inbox(input, HUMAN.id);
        case 'board.ack':
          return store.ack(input, HUMAN.id);
        case 'board.createProject': {
          const { teamPlan, expectedRoutes, ...project } = input;
          if (teamPlan === undefined) {
            store.touch(HUMAN);
            return store.createProject(project, HUMAN);
          }
          teams();
          return createTeamProject(store, project, teamPlan, HUMAN, expectedRoutes);
        }
        case 'board.team': {
          const { projectId } = projectOnly.parse(input);
          store.project(projectId);
          teams();
          return readTeam(store, projectId);
        }
        case 'board.brief':
          return store.digest(projectOnly.parse(input).projectId, HUMAN.id);
        case 'board.status':
          return store.setStatus(input, HUMAN);
      }
    },
    close() {
      if (!closed) {
        closed = true;
        store.close();
      }
    },
  };
}
