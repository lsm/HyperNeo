import {
  findSameModel,
  NEO_COMPACTION_DEFAULTS,
  resolveCompactionLimits,
  type Session,
} from '@hyperneo/shared';
import type { NeoCompactionLimits, NeoModelPreference } from '@hyperneo/shared/types/settings';
import type { NeoBinding } from '@hyperneo/shared/types/neo-context';
import type { Database } from '../../storage/database.ts';
import type { OperationCaller } from '../operations/registry.ts';
import { isMainNeoBinding } from './binding-roles.ts';

export const NEO_CLONE_PREFIX = 'neo:clone:';
export const NEO_GOAL_PREFIX = 'neo:goal:';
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
  const child = sessionId.startsWith(NEO_CLONE_PREFIX) || sessionId.startsWith(NEO_GOAL_PREFIX);
  if (!child || !db) return null;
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

export function neoModelCompaction(
  preferences: NeoModelPreference | undefined,
  { model, provider }: { model?: string; provider?: string }
): NeoCompactionLimits | undefined {
  if (!preferences || !model || !provider) return undefined;
  const saved = [preferences, ...(preferences.fallbacks ?? [])].map((entry) => ({
    ...entry,
    id: entry.model,
    alias: entry.model,
  }));
  return findSameModel(saved, { model, provider })?.compaction;
}

export function neoSessionCompaction(
  db: Database | undefined,
  session: Pick<Session, 'id' | 'config'>
): NeoCompactionLimits | undefined {
  return db && neoCoordinatorBinding(db, session.id)
    ? neoModelCompaction(db.getGlobalSettings?.().neo?.preferences, session.config)
    : undefined;
}

export function neoSessionHardLimit(
  db: Database | undefined,
  session: Pick<Session, 'id' | 'config'>,
  contextWindow: number | undefined
): number | undefined {
  if (!neoCoordinatorBinding(db, session.id)) return undefined;
  const policy = resolveCompactionPolicy(
    'neo',
    contextWindow,
    neoSessionCompaction(db, session),
    session.config.provider
  );
  return policy.ok ? policy.value.hardLimitTokens : undefined;
}

export type CompactionRole = 'neo' | 'todoWorker';
export type CompactionLimits = { turnEndTokens: number; hardLimitTokens: number };

const COMPACTION_DEFAULTS: Record<CompactionRole, CompactionLimits> = {
  neo: NEO_COMPACTION_DEFAULTS,
  todoWorker: { turnEndTokens: 150_000, hardLimitTokens: 300_000 },
};

export const resolveCompactionPolicy = (
  role: CompactionRole,
  contextWindow: number | undefined,
  overrides: Partial<CompactionLimits> = {},
  providerId?: string
) =>
  resolveCompactionLimits(
    { ...COMPACTION_DEFAULTS[role], ...overrides },
    contextWindow,
    providerId
  );
