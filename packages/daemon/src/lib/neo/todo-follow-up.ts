import {
  fillPrompt,
  NEO_WORK_PLAN_CHECK,
  NEO_WORK_PLAN_CHECK_ATTEMPT,
  NEO_WORK_PLAN_CHECK_MANUAL,
} from '@hyperneo/prompts';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../agent/prompt-comparison.ts';
import type {
  NeoPlanAttempt,
  NeoPlanCheck,
  NeoPlanSubject,
  NeoQuestion,
  NeoTodo,
} from '@hyperneo/shared/types/neo-ask';
import type { NeoPlanSignoffPolicy, NeoTodoJudgement, NeoTodoPack } from './pack-contract.ts';
import type { NeoQuestionDraft } from '../../storage/repositories/neo-ask-todo-repository.ts';
import { HUMAN_QUESTION_DECLINE } from './card-policy.ts';
import { breakdownStepId, MAX_BREAKDOWN_STEPS } from './derived-id.ts';
import { neoImplementationKinds } from './todo-work.ts';
import { choiceCard } from './human-card.ts';
import { NEO_PLAN_SIGN, neoPlanSignoffLine } from './plan-signoff-text.ts';
import { neoJoinStatus, type NeoStatusLine } from './status-codes.ts';
import type { WorkRef } from '../drivers/types.ts';

export const NEO_PLAN_SIGNOFF = 'plan-signoff';

export type PlanFacts = {
  todo: NeoTodo;
  plan: boolean;
  managed?: boolean;
  steps: readonly NeoTodo[];
  cards: readonly NeoQuestion[];
  subject?: NeoPlanSubject | null;
};

type StepLink = Pick<NeoTodo, 'id' | 'state' | 'dependsOn'>;

export function livePlanSteps<T extends StepLink>(todoId: string, todos: readonly T[]): T[] {
  const dependents = new Map<string, string[]>();
  for (const step of todos) {
    if (step.state === 'removed') continue;
    for (const parent of step.dependsOn ?? []) {
      const children = dependents.get(parent);
      if (children) children.push(step.id);
      else dependents.set(parent, [step.id]);
    }
  }
  const reachable = new Set([todoId]);
  for (const id of reachable) {
    for (const child of dependents.get(id) ?? []) reachable.add(child);
  }
  reachable.delete(todoId);
  return todos.filter((step) => reachable.has(step.id));
}

export function neoRecordedPlanFacts(
  todo: NeoTodo,
  todos: readonly NeoTodo[],
  cards: readonly NeoQuestion[]
): PlanFacts {
  const plan = todo.plan === true && !(todo.planCheck && 'legacy' in todo.planCheck);
  return {
    todo,
    plan,
    steps: plan
      ? livePlanSteps(todo.id, todos)
      : todos.filter((step) => step.state !== 'removed' && step.dependsOn?.includes(todo.id)),
    cards: cards.filter((card) => card.todoId === todo.id),
  };
}

type WorkKindFacts = { plan?: boolean; named?: NeoTodo['named'] };

const neoTodoIsDesign = (todo: WorkKindFacts) =>
  todo.plan === true || todo.named?.workKind === 'design';

function requiredImplementationKind(todo: WorkKindFacts) {
  if (neoTodoIsDesign(todo)) return 'design';
  if (todo.named?.workKind === 'investigate') return 'investigate';
  return null;
}

const RECORD_NO_CHANGE =
  'If the findings require no change, pass this todo ID in neo.matter.settle noChangeNeeded and record the conclusion and why in outcome.';

export function neoFinishedFollowUpRemovalRefusal(todo: NeoTodo): string | null {
  if (todo.state !== 'done') return null;
  switch (requiredImplementationKind(todo)) {
    case 'design':
      return 'design_finished: add its implementation todo, or settle dropped if the human decides to stop.';
    case 'investigate':
      return `investigation_finished: add its implementation todo. ${RECORD_NO_CHANGE}`;
    default:
      return null;
  }
}

