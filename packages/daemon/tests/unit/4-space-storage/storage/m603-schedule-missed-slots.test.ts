import { expect, test } from 'bun:test';
import { runMigration521 } from '../../../../src/storage/schema/m521-session-schedule-runs';
import { runMigration603 } from '../../../../src/storage/schema/m603-schedule-missed-slots';
import { Database } from '../../../../src/storage/sqlite-compat';

test('runMigration603 leaves historical missed counts unknown', () => {
  const db = new Database(':memory:');
  try {
    runMigration521(db);
    db.exec(`INSERT INTO session_schedule_runs (schedule_id, due_at, fired_at, outcome)
      VALUES ('legacy', 100, 101, 'skipped_busy'), ('legacy', 200, 203, 'fired')`);
    runMigration603(db);
    expect(
      db.prepare('SELECT due_at, missed_slots FROM session_schedule_runs ORDER BY id').all()
    ).toEqual([
      { due_at: 100, missed_slots: null },
      { due_at: 200, missed_slots: null },
    ]);
  } finally {
    db.close();
  }
});
