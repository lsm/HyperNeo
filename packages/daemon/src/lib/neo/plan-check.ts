import type { NeoAsk, NeoPlanAttempt, NeoPlanSubject } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  neoPlanCheckReads,
  neoPlanCheckWrites,
} from '../../storage/repositories/neo-plan-check-worker.ts';
import { getAvailableModels } from '../model-service.ts';
import { driverWorkCaller } from './driver-work.ts';
import { chooseLine } from './pack-selection.ts';
import { breakdownPolicy } from './plan-breakdown.ts';
import { currentPlanAttempt, currentPlanCheck, type PlanFacts } from './todo-follow-up.ts';
import type { NeoTodoRunnerDeps } from './todo-runner.ts';
import type { NeoPack } from './pack-contract.ts';

const NEO_PLAN_CHECK_DEADLINE_MS = 30 * 60_000;

export async function rankPlanCheckAlternates(
  models: ReturnType<typeof getAvailableModels>,
  packs: readonly NeoPack[],
  model: string | null | undefined,
  projectId: string | null | undefined
) {
  return chooseLine(
    packs,
    'plan-check',
    models
      .filter(({ available, id }) => available && id !== model)
      .map(({ id, provider, effortLevels }) => ({
        model: id,
        provider,
        effort: effortLevels?.includes('medium') ? 'medium' : (effortLevels?.[0] ?? 'medium'),
      })),
    { projectId: projectId ?? undefined }
  );
}

type CheckFacts = PlanFacts & { subject: NeoPlanSubject };
const unavailable = { accepted: false, reason: 'plan_check_unavailable' } as const;
const notRetryable = { accepted: false, reason: 'plan_check_not_retryable' } as const;

function planNeoCheckAttempt(
  facts: CheckFacts,
  now: number,
  id: string,
  reason?: string
): NeoPlanAttempt | null {
  const attempt = currentPlanAttempt(facts);
  if (reason ? !attempt?.outcome : currentPlanCheck(facts)) return null;
  if (!reason && attempt) {
    if (attempt.outcome || now - attempt.startedAt < NEO_PLAN_CHECK_DEADLINE_MS) return null;
    return {
      ...attempt,
      outcome: 'silent',
      notes: 'No verdict arrived within 30 minutes.',
      at: now,
    };
  }
  return {
    id,
    n: (attempt?.n ?? 0) + 1,
    key: facts.subject,
    startedAt: now,
    outcome: null,
    notes: null,
    at: null,
    ...(reason ? { reason } : {}),
  };
}

export function createNeoPlanChecker(
  { store, write, invoke, attend, changed }: NeoTodoRunnerDeps,
  packs: NeoTodoRunnerDeps['packs']
) {
  return (superpipe({})('neo.plan.check') as PipelineAPI)
    .input(['todoId', 'now', 'reason', 'sessionId'])
    .pipe(
      async (todoId: string, sessionId?: string) => {
        const todo = store.getCheckable(todoId);
        const ask = todo && store.getAsk(todo.askId);
        if (
          !todo?.plan ||
          !ask ||
          todo.approvedAt === null ||
          todo.blockedBy === 'failure' ||
          todo.deliveryScope === 'design' ||
          (sessionId !== undefined && ask.sessionId !== sessionId)
        )
          return { reason: unavailable };
        const facts = store.planFacts(todo);
        const policy = breakdownPolicy(todo, packs());
        const ready = facts.steps.length && (await policy?.ready(todo, 'after-merge'));
        if (!ready || !('ready' in ready) || ready.revision !== facts.subject?.revision)
          return { reason: unavailable };
        return { value: { ...facts, ask } };
      },
      ['todoId', 'sessionId'],
      'result:check'
    )
    .pipe(() => crypto.randomUUID(), 'check', 'id')
    .pipe(planNeoCheckAttempt, ['check', 'now', 'id', 'reason'], 'attempt')
    .pipe(
      async (facts: CheckFacts & { ask: NeoAsk }, attempt: NeoPlanAttempt | null) => {
        const { todo, ask } = facts;
        if (attempt) {
          if (
            !(await write(neoPlanCheckWrites, {
              method: 'updateAttempt',
              args: [todo.id, todo.planCheck, attempt],
            }))
          )
            return { accepted: false, reason: 'plan_check_changed' };
          changed();
        }
        if (attempt?.outcome === null) {
          const doer = (await write(neoPlanCheckReads, {
            method: 'doer',
            args: [todo.id],
          })) as ReturnType<InstanceType<typeof neoPlanCheckReads.Repository>['doer']>;
          const models = getAvailableModels();
          const alternate = await rankPlanCheckAlternates(
            models,
            packs(),
            doer?.model,
            ask.projectId
          );
          const fallback = models.find(({ id, available }) => available && id === doer?.model);
          const line = alternate.ranked[0]?.line;
          const identity =
            line ??
            (fallback && {
              provider: fallback.provider,
              model: fallback.id,
              effort: fallback.effortLevels?.[0] ?? 'medium',
            });
          if (identity)
            await invoke(
              {
                ...driverWorkCaller({ originSessionId: ask.sessionId }),
                planCheckAttempt: attempt.id,
              },
              'work.start',
              {
                ...identity,
                adapter: 'hyperneo',
                role: 'check',
                todoId: todo.id,
                title: 'Check the plan',
                message:
                  breakdownPolicy(todo, packs())?.breakdownBrief?.(todo, attempt.key.revision) ??
                  todo.title,
                checkPlan: true,
              }
            );
          return { accepted: true };
        }
        const terminal = attempt ?? currentPlanAttempt(facts);
        if (terminal && (terminal.outcome === 'fail' || terminal.outcome === 'silent'))
          await attend({
            kind: 'plan.check_terminal',
            subject: { type: 'todo', id: todo.id },
            since: terminal.at ?? terminal.startedAt,
            facts: {
              wakeKey: terminal.id,
              text: `plan_check_${terminal.outcome === 'fail' ? 'failed' : 'silent'}: ${todo.title} (${todo.id}). ${terminal.notes ?? ''} For a transient failure, retry with neo.plan.recheck.`,
            },
          });
        return notRetryable;
      },
      ['check', 'attempt'],
      'check'
    )
    .endAsync('check') as (
    todoId: string,
    now: number,
    reason?: string,
    sessionId?: string
  ) => Promise<{ accepted: true } | { accepted: false; reason: string }>;
}
