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
