import { defineDbOp } from '../db-gateway/db-op.ts';

export const dueJobQueues = defineDbOp({
  name: 'jobs.dueQueues',
  mode: 'read',
  run(db, { queues, now }: { queues: string[]; now: number }): string[] {
    const rows = db
      .prepare(
        `SELECT CAST(request.value AS TEXT) AS name
       FROM json_each(?) AS request
       WHERE EXISTS (
         SELECT 1 FROM job_queue WHERE queue = request.value AND status = 'pending' AND run_at <= ?
       )`
      )
      .all(JSON.stringify(queues), now) as { name: string }[];
    return rows.map(({ name }) => name);
  },
});

export const hasPendingMessageSearchIndex = defineDbOp({
  name: 'search.pendingIndex',
  mode: 'read',
  run: (db) => Boolean(db.prepare('SELECT 1 FROM message_search_pending LIMIT 1').get()),
});

export const OPEN_ACTION_CARD = "state = 'open' AND action_json IS NOT NULL";

export const hasOpenActionCards = defineDbOp({
  name: 'neo.hasOpenActionCards',
  mode: 'read',
  run: (db) =>
    Boolean(db.prepare(`SELECT 1 FROM neo_questions WHERE ${OPEN_ACTION_CARD} LIMIT 1`).get()),
});

const RELEASE_PRESENCE_ROWID_LIMIT = 20_000;

const queuePresence = `SELECT 1 FROM neo_matters m JOIN neo_todos t ON t.matter_id = m.id
  WHERE m.status = 'open'
    AND (t.state IN ('todo', 'doing') OR (t.started_at IS NOT NULL AND t.blocked_by = 'waiting'))
  LIMIT 1`;

export const workerReleaseMissing = (scope = "''") => `NOT EXISTS (
  SELECT 1 FROM pack_facts f
  WHERE f.todo_id = s.todo_id AND f.pack = 'core' AND f.key = 'released' || ${scope}
    AND (json_extract(s.ref, '$.daemon') IS NULL
      OR json_extract(f.value_json, '$.kept') IS NOT 'remote_worker')
    AND (json_extract(s.ref, '$.adapter') IS NOT 'claude-desktop'
      OR json_extract(f.value_json, '$.kept') IS NOT 'manual_archive')
)`;

const releasePresence = `SELECT 1 WHERE CASE WHEN
  EXISTS (SELECT 1 FROM neo_todos WHERE rowid > ?1)
  OR EXISTS (SELECT 1 FROM work_started_sessions WHERE rowid > ?1)
  OR EXISTS (SELECT 1 FROM pack_facts WHERE rowid > ?1)
THEN 1 ELSE
  EXISTS (
    SELECT 1 FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
    WHERE t.state IN ('done', 'removed') AND s.ref IS NOT NULL
      AND ${workerReleaseMissing()}
  )
  OR EXISTS (
    SELECT 1 FROM work_started_sessions w
    WHERE w.kind = 'worker' AND (
      w.archived_at IS NULL OR EXISTS (
        SELECT 1 FROM pack_facts f
        WHERE f.todo_id = w.todo_id AND f.pack = 'core'
          AND f.key = 'release_pending:' || json_array(w.adapter, w.id)
      )
    )
  )
  OR EXISTS (
    SELECT 1 FROM pack_facts f JOIN neo_todos t ON t.id = f.todo_id
    WHERE f.pack = 'core' AND f.key GLOB 'prepared:*' AND t.state IN ('done', 'removed')
  )
END`;

export const neoTodoSweepPresence = defineDbOp({
  name: 'neo.todo.sweepPresence',
  mode: 'read',
  run: (db, kind: 'queue' | 'release') =>
    Boolean(
      kind === 'queue'
        ? db.prepare(queuePresence).get()
        : db.prepare(releasePresence).get(RELEASE_PRESENCE_ROWID_LIMIT)
    ),
});
