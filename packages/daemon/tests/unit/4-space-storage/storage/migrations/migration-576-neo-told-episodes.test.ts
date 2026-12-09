import { describe, expect, it } from 'vitest';
import { runMigration559 } from '../../../../../src/storage/schema/m559-neo-turn-list.ts';
import { runMigration568 } from '../../../../../src/storage/schema/m568-neo-turn-told.ts';
import { runMigration576 } from '../../../../../src/storage/schema/m576-neo-told-episodes.ts';
import { Database } from '../../../../../src/storage/sqlite-compat.ts';

describe('runMigration576', () => {
  it('keeps legacy step episodes and supports a separate condition for the same subject', () => {
    const db = new Database(':memory:');
    try {
      runMigration559(db);
      runMigration568(db);
      db.exec(`
        INSERT INTO neo_turn_list VALUES (1, 30);
        INSERT INTO neo_turn_told VALUES ('shared', 10, 2), ('another', 25, 1);
      `);

      runMigration576(db);
      db.exec("INSERT INTO neo_turn_told VALUES ('todo.stalled', 'todo', 'shared', 12, 1, 20)");
      runMigration576(db);

      expect(db.prepare('SELECT * FROM neo_turn_told ORDER BY kind, id').all()).toEqual([
        {
          kind: 'neo.turn_list',
          subject_type: 'step',
          id: 'another',
          since: 25,
          times: 1,
          told_at: 30,
        },
        {
          kind: 'neo.turn_list',
          subject_type: 'step',
          id: 'shared',
          since: 10,
          times: 2,
          told_at: 30,
        },
        {
          kind: 'todo.stalled',
          subject_type: 'todo',
          id: 'shared',
          since: 12,
          times: 1,
          told_at: 20,
        },
      ]);
      expect(db.prepare('SELECT shown_at FROM neo_turn_list WHERE id = 1').get()).toEqual({
        shown_at: 30,
      });
    } finally {
      db.close();
    }
  });
});
