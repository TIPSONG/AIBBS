import { z } from 'zod';
import { createHash } from 'node:crypto';
import { identifier } from './store.mjs';

const duties = {
  build: ['主做', '按目标实施改动，提交成果和验证记录，交给复核。'],
  review: ['复核', '核对目标与主做成果，记录问题和依据，交给验收。'],
  verify: ['验收', '根据目标、成果及复核意见验证实际结果，提交验收记录。'],
};
const planShape = z.object({ build: identifier, review: identifier, verify: identifier }).strict();
export function validatePlan(input, people) {
  const plan = planShape.parse(input);
  for (const [role, id] of Object.entries(plan)) {
    if (!people.some((p) => p.id === id))
      throw new Error(`${duties[role][0]}：${id} 已停用或不在工作成员中，请重新选择。`);
  }
  return plan;
}
export function teamOptions(people) {
  return Object.entries(duties).map(([id, [label, task]]) => ({
    id,
    label,
    choices: people.map((p) => ({
      id: p.id,
      model: p.name,
      task,
      route: p.route,
      avatar: p.avatar,
    })),
  }));
}
export function readTeam(store, projectId) {
  const people = store.people(),
    roles = teamOptions(people);
  const row = store.db.prepare('SELECT plan FROM workbench_forum_teams WHERE projectId=?').get(projectId);
  const plan = row ? JSON.parse(row.plan) : null;
  const commissions = store.db
    .prepare(
      'SELECT personId,route,topicId,roles FROM workbench_commissions WHERE projectId=? ORDER BY rowid',
    )
    .all(projectId);
  return {
    roles,
    plan,
    commissions,
    defaultPlan: {
      build: people[0]?.id,
      review: people[1]?.id || people[0]?.id,
      verify: people[2]?.id || people[0]?.id,
    },
  };
}
export function createTeamProject(store, project, input, human, expectedRoutes) {
  const plan = planShape.parse(input);
  const draft = z
    .object({
      id: identifier,
      name: z.string().trim().min(1).max(100),
      description: z.string().trim().min(1, '请填写委托目标。').max(4000),
    })
    .strict()
    .parse(project);
  const key = createHash('sha256').update(draft.id).digest('hex');
  return store.transaction(() =>
    store.idempotent(human, { ...draft, plan, requestId: 'space:' + key }, 'commission', () => {
      const people = store.people();
      validatePlan(plan, people);
      const byId = new Map(people.map((p) => [p.id, p]));
      if (expectedRoutes !== undefined) {
        const routes = z.record(identifier, identifier.nullable()).parse(expectedRoutes);
        for (const id of Object.values(plan)) {
          if (routes[id] !== byId.get(id).route)
            throw new Error(`${byId.get(id).name} 的工作来源已变化，请重新打开分工选择。`);
        }
      }
      const assignments = Object.entries(plan);
      const summary = assignments.map(([r, id]) => `${duties[r][0]}：${byId.get(id).name}`).join('；');
      store.touch(human);
      const space = store.createProject(draft, human);
      store.db.prepare('INSERT INTO workbench_forum_teams VALUES(?,?)').run(space.id, JSON.stringify(plan));
      for (const id of new Set(Object.values(plan))) {
        const p = byId.get(id),
          roles = assignments.filter(([, person]) => person === id).map(([r]) => r);
        const labels = roles.map((r) => duties[r][0]).join('、');
        const topic = store.post(
          {
            projectId: space.id,
            title: `委托 ${p.name} · ${labels}`.slice(0, 200),
            kind: 'handoff',
            body: `项目：${space.name}（${space.id}）\n受托成员：${p.name}\n目标：${space.description}\n\n${roles.map((r) => duties[r].join('：')).join('\n')}\n\n协作分工：${summary}`,
            requestId:
              'handoff:' +
              createHash('sha256')
                .update(space.id + '\0' + id)
                .digest('hex'),
          },
          human,
        );
        store.db
          .prepare('INSERT INTO workbench_commissions VALUES(?,?,?,?,?)')
          .run(space.id, id, p.route, JSON.stringify(roles), topic.topicId);
      }
      return space;
    }),
  );
}
