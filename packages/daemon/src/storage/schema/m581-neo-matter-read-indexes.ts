import type { Database } from '../sqlite-compat.ts';

export function runMigration581(db: Database): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_neo_matters_open
    ON neo_matters(status) WHERE status = 'open';
    CREATE INDEX IF NOT EXISTS idx_neo_matters_parent
    ON neo_matters(parent_id) WHERE parent_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_neo_matters_recent
    ON neo_matters(updated_at, id)`);
}
