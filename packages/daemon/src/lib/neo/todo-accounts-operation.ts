import { neoToolDescription } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { todoAccountReads } from '../../storage/repositories/neo-todo-account-worker.ts';
import { workTurnRefKey } from '../../storage/repositories/work-turn-repository.ts';
import { WorkRefSchema, WorkTurnFactSchema } from '../drivers/types.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { admitNeoCaller, type Rejection } from './admission.ts';
import { neoTodoRepository, type NeoPack, type NeoTodoWorkAccount } from './pack-contract.ts';
import type { NeoService } from './service.ts';
import { NeoTodoSchema } from './todo-operations.ts';
import { continuesPreviousTurn, planTurnTodo, type TurnTodo } from './turn-todo.ts';

const inputSchema = z
  .object({
    since: z.number().int().nonnegative(),
    until: z.number().int().positive(),
  })
  .refine(({ since, until }) => since < until, 'until must follow since');
type Interval = z.infer<typeof inputSchema>;
type Facts = ReturnType<InstanceType<typeof todoAccountReads.Repository>['read']>;

const turnSchema = WorkTurnFactSchema.pick({
  id: true,
  startedAt: true,
  endedAt: true,
  usage: true,
}).extend({
  ref: WorkRefSchema,
  role: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
});
const resultSchema = z.object({
  ok: z.literal(true),
  rows: z.array(
    NeoTodoSchema.pick({ estimate: true }).extend({
      state: z.enum(['done', 'failed', 'removed']),
      todoId: z.string(),
      finishedAt: z.number().nullable(),
      kind: z.string().optional(),
      projectId: z.string().nullable(),
      repository: z.string().optional(),
      questionIds: z.array(z.string()),
      workers: z.array(WorkRefSchema),
      turns: z.array(turnSchema),
      usageComplete: z.boolean(),
      size: z.object({ files: z.number(), lines: z.number(), testLines: z.number() }).optional(),
      rework: z.record(z.string(), z.number()).optional(),
    })
  ),
  unattributedByAdapter: z.record(
    z.string(),
    z.object({ total: z.number(), withoutTodo: z.number(), share: z.number() })
  ),
});
type Result = z.infer<typeof resultSchema>;

function assembleAccounts(
  { since, until }: Interval,
  facts: Facts,
  packs: readonly NeoPack[]
): Result {
  const byTodo = new Map<string, z.infer<typeof turnSchema>[]>();
  const incompleteWorkers = new Set<string>();
  const stats = new Map<string, { total: number; withoutTodo: number }>();
  const byId = new Map(facts.accounts.map((account) => [account.todo.id, account]));
  const previous = new Map<string, TurnTodo | null>();
  for (const { ref, turn } of facts.turns) {
    const key = workTurnRefKey(ref);
    const assigned = planTurnTodo(
      turn,
      facts.attribution[key]!,
      continuesPreviousTurn(ref.adapter, turn) ? previous.get(key) : null
    );
    previous.set(key, assigned);
    if (assigned) {
      const account = byId.get(assigned.todo);
      if (account) {
        const { id, startedAt, endedAt, usage } = turn;
        const identity = account.identities[key];
        const turns = byTodo.get(assigned.todo) ?? [];
        turns.push({
          id,
          ref,
          startedAt,
          endedAt,
          usage,
          role: assigned.role,
          model: identity?.model ?? null,
          effort: identity?.effort ?? null,
        });
        byTodo.set(assigned.todo, turns);
      }
    } else {
      incompleteWorkers.add(key);
    }
    if (turn.endedAt >= since && turn.endedAt < until) {
      const counts = stats.get(ref.adapter) ?? { total: 0, withoutTodo: 0 };
      counts.total += 1;
      counts.withoutTodo += Number(!assigned);
      stats.set(ref.adapter, counts);
    }
  }

  return {
    ok: true,
    rows: facts.accounts.map(({ todo, projectId, questionIds, workers }) => {
      const turns = byTodo.get(todo.id) ?? [];
      const kind = todo.named?.workKind;
      const repository = projectId
        ? null
        : neoTodoRepository(todo, packs, { ask: { id: todo.askId }, todo });
      return {
        todoId: todo.id,
        state: todo.state === 'done' || todo.state === 'removed' ? todo.state : 'failed',
        finishedAt: todo.finishedAt,
        projectId,
        ...(repository ? { repository } : {}),
        ...(typeof kind === 'string' ? { kind } : {}),
        ...(todo.estimate ? { estimate: todo.estimate } : {}),
        questionIds,
        workers,
        turns,
        usageComplete:
          turns.length > 0 &&
          turns.every(({ usage }) => usage?.usageComplete === true) &&
          workers.every((ref) => !incompleteWorkers.has(workTurnRefKey(ref))),
      };
    }),
    unattributedByAdapter: Object.fromEntries(
      [...stats].map(([adapter, counts]) => [
        adapter,
        { ...counts, share: counts.withoutTodo / counts.total },
      ])
    ),
  };
}

async function addPackAccounts(
  result: Result,
  facts: Facts,
  packs: readonly NeoPack[]
): Promise<Result> {
  const extras = new Map<string, NeoTodoWorkAccount>();
  await Promise.all(
    packs.map(async (pack) => {
      if (!pack.readWorkAccounts) return;
      const todos = facts.accounts
        .map(({ todo }) => todo)
        .filter((todo) => todo.check?.pack === pack.id);
      if (!todos.length) return;
      for (const [id, account] of await pack.readWorkAccounts(todos)) extras.set(id, account);
    })
  );
  return { ...result, rows: result.rows.map((row) => ({ ...row, ...extras.get(row.todoId) })) };
}

export const readNeoTodoAccounts = (superpipe({})('neo.todo.accounts') as PipelineAPI)
  .input(['input', 'caller', 'service', 'gateway'])
  .pipe(
    (service: NeoService, caller: OperationCaller) =>
      admitNeoCaller(service, caller, 'neo.todo.accounts'),
    ['service', 'caller'],
    'result:outcome'
  )
  .pipe(
    (gateway: DbGateway, input: Interval) => gateway.call(todoAccountReads, 'read', input),
    ['gateway', 'input'],
    'facts'
  )
  .pipe((service: NeoService) => service.installedPacks(), 'service', 'packs')
  .pipe(assembleAccounts, ['input', 'facts', 'packs'], 'accounts')
  .pipe(addPackAccounts, ['accounts', 'facts', 'packs'], 'outcome')
  .endAsync('outcome') as (
  input: Interval,
  caller: OperationCaller,
  service: NeoService,
  gateway: DbGateway
) => Promise<Result | Rejection>;

export function createNeoTodoAccountsOperation(service: NeoService, gateway: DbGateway) {
  return defineOperation({
    name: 'neo.todo.accounts',
    description: neoToolDescription('neo.todo.accounts'),
    inputSchema,
    resultSchema: z.union([resultSchema, z.object({ ok: z.literal(false), reason: z.string() })]),
    policy: { safetyClass: 'read', roles: ['neo'] },
    execute: (input, caller) => readNeoTodoAccounts(input, caller, service, gateway),
  });
}