const implementsChange = (todo: WorkKindFacts, kinds: ReadonlySet<string>) =>
  !neoTodoIsDesign(todo) &&
  typeof todo.named?.workKind === 'string' &&
  kinds.has(todo.named.workKind);

function hasBreakdownImplementation(plan: NeoTodo, family: readonly NeoTodo[], steps: NeoTodo[]) {
  if (!plan.plan || !steps.length) return false;
  const ids = new Set(steps.filter((step) => !neoTodoIsDesign(step)).map((step) => step.id));
  return family.some(
    (job) =>
      job.state === 'done' &&
      job.breakdown?.planId === plan.id &&
      Array.from({ length: MAX_BREAKDOWN_STEPS }, (_, index) =>
        breakdownStepId(job.id, index)
      ).some((id) => ids.has(id))
  );
}

export function neoAskPlanGap(
  askId: string,
  family: readonly NeoTodo[],
  {
    todoId,
    noChangeNeeded = [],
    implementationKinds = neoImplementationKinds(),
  }: {
    todoId?: string;
    noChangeNeeded?: readonly string[];
    implementationKinds?: ReadonlySet<string>;
  } = {}
): { todo: NeoTodo; reason: string; action?: string } | null {
  const todos = family.filter((todo) => todo.askId === askId);
  for (const todo of todos) {
    if (todo.state !== 'done' || (todoId && todo.id !== todoId)) continue;
    const kind = requiredImplementationKind(todo);
    if (kind) {
      if (kind === 'investigate' && noChangeNeeded.includes(todo.id)) continue;
      const steps = family.filter(
        (step) => step.state !== 'removed' && step.dependsOn?.includes(todo.id)
      );
      if (
        steps.some((step) => implementsChange(step, implementationKinds)) ||
        hasBreakdownImplementation(todo, family, steps)
      )
        continue;
      const next =
        kind === 'design'
          ? 'If the human decides to stop, settle the matter as dropped.'
          : RECORD_NO_CHANGE;
      const action = `add an implementation todo with neo.todo.add after:[${JSON.stringify(todo.id)}]. ${next}`;
      const code = todo.plan ? 'successor_missing' : 'follow_up_missing';
      return {
        todo,
        action,
        reason: `${code}: Todo "${todo.title}" (${todo.id}): ${action}`,
      };
    }
    const reason = neoPlanRefusal(neoRecordedPlanFacts(todo, todos, []));
    if (reason) return { todo, reason };
  }
  return null;
}

export function samePlanSteps(ids: readonly string[], steps: readonly NeoTodo[]): boolean {
  const supplied = new Set(ids);
  return ids.length === steps.length && steps.every((step) => supplied.has(step.id));
}

const planHash = (value: unknown) =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');

type PlanStep = Pick<
  NeoTodo,
  'id' | 'title' | 'instruction' | 'doneWhen' | 'check' | 'dependsOn' | 'state'
>;

function neoPlanFingerprint(steps: readonly PlanStep[], scope: NeoPlanSubject['scope']): string {
  return planHash([
    scope,
    steps
      .toSorted((a, b) => a.id.localeCompare(b.id))
      .map(({ id, title, instruction, doneWhen, check, dependsOn }) =>
        planHash([id, title, instruction, doneWhen, check, (dependsOn ?? []).toSorted()])
      ),
  ]);
}

export function neoPlanSubject(todo: NeoTodo, steps: readonly NeoTodo[], revision: string | null) {
  const scope = todo.deliveryScope ?? 'implementation';
  return revision === null
    ? null
    : { revision, scope, fingerprint: neoPlanFingerprint(steps, scope) };
}

export const hasPlanSubject = ({ subject }: Pick<NeoQuestion, 'subject'>) =>
  !!subject && 'revision' in subject;

export function matchesPlanSubject(
  subject: NonNullable<NeoQuestion['subject']>,
  current?: NeoPlanSubject | null
) {
  return (
    'revision' in subject &&
    subject.revision === current?.revision &&
    subject.scope === current.scope &&
    subject.fingerprint === current.fingerprint
  );
}

