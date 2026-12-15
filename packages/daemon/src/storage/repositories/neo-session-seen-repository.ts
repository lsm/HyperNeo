import { WorkStatusSchema } from '../../lib/drivers/types.ts';
import type { NeoSessionSeen } from '../../lib/neo/session-watch.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

interface SeenChanges {
  removed: string[];
  changed: [string, NeoSessionSeen][];
}

export const updateNeoSessionSeen = defineDbOp({
  name: 'neo.sessionSeen.update',
  mode: 'write',
  run: (db: Database, { removed, changed }: SeenChanges): void => {
    const remove = db.prepare('DELETE FROM neo_session_seen WHERE session_key = ?');
    for (const key of removed) remove.run(key);
    const insert = db.prepare(
      `INSERT INTO neo_session_seen(session_key, listed, status, question, question_wait)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_key) DO UPDATE SET listed = excluded.listed, status = excluded.status,
         question = excluded.question, question_wait = excluded.question_wait`
    );
    for (const [key, seen] of changed)
      insert.run(key, seen.listed, seen.status, seen.question ?? null, seen.wait ?? null);
  },
});

export class NeoSessionSeenRepository {
  constructor(private readonly db: Database) {}

  list(): [string, NeoSessionSeen][] {
    const rows = this.db
      .prepare(
        'SELECT session_key AS key, listed, status, question, question_wait AS wait FROM neo_session_seen'
      )
      .all() as {
      key: string;
      listed: string;
      status: string;
      question: string | null;
      wait: number | null;
    }[];
    return rows.flatMap((row) => {
      const status = WorkStatusSchema.safeParse(row.status);
      return status.success
        ? [
            [
              row.key,
              {
                listed: row.listed,
                status: status.data,
                ...(row.question ? { question: row.question } : {}),
                ...(row.wait === null ? {} : { wait: row.wait }),
              },
            ],
          ]
        : [];
    });
  }

  update(changes: SeenChanges): Promise<void> {
    return gatewayFor(this.db).run(updateNeoSessionSeen, changes);
  }
}
