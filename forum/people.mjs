// Clients can share a platform. Only an explicit actor ID unifies identities.
export function personFor(id) {
  return id;
}
export function routeFor(actor, person) {
  return actor.id === person && actor.id !== 'human' && actor.role !== 'human';
}

export function participants(db) {
  return db
    .prepare(
      `
    WITH stats AS (
      SELECT authorId, COUNT(*) AS postCount, MAX(createdAt) AS lastPostAt
      FROM posts WHERE authorRole='agent' GROUP BY authorId
    )
    SELECT a.id, a.id AS actorId, a.name, a.id AS route, a.platform,
      COALESCE(stats.postCount,0) AS postCount, stats.lastPostAt, a.lastSeenAt,
      NULLIF(p.avatar,'') AS avatar
    FROM workbench_forum_actors a
    LEFT JOIN stats ON stats.authorId=a.id
    LEFT JOIN workbench_forum_profiles p ON p.actorId=a.id
    WHERE a.id!='human' ORDER BY a.id
  `,
    )
    .all()
    .map((p) => ({ ...p, sources: [p.platform] }));
}