function currentPlanCard(card: NeoQuestion, { steps, subject }: PlanFacts): boolean {
  return (
    samePlanSteps(card.todos, steps) && (!card.subject || matchesPlanSubject(card.subject, subject))
  );
}

export type PlanCheckScope = {
  delivery: {
    todoId: string;
    model: string | null;
    stepIds: string[];
    subject?: NeoPlanSubject;
  } | null;
  todo: { projectId: string | null } | null;
  doer: { ref: WorkRef; model?: string | null } | null;
};

type PlanCheckFacts = PlanCheckScope & {
  sender: string;
  ref: WorkRef;
  stepIds: string[];
  anotherModelUsable: boolean;
  verdict?: 'pass' | 'fail';
};

export type RecordedPlanCheck = Extract<NeoPlanCheck, { stepIds: string[] }>;
type PlanCheckWrite = { todoId: string; check: RecordedPlanCheck };
export type PlanCheckRefusal = {
  kind: 'rejected';
  reason:
    | 'no_check_delivery'
    | 'todo_gone'
    | 'checker_model_unknown'
    | 'doer_model_unknown'
    | `steps_differ: expected ${string}`
    | 'checker_is_doer'
    | 'same_model_as_doer'
    | 'steps_changed'
    | 'plan_check_attempt_closed';
};

export function decidePlanCheck({
  delivery,
  todo,
  doer,
  sender,
  ref,
  stepIds,
  anotherModelUsable,
  verdict,
}: PlanCheckFacts): { value: PlanCheckWrite } | { reason: PlanCheckRefusal } {
  const refuse = (reason: PlanCheckRefusal['reason']) => ({
    reason: { kind: 'rejected' as const, reason },
  });
  if (!delivery) return refuse('no_check_delivery');
  if (!todo) return refuse('todo_gone');
  const { model, stepIds: expected } = delivery;
  if (!model) return refuse('checker_model_unknown');
  if (doer && !doer.model) return refuse('doer_model_unknown');
  const supplied = new Set(stepIds);
  if (
    stepIds.length !== expected.length ||
    supplied.size !== expected.length ||
    !expected.every((id) => supplied.has(id))
  )
    return refuse(`steps_differ: expected ${expected.join(', ')}`);
  if (
    doer &&
    doer.ref.adapter === ref.adapter &&
    doer.ref.id === ref.id &&
    doer.ref.daemon === ref.daemon
  )
    return refuse('checker_is_doer');
  if (anotherModelUsable && model === doer?.model) return refuse('same_model_as_doer');
  return {
    value: {
      todoId: delivery.todoId,
      check: {
        session: sender,
        model,
        stepIds,
        anotherModelUsable,
        subject: delivery.subject,
        verdict,
      },
    },
  };
}

export function recordedPlanAttempt({
  planCheck,
}: Pick<NeoTodo, 'planCheck'>): NeoPlanAttempt | undefined {
  return planCheck && 'attempt' in planCheck ? planCheck.attempt : undefined;
}

export function currentPlanAttempt({ todo, subject }: PlanFacts): NeoPlanAttempt | undefined {
  const attempt = recordedPlanAttempt(todo);
  return attempt && matchesPlanSubject(attempt.key, subject) ? attempt : undefined;
}

export function currentPlanCheck(facts: PlanFacts): boolean {
  const { todo, steps, subject } = facts;
  const check = todo.planCheck;
  if (check && 'attempt' in check) return currentPlanAttempt(facts)?.outcome === 'pass';
  return (
    !!check &&
    !('legacy' in check) &&
    check.verdict !== 'fail' &&
    samePlanSteps(check.stepIds, steps) &&
    (!check.subject || matchesPlanSubject(check.subject, subject))
  );
}

const LIVE_PLAN_GAPS = {
  plan_steps_missing: 'Add the plan steps as dependent todos.',
  plan_check_missing:
    'Check the current plan steps with work.start role:check, then ask for sign-off with neo.question.ask signoff:true.',
  plan_signoff_missing: 'Ask the human to sign off on the current steps.',
} as const;

export type NeoLivePlanGap = keyof typeof LIVE_PLAN_GAPS;

