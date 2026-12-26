import type { NeoAsk, NeoPlanAttempt, NeoPlanSubject } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  neoPlanCheckReads,
  neoPlanCheckWrites,
} from '../../storage/repositories/neo-plan-check-worker.ts';
import { StartWorkResultSchema } from '../drivers/work-operations.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import { getAvailableModels } from '../model-service.ts';
import { driverWorkCaller } from './driver-work.ts';
import { chooseLine } from './pack-selection.ts';
import { breakdownPolicy } from './plan-breakdown.ts';
import { currentPlanAttempt, currentPlanCheck, type PlanFacts } from './todo-follow-up.ts';
import type { NeoTodoRunnerDeps } from './todo-runner.ts';
import { planNeoWorkerName } from './worker-name.ts';
import type { NeoLine, NeoPack } from './pack-contract.ts';

const NEO_PLAN_CHECK_DEADLINE_MS = 30 * 60_000;

function planLine(
  {
    id,
    provider,
    effortLevels,
    codexReasoning,
    thinkingModes,
  }: ReturnType<typeof getAvailableModels>[number],
  routes: readonly NeoLine[]
) {
  const levels = thinkingModes === 'off' ? [] : (effortLevels ?? codexReasoning?.levels);
  const requested = routes.find(
    (line) => line.provider === provider && line.model === id && !line.harness && !line.daemon
  )?.effort;
  if (!levels) return { model: id, provider, effort: requested ?? 'medium' };
  const effort =
    requested &&
    (levels.some((level) => level === requested) || (requested === 'off' && !codexReasoning))
      ? requested
      : levels.includes('medium')
        ? 'medium'
        : levels.includes('high')
          ? 'high'
          : levels[0];
  return { model: id, provider, effort: effort === 'none' ? 'off' : (effort ?? 'off') };
}

export async function rankAvailableLines(
  kind: string,
  models: ReturnType<typeof getAvailableModels>,
  packs: readonly NeoPack[],
  model: string | null | undefined,
  projectId: string | null | undefined
) {
  const scope = { projectId: projectId ?? undefined };
  const routes = packs.find((pack) => pack.routeLines)?.routeLines?.(kind, scope) ?? [];
  const lines = models.filter((row) => row.available).map((row) => planLine(row, routes));
  const ranking = await chooseLine(
    packs,
    kind,
    lines.filter((line) => line.model !== model),
    scope
  );
  return { ...ranking, fallback: lines.find((line) => line.model === model) };
}

export async function planBreakdownLine(
  packs: readonly NeoPack[],
  projectId: string | null | undefined
) {
  const line = (
    await rankAvailableLines('plan-breakdown', getAvailableModels(), packs, null, projectId)
  ).ranked[0]?.line;
  return line?.effort ? { provider: line.provider, model: line.model, effort: line.effort } : null;
}

type CheckFacts = PlanFacts & { subject: NeoPlanSubject };
const unavailable = { accepted: false, reason: 'plan_check_unavailable' } as const;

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

type CheckerStart = { started: true } | { refused: string } | { uncertain: true };

function checkerStartResult(outcome: OperationOutcome): CheckerStart {
  if (outcome.kind === 'failed') {
    if (outcome.code !== 'execution_failed' && outcome.code !== 'invalid_result')
      return { refused: outcome.message || outcome.code };
    return { uncertain: true };
  }
  const result = StartWorkResultSchema.safeParse(outcome.value);
  if (!result.success) return { uncertain: true };
  if (result.data.ok) return { started: true };
  const { reason, detail, notSent } = result.data;
  return notSent || (reason !== 'unreachable' && reason !== 'not_delivered')
    ? { refused: detail || reason }
    : { uncertain: true };
}

