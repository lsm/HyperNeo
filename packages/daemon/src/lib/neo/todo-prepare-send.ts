import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import { WorkRefSchema, type WorkAdapter, type WorkRef } from '../drivers/types.ts';
import {
  compactBeforeReuse,
  planCleanWorker,
  WORKER_COMPACTION_TIMEOUT_MS,
  type WorkerReuseDecision,
} from '../drivers/worker-compaction.ts';
import { gitWorktreeProject } from '../drivers/worktree-project.ts';
import { Logger } from '../logger.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { remoteDaemons } from '../remote-daemons/registry.ts';
import type { WorkerCompact } from './todo-release.ts';

const log = new Logger('prepare-worker-send');
const Request = z.object({
  ref: WorkRefSchema.omit({ daemon: true }).strict(),
  sameMatter: z.boolean(),
  otherTodo: z.boolean(),
});
const Result = z.discriminatedUnion('action', [
  z.object({ action: z.literal('send') }),
  z.object({ action: z.literal('compacted'), turnId: z.string().optional() }),
  z.object({
    action: z.literal('fresh'),
    reason: z.enum(['other_ask', 'released', 'other_todo', 'cannot_compact', 'not_confirmed']),
    record: z.object({
      machine: z.string().nullable(),
      folder: z.string().nullable(),
      provider: z.string().nullable(),
      model: z.string().nullable(),
      effort: z.string().nullable(),
      preparation: z.boolean(),
    }),
  }),
]);
type Prepared = z.infer<typeof Result>;
type Facts = NonNullable<ReturnType<NeoTodoSessionRepository['cleanWorkerFacts']>>;
type Host = z.infer<typeof Request> & {
  record: Facts['record'];
  compact: WorkAdapter['compact'];
};

const prepare = (superpipe({})('work.prepareSend') as PipelineAPI)
  .input(['host', 'caller', 'yieldQueue'])
  .pipe(
    ({ sameMatter, otherTodo, record, compact }: Host) =>
      planCleanWorker({
        sameTodo: false,
        named: false,
        started: !!record,
        sameMatter,
        otherTodo,
        released: !!record?.releasedAt,
        canCompact: !!compact,
      }),
    'host',
    'decision'
  )
  .pipe(
    async (
      decision: WorkerReuseDecision,
      { ref, record, compact }: Host,
      caller: OperationCaller,
      yieldQueue?: () => void
    ): Promise<Prepared> => {
      if (!record || decision.action === 'send') return { action: 'send' };
      if (decision.action === 'compact') {
        yieldQueue?.();
        const confirmed = await compactBeforeReuse(
          { ref, sameMatter: true, compact },
          caller,
          (text, error) => log.warn(text, error)
        );
        if (confirmed) return { action: 'compacted', ...confirmed };
      }
      const { machine, folder, provider, model, effort, preparation } = record;
      return {
        action: 'fresh',
        reason: decision.action === 'fresh' ? decision.reason : 'not_confirmed',
        record: {
          machine,
          folder: folder && (await gitWorktreeProject(folder)),
          provider,
          model,
          effort,
          preparation: !!preparation,
        },
      };
    },
    ['decision', 'host', 'caller', 'yieldQueue'],
    'result'
  )
  .endAsync('result') as (
  host: Host,
  caller: OperationCaller,
  yieldQueue?: () => void
) => Promise<Prepared>;

export function createPrepareSendOperation(
  repository: () => NeoTodoSessionRepository,
  lookup: WorkerCompact
) {
  return defineOperation({
    name: 'work.prepareSend',
    description: 'Prepare a paired worker for its next todo on the worker host.',
    inputSchema: Request,
    resultSchema: Result,
    policy: { safetyClass: 'mutate', roles: [] },
    execute: async (input, caller) => {
      if (caller.source !== 'rpc' || caller.device?.kind !== 'daemon')
        throw new Error('Worker preparation requires a paired daemon.');
      const state = await repository().read('workerSendState', input.ref);
      return prepare(
        {
          ...input,
          record: state.record,
          otherTodo: state.otherTodo || input.otherTodo,
          compact: lookup(input.ref.adapter)?.compact,
        },
        caller
      );
    },
  });
}

export async function prepareWorkerSend(
  worker: WorkRef,
  facts: Facts | null,
  caller: OperationCaller,
  lookup?: WorkerCompact,
  yieldQueue?: () => void
): Promise<Prepared> {
  if (!facts || facts.named || facts.sameTodo) return { action: 'send' };
  const { daemon, ...ref } = worker;
  const input = { ref, sameMatter: facts.sameMatter, otherTodo: facts.otherTodo };
  if (!daemon)
    return prepare(
      { ...input, record: facts.record, compact: lookup?.(ref.adapter)?.compact },
      caller,
      yieldQueue
    );
  if (facts.sameMatter && !facts.otherTodo) yieldQueue?.();
  return Result.parse(
    await remoteDaemons.invoke(daemon, 'work.prepareSend', input, {
      timeoutMs: WORKER_COMPACTION_TIMEOUT_MS + 30_000,
    })
  );
}