function neoLivePlanGap(
  facts: PlanFacts,
  through: 'steps' | 'check' | 'signoff' = 'signoff'
): NeoLivePlanGap | null {
  const { todo, steps } = facts;
  if (!steps.length) {
    if (todo.deliveryScope !== 'design') return 'plan_steps_missing';
    return facts.managed && through === 'signoff' && !signedPlanCard(facts, true)
      ? 'plan_signoff_missing'
      : null;
  }
  if (through === 'steps') return null;
  if (!currentPlanCheck(facts)) return 'plan_check_missing';
  if (through === 'check') return null;
  return signedPlanCard(facts) ? null : 'plan_signoff_missing';
}

function signedPlanCard(facts: PlanFacts, requireSubject = false): boolean {
  return facts.cards.some((card) => {
    const picked = [card.answer].flat();
    return (
      card.cause === NEO_PLAN_SIGNOFF &&
      (!requireSubject || card.subject != null) &&
      card.state === 'answered' &&
      card.kind === 'choice' &&
      card.options?.length === 1 &&
      (card.subject ? card.answeredBy === 'button' : card.answeredBy !== null) &&
      picked.length === 1 &&
      picked[0] === card.options[0] &&
      currentPlanCard(card, facts)
    );
  });
}

/** @public */
export function neoPlanSigned(facts: PlanFacts, revision: string): boolean {
  const { todo, steps } = facts;
  const correctScope = todo.deliveryScope === 'design' ? steps.length === 0 : steps.length > 0;
  return (
    facts.plan &&
    correctScope &&
    signedPlanCard(
      {
        ...facts,
        subject: neoPlanSubject(todo, steps, revision),
      },
      true
    )
  );
}

/** @public */
export function neoPlanConsent(facts: PlanFacts, revision: string): boolean {
  const { todo, steps } = facts;
  if (!['todo', 'doing', 'blocked'].includes(todo.state) || todo.blockedBy === 'failure')
    return false;
  if (!neoPlanSigned(facts, revision)) return false;
  return (
    todo.deliveryScope === 'design' ||
    currentPlanCheck({ ...facts, subject: neoPlanSubject(todo, steps, revision) })
  );
}

export const signoffReviewOutdated = (card: NeoQuestion, review?: NeoStatusLine | null) =>
  card.cause === NEO_PLAN_SIGNOFF &&
  card.state === 'open' &&
  review !== undefined &&
  (review === null ||
    JSON.stringify(card.subject && 'revision' in card.subject ? card.subject.review : undefined) !==
      JSON.stringify(review.statusCodes));

export function signoffSubject(facts: PlanFacts, review?: NeoStatusLine) {
  const { steps, cards, subject } = facts;
  if (!facts.plan || !subject) return null;
  if (subject.scope === 'design' ? steps.length > 0 : !steps.length || !currentPlanCheck(facts))
    return null;
  if (
    cards.some(
      (card) =>
        card.cause === NEO_PLAN_SIGNOFF &&
        card.subject != null &&
        !signoffReviewOutdated(card, review) &&
        (card.state !== 'retired' || card.retiredReason?.startsWith(HUMAN_QUESTION_DECLINE)) &&
        currentPlanCard(card, facts)
    )
  )
    return null;

  return subject;
}

/** @public */
export function planNeoSignoffCard(
  facts: PlanFacts,
  policy: NeoPlanSignoffPolicy,
  manual: boolean,
  review?: NeoStatusLine
): NeoQuestionDraft | null {
  const subject = signoffSubject(facts, review);
  if (!subject) return null;
  const { todo, steps } = facts;
  const attempt = currentPlanAttempt(facts);
  const titles = new Map([todo, ...steps].map(({ id, title }) => [id, title]));
  const document = [
    policy.design,
    ...steps.map((step) =>
      [
        '## ' + step.title,
        step.instruction,
        'Done when ' + step.doneWhen,
        'Check ' + (step.check ? JSON.stringify(step.check) : 'none'),
        'After ' + (step.dependsOn ?? []).map((id) => titles.get(id) ?? id).join(', '),
      ].join('\n\n')
    ),
  ].join('\n\n');
  const line = neoPlanSignoffLine(manual, subject.scope === 'design').status;

  return {
    ...choiceCard(review ? neoJoinStatus([line, review.status]) : line, [NEO_PLAN_SIGN]),
    cause: NEO_PLAN_SIGNOFF,
    todoId: todo.id,
    todos: steps.map(({ id }) => id),
    retireWhen: policy.retireWhen,
    document,
    artifacts: policy.artifacts,
    subject: {
      ...subject,
      ...(attempt?.outcome === 'pass' ? { attempt: attempt.id } : {}),
      manual,
      ...(review ? { review: review.statusCodes } : {}),
    },
  };
}