export function createNeoPlanChecker(
  { store, write, invoke, attend, changed, workerNames }: NeoTodoRunnerDeps,
  packs: NeoTodoRunnerDeps['packs']
) {
  return (superpipe({})('neo.plan.check') as PipelineAPI)
    .input(['todoId', 'now', 'reason', 'sessionId', 'expectedAttempt'])
    .pipe(
      async (todoId: string, sessionId?: string, expectedAttempt?: string) => {
        const facts = await store.read('planCheckFacts', todoId, sessionId);
        if (!facts || (expectedAttempt && currentPlanAttempt(facts)?.id !== expectedAttempt))
          return { reason: unavailable };
        const { todo } = facts;
        const policy = breakdownPolicy(todo, packs());
        const ready = facts.steps.length && (await policy?.ready(todo));
        if (!ready || !('ready' in ready) || ready.revision !== facts.subject?.revision)
          return { reason: unavailable };
        return { value: facts };
      },
      ['todoId', 'sessionId', 'expectedAttempt'],
      'result:check'
    )
    .pipe(() => crypto.randomUUID(), 'check', 'id')
    .pipe(
      async (facts: CheckFacts, reason?: string) => {
        const attempt = currentPlanAttempt(facts);
        if (reason || !attempt?.outcome || attempt.outcome === 'pass') return reason;
        const applied = await write(neoPlanCheckReads, {
          method: 'settingsApplied',
          args: [facts.todo.askId, facts.todo.id, attempt.id],
        });
        return applied ? 'Plan settings applied' : undefined;
      },
      ['check', 'reason'],
      'retryReason'
    )
    .pipe(planNeoCheckAttempt, ['check', 'now', 'id', 'retryReason'], 'attempt')
    .pipe(
      async (facts: CheckFacts & { ask: NeoAsk }, attempt: NeoPlanAttempt | null) => {
        const { todo, ask } = facts;
        const brief =
          attempt?.outcome === null
            ? await breakdownPolicy(todo, packs())?.breakdownBrief?.(todo, attempt.key.revision)
            : undefined;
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
        let terminal = attempt ?? currentPlanAttempt(facts);
        let refusal = 'plan_check_not_retryable';
        if (attempt?.outcome === null) {
          const doer = (await write(neoPlanCheckReads, {
            method: 'doer',
            args: [todo.id],
          })) as ReturnType<InstanceType<typeof neoPlanCheckReads.Repository>['doer']>;
          const models = getAvailableModels();
          const alternate = await rankAvailableLines(
            'plan-check',
            models,
            packs(),
            doer?.model,
            ask.projectId
          );
          const identity = alternate.ranked[0]?.line ?? alternate.fallback;
          const adapter = 'hyperneo';
          const names = workerNames?.();
          const start = async () => {
            const naming = await names?.(adapter);
            return invoke(
              {
                ...driverWorkCaller({ originSessionId: ask.sessionId }),
                planCheckAttempt: attempt.id,
              },
              'work.start',
              {
                ...identity,
                adapter,
                role: 'check',
                todoId: todo.id,
                title: planNeoWorkerName(adapter, naming?.place, naming?.taken ?? []),
                message: brief ?? todo.title,
              }
            );
          };
          const dispatch = identity
            ? checkerStartResult(
                await (names ? names.withStart(adapter, undefined, start) : start())
              )
            : { refused: 'No usable checker model is available.' };
          if ('started' in dispatch) return { accepted: true };
          refusal = !identity
            ? 'plan_check_model_unavailable'
            : 'refused' in dispatch
              ? 'plan_check_start_refused'
              : 'plan_check_start_unconfirmed';
          if ('refused' in dispatch) {
            const silent = {
              ...attempt,
              outcome: 'silent' as const,
              notes: dispatch.refused,
              at: Date.now(),
            };
            if (
              await write(neoPlanCheckWrites, {
                method: 'updateAttempt',
                args: [todo.id, { attempt }, silent],
              })
            ) {
              terminal = silent;
              changed();
            }
          }
          const live = store.getCheckable(todo.id)?.planCheck;
          if (
            live &&
            'attempt' in live &&
            live.attempt.id === attempt.id &&
            (live.attempt.outcome === 'pass' || live.attempt.outcome === 'fail')
          )
            return { accepted: true };
        }
        if (terminal && (terminal.outcome === 'fail' || terminal.outcome === 'silent'))
          await attend({
            kind: 'plan.check_terminal',
            subject: { type: 'todo', id: todo.id },
            since: terminal.at ?? terminal.startedAt,
            facts: {
              wakeKey: terminal.id,
              text: `plan_check_${terminal.outcome === 'fail' ? 'failed' : 'silent'}: ${todo.title} (${todo.id}). ${terminal.notes ?? ''} For a settings change, use pack.preferences.ask with this todoId. Applying it retries the check. For a transient failure, retry with neo.plan.recheck.`,
            },
          });
        return { accepted: false, reason: refusal };
      },
      ['check', 'attempt'],
      'check'
    )
    .endAsync('check') as (
    todoId: string,
    now: number,
    reason?: string,
    sessionId?: string,
    expectedAttempt?: string
  ) => Promise<{ accepted: true } | { accepted: false; reason: string }>;
}
