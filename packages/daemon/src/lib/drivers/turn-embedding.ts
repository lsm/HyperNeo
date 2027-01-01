import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import type { Database } from '../../storage/index.ts';
import type { AgentMemoryEmbedder } from '../../storage/repositories/agent-memory-transformers.ts';
import { jobEnqueueWrites } from '../../storage/repositories/job-enqueue-writes.ts';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import { mayHavePendingTurnVectors } from '../../storage/turn-vector-maintenance-worker.ts';
import { turnVectorWrites } from '../../storage/turn-vectors.ts';

type TurnVectorStorage = Pick<
  Database,
  'getDatabase' | 'readPendingTurnsAsync' | 'countPendingTurnsAsync'
>;

export const WORK_TURN_EMBED = 'work.turns.embed';
const TURN_BATCH = 32;
const TURN_EMBED_INTERVAL_MS = 30_000;
const TURN_EMBED_BUDGET_MS = 15_000;

export async function scheduleTurnEmbedding(queue: JobQueueRepository): Promise<void> {
  await gatewayFor(queue.db).call(jobEnqueueWrites, 'enqueueUniquePending', {
    queue: WORK_TURN_EMBED,
    payload: { scope: 'turns' },
    matchPayload: { scope: 'turns' },
    activeStatuses: ['pending'],
    runAt: Date.now() + TURN_EMBED_INTERVAL_MS,
  });
}

export async function embedPendingTurns(
  db: TurnVectorStorage,
  embedder: AgentMemoryEmbedder,
  budgetMs = TURN_EMBED_BUDGET_MS
): Promise<{ embedded: number; remaining: number }> {
  const started = Date.now();
  const tried = new Set<number>();
  let embedded = 0;
  for (;;) {
    const pending = (
      await db.readPendingTurnsAsync(embedder.model, embedder.dimensions, TURN_BATCH)
    ).filter((turn) => !tried.has(turn.id));
    for (const turn of pending) {
      tried.add(turn.id);
      const vector = Float32Array.from(await embedder.embedPassage(turn.text));
      await gatewayFor(db.getDatabase()).call(turnVectorWrites, 'save', {
        turn,
        model: embedder.model,
        vector,
        now: Date.now(),
      });
    }
    embedded += pending.length;
    if (pending.length === 0 || Date.now() - started >= budgetMs) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return {
    embedded,
    remaining: await db.countPendingTurnsAsync(embedder.model, embedder.dimensions),
  };
}

type ScheduledTurnVectorStorage = TurnVectorStorage & Pick<Database, 'waitForSdkMessageColumns'>;

async function embedTurnsWhenPending(
  db: ScheduledTurnVectorStorage,
  embedder: AgentMemoryEmbedder
) {
  await db.waitForSdkMessageColumns(undefined, false);
  const pending = await gatewayFor(db.getDatabase()).run(mayHavePendingTurnVectors, {
    model: embedder.model,
    dimensions: embedder.dimensions,
  });
  return pending ? embedPendingTurns(db, embedder) : { embedded: 0, remaining: 0 };
}

export const runTurnEmbedding = (superpipe({})('work-turn-embedding') as PipelineAPI)
  .input(['queue', 'db', 'embedder'])
  .pipe(scheduleTurnEmbedding, 'queue')
  .pipe(embedTurnsWhenPending, ['db', 'embedder'], 'result')
  .endAsync('result') as (
  queue: JobQueueRepository,
  db: ScheduledTurnVectorStorage,
  embedder: AgentMemoryEmbedder
) => Promise<{ embedded: number; remaining: number }>;