/** @public */
export function neoPlanFrozen(
  before: readonly NeoTodo[],
  after: readonly (PlanStep & WorkKindFacts & Partial<Pick<NeoTodo, 'deliveryScope'>>)[],
  cards: readonly NeoQuestion[],
  implementationKinds: ReadonlySet<string> = neoImplementationKinds()
): string | null {
  const signed = Map.groupBy(
    cards.filter(
      (card) =>
        card.cause === NEO_PLAN_SIGNOFF && card.state === 'answered' && card.answeredBy === 'button'
    ),
    (card) => card.todoId
  );
  const updated = new Map(after.map((todo) => [todo.id, todo]));
  for (const plan of before) {
    if (
      !plan.plan ||
      !signed.has(plan.id) ||
      plan.state === 'removed' ||
      plan.blockedBy === 'failure'
    )
      continue;
    const next = updated.get(plan.id);
    const signedIds = new Set(signed.get(plan.id)?.flatMap((card) => card.todos));
    const signedSteps = before.filter((step) => step.state !== 'removed' && signedIds.has(step.id));
    const canAddImplementation =
      !signedSteps.some((step) => implementsChange(step, implementationKinds)) &&
      !hasBreakdownImplementation(plan, before, signedSteps);
    const frozenSteps = <T extends StepLink & WorkKindFacts>(todos: readonly T[]) =>
      plan.state === 'done'
        ? todos.filter(
            (step) =>
              step.state !== 'removed' &&
              (signedIds.has(step.id) ||
                (plan.deliveryScope !== 'design' &&
                  step.dependsOn?.includes(plan.id) &&
                  !(canAddImplementation && implementsChange(step, implementationKinds))))
          )
        : livePlanSteps(plan.id, todos);
    const steps = frozenSteps(before);
    const nextSteps = frozenSteps(after);
    const live = new Set(nextSteps.map(({ id }) => id));
    const retained =
      plan.state === 'done'
        ? before.filter(
            (step) =>
              live.has(step.id) ||
              (steps.includes(step) && updated.get(step.id)?.state !== 'removed')
          )
        : steps;
    if (
      !next ||
      (next.state === 'removed' && plan.state !== 'done') ||
      neoPlanFingerprint(retained, plan.deliveryScope ?? 'implementation') !==
        neoPlanFingerprint(nextSteps, next.deliveryScope ?? 'implementation')
    )
      return 'plan_step_signed: The signed plan and its steps are frozen.';
  }
  return null;
}

export function neoPlanRefusal(
  facts: PlanFacts,
  through: 'steps' | 'check' | 'signoff' = 'signoff'
): string | null {
  const { todo, plan, steps } = facts;
  if (!plan) {
    if (steps.length || !todo.producesFollowUp || todo.state !== 'done') return null;
    return `follow_up_missing: todo "${todo.title}" (${todo.id}) produces follow-up work and no todo follows it. Add each follow-up with neo.todo.add after:["${todo.id}"] (unstarted is fine) before settling done, or settle dropped.`;
  }
  if (todo.state === 'done') {
    if (steps.length || todo.deliveryScope === 'design') return null;
    return `successor_missing: plan "${todo.title}" (${todo.id}) is implementation-scoped and no step follows it. For a tracked design PR, check the breakdown todo. For another plan, add the next step with neo.todo.add after:["${todo.id}"] before settling done. Settle dropped if the human decides to stop.`;
  }
  if (
    facts.managed &&
    through === 'signoff' &&
    facts.subject &&
    neoPlanSigned(facts, facts.subject.revision)
  )
    return null;
  const gap = neoLivePlanGap(facts, through);
  if (facts.managed && gap === 'plan_signoff_missing')
    return 'plan_signoff_missing: Wait for the daemon to collect the plan signature.';
  if (gap === 'plan_check_missing' && (facts.managed || recordedPlanAttempt(todo)))
    return 'plan_check_missing: Wait for the daemon to check the current steps. To retry after a transient failure, use neo.plan.recheck.';
  return gap ? `${gap}: ${LIVE_PLAN_GAPS[gap]}` : null;
}

