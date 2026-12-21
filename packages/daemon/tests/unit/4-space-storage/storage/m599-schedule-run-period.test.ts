import { expect, test } from 'bun:test';
import { runMigration521 } from '../../../../src/storage/schema/m521-session-schedule-runs';
import { runMigration599 } from '../../../../src/storage/schema/m599-schedule-run-period';
import { Database } from '../../../../src/storage/sqlite-compat';

test('runMigration599 leaves historical attempt periods unknown', () => {
  const db = new Database(':memory:');
  try {
    runMigration521(db);
    db.exec(`INSERT INTO session_schedule_runs (schedule_id, due_at, fired_at, outcome)
      VALUES ('legacy', 100, 101, 'skipped_busy'), ('legacy', 200, 203, 'fired')`);
    runMigration599(db);
    expect(
      db.prepare('SELECT due_at, period_at FROM session_schedule_runs ORDER BY id').all()
    ).toEqual([
      { due_at: 100, period_at: null },
      { due_at: 200, period_at: null },
    ]);
  } finally {
    db.close();
  }
});
