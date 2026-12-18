import superpipe, { type PipelineAPI } from 'superpipe';
import type { WorkTurnRepository } from '../../storage/repositories/work-turn-repository.ts';
import { resolveCompactionPolicy } from './session-policy.ts';
import type { WorkAdapter, WorkRef, WorkTurnFact } from '../drivers/types.ts';
import type { OperationOutcome } from '../operations/invoke.ts';

const CATCH_UP_TURNS = 500;

type Deps = {
  liveSince?: number;
  warn?(error: unknown): void;
  worker?(ref: WorkRef): Promise<Pick<WorkAdapter, 'compact' | 'status'> | undefined>;
  turns: {
    cursor(ref: WorkRef): string | null | Promise<string | null>;
    record: WorkTurnRepository['record'];
  };
  read(ref: WorkRef, cursor: string | null, limit?: number): Promise<OperationOutcome>;
};

export const readRecordableTurns = (outcome: OperationOutcome): WorkTurnFact[] => {
  if (outcome.kind !== 'completed') throw new Error(outcome.message);
  const reply = outcome.value as
    | { ok: true; value: { turns: WorkTurnFact[] } }
    | { ok: false; reason: string; detail: string };
  if (reply.ok) return reply.value.turns;
  if (reply.reason === 'unsupported' || reply.reason === 'not_found') return [];
  throw new Error(`${reply.reason}: ${reply.detail}`);
};

async function compactLatestTurn(ref: WorkRef, turn: WorkTurnFact, deps: Deps) {
  const policy = resolveCompactionPolicy('todoWorker', undefined);
  if (
    ref.adapter !== 'codex-desktop' ||
    ref.daemon ||
    !turn.complete ||
    turn.ended !== 'completed' ||
    !turn.inputs.length ||
    !turn.usage?.usageComplete ||
    deps.liveSince === undefined ||
    turn.endedAt < deps.liveSince ||
    !policy.ok ||
    !policy.value.turnEndTokens ||
    (turn.usage.context.last ?? 0) <= policy.value.turnEndTokens
  )
    return;
  const worker = await deps.worker?.(ref);
  if (!worker?.compact) return;
  const status = await worker.status?.(ref);
  if (
    !status?.ok ||
    status.value.status !== 'done' ||
    status.value.archived ||
    (await deps.turns.cursor(ref)) !== turn.cursor
  )
    return;
  void worker
    .compact(ref, { from: 'neo', caller: { source: 'internal', role: 'neo' } }, turn.id)
    .catch((error) => deps.warn?.(error));
}

const recordTurnBatch = (superpipe({})('neo.work.record-turns') as PipelineAPI)
  .input(['ref', 'deps', 'limit'])
  .pipe(
    async (ref: WorkRef, deps: Deps, limit?: number) =>
      deps.read(ref, await deps.turns.cursor(ref), limit),
    ['ref', 'deps', 'limit'],
    'read'
  )
  .pipe(readRecordableTurns, 'read', 'found')
  .pipe(
    async (ref: WorkRef, found: WorkTurnFact[], deps: Deps) => {
      const latest = found.at(-1);
      if (latest && latest.cursor !== (await deps.turns.cursor(ref))) {
        await deps.turns.record(ref, found);
        await compactLatestTurn(ref, latest, deps);
      }
      return found.length;
    },
    ['ref', 'found', 'deps'],
    'recorded'
  )
  .endAsync('recorded') as (ref: WorkRef, deps: Deps, limit?: number) => Promise<number>;

export async function recordWorkerTurns(ref: WorkRef, deps: Deps): Promise<void> {
  await recordTurnBatch(ref, deps);
}

export const planTurnCatchUp = <T extends { ref: WorkRef; lastActivityAt: number | null }>(
  workers: readonly T[],
  seen: ReadonlyMap<string, number>
) =>
  workers.filter(
    ({ ref, lastActivityAt }) =>
      lastActivityAt === null || seen.get(JSON.stringify(ref)) !== lastActivityAt
  );

export async function catchUpWorkerTurns(ref: WorkRef, deps: Deps): Promise<boolean> {
  return (await recordTurnBatch(ref, deps, CATCH_UP_TURNS)) < CATCH_UP_TURNS;
}

type CatchUpWorker = { ref: WorkRef; lastActivityAt: number | null };
type CatchUpDeps = Deps & {
  workers(finishedSince: number): Promise<CatchUpWorker[]>;
  seen: Map<string, number>;
  warn(error: unknown): void;
};

const catchUpSince = (now: number) => now - 24 * 60 * 60_000;

const seenAt = (caughtUp: boolean, lastActivityAt: number | null) =>
  caughtUp ? lastActivityAt : null;

export const catchUpTodoTurns = (superpipe({})('neo.work.catch-up-turns') as PipelineAPI)
  .input(['now', 'deps'])
  .pipe(catchUpSince, 'now', 'since')
  .pipe((since: number, deps: CatchUpDeps) => deps.workers(since), ['since', 'deps'], 'workers')
  .pipe(
    (workers: CatchUpWorker[], deps: CatchUpDeps) => planTurnCatchUp(workers, deps.seen),
    ['workers', 'deps'],
    'due'
  )
  .pipe(
    async (due: CatchUpWorker[], deps: CatchUpDeps) => {
      for (const { ref, lastActivityAt } of due) {
        const caughtUp = await catchUpWorkerTurns(ref, deps).catch((error) => {
          deps.warn(error);
          return false;
        });
        const seen = seenAt(caughtUp, lastActivityAt);
        if (seen !== null) deps.seen.set(JSON.stringify(ref), seen);
      }
    },
    ['due', 'deps'],
    'recorded'
  )
  .endAsync('recorded') as (now: number, deps: CatchUpDeps) => Promise<void>;
