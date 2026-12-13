import { memberRef } from './group-collab.mjs';
import { inheritSubscription } from './group-subscriptions.mjs';

// Each configured actor may occupy a seat. No built-in roster is required.
export function people(db) {
  return db
    .prepare(
      "SELECT id personId,name FROM workbench_forum_actors WHERE id!='human' UNION ALL SELECT actorId, MAX(actorName) FROM workbench_agent_sessions WHERE actorId NOT IN (SELECT id FROM workbench_forum_actors) GROUP BY actorId",
    )
    .all();
}
export function seatIdentity(session) {
  return session?.personId || null;
}

const normalTtl = 180,
  workingTailTtl = 600;
export function staleSession(s, serverTime) {
  const ttl = s.source === 'jsonl_tail' && s.state === 'working' ? workingTailTtl : normalTtl;
  return s.state !== 'offline' && Date.parse(serverTime) - Date.parse(s.lastHeartbeatAt) > ttl * 1000;
}

export function initSeats(store) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS aibbs_open_groups(groupId TEXT PRIMARY KEY REFERENCES workbench_groups(id) ON DELETE CASCADE,openedAt TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS workbench_group_seats (
    groupId TEXT NOT NULL REFERENCES workbench_groups(id) ON DELETE CASCADE,
    personId TEXT NOT NULL, name TEXT NOT NULL, openedAt TEXT NOT NULL,
    PRIMARY KEY(groupId,personId));`);
  if (db.prepare('SELECT 1 FROM workbench_group_seats LIMIT 1').get() && !admissionReady(db))
    store.transaction(() => installAdmission(db));
}

// Keep the old trigger names. Earlier clients use CREATE IF NOT EXISTS and must
// not reinstall a second path that accepts a replay from a stale transcript.
function admissionReady(db) {
  return (
    db
      .prepare(
        `SELECT count(*) n FROM sqlite_master WHERE type='trigger'
    AND name IN ('wb_seat_insert_v1','wb_seat_update_v1') AND sql LIKE '%wb_seat_fresh_v2%'`,
      )
      .get().n === 2
  );
}
function installAdmission(db) {
  if (admissionReady(db)) return;
  for (const [event, op] of [
    ['insert', 'INSERT'],
    ['update', 'UPDATE OF lastHeartbeatAt,personId,platform'],
  ]) {
    db.exec(`DROP TRIGGER IF EXISTS wb_seat_${event}_v1;
    CREATE TRIGGER wb_seat_${event}_v1 AFTER ${op} ON workbench_agent_sessions
    WHEN EXISTS(SELECT 1 FROM workbench_group_seats)
    BEGIN
      ${
        event === 'update'
          ? `UPDATE workbench_group_cursors SET windowOverride='auto'
        WHERE actorId=NEW.actorId AND sessionKey=NEW.sessionKey AND windowOverride='include'
        AND (OLD.personId IS NOT NEW.personId)
        AND groupId IN (SELECT groupId FROM workbench_group_seats);`
          : ''
      }
      INSERT INTO workbench_group_cursors(groupId,actorId,sessionKey,windowOverride)
        SELECT r.groupId,NEW.actorId,NEW.sessionKey,'include' FROM workbench_group_seats r
        WHERE r.personId=NEW.personId
          AND NEW.state!='offline' AND NEW.lastHeartbeatAt>=r.openedAt
          /* wb_seat_fresh_v2 */
          AND NEW.lastHeartbeatAt>=strftime('%Y-%m-%dT%H:%M:%fZ','now',
            CASE WHEN NEW.source='jsonl_tail' AND NEW.state='working' THEN '-${workingTailTtl} seconds' ELSE '-${normalTtl} seconds' END)
          AND NEW.lastHeartbeatAt<=strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 second')
          AND NOT EXISTS (
            SELECT 1 FROM workbench_group_cursors c JOIN workbench_agent_sessions s
              ON s.actorId=c.actorId AND s.sessionKey=c.sessionKey
            WHERE c.groupId=r.groupId AND c.windowOverride='include' AND s.personId=r.personId)
        ON CONFLICT(groupId,actorId,sessionKey) DO UPDATE SET windowOverride='include'
          WHERE windowOverride='auto';
    END;`);
  }
}

// The address is derived from this particular room and window. Never transfer
// an assignment, an unacknowledged mention or an open handoff to another one.
export function seatHold(db, id, s) {
  const ref = memberRef(id, s.actorId, s.sessionKey);
  return db
    .prepare(
      `SELECT CASE
    WHEN EXISTS(SELECT 1 FROM workbench_group_tasks WHERE groupId=? AND owner=? AND state NOT IN ('done','cancelled')) THEN 'task'
    WHEN EXISTS(SELECT 1 FROM workbench_group_receipts WHERE groupId=? AND target=? AND response IS NULL
      AND (readAt IS NULL OR offerTaskId IS NOT NULL)) THEN 'inbox' END AS reason`,
    )
    .get(id, ref, id, ref).reason;
}

// Runs under the same BEGIN IMMEDIATE as the presence write, after the
// compatibility trigger has filled any empty seats. The old cursor survives.
export function resumeSeats(db, candidate, time) {
  const person = seatIdentity(candidate);
  if (!person || candidate.state === 'offline' || staleSession(candidate, time)) return;
  const { actorId, sessionKey, lastHeartbeatAt } = candidate;
  const previous = db
    .prepare(
      `SELECT c.groupId,c.readSeq,c.hintedSeq,c.hintedBlockSeq,c.hintedAlertSeq,
      s.actorId,s.sessionKey,s.source,s.state,s.lastHeartbeatAt
    FROM workbench_group_seats r
    JOIN workbench_group_cursors c ON c.groupId=r.groupId AND c.windowOverride='include'
    JOIN workbench_agent_sessions s ON s.actorId=c.actorId AND s.sessionKey=c.sessionKey AND s.personId=r.personId
    WHERE r.personId=? AND r.openedAt<=? AND s.lastHeartbeatAt<=?
      AND NOT EXISTS(SELECT 1 FROM workbench_group_cursors n WHERE n.groupId=r.groupId
        AND n.actorId=? AND n.sessionKey=? AND n.windowOverride!='auto')`,
    )
    .all(person, lastHeartbeatAt, lastHeartbeatAt, actorId, sessionKey);
  for (const old of previous) {
    if (old.state !== 'offline' && !staleSession(old, time)) continue;
    if (seatHold(db, old.groupId, old)) continue;
    // Advance only the ordinary timeline and digest. Directed receipts,
    // their hint watermark, and the rate-limit clock are window-specific.
    db.prepare(
      `INSERT INTO workbench_group_cursors(groupId,actorId,sessionKey,windowOverride,readSeq,hintedSeq,hintedBlockSeq,hintedAlertSeq)
      VALUES(?,?,?,'include',?,?,?,?) ON CONFLICT(groupId,actorId,sessionKey) DO UPDATE SET
      windowOverride='include',readSeq=MAX(readSeq,excluded.readSeq),hintedSeq=MAX(hintedSeq,excluded.hintedSeq),
      hintedBlockSeq=MAX(hintedBlockSeq,excluded.hintedBlockSeq),hintedAlertSeq=MAX(hintedAlertSeq,excluded.hintedAlertSeq)`,
    ).run(
      old.groupId,
      actorId,
      sessionKey,
      old.readSeq,
      old.hintedSeq,
      old.hintedBlockSeq,
      old.hintedAlertSeq,
    );
    inheritSubscription(db, old.groupId, old, candidate);
    db.prepare(
      `UPDATE workbench_group_cursors SET windowOverride='auto'
      WHERE groupId=? AND actorId=? AND sessionKey=?`,
    ).run(old.groupId, old.actorId, old.sessionKey);
    db.prepare('UPDATE workbench_groups SET revision=revision+1 WHERE id=?').run(old.groupId);
  }
}

export function groupSeats(db, id) {
  return db.prepare('SELECT personId,name FROM workbench_group_seats WHERE groupId=? ORDER BY rowid').all(id);
}

// Run after applying the operator's explicit choices, inside the same transaction.
export function syncSeats(db, id, enabled, choices) {
  const existing = groupSeats(db, id);
  if (!enabled) {
    db.prepare('DELETE FROM aibbs_open_groups WHERE groupId=?').run(id);
    if (existing.length) db.prepare('DELETE FROM workbench_group_seats WHERE groupId=?').run(id);
    return;
  }
  if (!existing.length) {
    installAdmission(db);
    const joined = new Date().toISOString();
    db.prepare('INSERT OR IGNORE INTO aibbs_open_groups VALUES(?,?)').run(id, joined);
    const insert = db.prepare(
      'INSERT INTO workbench_group_seats(groupId,personId,name,openedAt) VALUES(?,?,?,?)',
    );
    for (const p of people(db)) insert.run(id, p.personId, p.name, joined);
  }
  const members = db
    .prepare(
      `SELECT s.actorId,s.sessionKey,s.personId,s.platform FROM workbench_group_cursors c
    JOIN workbench_agent_sessions s ON s.actorId=c.actorId AND s.sessionKey=c.sessionKey
    WHERE c.groupId=? AND c.windowOverride='include' ORDER BY s.lastHeartbeatAt DESC`,
    )
    .all(id);
  const identityKey = (s) => JSON.stringify([s.actorId, s.sessionKey]);
  const explicit = new Set(choices.filter((c) => c.mode === 'include').map(identityKey));
  const chosen = new Map();
  const release = db.prepare(
    "UPDATE workbench_group_cursors SET windowOverride='auto' WHERE groupId=? AND actorId=? AND sessionKey=?",
  );
  for (const member of members) {
    const person = seatIdentity(member);
    if (!person) throw Error('大群只接受已确认身份的 AI 窗口。');
    const prior = chosen.get(person);
    if (!prior) {
      chosen.set(person, member);
      continue;
    }
    const replace = explicit.has(identityKey(member));
    if (replace && explicit.has(identityKey(prior))) throw Error('同一位 AI 在大群里只能选择一个窗口。');
    const removed = replace ? prior : member;
    release.run(id, removed.actorId, removed.sessionKey);
    if (replace) chosen.set(person, member);
  }
}
