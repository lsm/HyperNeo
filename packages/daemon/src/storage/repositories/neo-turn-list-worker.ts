import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

export const neoTurnLastShown = defineDbOp({
  name: 'neo.turnList.lastShown',
  mode: 'read',
  run: (db: Database, _args: null): number | null =>
    (
      db.prepare('SELECT shown_at AS shownAt FROM neo_turn_list WHERE id = 1').get() as
        | { shownAt: number }
        | undefined
    )?.shownAt ?? null,
});

export const neoTurnMarkShown = defineDbOp({
  name: 'neo.turnList.markShown',
  mode: 'write',
  run: (db: Database, at: number): void => {
    db.prepare(`INSERT INTO neo_turn_list (id, shown_at) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET shown_at = max(shown_at, excluded.shown_at)`).run(at);
  },
});
