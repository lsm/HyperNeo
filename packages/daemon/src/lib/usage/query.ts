import { z } from 'zod';
import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import {
  type UsageRange,
  usageLedgerReads,
} from '../../storage/repositories/usage-ledger-worker.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import type { WorkAdapter } from '../drivers/types.ts';
import { defineOperation, type OperationDefinition } from '../operations/registry.ts';
import { summarizeUsage, type UsageSummaryRow } from './summarize.ts';

export const UsageQueryInput = z.object({
  from: z.string().datetime(),
  to: z.string().datetime(),
  bucket: z.enum(['hour', 'day', 'week', 'month']).default('day'),
  groupBy: z.enum(['source', 'model', 'attribution']).default('source'),
});
export type UsageQuery = z.infer<typeof UsageQueryInput>;
export interface UsageQueryResult {
  rows: UsageSummaryRow[];
  unavailable: string[];
}

type UsageAdapter = Pick<WorkAdapter, 'id' | 'usageSource'>;

const sessionKey = (source: string, sessionId: string) => JSON.stringify([source, sessionId]);

const rank = (label: string) => (label === 'neo' ? 2 : label.startsWith('todo:') ? 1 : 0);

async function attribute(range: UsageRange, adapters: readonly UsageAdapter[]) {
  const labels = new Map(range.neo.map((sdk) => [sessionKey('claude', sdk), 'neo']));
  for (const adapter of adapters) {
    const usage = adapter.usageSource;
    const work = range.work.filter((row) => row.adapter === adapter.id);
    if (!usage || !work.length) continue;
    const ids = await usage.sessionIds?.(work.map((row) => row.id));
    for (const row of work) {
      const sessionId = ids ? ids.get(row.id) : row.id;
      if (!sessionId) continue;
      const key = sessionKey(usage.source, sessionId);
      const label = row.todoId ? `todo:${row.todoId}` : `worker:${adapter.id}`;
      const held = labels.get(key);
      if (!held || rank(label) > rank(held)) labels.set(key, label);
    }
  }
  return (row: { source: string; sessionId: string }) =>
    labels.get(sessionKey(row.source, row.sessionId)) ?? null;
}

export const queryUsage = (superpipe({})('usage.query') as PipelineAPI)
  .input(['db', 'adapters', 'query'])
  .pipe(
    (db: Database, query: UsageQuery) =>
      gatewayFor(db).call(usageLedgerReads, 'range', query.from, query.to),
    ['db', 'query'],
    'range'
  )
  .pipe(
    (range: UsageRange, adapters: readonly UsageAdapter[]) => attribute(range, adapters),
    ['range', 'adapters'],
    'attributionOf'
  )
  .pipe(
    (
      range: UsageRange,
      adapters: readonly UsageAdapter[],
      query: UsageQuery,
      attributionOf: Awaited<ReturnType<typeof attribute>>
    ): UsageQueryResult => ({
      rows: summarizeUsage(
        range.calls.map((call) => ({
          ...call,
          attribution: attributionOf(call),
        })),
        {
          bucket: query.bucket,
          groupBy: query.groupBy,
          compactions: range.compactions.map((c) => ({
            ...c,
            attribution: attributionOf(c),
          })),
        }
      ),
      unavailable: adapters.filter((adapter) => !adapter.usageSource).map((adapter) => adapter.id),
    }),
    ['range', 'adapters', 'query', 'attributionOf'],
    'result'
  )
  .endAsync('result') as (
  db: Database,
  adapters: readonly UsageAdapter[],
  query: UsageQuery
) => Promise<UsageQueryResult>;

const SummaryRow = z.object({
  bucket: z.string(),
  group: z.string(),
  calls: z.number(),
  uncachedInput: z.number(),
  cacheWrite: z.number().nullable(),
  cacheRead: z.number().nullable(),
  output: z.number(),
  reasoning: z.number().nullable(),
  cacheHitRate: z.number().nullable(),
  contextMedian: z.number().nullable(),
  contextP90: z.number().nullable(),
  compactions: z.number(),
  weightedInput: z.number(),
});

export function createUsageQueryOperation(
  db: () => Database,
  adapters: () => readonly UsageAdapter[]
): OperationDefinition {
  return defineOperation({
    name: 'usage.query',
    description:
      'Summarize model calls counted from each runtime’s own store, each call once, over [from, to) in hour, day, week or month buckets, grouped by source, model or attribution (todo:<id>, worker:<adapter>, neo, or human for a session no record claims). cacheWrite, cacheRead, reasoning and cacheHitRate are null when not reported. unavailable lists drivers with no usage source; their usage is unknown, not 0.',
    inputSchema: UsageQueryInput,
    resultSchema: z.object({
      rows: z.array(SummaryRow),
      unavailable: z.array(z.string()),
    }),
    policy: { safetyClass: 'read' },
    execute: (input) => queryUsage(db(), adapters(), input),
  });
}
