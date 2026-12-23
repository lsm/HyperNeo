import { neoSourcePlanAfter } from './source-plan.ts';
import type {
  NeoAsk,
  NeoPackCardSubject,
  NeoQuestion,
  NeoQuestionAnswer,
  NeoTodo,
} from '@hyperneo/shared/types/neo-ask';
import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { GoalRoundRepository } from '../../storage/repositories/goal-round-repository.ts';
import {
  type GoalQuestion,
  type GoalRound,
  GoalRoundRows,
} from '../../storage/repositories/goal-round-worker.ts';
import type { GoalStepRepository } from '../../storage/repositories/goal-step-repository.ts';
import {
  type GoalStep,
  type GoalStepReopen,
  GoalStepRows,
} from '../../storage/repositories/goal-step-worker.ts';
import type { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import type { SessionGoalRepository } from '../../storage/repositories/session-goal-repository.ts';
import { NEO_GOAL_CONFIRM } from './button-only-card.ts';
import { NEO_GOAL_QUESTION, NO_OPEN_ASK, neoGoalQuestionSubject } from './goal-question-card.ts';
import { requireDaemonCard } from './daemon-card-write.ts';
import { openHumanCard } from './human-card.ts';
import { type Job, JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import type { ReactiveDatabase } from '../../storage/reactive-database.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { GOAL_NEEDS_HUMAN, GOAL_STEP_SUBMIT, REFUSED_STEP } from '../goals/goal-round-admit.ts';
import type { GoalSinks } from '../goals/goal-round-actions.ts';
import type { GoalSink, GoalSinkReceipt, GoalStepSubmit } from '../goals/goal-steps.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import type { OperationCaller } from '../operations/registry.ts';
import type { Place } from '../drivers/types.ts';
import type { NeoTodoAddTarget } from './driver-work.ts';
import { type NeoTodoPack, neoTodoRepository } from './pack-contract.ts';

export const NEO_GOAL_STEP_REPORT = 'neo.goal.step.report';

type Invoke = (name: string, input: unknown, caller: OperationCaller) => Promise<OperationOutcome>;
type Settings = { askId: string; sessionId: string; target: NeoTodoAddTarget };
type Reads = {
  invoke: Invoke;
  todos: (askId: string) => Promise<readonly NeoTodo[]>;
  startPlace: (askId: string, target: NeoTodoAddTarget) => Place | null;
};
type Report = {
  stepId: string;
  revision: number;
  working: boolean;
  note: string;
  outcome?: 'done' | 'failed' | 'dropped';
  handoff?: string;
};

const caller = (sessionId?: string): OperationCaller => ({
  source: 'internal',
  role: 'neo',
  ...(sessionId ? { sessionId } : {}),
});

export function neoGoalStepId(todo: Pick<NeoTodo, 'check'> | null): string | null {
  const check = todo?.check;
  return check?.pack === 'core' &&
    check.kind === 'goal_step' &&
    typeof check.params.stepId === 'string'
    ? check.params.stepId
    : null;
}

export const neoGoalStepInstruction = (step: GoalStepSubmit) =>
  [
    `This todo is a step of a goal. First read goal.step.brief {stepId: "${step.stepId}"}: it says where the goal stands now. If the step no longer fits, file a failed handoff saying why.`,
    '',
    step.instruction,
    '',
    `End by calling goal.step.handoff {stepId: "${step.stepId}", outcome: "done" or "failed", handoff: "What was done, the evidence, what changed, what was learned, and what to do next."}.`,
  ].join('\n');

function settledAs(todo: NeoTodo): Report['outcome'] | null {
  if (todo.state === 'done') return 'done';
  if (todo.state === 'removed') return 'dropped';
  return todo.state === 'blocked' && todo.blockedBy === 'failure' ? 'failed' : null;
}

const todoHandoff = (todo: NeoTodo) =>
  [
    `The todo ended ${todo.state}${todo.blockedBy ? ` (${todo.blockedBy})` : ''}.`,
    ...[todo.reason, todo.blockedReason, todo.report, todo.evidence].filter(
      (line): line is string => !!line?.trim()
    ),
  ].join('\n');

function stepStatus(todo: NeoTodo): Omit<Report, 'stepId' | 'revision'> {
  const outcome = settledAs(todo);
  if (outcome) return { working: false, note: '', outcome, handoff: todoHandoff(todo) };
  if (todo.state === 'doing' || todo.state === 'todo')
    return { working: true, note: todo.state === 'doing' ? 'running' : 'queued' };
  return {
    working: false,
    note: todo.blockedReason ?? `${todo.state}${todo.blockedBy ? `: ${todo.blockedBy}` : ''}`,
  };
}

export function planNeoGoalStepReport(
  before: NeoTodo | null,
  after: NeoTodo,
  revision: number
): Report | null {
  const stepId = neoGoalStepId(after);
  if (!stepId) return null;
  const now = stepStatus(after);
  const was = before && stepStatus(before);
  if (was && was.outcome === now.outcome && was.working === now.working && was.note === now.note)
    return null;
  return { stepId, revision, ...now };
}

function bumpTodoReportRevision(db: Database, todoId: string): number {
  const { revision } = db
    .prepare('UPDATE neo_todos SET revision = revision + 1 WHERE id = ? RETURNING revision')
    .get(todoId) as { revision: number };
  return revision;
}

export type GoalStepReopenResult = { value: GoalStepReopen | null } | { reason: string };

export function reopenNeoGoalStep(
  db: Database,
  todo: NeoTodo,
  store: NeoMatterRepository,
  saved: string | null,
  changes?: Pick<ReactiveDatabase, 'notifyChange'>
): GoalStepReopenResult {
  const stepId = neoGoalStepId(todo);
  if (!stepId) return { value: null };
  const rows = new GoalStepRows(db, changes);
  const step = rows.get(stepId);
  const goal =
    step &&
    (db.prepare('SELECT status FROM neo_goals WHERE id = ?').get(step.goalId) as {
      status: string;
    } | null);
  if (!step || !goal) return { reason: 'not_found: the goal step or its goal no longer exists.' };
  if (goal.status === 'completed' || goal.status === 'archived')
    return { reason: 'goal_completed: this goal has finished.' };
  if (goal.status === 'paused') return { reason: 'goal_inactive: this goal is paused.' };
  const matter = store.getMatter(todo.askId);
  if (!matter) return { reason: 'not_found: no such matter.' };
  const problem = store.stepMandateProblem(todo.check, matter, saved);
  if (problem) return { reason: problem };
  const keepStatus = step.status === 'open' && !settledAs(todo);
  const filed = rows.filedHandoff(stepId);
  const revision = bumpTodoReportRevision(db, todo.id);
  const reopened = rows.saveStatus(
    stepId,
    {
      status: 'open',
      working: keepStatus && step.working,
      note: keepStatus ? step.note : '',
      outcome: null,
      handoff: null,
      reportRevision: revision,
      settledAt: null,
    },
    'neo'
  );
  if (!reopened) return { value: null };
  const { id, goalId, status, working, note, outcome, handoff, reportRevision, settledAt } = step;
  return {
    value: {
      step: { id, goalId, status, working, note, outcome, handoff, reportRevision, settledAt },
      filed,
      revision,
    },
  };
}

export function restoreNeoGoalStep(
  db: Database,
  reopen: GoalStepReopen,
  todo: NeoTodo | null,
  now: number,
  changes?: Pick<ReactiveDatabase, 'notifyChange'>
): void {
  const rows = new GoalStepRows(db, changes);
  const { step } = reopen;
  if (
    !rows.restoreReopen(reopen) ||
    step.status !== 'open' ||
    !todo ||
    neoGoalStepId(todo) !== step.id
  )
    return;
  const outcome = settledAs(todo);
  if (!outcome) return;
  rows.saveStatus(
    step.id,
    {
      status: 'settled',
      working: false,
      note: '',
      outcome,
      handoff: rows.filedHandoff(step.id)?.handoff ?? todoHandoff(todo),
      reportRevision: bumpTodoReportRevision(db, todo.id),
      settledAt: now,
    },
    'neo'
  );
}

export function queueNeoGoalStepReport(
  db: Database,
  before: NeoTodo | null,
  after: NeoTodo,
  revision: number
): void {
  const report = planNeoGoalStepReport(before, after, revision);
  if (!report) return;
  const filed = report.outcome ? new GoalStepRows(db).filedHandoff(report.stepId) : null;
  const payload = filed ? { ...report, handoff: filed.handoff } : report;
  new JobQueueRepository(db).enqueue({ queue: NEO_GOAL_STEP_REPORT, payload, maxRetries: 5 });
}

export function queueHeldGoalStepSubmits(
  jobs: JobQueueRepository,
  db: Database,
  ask: Pick<NeoAsk, 'goalId'> | null,
  resumed = false
): void {
  if (!ask?.goalId) return;
  for (const step of new GoalStepRows(db).held(ask.goalId)) {
    if (resumed && !step.note.startsWith('goal_inactive:')) continue;
    jobs.enqueue({
      queue: GOAL_STEP_SUBMIT,
      payload: { stepId: step.id, goalId: ask.goalId },
      priority: 1,
      maxRetries: 5,
    });
  }
}

export async function runNeoGoalStepReport(job: Job, invoke: Invoke) {
  const { stepId, revision, working, note, outcome: settled, handoff } = job.payload as Report;
  const report = {
    stepId,
    revision,
    working,
    note,
    ...(settled ? { outcome: settled, handoff } : {}),
  };
  const outcome = await invoke('goal.step.report', report, caller());
  if (outcome.kind !== 'completed') throw new Error(outcome.message);
  return outcome.value as Record<string, unknown>;
}

export const NEO_GOAL_ANSWER = 'neo.goal.answer';

type CardFacts = {
  question: GoalQuestion | null;
  round: GoalRound | null;
  refused: GoalStep | null;
  card: NeoQuestion | null;
  goal: SessionGoal | null;
  asks: readonly NeoAsk[];
  neo: string | undefined;
};
type CardPlan = {
  ask: NeoAsk | null;
  neo: string;
  question: GoalQuestion;
  observed: string | undefined;
  subject: NeoPackCardSubject | null;
  goal: SessionGoal;
  retired: NeoQuestion | null;
};
type CardDeps = {
  store: NeoMatterRepository;
  db: Database;
  rounds: GoalRoundRepository;
  steps: GoalStepRepository;
  goals: Pick<SessionGoalRepository, 'get'>;
  neoSession: () => string | undefined | Promise<string | undefined>;
};

export function planGoalCard(
  facts: CardFacts
): { value: CardPlan } | { reason: { skipped: string } } {
  const { question, round, refused, card, goal, asks } = facts;
  if (!question || !goal) return { reason: { skipped: 'gone' } };
  if (goal.status === 'completed' || goal.status === 'archived')
    return { reason: { skipped: 'finished' } };
  if (question.answeredAt !== null) return { reason: { skipped: 'answered' } };
  if (card && card.state !== 'retired') return { reason: { skipped: 'carded' } };
  const observed = question.purpose === 'confirm' ? round?.measure?.observed : undefined;
  if (question.purpose === 'confirm' && observed === undefined)
    throw new Error('No measured round to confirm');
  const neo = facts.neo ?? asks.at(-1)?.sessionId;
  if (!neo) throw new Error('No Neo session to ask the human');
  const ask = asks.find((item) => item.status === 'open') ?? null;
  const subject =
    observed === undefined ? neoGoalQuestionSubject(goal.title, question, round, refused) : null;
  return { value: { ask, neo, question, observed, subject, goal, retired: card } };
}

function currentCard(store: NeoMatterRepository, id: string): NeoQuestion | null {
  let card = store.getQuestion(id);
  while (card?.state === 'retired' && card.replacedBy) card = store.getQuestion(card.replacedBy);
  return card;
}

export function queueRetiredGoalCards(
  jobs: JobQueueRepository,
  db: Database,
  cardIds: readonly string[]
): void {
  const rows = new GoalRoundRows(db);
  for (const id of cardIds) {
    const question = rows.cardQuestion(id);
    if (question)
      jobs.enqueue({
        queue: GOAL_NEEDS_HUMAN,
        payload: { questionId: question.id },
        maxRetries: 5,
      });
  }
}

export type GoalCardSyncStore = {
  store: NeoMatterRepository;
  jobs: JobQueueRepository;
  db: Database;
  changed?: (goal: SessionGoal) => void;
  wakeQueue?: (goalId: string, resume: boolean) => void;
};

type GoalCardSyncStatus = SessionGoal['status'] | undefined;
type GoalCardSyncFact<Card> = Pick<GoalQuestion, 'id' | 'answeredAt'> & {
  card: Card | null;
  superseded?: boolean;
};

export function readGoalCardSyncFacts(
  goalId: string,
  status: GoalCardSyncStatus,
  { store, db }: GoalCardSyncStore,
  standardChanged: boolean
): GoalCardSyncFact<NeoQuestion>[] {
  if (!standardChanged && (!status || status === 'paused')) return [];
  return new GoalRoundRows(db)
    .questionsSince(goalId, Number.MAX_SAFE_INTEGER)
    .map(({ id, answeredAt, purpose }) => ({
      id,
      answeredAt,
      superseded: standardChanged && purpose === 'confirm',
      card:
        answeredAt === null && (standardChanged || status !== 'active')
          ? currentCard(store, id)
          : null,
    }));
}

export function planGoalCardSync<Card extends Pick<NeoQuestion, 'state'>>(
  status: GoalCardSyncStatus,
  facts: readonly GoalCardSyncFact<Card>[]
) {
  const pending = facts.filter((question) => question.answeredAt === null && !question.superseded);
  return {
    superseded: facts.flatMap(({ superseded, card }) =>
      superseded && card?.state === 'open' ? [card] : []
    ),
    open: status === 'active' ? pending.map(({ id }) => id) : [],
    retire:
      status === 'completed' || status === 'archived'
        ? pending.flatMap(({ card }) => (card?.state === 'open' ? [card] : []))
        : [],
  };
}

export type GoalCardSyncPlan = ReturnType<typeof planGoalCardSync<NeoQuestion>>;

export function applyGoalCardSync(
  { open, retire, superseded }: GoalCardSyncPlan,
  { store, jobs }: GoalCardSyncStore,
  now: number
): void {
  for (const card of superseded) store.retireQuestion(card, 'the goal standard changed', null, now);
  for (const card of retire) store.retireQuestion(card, 'the goal was stopped', null, now);
  for (const questionId of open)
    jobs.enqueue({ queue: GOAL_NEEDS_HUMAN, payload: { questionId }, maxRetries: 5 });
}

function createNeoGoalNeedsHuman(deps: CardDeps) {
  return (superpipe({})('neo.goal.needs.human') as PipelineAPI)
    .input(['job'])
    .pipe(
      async (job: Job): Promise<CardFacts> => {
        const question = await deps.rounds.question(
          (job.payload as { questionId: string }).questionId
        );
        const card = question && currentCard(deps.store, question.id);
        const needed = question?.answeredAt === null && (!card || card.state === 'retired');
        return {
          question,
          round: needed && question.roundId ? await deps.rounds.get(question.roundId) : null,
          refused:
            needed && question.id.startsWith(REFUSED_STEP)
              ? await deps.steps.get(question.id.slice(REFUSED_STEP.length))
              : null,
          card,
          goal: question && deps.goals.get(question.goalId),
          asks: question ? deps.store.listGoalMatters(question.goalId) : [],
          neo: needed ? await deps.neoSession() : undefined,
        };
      },
      'job',
      'facts'
    )
    .pipe(planGoalCard, 'facts', 'result:outcome')
    .pipe(
      ({ ask, neo, question, observed, subject, goal, retired }: CardPlan) => {
        const now = Date.now();
        const id = retired ? crypto.randomUUID() : question.id;
        return deps.store.inTransaction(() => {
          const rows = new GoalRoundRows(deps.db);
          if (observed !== undefined && rows.question(question.id)?.answeredAt !== null)
            return { skipped: 'superseded' };
          const open =
            ask ??
            deps.store.openMatter({
              id: crypto.randomUUID(),
              goalId: goal.id,
              sessionId: neo,
              projectId: null,
              originMessageId: null,
              title: goal.title,
              request: question.text,
              createdAt: now,
            });
          const text = `${goal.title}: ${question.text}`;
          const draft = {
            text: observed === undefined ? text : `${text}\n\n${observed}`,
            kind: observed === undefined ? ('reply' as const) : ('yesno' as const),
            options: null,
            multiple: false,
            noLabel: null,
            yesLabel: null,
            todos: [],
          };
          const cause =
            observed !== undefined ? NEO_GOAL_CONFIRM : subject ? NEO_GOAL_QUESTION : null;
          const card = cause
            ? requireDaemonCard({ ...draft, cause, ...(subject ? { subject } : {}) })
            : draft;
          if (retired) deps.store.reopenRetiredQuestion(retired, id, open.id, card, now);
          else openHumanCard(deps.store, id, open.id, card, now);
          return { carded: id };
        });
      },
      'outcome',
      'outcome'
    )
    .endAsync('outcome') as (job: Job) => Promise<Record<string, unknown>>;
}

export const runNeoGoalNeedsHuman = (job: Job, deps: CardDeps) =>
  createNeoGoalNeedsHuman(deps)(job);

export function queueNeoGoalAnswer(
  jobs: JobQueueRepository,
  db: Database,
  cardId: string,
  answer: NeoQuestionAnswer,
  answeredBy: 'button' | 'chat'
): void {
  const question = new GoalRoundRows(db).cardQuestion(cardId);
  if (question)
    jobs.enqueue({
      queue: NEO_GOAL_ANSWER,
      payload: {
        goalId: question.goalId,
        questionId: question.id,
        answer: [answer].flat().join('\n'),
        answeredBy,
      },
      maxRetries: 5,
    });
}

export async function runNeoGoalAnswer(job: Job, invoke: Invoke) {
  const outcome = await invoke('goal.answer', job.payload, caller());
  if (outcome.kind !== 'completed') throw new Error(outcome.message);
  return outcome.value as Record<string, unknown>;
}

type Submit = (step: GoalStepSubmit) => Promise<GoalSinkReceipt>;

export const neoAskStartPlace =
  (
    asks: Pick<NeoMatterRepository, 'listTodos'>,
    sessions: Pick<NeoTodoSessionRepository, 'readMany'>,
    packs: readonly { todos?: Pick<NeoTodoPack, 'repository'> }[]
  ) =>
  (askId: string, target: NeoTodoAddTarget): Place | null => {
    const repository = (place?: Place) =>
      neoTodoRepository(
        {
          check: null,
          named: null,
          target: (place ? { ...target, place } : target) as NeoTodoAddTarget,
        },
        packs,
        { ask: { id: askId } }
      );
    const named = repository();
    if (!named) return null;
    const todos = asks.listTodos(askId);
    const started = sessions.readMany(todos.map((todo) => todo.id));
    for (const todo of todos.toReversed()) {
      const earlier = started.get(todo.id)?.target;
      if (earlier?.verb === 'start' && earlier.place && repository(earlier.place) === named)
        return earlier.place;
    }
    return null;
  };

export function neoGoalSinks(asks: (goalId: string) => readonly NeoAsk[], reads: Reads): GoalSinks {
  return async (id, settings, goalId) => {
    const all = asks(goalId);
    const ask = all.find((item) => item.status === 'open') ?? all.at(-1);
    if (id !== 'neo.todo') return null;
    if (!ask)
      return {
        id,
        submit: async () => ({ reason: NO_OPEN_ASK }),
      };
    const { target } = settings as { target: NeoTodoAddTarget };
    return createNeoTodoSink({ askId: ask.id, sessionId: ask.sessionId, target }, reads);
  };
}

export function createNeoTodoSink(settings: Settings, reads: Reads): GoalSink {
  const startTarget = (): NeoTodoAddTarget => {
    const { target } = settings;
    const place =
      target?.verb === 'start' && !target.place && reads.startPlace(settings.askId, target);
    return place ? { ...target, place } : target;
  };
  const submit = (superpipe({})('neo.goal.step.submit') as PipelineAPI)
    .input(['step'])
    .pipe(
      async (step: GoalStepSubmit) => {
        const taken = (await reads.todos(settings.askId)).find(
          (todo) => neoGoalStepId(todo) === step.stepId
        );
        return taken ? { reason: { ref: taken.id } } : { value: step };
      },
      'step',
      'result:receipt'
    )
    .pipe(
      async (step: GoalStepSubmit) =>
        reads.invoke(
          'neo.todo.add',
          {
            askId: settings.askId,
            title: step.title,
            check: {
              pack: 'core',
              kind: 'goal_step',
              params: { stepId: step.stepId, doneWhen: step.doneWhen },
            },
            instruction: neoGoalStepInstruction(step),
            target: startTarget(),
            plan: step.plan,
            after: neoSourcePlanAfter(await reads.todos(settings.askId)),
          },
          caller(settings.sessionId)
        ),
      'receipt',
      'added'
    )
    .pipe(
      (added: OperationOutcome): GoalSinkReceipt => {
        if (added.kind !== 'completed') {
          if (added.code === 'execution_failed') throw new Error(added.message);
          return { reason: added.message };
        }
        const result = added.value as { ok: boolean; reason?: string; todo?: { id: string } };
        if (result.ok && result.todo) return { ref: result.todo.id };
        const reason = result.reason ?? 'neo.todo.add added no todo.';
        return reason.startsWith('ask_not_accepted') || reason.startsWith('goal_inactive:')
          ? { held: reason }
          : { reason };
      },
      'added',
      'receipt'
    )
    .endAsync('receipt') as Submit;
  return { id: 'neo.todo', submit };
}
