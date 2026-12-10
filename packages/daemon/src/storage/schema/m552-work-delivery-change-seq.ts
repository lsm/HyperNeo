import type { Database } from '../sqlite-compat.ts';

export function runMigration552(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(work_delivery_inputs)').all() as { name: string }[];
  if (!columns.some((column) => column.name === 'change_seq'))
    db.exec('ALTER TABLE work_delivery_inputs ADD COLUMN change_seq INTEGER');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_work_delivery_inputs_change_seq
    ON work_delivery_inputs(change_seq)`);
}
