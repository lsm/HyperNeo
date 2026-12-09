import { neoCompactPercentFor, type Session } from '@hyperneo/shared';
import type { NeoBinding } from '@hyperneo/shared/types/neo-context';
import type { Database } from '../../storage/database.ts';

export const NEO_CLONE_PREFIX = 'neo:clone:';

export function neoCloneParent(
  db: Pick<Database, 'getDatabase'> | undefined,
  sessionId: string
): string | null {
  if (!sessionId.startsWith(NEO_CLONE_PREFIX) || !db) return null;
  const row = db
    .getDatabase()
    .prepare(
      "SELECT b.session_id AS id FROM sessions s JOIN neo_session_bindings b ON b.session_id = s.parent_id AND b.kind = 'neo' WHERE s.id = ?"
    )
    .get(sessionId) as { id: string } | null;
  return row?.id ?? null;
}

export function neoCoordinatorBinding(
  db: Pick<Database, 'getDatabase'> | undefined,
  sessionId: string
): NeoBinding | null {
  if (!sessionId.startsWith('neo:') || !db) return null;
  const row = db
    .getDatabase()
    .prepare(
      "SELECT session_id AS sessionId, concern_id AS projectId, kind FROM neo_session_bindings WHERE session_id = ? AND kind = 'neo'"
    )
    .get(sessionId) as NeoBinding | null;
  return row ?? null;
}

export function neoSessionCompactPercent(
  db: Database | undefined,
  session: Session,
  active: { model?: string; provider?: string } = session.config
): number | undefined {
  const preferences =
    db && neoCoordinatorBinding(db, session.id)
      ? db.getGlobalSettings().neo?.preferences
      : undefined;
  return preferences
    ? neoCompactPercentFor(preferences, active)
    : session.config.autoCompactPercent;
}
