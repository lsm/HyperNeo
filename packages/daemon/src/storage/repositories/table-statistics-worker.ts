import type { DbGateway } from '../db-gateway/db-gateway.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';

export const refreshTableStatistics = defineDbOp({
  name: 'statistics.refresh',
  mode: 'write',
  run: (db, after: string): string | null => {
    const table = db
      .prepare(
        `SELECT name FROM pragma_table_list
          WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' AND name > ?
          ORDER BY name LIMIT 1`
      )
      .get(after) as { name: string } | null;
    if (!table) return null;
    db.exec('PRAGMA analysis_limit = 1000');
    db.exec(`ANALYZE main."${table.name.replaceAll('"', '""')}"`);
    return table.name;
  },
});

export async function refreshStatistics(db: DbGateway): Promise<void> {
  let table: string | null = '';
  while (table !== null) table = await db.run(refreshTableStatistics, table);
}
