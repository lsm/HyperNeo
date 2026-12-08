import type { Database } from '../sqlite-compat.ts';

export const NEO_PLAN_SIGNOFF_ROLLOUT = 'neo_plan_signoff_rollout';

export function migrationAppliedAt(db: Database, key: string): number | null {
  return (
    (
      db.prepare('SELECT applied_at AS at FROM migration_markers WHERE key = ?').get(key) as {
        at: number;
      } | null
    )?.at ?? null
  );
}
