import { neoAttentionRecordHelperReport } from '../../../src/storage/repositories/neo-attention-round-write.ts';
import { JobQueueRepository } from '../../../src/storage/repositories/job-queue-repository.ts';
import { briefNeoGoalRound } from '../../../src/lib/neo/attention/goal-round.ts';
import { createNeoAttentionRound } from '../../../src/lib/neo/attention/round.ts';
import { createNeoAttentionSweep } from '../../../src/lib/neo/attention/sweep.ts';
import { type NeoTurnChat, neoTurnEffects } from '../../../src/lib/neo/attention/turn-beat.ts';
import { gatewayFor } from '../../../src/storage/db-gateway/db-gateway.ts';
import type { NeoAskTodoRepository } from '../../../src/storage/repositories/neo-ask-todo-repository.ts';
import type { Database } from '../../../src/storage/sqlite-compat.ts';
import { readCodingTodoWorker } from '../../../src/lib/neo/packs/coding/worker-read.ts';
import { codingProjectIdentity } from '../../../src/lib/neo/packs/coding/project-cleanup.ts';
import { createNeoOperations as createCoreNeoOperations } from '../../../src/lib/neo/operations.ts';
import {
  createNeoService as createBareNeoService,
  neoPacksExtension,
} from '../../../src/lib/neo/packs/runtime.ts';
import type { NeoService } from '../../../src/lib/neo/service.ts';

export function createNeoService(...args: Parameters<typeof createBareNeoService>) {
  const service = createBareNeoService(...args);
  neoPacksExtension(service).schema?.(args[0].getDatabase());
  return service;
}

export function createNeoOperations(
  service: NeoService,
  register?: Parameters<typeof createCoreNeoOperations>[5]
) {
  return [
    ...service.packOperations,
    ...createCoreNeoOperations(
      service,
      codingProjectIdentity,
      readCodingTodoWorker,
      undefined,
      undefined,
      register
    ),
  ];
}

export function createNeoStepSweep(
  db: Database,
  store: NeoAskTodoRepository,
  sessionId: string,
  deps: Omit<Parameters<typeof createNeoAttentionSweep>[0], 'round'>,
  chat: NeoTurnChat = { posted: () => false, post: async () => true }
) {
  let now = 0;
  const helped: string[] = [];
  const goals = { rounds: [] as { goalId: string; text: string }[], running: new Set<string>() };
  const neo = { busy: false };
  const gateway = gatewayFor(db);
  const run = gateway.run.bind(gateway);
  const round = createNeoAttentionRound({
    sessions: deps.sessions,
    packs: deps.packs,
    limits: deps.limits,
    turns: neoTurnEffects(store, run, chat, deps.sessions),
    messages: async () => [],
    session: () => sessionId,
    busy: () => neo.busy,
    held: async () => [],
    runDbOp: run,
    now: () => now,
    named: () => {},
    goalRounds: {
      running: (id) => goals.running.has(id),
      start: async (item, commit) => {
        const plan = briefNeoGoalRound(item, store.listTodos(item.goal.id));
        if (await commit(sessionId, plan))
          goals.rounds.push({ goalId: item.goal.id, text: plan.message?.text ?? '' });
      },
    },
    clone: {
      state: () => ({ running: false, held: new Set(), free: () => true }),
      start: async (batch) => {
        const helperId = `neo:clone:test-${helped.push(batch.text)}`;
        const jobs = new JobQueueRepository(db);
        const todoIds = new Set(
          batch.consume.flatMap(({ version }) => {
            const attention = jobs.getJob(version.jobId)?.payload.neoAttention;
            return attention ? [(attention as { subject: { id: string } }).subject.id] : [];
          })
        );
        for (const todoId of todoIds)
          await run(neoAttentionRecordHelperReport, {
            ...batch,
            helperId,
            neoId: sessionId,
            todoId,
            needsNeo: false,
            text: `Helper: handled ${todoId}`,
            now,
          });
      },
    },
    failed: (error) => {
      throw error;
    },
  });
  const sweep = createNeoAttentionSweep({
    ...deps,
    round: (snapshot) => round.trigger('sweep', snapshot),
  });
  return Object.assign(
    (at: number) => {
      now = at;
      return sweep(at);
    },
    { helped, neo, goals }
  );
}