export type PlanCheckAttention = 'plan_check_running' | 'plan_check_failed' | 'plan_check_silent';

export function neoPlanAttention(
  facts: PlanFacts
): NeoLivePlanGap | PlanCheckAttention | 'signoff_open' | null {
  if (!facts.plan) return null;
  const gap = neoLivePlanGap(facts);
  if (gap === 'plan_check_missing' && recordedPlanAttempt(facts.todo)) {
    const outcome = currentPlanAttempt(facts)?.outcome;
    return outcome === 'fail'
      ? 'plan_check_failed'
      : outcome === 'silent'
        ? 'plan_check_silent'
        : 'plan_check_running';
  }
  if (
    gap === 'plan_signoff_missing' &&
    facts.cards.some(
      (card) =>
        card.cause === NEO_PLAN_SIGNOFF && card.state === 'open' && currentPlanCard(card, facts)
    )
  )
    return 'signoff_open';
  return gap;
}

export function neoPlanCompletion(facts: PlanFacts | null, judgement: NeoTodoJudgement) {
  if (
    facts?.plan &&
    !facts.managed &&
    !facts.steps.length &&
    judgement.state === 'done' &&
    judgement.completesStandalonePlan
  )
    return {};
  if (!facts) return {};
  const reason = neoPlanRefusal(facts);
  if (
    reason &&
    facts.managed &&
    facts.subject &&
    judgement.state === 'done' &&
    judgement.completesStandalonePlan
  )
    return {
      reason:
        'plan_merged_without_signoff: The design merged before this revision was signed. Start a new plan for the remaining work.',
      failed: true as const,
    };
  return { reason };
}

type PlanFactPacks = readonly { todos?: Pick<NeoTodoPack, 'planFacts'> }[];

export async function neoPackPlanFacts(
  todo: NeoTodo,
  steps: readonly NeoTodo[],
  packs: PlanFactPacks
): Promise<string[]> {
  const facts = await Promise.all(packs.map((pack) => pack.todos?.planFacts?.(todo, steps)));
  return facts.filter((fact): fact is string => !!fact);
}

/** @public */
export function neoPlanCheckBrief(
  todo: NeoTodo,
  steps: readonly NeoTodo[],
  scope: NeoPlanSubject['scope'],
  notes: string,
  facts: readonly string[],
  report?: { id: string; to: string }
): string {
  const plan = {
    scope,
    id: todo.id,
    title: todo.title,
    instruction: todo.instruction,
    doneWhen: todo.doneWhen,
    check: todo.check,
    artifacts: todo.artifacts ?? [],
    evidence: todo.evidence,
    steps: steps.map(({ id, title, instruction, dependsOn }) => ({
      id,
      title,
      instruction,
      dependsOn: dependsOn ?? [],
    })),
  };
  const reporting = report
    ? fillPrompt(NEO_WORK_PLAN_CHECK_ATTEMPT, {
        REPORT_TO: report.to,
        REPORT_ID: report.id,
      })
    : NEO_WORK_PLAN_CHECK_MANUAL;
  return [
    fillPrompt(NEO_WORK_PLAN_CHECK, { REPORTING: reporting }),
    JSON.stringify(plan, null, 2),
    ...facts,
    'Notes from Neo:',
    notes,
  ].join('\n\n');
}
