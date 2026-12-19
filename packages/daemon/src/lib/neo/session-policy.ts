import type { Session } from '@hyperneo/shared';
import type { NeoBinding } from '@hyperneo/shared/types/neo-context';
import type { Database } from '../../storage/database.ts';
import { reserveBasedThreshold } from '../agent/context-tracker.ts';
import type { OperationCaller } from '../operations/registry.ts';
import { isMainNeoBinding } from './binding-roles.ts';

export const NEO_CLONE_PREFIX = 'neo:clone:';
export const NEO_NIGHTLY_PREFIX = 'neo:nightly:';

export const isNeoHelper = ({ cloneSessionId }: Pick<OperationCaller, 'cloneSessionId'>) =>
  !!cloneSessionId?.startsWith(NEO_CLONE_PREFIX);

export function neoNightlyParent(db: Pick<Database, 'getDatabase' | 'getSession'>, id: string) {
  if (!id.startsWith(NEO_NIGHTLY_PREFIX)) return null;
  const nightly = db.getSession(id);
  if (!nightly || nightly.status === 'ended' || nightly.status === 'archived') return null;
  const parent = nightly.parentSessionId;
  if (!parent || !isMainNeoBinding(neoCoordinatorBinding(db, parent))) return null;
  const root = db.getSession(parent);
  return root && root.status !== 'ended' && root.status !== 'archived' ? parent : null;
}

export function neoCloneParent(
  db: Pick<Database, 'getDatabase' | 'getSession'> | undefined,
  sessionId: string
): string | null {
  if (!sessionId.startsWith(NEO_CLONE_PREFIX) || !db) return null;
  const clone = db.getSession(sessionId);
  if (!clone || clone.status === 'ended' || clone.status === 'archived') return null;
  const parent = clone.parentSessionId;
  return parent && neoCoordinatorBinding(db, parent) ? parent : null;
}

export function neoRuntimeBinding(
  db: Pick<Database, 'getDatabase' | 'getSession'> | undefined,
  sessionId: string
): NeoBinding | null {
  const parent = db && (neoCloneParent(db, sessionId) ?? neoNightlyParent(db, sessionId));
  return neoCoordinatorBinding(db, parent ?? sessionId);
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
  session: Session
): number | undefined {
  return neoCoordinatorBinding(db, session.id) ? undefined : session.config.autoCompactPercent;
}

export function neoCompactionView<T extends Pick<Session, 'id' | 'config'>>(
  db: Database | undefined,
  session: T
): T {
  return neoCoordinatorBinding(db, session.id)
    ? { ...session, config: { ...session.config, autoCompactPercent: undefined } }
    : session;
}

export function neoSessionHardLimit(
  db: Database | undefined,
  sessionId: string,
  contextWindow: number | undefined
): number | undefined {
  if (!neoCoordinatorBinding(db, sessionId)) return undefined;
  const policy = resolveCompactionPolicy('neo', contextWindow);
  return policy.ok ? policy.value.hardLimitTokens : undefined;
}

export type CompactionRole = 'neo' | 'todoWorker';
export type CompactionLimits = { turnEndTokens: number; hardLimitTokens: number };

const COMPACTION_DEFAULTS: Record<CompactionRole, CompactionLimits> = {
  neo: { turnEndTokens: 150_000, hardLimitTokens: 300_000 },
  todoWorker: { turnEndTokens: 150_000, hardLimitTokens: 300_000 },
};

const TURN_END_NATIVE_SHARE = 0.9;

const positiveTokens = (value: number) => Number.isSafeInteger(value) && value > 0;

export function resolveCompactionPolicy(
  role: CompactionRole,
  contextWindow: number | undefined,
  overrides: Partial<CompactionLimits> = {}
): { ok: true; value: CompactionLimits } | { ok: false; reason: 'invalid_compaction_limits' } {
  const limits = { ...COMPACTION_DEFAULTS[role], ...overrides };
  if (
    !positiveTokens(limits.turnEndTokens) ||
    !positiveTokens(limits.hardLimitTokens) ||
    limits.turnEndTokens >= limits.hardLimitTokens
  )
    return { ok: false, reason: 'invalid_compaction_limits' };
  if (contextWindow === undefined || !positiveTokens(contextWindow))
    return { ok: true, value: limits };
  return {
    ok: true,
    value: {
      turnEndTokens: Math.min(
        limits.turnEndTokens,
        Math.floor(reserveBasedThreshold(contextWindow) * TURN_END_NATIVE_SHARE)
      ),
      hardLimitTokens: Math.min(limits.hardLimitTokens, contextWindow),
    },
  };
}
