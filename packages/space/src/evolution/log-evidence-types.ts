import type {
  CreateEvidenceRefParams,
  CreateEvolutionScopeParams,
  EvidenceRef,
  StructuredLogEvent,
  StructuredLogLevel,
} from '@hyperneo/shared';
import type { EvolutionRepository } from '../../../daemon/src/storage/repositories/evolution-repository.ts';
import type { SpaceRepository } from '../../../daemon/src/storage/repositories/space-repository.ts';

export interface LogEvidenceSubscription {
  scopeId: string;
  levels: StructuredLogLevel[];
  modules?: string[];
  patterns?: RegExp[];
}

export interface EvidenceWrites<T = unknown> {
  createEvidence(params: CreateEvidenceRefParams): T;
  updateEvidence(id: string, params: Pick<CreateEvidenceRefParams, 'summary' | 'metadata'>): T;
}

export interface LogEvidenceWrites extends EvidenceWrites {
  createScope(params: CreateEvolutionScopeParams): { id: string } | Promise<{ id: string }>;
}

export interface EvolutionLogEvidenceServiceDeps {
  writes?: LogEvidenceWrites;
  evolutionRepo: EvolutionRepository;
  spaceRepo?: Pick<SpaceRepository, 'listSpaces'>;
  subscriptions?: LogEvidenceSubscription[];
  dedupeWindowMs?: number;
  maxBufferedEvents?: number;
  subscriptionRefreshMs?: number;
  flushDelayMs?: number;
}

export type LogEvidenceRepository = EvolutionRepository & {
  findLatestEvidenceBySource?: (scopeId: string, sourceId: string) => EvidenceRef | null;
};

export interface DrainItem {
  event: StructuredLogEvent;
  subscriptions: LogEvidenceSubscription[];
  offset: number;
}
