import superpipe, { type PipelineAPI } from 'superpipe';
import { interruptedTodoStart, readTodoStartRecovery } from './neo-todo-start-recovery.ts';
import { isDeepStrictEqual } from 'node:util';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { NeoStepRead } from '../../lib/neo/attention/sweep.ts';
import type { NeoAttentionEvent } from '../../lib/neo/attention/decide.ts';
import { hasPendingTodoDecision } from '../../lib/neo/proposal.ts';
import { neoPlanAttention } from '../../lib/neo/todo-follow-up.ts';
import {
  neoTodoStartRefusal,
  neoTodoStartRouting,
  neoTodoWaitReason,
} from '../../lib/neo/todo-start-gate.ts';
import { isNeoCardWait, isNeoTodoWorking, neoTodoCovered } from '../../lib/neo/todo-state.ts';
import { NeoTurnReportReceipts } from '../../lib/neo/turn-report-receipts.ts';
import {
  type FollowThroughIncident,
  preserveFollowThroughStatus,
  type TurnQuestionStage,
  turnQuestionStage,
} from '../../lib/work-queue/follow-through.ts';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import {
  markWorkUnusable,
  supersededWorkerSql,
  fenceSupersededWorker,
  readStartedIdentity,
  readReleaseState,
  readStartedWork,
  readCleanWorkerRecord,
  readSendRecord,
  readSameMatterWorkers,
  recordWorkRelease,
  recordStartedWork,
  claimTodoWorker,
  unclaimTodoWorker,
} from './work-started-sessions-worker.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { NeoAsk, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import type { WorkRef, WorkStatus, WorkTurnQuestion } from '../../lib/drivers/types.ts';
import {
  neoTargetForStorage,
  type DriverSent,
  type NeoDriverTarget,
  type readDriverOutcome,
} from '../../lib/neo/driver-work.ts';
import type { OperationOutcome } from '../../lib/operations/invoke.ts';
import { recordWorkerStatus } from './neo-worker-status-write.ts';
import type { NeoWorkDriverReceipt } from '@hyperneo/shared/types/neo-snapshot';
import type { Database } from '../sqlite-compat.ts';
import { NeoAskTodoRepository } from './neo-ask-todo-repository.ts';
import { readOtherReleases, releaseReuseFacts } from './neo-matter-input-worker.ts';
import { WorkDeliveryInputRepository } from './work-delivery-input-repository.ts';
import { NeoDriverSessionRows } from './neo-driver-session-rows.ts';

export function neoSafeSessionLink(
  link: string | null | undefined,
  remote: boolean
): string | null {
  if (!link || [...link].some((char) => char <= ' ' || char === '\\')) return null;
  if (/^(codex|claude|ghapp):\/\//.test(link)) return link;
  if (remote) return /^https?:\/\//.test(link) ? link : null;
  return /^\/(?!\/)/.test(link) ? link : null;
}

type StoredLinks = {
  target?: string | null;
  ref: string | null;
  link: string | null;
  remote: string | null;
};

type NeoStepFactsOptions = { includeFinishedAsks?: boolean; inbox?: boolean };

function storedRefForms({ adapter, id, daemon }: WorkRef): [string, string] {
  return daemon
    ? [JSON.stringify({ adapter, id, daemon }), JSON.stringify({ adapter, daemon, id })]
    : [JSON.stringify({ adapter, id }), JSON.stringify({ adapter, id })];
}

function sessionLinks(row: StoredLinks | null | undefined) {
  const ref: WorkRef | null = row?.ref
    ? JSON.parse(row.ref)
    : row?.target
      ? (JSON.parse(row.target).ref ?? null)
      : null;
  const claude = ref?.adapter === 'claude-desktop';
  const local = neoSafeSessionLink(row?.link, !!ref?.daemon);
  const remote = claude ? null : neoSafeSessionLink(row?.remote, true);
  return {
    worker: ref ? workerIdentity(ref, null) : null,
    link:
      (claude && !local?.startsWith('claude://') ? null : local) ??
      remote ??
      (ref?.adapter === 'hyperneo' && !ref.daemon ? `/session/${ref.id}` : null),
    remoteLink: remote?.startsWith('https://') ? remote : null,
  };
}

export const neoWorkerKey = (ref: WorkRef | null | undefined) =>
  ref ? `${ref.adapter}:${ref.id}${ref.daemon ? `@${ref.daemon}` : ''}` : null;

const LIVE_TODO_STATES = ['todo', 'doing', 'blocked'];

const awaitsFirstWorker = (todo: NeoTodo | null, ref: WorkRef | null) =>
  todo?.state === 'todo' && todo.startedAt === null && !ref
    ? { value: todo }
    : { reason: undefined };

const bindStartedTodo = (superpipe({})('work.start.bind-todo') as PipelineAPI)
  .input(['db', 'sessions', 'todoId', 'ref', 'now'])
  .pipe(
    (db: Database, todoId: string) => new NeoAskTodoRepository(db).getTodo(todoId),
    ['db', 'todoId'],
    'todo'
  )
  .pipe(
    (sessions: NeoTodoSessionRepository, todoId: string) => sessions.readRef(todoId),
    ['sessions', 'todoId'],
    'bound'
  )
  .pipe(awaitsFirstWorker, ['todo', 'bound'], 'result:outcome')
  .pipe(
    (
      db: Database,
      sessions: NeoTodoSessionRepository,
      todo: NeoTodo,
      ref: WorkRef,
      now: number
    ) => {
      sessions.bind(todo.id, ref, now);
      new NeoAskTodoRepository(db).updateTodo(todo, { state: 'doing', startedAt: now }, now);
    },
    ['db', 'sessions', 'outcome', 'ref', 'now'],
    'outcome'
  )
  .end('outcome') as (
  db: Database,
  sessions: NeoTodoSessionRepository,
  todoId: string,
  ref: WorkRef,
  now: number
) => void;

export class NeoTodoSessionRepository extends NeoDriverSessionRows {
  read<K extends (typeof neoTodoSessionReads.methods)[number]>(
    method: K,
    ...args: Parameters<NeoTodoSessionRepository[K]>
  ): Promise<ReturnType<NeoTodoSessionRepository[K]>> {
    return gatewayFor(this.db).call(neoTodoSessionReads, method, ...(args as never)) as Promise<
      ReturnType<NeoTodoSessionRepository[K]>
    >;
  }

  write<K extends (typeof neoTodoSessionWrites.methods)[number]>(
    method: K,
    ...args: Parameters<NeoTodoSessionRepository[K]>
  ): Promise<ReturnType<NeoTodoSessionRepository[K]>> {
    return gatewayFor(this.db).call(neoTodoSessionWrites, method, ...(args as never)) as Promise<
      ReturnType<NeoTodoSessionRepository[K]>
    >;
  }

  recordDispatch(input: {
    todoId: string;
    askId: string;
    ref: WorkRef;
    startedAt?: number;
    link?: string;
    observed: Pick<NeoWorkDriverReceipt, 'model' | 'effort'>;
    sent: DriverSent | null;
    keepIdentity: boolean;
    target?: NeoDriverTarget;
  }) {
    const recorded = input.keepIdentity ? this.readCard(input.todoId) : null;
    const observed =
      input.observed.model !== undefined || input.observed.effort !== undefined
        ? input.observed
        : recorded;
    this.dropReplacedWorkerQuestion(input.todoId, input.ref);
    this.recordRef(
      input.todoId,
      input.ref,
      input.startedAt,
      input.link,
      {
        model: observed?.model ?? undefined,
        effort: observed?.effort ?? undefined,
      },
      input.target
    );
    this.recordSent(input.todoId, input.sent);
    const todos = new NeoAskTodoRepository(this.db);
    return {
      todo: todos.getTodo(input.todoId),
      matterOpen: todos.getMatter(input.askId)?.status === 'open',
    };
  }

  readonly inputs: WorkDeliveryInputRepository;
  readonly turnReports: NeoTurnReportReceipts;
  constructor(
    db: Database,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {
    super(db, 'neo_todo_sessions', 'todo_id');
    this.inputs = new WorkDeliveryInputRepository(db);
    this.turnReports = new NeoTurnReportReceipts(db);
  }

  completeFollowUp(
    todoId: string,
    delivered: Exclude<ReturnType<typeof readDriverOutcome>, { failure: string }>,
    sent: DriverSent | null,
    now: number
  ): void {
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getTodo(todoId);
    if (!todo || store.getMatter(todo.askId)?.status !== 'open') return;
    if (hasPendingTodoDecision(store.listQuestions(todo.askId), todo.id)) return;
    this.recordStartedAt(todoId, 'queued' in delivered ? null : (delivered.startedAt ?? null));
    this.recordSent(todoId, sent);
    const prior = this.readNudge(todoId);
    this.recordNudge(todoId, {
      since: now,
      nudges: 0,
      ...(prior?.redispatched ? { redispatched: true } : {}),
    });
    if (isNeoCardWait(todo))
      for (const card of store.listQuestions(todo.askId))
        if (card.state === 'open' && card.todoId === todoId)
          store.retireQuestion(card, 'Neo sent the worker on.', null, now);
    store.updateTodo(todo, { state: 'doing', report: null, evidence: null, finishedAt: null }, now);
  }

  recordProgress(
    todoId: string,
    ref: WorkRef,
    landed: number | null,
    outcome: OperationOutcome,
    now: number
  ): boolean {
    if (landed !== null) this.recordStartedAt(todoId, landed);
    return recordWorkerStatus(this.db, todoId, ref, outcome, now);
  }

  claimNeedsYou(todoId: string, now: number) {
    const since = this.readNeedsYouSince(todoId);
    const todo = new NeoAskTodoRepository(this.db).getTodo(todoId);
    const followed =
      todo && (isNeoTodoWorking(todo) || ['worker', 'waiting'].includes(todo.blockedBy ?? ''));
    if (since !== null || !todo || !followed) return null;
    this.recordNeedsYouSince(todoId, now);
    return todo;
  }

  stageTurnQuestion(
    todoId: string,
    question: WorkTurnQuestion,
    now: number,
    wake?: NeoAttentionEvent
  ) {
    this.recordNudge(todoId, {
      ...(this.readNudge(todoId) ?? { since: now, nudges: 0 }),
      turnQuestion: question.id,
      turnQuestionWait: question.wait,
      turnQuestionWake: wake,
      workerQuestion: {
        kind: 'question',
        title: question.text,
        options: question.actions,
        language: 'en',
        report: question.text,
        fromTurn: true,
        ...(question.answerInApp && { answerInApp: true }),
      },
    });
  }

  finishTurnQuestionWake(todoId: string, wake: NeoAttentionEvent): void {
    const incident = this.readNudge(todoId);
    if (incident && isDeepStrictEqual(incident.turnQuestionWake, wake))
      this.recordNudge(todoId, { ...incident, turnQuestionWake: undefined });
  }

  matchesTurnQuestionStage(todoId: string, stage: TurnQuestionStage): boolean {
    return isDeepStrictEqual(turnQuestionStage(this.readNudge(todoId)), stage);
  }

  endTurnQuestion(
    todoId: string,
    ref: WorkRef,
    expected: TurnQuestionStage,
    now: number
  ): 'retired' | 'cleared' | 'stale' {
    const store = new NeoAskTodoRepository(this.db);
    return store.inTransaction(() => {
      const todo = store.getTodo(todoId);
      if (!todo || neoWorkerKey(this.readRef(todoId)) !== neoWorkerKey(ref)) return 'stale';
      const incident = this.readNudge(todoId);
      const current = turnQuestionStage(incident);
      if (!incident || !current) return 'cleared';
      const relay = incident.turnQuestionCard;
      const card = relay?.questionId === expected.id ? store.getQuestion(relay.cardId) : null;
      if (
        current.id !== expected.id ||
        current.wait !== expected.wait ||
        (!isDeepStrictEqual(current.question, expected.question) && (current.question || !card))
      )
        return 'stale';
      const retired =
        card?.state === 'open' &&
        card.todoId === todo.id &&
        neoWorkerKey(card.sourceSession) === neoWorkerKey(ref) &&
        store.retireQuestion(card, 'The worker moved on from this question.', null, now);
      this.recordNudge(todoId, {
        ...incident,
        turnQuestion: undefined,
        turnQuestionWait: undefined,
        turnQuestionWake: undefined,
        turnQuestionCard: undefined,
        workerQuestion: current.question?.fromTurn ? undefined : current.question,
        ...(retired && { since: now, nudges: 0, at: undefined }),
      });
      return retired ? 'retired' : 'cleared';
    });
  }

  nudgeContext(todoId: string) {
    const store = new NeoAskTodoRepository(this.db),
      todo = store.getTodo(todoId);
    const ask = todo && store.getMatter(todo.askId),
      ref = this.readRef(todoId),
      verb = this.get(todoId)?.verb;
    return todo && ask && ref ? { todo, ask, ref, verb } : null;
  }

  nudgeFacts(todoId: string) {
    const context = this.nudgeContext(todoId);
    const prior = this.readNudge(todoId);
    const delivered =
      prior?.blockerReport &&
      this.inputs.list(todoId).findLast(({ outcome }) => outcome && 'ref' in outcome);
    return context
      ? {
          ...context,
          cards: new NeoAskTodoRepository(this.db).todoCards(context.todo),
          prior,
          lastDeliveryAt: delivered?.acceptedAt ?? null,
        }
      : null;
  }

  private openMatterFacts() {
    const store = new NeoAskTodoRepository(this.db);
    const matters = store.listOpenMatters();
    const roots = [...new Set(matters.map((matter) => matter.parentId ?? matter.id))];
    const children = store.listChildMattersOf(roots);
    const members = (root: string) => [
      root,
      ...children.filter((child) => child.parentId === root).map((child) => child.id),
    ];
    const ids = [...new Set(roots.flatMap(members))];
    const todos = store.listTodosForMatters(ids);
    const questions = store.listQuestionsForMatters(ids);
    const sessions = this.readMany(todos.map((todo) => todo.id));
    const nudges = this.readNudges(todos.map((todo) => todo.id));
    const nudge = (id: string) => nudges.get(id) ?? null;
    return {
      store,
      matters,
      todos: todos.filter((todo) => matters.some((matter) => matter.id === todo.askId)),
      plan: (matter: NeoAsk) => todos.filter((todo) => todo.askId === matter.id),
      family: (matter: NeoAsk) => {
        const family = members(matter.parentId ?? matter.id);
        return todos.filter((todo) => family.includes(todo.askId));
      },
      cards: (matter: NeoAsk) => {
        const gate = matter.parentId ? [matter.parentId, matter.id] : [matter.id];
        return questions.filter((question) => gate.includes(question.askId));
      },
      target: (id: string) => sessions.get(id)?.target ?? null,
      ref: (id: string) => sessions.get(id)?.ref ?? null,
      nudge,
      live: (id: string) => sessions.get(id)?.live ?? null,
      liveSince: (id: string) => sessions.get(id)?.liveSince ?? null,
      idle: (id: string) =>
        ['done', 'stopped', 'failed', 'needs_you'].includes(sessions.get(id)?.live ?? ''),
    };
  }

  queueFacts(trackerHolds: Record<string, string | null> = {}, open = this.openMatterFacts()) {
    const { matters } = open;
    const running = open.todos.flatMap((todo) => {
      if (todo.state !== 'doing' && !(todo.startedAt !== null && isNeoCardWait(todo))) return [];
      const target = open.target(todo.id);
      const ref = open.ref(todo.id);
      const live = open.live(todo.id);
      return [
        {
          reservation: ref && (live === 'done' || live === 'stopped') ? todo.id : null,
          group: matters.find((ask) => ask.id === todo.askId)?.projectId ?? null,
          worker: neoWorkerKey(ref ?? (target?.verb === 'send' ? target.ref : null)),
          title: todo.title,
          idle: open.idle(todo.id),
        },
      ];
    });
    const waiting = matters.flatMap((ask) => {
      const asked = open.cards(ask);
      const family = open.family(ask);
      return open
        .plan(ask)
        .flatMap((next) =>
          next.state === 'todo' &&
          next.startedAt === null &&
          !neoTodoWaitReason(next, family, asked, next.instruction ? trackerHolds[next.id] : null)
            ? [{ ask, next, target: open.target(next.id) }]
            : []
        );
    });
    const candidates = waiting.flatMap(({ ask, next, target }) =>
      next.approvedAt !== null &&
      next.instruction &&
      (target?.verb === 'start' || target?.verb === 'send')
        ? [
            {
              id: next.id,
              group: ask.projectId ?? null,
              priority: next.priority,
              createdAt: next.createdAt,
              worker: target.verb === 'send' ? neoWorkerKey(target.ref) : null,
              ref: target.verb === 'send' ? target.ref : null,
            },
          ]
        : []
    );
    const unworked = waiting.flatMap(({ next, target }) =>
      next.approvedAt === null ||
      !next.instruction ||
      !target ||
      !['start', 'send'].includes(target.verb)
        ? [next.id]
        : []
    );
    return { candidates, running, unworked };
  }

  inboxStepFacts() {
    return this.neoStepFacts({ inbox: true });
  }

  neoStepFacts({ includeFinishedAsks = false, inbox = false }: NeoStepFactsOptions = {}) {
    const open = this.openMatterFacts();
    const { store } = open;
    const { candidates, running, unworked } = this.queueFacts({}, open);
    const pending = new Set(
      store.questionAnswers
        .pending()
        .flatMap((route) => (route.receipt === null ? [route.todoId] : []))
    );
    const queuedInputs = new Set(
      (
        this.db
          .prepare(
            `SELECT DISTINCT d.todo_id AS id FROM neo_todos t
               JOIN work_delivery_inputs d ON d.todo_id = t.id
               WHERE t.state IN ('todo', 'doing', 'blocked') AND d.outcome IS NULL`
          )
          .all() as { id: string }[]
      ).map((row) => row.id)
    );
    const failedAt = (todo: NeoTodo) =>
      todo.state === 'blocked' && todo.blockedBy === 'failure' ? todo.updatedAt : null;
    const asks = open.matters.map((ask) => ({
      ask,
      family: open.family(ask),
      cards: open.cards(ask),
    }));
    const waitingRefs = inbox
      ? open.todos.flatMap((todo) => {
          const ref = open.ref(todo.id);
          return todo.blockedBy === 'waiting' && ref && !ref.daemon ? [ref] : [];
        })
      : [];
    const runningAt = new Map<string, number>(
      waitingRefs.length
        ? this.syncedActivity(waitingRefs).flatMap((row) =>
            row.status === 'running' && !row.archived
              ? [[`${row.adapter}:${row.id}`, row.at] as const]
              : []
          )
        : []
    );
    const step = (todo: NeoTodo, family: NeoTodo[], cards: NeoQuestion[]): NeoStepRead => {
      const nudge = open.nudge(todo.id);
      const live = open.live(todo.id);
      const activity = runningAt.get(neoWorkerKey(open.ref(todo.id)) ?? '');
      return {
        todo,
        facts: {
          covered: neoTodoCovered(todo, cards),
          held: todo.blockedBy === 'held',
          prerequisites: (todo.dependsOn ?? []).flatMap((id) =>
            family.flatMap((item) =>
              item.id === id
                ? [
                    {
                      state: item.state,
                      blockedBy: item.blockedBy,
                      finishedAt: item.finishedAt,
                      failedAt: failedAt(item),
                    },
                  ]
                : []
            )
          ),
          answerPending: pending.has(todo.id),
          failedAt: failedAt(todo),
          worker: open.ref(todo.id)
            ? {
                ...(activity !== undefined &&
                  (live === 'running' || activity > (open.liveSince(todo.id) ?? 0)) && {
                    runningAt: activity,
                  }),
                status:
                  live === 'running' || live === 'queued'
                    ? live
                    : queuedInputs.has(todo.id)
                      ? 'queued'
                      : open.idle(todo.id)
                        ? 'idle'
                        : 'unknown',
                since: Math.max(
                  nudge?.since ?? 0,
                  open.liveSince(todo.id) ?? 0,
                  todo.startedAt ?? todo.createdAt
                ),
              }
            : null,
          target: !!open.target(todo.id),
          packWaiting: false,
          planAttention: family.some(
            (job) => job.breakdown?.planId === todo.id && !['done', 'removed'].includes(job.state)
          )
            ? 'breakdown'
            : todo.plan
              ? neoPlanAttention(store.planFacts(todo, cards, family))
              : null,
          start: candidates.some((item) => item.id === todo.id) ? 'ready' : null,
        },
      };
    };
    return {
      candidates,
      running,
      unapproved: asks.flatMap(({ ask, family, cards }) =>
        family.filter(
          (todo) =>
            todo.askId === ask.id &&
            todo.approvedAt === null &&
            unworked.includes(todo.id) &&
            !neoTodoCovered(todo, cards)
        )
      ),
      followUpAsks: asks
        .filter(({ ask, family }) =>
          family.some((todo) => todo.askId === ask.id && todo.state === 'done')
        )
        .map(({ ask, family }) => ({ ask, family })),
      finishedAsks: includeFinishedAsks ? store.listStalledMatters(null, false, 'finished') : [],
      steps: asks.flatMap(({ ask, family, cards }) =>
        family
          .filter((todo) => todo.askId === ask.id && LIVE_TODO_STATES.includes(todo.state))
          .map((todo) => step(todo, family, cards))
      ),
      cards: asks.flatMap(({ ask, cards }) =>
        cards.filter((card) => card.askId === ask.id && card.state === 'open')
      ),
      goals: open.matters.flatMap(({ id, title, doneWhen }) =>
        doneWhen ? [{ id, title, doneWhen }] : []
      ),
    };
  }

  claimNudge(
    expected: NonNullable<ReturnType<NeoTodoSessionRepository['nudgeFacts']>>,
    next: FollowThroughIncident
  ): boolean {
    const todoId = expected.todo.id;
    if (!isDeepStrictEqual(this.nudgeFacts(todoId), expected)) return false;
    this.writeCoreFact(todoId, 'nudge', next);
    return true;
  }

  finishNudge(todoId: string, since: number, expectedNudges: number, nudges: number): void {
    const current = this.readNudge(todoId);
    if (current?.since === since && current.nudges === expectedNudges)
      this.recordNudge(todoId, { ...current, nudges });
  }

  markWorkerUnusable(ref: WorkRef): void {
    markWorkUnusable(this.db, ref);
  }

  readNudge(todoId: string): FollowThroughIncident | null {
    return this.readNudges([todoId]).get(todoId) ?? null;
  }

  private readNudges(todoIds: readonly string[]) {
    return new Map(
      (
        this.db
          .prepare(
            `SELECT todo_id AS id, value_json FROM pack_facts
             WHERE pack = 'core' AND key = 'nudge' AND todo_id IN (SELECT value FROM json_each(?))`
          )
          .all(JSON.stringify(todoIds)) as { id: string; value_json: string }[]
      ).map((row) => [row.id, JSON.parse(row.value_json) as FollowThroughIncident])
    );
  }

  recordNudge(todoId: string, incident: FollowThroughIncident): void {
    this.writeCoreFact(
      todoId,
      'nudge',
      preserveFollowThroughStatus(incident, this.readNudge(todoId))
    );
  }

  private writeCoreFact(todoId: string, key: string, value: unknown, keep?: string): void {
    this.db
      .prepare(`INSERT INTO pack_facts (todo_id, pack, key, value_json) VALUES (?1, 'core', ?2, ?3)
        ON CONFLICT(todo_id, pack, key) DO UPDATE SET value_json = CASE WHEN ?4 IS NULL
          THEN excluded.value_json ELSE json_set(excluded.value_json, ?4,
            json((SELECT json_group_array(json(value)) FROM (
              SELECT value FROM json_each(pack_facts.value_json, ?4)
              UNION ALL SELECT value FROM json_each(excluded.value_json, ?4))))) END`)
      .run(todoId, key, JSON.stringify(value), keep ?? null);
  }

  doingTodoOn(
    ref: WorkRef,
    startedAfter: number | null = null,
    states: readonly string[] = ['doing'],
    exceptTodoId: string | null = null
  ): { id: string; title: string } | null {
    return (
      (this.db
        .prepare(
          `SELECT t.id, t.title FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
            WHERE t.state IN (SELECT value FROM json_each(?)) AND (? IS NULL OR t.started_at > ?)
              AND (? IS NULL OR t.id != ?)
              AND COALESCE(json_extract(s.ref, '$.adapter'), json_extract(s.target, '$.ref.adapter')) = ?
              AND COALESCE(json_extract(s.ref, '$.id'), json_extract(s.target, '$.ref.id')) = ?
              AND COALESCE(json_extract(s.ref, '$.daemon'), json_extract(s.target, '$.ref.daemon')) IS ?
            LIMIT 1`
        )
        .get(
          JSON.stringify(states),
          startedAfter,
          startedAfter,
          exceptTodoId,
          exceptTodoId,
          ref.adapter,
          ref.id,
          ref.daemon ?? null
        ) as {
        id: string;
        title: string;
      } | null) ?? null
    );
  }

  workerMatter(ref: WorkRef): string | null {
    const todo = this.doingTodoOn(ref, null, ['doing', 'blocked']);
    return (todo && new NeoAskTodoRepository(this.db).getTodo(todo.id)?.askId) ?? null;
  }

  sendsNow(todoId: string, ref: WorkRef): boolean {
    const target = this.get(todoId);
    const state = new NeoAskTodoRepository(this.db).getTodo(todoId)?.state;
    const worker = neoWorkerKey(ref);
    return (
      !state ||
      (neoWorkerKey(this.readRef(todoId)) === worker &&
        (state === 'doing' || state === 'blocked')) ||
      (target?.verb === 'send' && neoWorkerKey(target.ref) === worker && state === 'doing')
    );
  }

  queueOn(
    todoId: string,
    ref: WorkRef,
    message: string,
    options?: { requeueDoing: boolean; expectedTarget?: NeoDriverTarget }
  ): 'message' | 'instruction' | 'none' {
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getTodo(todoId);
    if (
      !todo ||
      !(
        (todo.state === 'todo' && todo.startedAt === null) ||
        (options?.requeueDoing && todo.state === 'doing' && !this.readRef(todoId))
      )
    )
      return 'none';
    const previous = this.get(todoId);
    if (options?.expectedTarget && !isDeepStrictEqual(previous, options.expectedTarget))
      return 'none';
    const checkout =
      previous?.verb === 'start'
        ? { preparationParameters: previous.preparationParameters ?? {}, sandbox: previous.sandbox }
        : previous?.verb === 'send'
          ? { preparationParameters: previous.preparationParameters, sandbox: previous.sandbox }
          : {};
    const identity =
      previous?.verb === 'start' || previous?.verb === 'send'
        ? { provider: previous.provider, model: previous.model, effort: previous.effort }
        : {};
    this.db
      .prepare(`INSERT INTO neo_todo_sessions (todo_id, target) VALUES (?, ?)
        ON CONFLICT(todo_id) DO UPDATE SET target = excluded.target`)
      .run(
        todoId,
        JSON.stringify(neoTargetForStorage({ verb: 'send', ref, ...checkout, ...identity }))
      );
    if (todo.state === 'doing')
      store.updateTodo(todo, { state: 'todo', startedAt: null }, Date.now());
    if (todo.instruction) return 'instruction';
    store.updateTodo(todo, { instruction: message }, Date.now());
    return 'message';
  }

  create(todoId: string, target: NeoDriverTarget, replace = false, reset = false): void {
    this.db
      .prepare(`INSERT OR ${reset ? 'REPLACE' : 'IGNORE'} INTO neo_todo_sessions (todo_id, target) VALUES (?, ?)
        ${reset ? '' : 'ON CONFLICT(todo_id) DO UPDATE SET target = excluded.target WHERE ?'}`)
      .run(
        todoId,
        JSON.stringify(neoTargetForStorage(target)),
        ...(reset ? [] : [Number(replace)])
      );
    if (replace || reset) this.changes?.notifyChange('neo_todo_sessions');
  }

  recordIdentity(
    todoId: string,
    ref: WorkRef,
    identity: { model: string | null; effort: string | null }
  ): void {
    this.recordRef(
      todoId,
      ref,
      undefined,
      undefined,
      {
        model: identity.model ?? undefined,
        effort: identity.effort ?? undefined,
      },
      undefined,
      true
    );
  }

  bind(todoId: string, ref: WorkRef, now: number): void {
    const previous = this.readRef(todoId);
    const same =
      previous?.id === ref.id && previous.adapter === ref.adapter && previous.daemon === ref.daemon;
    this.dropReplacedWorkerQuestion(todoId, ref);
    this.db
      .prepare(`INSERT INTO neo_todo_sessions
      (todo_id, target, ref, started_at, follow_anchor)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(todo_id) DO UPDATE SET
        target = excluded.target, ref = excluded.ref, started_at = excluded.started_at,
        follow_anchor = excluded.follow_anchor,
        actual_model = CASE WHEN ?6 THEN actual_model ELSE NULL END,
        actual_effort = CASE WHEN ?6 THEN actual_effort ELSE NULL END,
        link = NULL, remote_link = NULL, input_before = NULL, sent_opening = NULL,
        sent_receipt = NULL, live_status = NULL, start_interrupted = 0, needs_you_since = NULL`)
      .run(
        todoId,
        JSON.stringify({ verb: 'adopt', ref, boundAt: now }),
        JSON.stringify(ref),
        now,
        now,
        Number(same)
      );
  }

  private dropReplacedWorkerQuestion(todoId: string, ref: WorkRef): void {
    if (neoWorkerKey(this.readRef(todoId)) === neoWorkerKey(ref)) return;
    const incident = this.readNudge(todoId);
    if (incident?.workerQuestion)
      this.recordNudge(todoId, { ...incident, workerQuestion: undefined });
  }

  bindStarted(todoId: string, ref: WorkRef, now: number): void {
    bindStartedTodo(this.db, this, todoId, ref, now);
  }

  readLinks(todoId: string): { link: string | null; remoteLink: string | null } {
    const row = this.db
      .prepare(
        'SELECT target, ref, link, remote_link AS remote FROM neo_todo_sessions WHERE todo_id = ?'
      )
      .get(todoId) as StoredLinks | null;
    return sessionLinks(row);
  }

  readLinksForTodos(todoIds: readonly string[]) {
    const rows = this.db
      .prepare(`SELECT todo_id AS todoId, target, ref, link, remote_link AS remote
        FROM neo_todo_sessions WHERE todo_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(todoIds)) as (StoredLinks & { todoId: string })[];
    return new Map(rows.map((row) => [row.todoId, sessionLinks(row)]));
  }

  syncedLive(ref: WorkRef): { status: WorkStatus; lastActivityAt: number } | null {
    if (ref.daemon) return null;
    return this.db
      .prepare(
        `SELECT status, last_activity_at AS lastActivityAt FROM work_sessions
         WHERE adapter = ? AND id = ?`
      )
      .get(ref.adapter, ref.id) as { status: WorkStatus; lastActivityAt: number } | null;
  }

  syncedActivity(refs: readonly WorkRef[]): {
    adapter: string;
    id: string;
    status: string;
    at: number;
    pendingQuestionId: string | null;
    archived: number;
  }[] {
    return this.db
      .prepare(
        `SELECT w.adapter, w.id, w.status, w.archived, w.last_activity_at AS at,
           CASE WHEN json_valid(s.processing_state) THEN
             CASE WHEN json_extract(s.processing_state, '$.status') = 'waiting_for_input'
               THEN json_extract(s.processing_state, '$.pendingQuestion.toolUseId') END
           END AS pendingQuestionId
         FROM json_each(?) wanted
         CROSS JOIN work_sessions w ON w.adapter = json_extract(wanted.value, '$.adapter')
           AND w.id = json_extract(wanted.value, '$.id')
         LEFT JOIN sessions s ON w.adapter = 'hyperneo' AND w.id = s.id`
      )
      .all(JSON.stringify(refs.filter((ref) => !ref.daemon))) as ReturnType<
      NeoTodoSessionRepository['syncedActivity']
    >;
  }

  workerName(ref: WorkRef): string | null {
    const synced = ref.daemon
      ? null
      : (this.db
          .prepare('SELECT name FROM work_sessions WHERE adapter = ? AND id = ?')
          .get(ref.adapter, ref.id) as { name: string } | null);
    if (synced?.name) return synced.name;
    const todo = this.db
      .prepare(
        `SELECT t.title FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
         WHERE s.ref IN (?1, ?2) OR (s.ref IS NULL
           AND json_extract(s.target, '$.ref.adapter') = ?3
           AND json_extract(s.target, '$.ref.id') = ?4
           AND json_extract(s.target, '$.ref.daemon') IS ?5)
         ORDER BY t.updated_at DESC LIMIT 1`
      )
      .get(...storedRefForms(ref), ref.adapter, ref.id, ref.daemon ?? null) as {
      title: string;
    } | null;
    return todo?.title ?? null;
  }

  stalledContext(id: string) {
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getTodo(id);
    if (todo?.state !== 'blocked' || todo.blockedBy !== 'stalled') return null;
    const ask = store.getMatter(todo.askId);
    if (ask?.status !== 'open') return null;
    const ref = this.readRef(id);
    return ref ? { todo, ask, ref } : null;
  }

  folderRecheck(id: string) {
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getTodo(id);
    if (todo?.state !== 'blocked' || todo.blockedBy !== 'worktree') return null;
    const ask = store.getMatter(todo.askId);
    return ask ? { todo, ask, ref: todo.check ? this.readRef(id) : null } : null;
  }

  turnReportContext(id: string, waiting: readonly string[]) {
    const nudges = this.readNudges(waiting);
    return {
      anchor: this.readFollowAnchor(id),
      wake: waiting.some((key) => nudges.get(key)?.turnQuestionWake),
      stages: waiting.map((key) => turnQuestionStage(nudges.get(key) ?? null)),
    };
  }

  followContext(id: string) {
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getTodo(id);
    const session = this.readMany([id]).get(id);
    return {
      todo,
      ask: todo && store.getMatter(todo.askId),
      ref: session?.ref ?? null,
      target: session?.target ?? null,
      wake: !!session?.ref && !!this.readNudge(id)?.turnQuestionWake,
    };
  }

  checkedWorkerStatus(id: string) {
    return this.readMany([id]).get(id)?.live ?? null;
  }

  queuedTarget(id: string) {
    return { todo: new NeoAskTodoRepository(this.db).getTodo(id), target: this.get(id) };
  }

  workerTargetContext(id: string, hold: string | null, packs: readonly string[]) {
    const { todo, target } = this.queuedTarget(id);
    const routing = todo && neoTodoStartRouting(todo);
    if (
      !todo?.instruction ||
      !todo.check ||
      (!packs.includes(todo.check.pack) && !routing?.harder && !routing?.pending) ||
      todo.state !== 'todo' ||
      todo.startedAt !== null ||
      (target?.verb !== 'start' && target?.verb !== 'send')
    )
      return null;
    const store = new NeoAskTodoRepository(this.db);
    const ask = store.getMatter(todo.askId);
    if (
      ask?.status !== 'open' ||
      neoTodoStartRefusal(todo, store.listFamilyTodos(ask.id), store.gateQuestions(ask), hold)
    )
      return null;
    return { todo, ask, target };
  }

  stopContext(id: string) {
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getTodo(id);
    return todo
      ? {
          todo,
          ask: store.getMatter(todo.askId),
          ref: this.readRef(id),
          live: this.readLiveStatus(id),
          adopted: this.get(id)?.verb === 'adopt',
        }
      : null;
  }

  startRecovery(todoId: string) {
    return readTodoStartRecovery(new NeoAskTodoRepository(this.db), this, todoId);
  }

  unrecordedStarts(): string[] {
    return (
      this.db
        .prepare(
          `SELECT s.todo_id AS todoId FROM neo_todo_sessions s
             JOIN neo_todos t ON t.id = s.todo_id
            WHERE s.ref IS NULL AND (t.state = 'doing'
              OR (t.state = 'blocked' AND t.blocked_by = 'failure' AND t.blocked_reason = ?))`
        )
        .all(interruptedTodoStart) as { todoId: string }[]
    ).map((row) => row.todoId);
  }

  wasNamedByHuman(ref: WorkRef): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
        WHERE json_extract(t.named, '$.session') IS NOT NULL
          AND COALESCE(json_extract(s.ref, '$.adapter'), json_extract(s.target, '$.ref.adapter')) = ?
          AND COALESCE(json_extract(s.ref, '$.id'), json_extract(s.target, '$.ref.id')) = ?
          AND COALESCE(json_extract(s.ref, '$.daemon'), json_extract(s.target, '$.ref.daemon')) IS ?
        LIMIT 1`
      )
      .get(ref.adapter, ref.id, ref.daemon ?? null);
  }

  finishedWorkers(since: number): {
    todoId: string;
    target: NeoDriverTarget;
    ref: WorkRef;
    lastUse: number;
    finishedAt: number;
    archivedAt: number | null;
    requireCleanFolder: boolean;
    supersededStart?: number;
    releaseScope: string | null;
    shared: boolean;
    humanNamed: boolean;
    owned: boolean;
    pending: {
      code?: string;
      reason: string;
      since: number;
      at?: number;
      searchedAt?: number;
      notified: boolean;
      leftoversTold?: boolean;
    } | null;
  }[] {
    const bound = (key: string) =>
      `COALESCE(json_extract(o.ref, '$.${key}'), json_extract(o.target, '$.ref.${key}'))`;
    const uses = (kind: 'named' | 'live') =>
      `json_array(json_extract(s.ref, '$.adapter'), json_extract(s.ref, '$.id'), json_extract(s.ref, '$.daemon'))
        IN (SELECT worker FROM worker_uses WHERE ${kind})`;
    const rows = this.db
      .prepare(
        `WITH bound_workers AS MATERIALIZED (
              SELECT json_array(json_extract(ref, '$.adapter'), json_extract(ref, '$.id')) AS worker
              FROM neo_todo_sessions
              WHERE ref IS NOT NULL AND json_extract(ref, '$.daemon') IS NULL
            ), worker_uses AS MATERIALIZED (
              SELECT json_array(${bound('adapter')}, ${bound('id')}, ${bound('daemon')}) AS worker,
                used.named, used.live
              FROM (
                SELECT id, 1 AS named, 0 AS live FROM neo_todos
                WHERE json_extract(named, '$.session') IS NOT NULL
                UNION ALL
                SELECT id, 0, 1 FROM neo_todos WHERE state IN ('todo', 'doing', 'blocked')
              ) used JOIN neo_todo_sessions o ON o.todo_id = used.id
            ), candidates AS (
              SELECT s.todo_id, s.target, s.ref, NULL AS releaseScope, owned.id IS NOT NULL AS owned,
                owned.archived_at AS archivedAt, NULL AS supersededStart
              FROM neo_todo_sessions s JOIN neo_todos t ON t.id = s.todo_id
              LEFT JOIN work_started_sessions owned
                ON owned.adapter = json_extract(s.ref, '$.adapter')
                AND owned.id = json_extract(s.ref, '$.id')
                AND owned.kind = 'worker' AND json_extract(s.ref, '$.daemon') IS NULL
              WHERE t.state IN ('done', 'removed') AND s.ref IS NOT NULL
                AND (CASE t.state WHEN 'removed' THEN t.updated_at ELSE t.finished_at END > ?
                  OR (owned.id IS NOT NULL AND owned.archived_at IS NULL)
                  OR EXISTS (SELECT 1 FROM pack_facts f
                    WHERE f.todo_id = s.todo_id AND f.pack = 'core'
                      AND (f.key IN ('release_kept', 'release_pending')
                        OR (f.key = 'released' AND json_extract(f.value_json, '$.kept') = 'manual_archive'))))
              UNION ALL
              SELECT w.todo_id, COALESCE(s.target, '{"verb":"start"}'), json_object('adapter', w.adapter, 'id', w.id),
                ':' || json_array(w.adapter, w.id), 1, w.archived_at,
                CASE WHEN t.state NOT IN ('done', 'removed') THEN w.started_at END
              FROM work_started_sessions w
              JOIN neo_todos t ON t.id = w.todo_id
              LEFT JOIN neo_todo_sessions s ON s.todo_id = w.todo_id
              WHERE (t.state IN ('done', 'removed') OR (${supersededWorkerSql})) AND w.kind = 'worker'
                AND json_array(w.adapter, w.id) NOT IN (SELECT worker FROM bound_workers)
                AND NOT EXISTS (SELECT 1 FROM neo_todos claimant
                  WHERE claimant.id = w.claimed_by
                    AND claimant.state IN (SELECT value FROM json_each(?)))
                AND (w.archived_at IS NULL OR EXISTS (SELECT 1 FROM pack_facts f
                  WHERE f.todo_id = w.todo_id AND f.pack = 'core'
                    AND f.key = 'release_pending:' || json_array(w.adapter, w.id)))
              UNION ALL
              SELECT left_open.todo_id, '{"verb":"start"}', left_open.value_json,
                substr(left_open.key, length('prepared:')), 1, NULL, NULL
              FROM neo_todos t JOIN pack_facts left_open ON left_open.todo_id = t.id
                AND left_open.pack = 'core' AND left_open.key GLOB 'prepared:*'
              WHERE t.state IN ('done', 'removed')
                AND NOT EXISTS (SELECT 1 FROM neo_todo_sessions s
                  WHERE s.todo_id = t.id
                    AND json_extract(s.ref, '$.adapter') = json_extract(left_open.value_json, '$.adapter')
                    AND json_extract(s.ref, '$.id') = json_extract(left_open.value_json, '$.id')
                    AND json_extract(s.ref, '$.daemon') = json_extract(left_open.value_json, '$.daemon'))
            )
            SELECT s.todo_id AS todoId, s.target, s.ref, s.releaseScope, s.owned, s.archivedAt,
              EXISTS (
                SELECT 1 FROM neo_todo_sessions peer CROSS JOIN neo_todos done ON done.id = peer.todo_id
                WHERE json_extract(peer.ref, '$.adapter') = json_extract(s.ref, '$.adapter')
                  AND json_extract(peer.ref, '$.id') = json_extract(s.ref, '$.id')
                  AND json_extract(peer.ref, '$.daemon') IS json_extract(s.ref, '$.daemon')
                  AND done.state = 'done'
              ) AS requireCleanFolder,
              COALESCE(t.finished_at, t.started_at, t.created_at) AS lastUse,
              s.supersededStart, COALESCE(s.supersededStart, t.finished_at, t.updated_at) AS finishedAt,
              pending.value_json AS pending,
              ${uses('named')} AS humanNamed, ${uses('live')} AS shared
             FROM candidates s JOIN neo_todos t ON t.id = s.todo_id
             LEFT JOIN pack_facts pending ON pending.todo_id = s.todo_id AND pending.pack = 'core'
               AND pending.key = 'release_pending' || COALESCE(s.releaseScope, '')
            WHERE NOT EXISTS (SELECT 1 FROM pack_facts f
              WHERE f.todo_id = s.todo_id AND f.pack = 'core'
                AND f.key = 'released' || COALESCE(s.releaseScope, '')
                AND (json_extract(s.ref, '$.daemon') IS NULL OR json_extract(f.value_json, '$.kept') IS NOT 'remote_worker')
                AND (json_extract(s.ref, '$.adapter') IS NOT 'claude-desktop'
                  OR json_extract(f.value_json, '$.kept') IS NOT 'manual_archive'))
            ORDER BY t.created_at, t.rowid, s.releaseScope`
      )
      .all(since, JSON.stringify(LIVE_TODO_STATES)) as {
      todoId: string;
      target: string;
      ref: string;
      owned: number;
      shared: number;
      humanNamed: number;
      lastUse: number;
      finishedAt: number;
      archivedAt: number | null;
      requireCleanFolder: number;
      supersededStart: number | null;
      releaseScope: string | null;
      pending: string | null;
    }[];
    return rows.map((row) => ({
      todoId: row.todoId,
      target: JSON.parse(row.target) as NeoDriverTarget,
      ref: JSON.parse(row.ref) as WorkRef,
      supersededStart: row.supersededStart ?? undefined,
      releaseScope: row.releaseScope,
      shared: row.shared === 1,
      humanNamed: row.humanNamed === 1,
      owned: row.owned === 1,
      lastUse: row.lastUse,
      finishedAt: row.finishedAt,
      archivedAt: row.archivedAt,
      requireCleanFolder: row.requireCleanFolder === 1,
      pending: row.pending ? JSON.parse(row.pending) : null,
    }));
  }

  releaseState(ref: WorkRef) {
    return {
      humanNamed: this.wasNamedByHuman(ref),
      shared: !!this.doingTodoOn(ref, null, LIVE_TODO_STATES),
      ...readReleaseState(this.db, ref),
    };
  }

  fenceWorkerRelease(
    ref: WorkRef,
    now: number,
    reason = 'finished todo',
    supersededStart?: number
  ): 'fenced' | 'live' | 'not_started_by_us' {
    if (readStartedWork(this.db, null, undefined, ref).length === 0) return 'not_started_by_us';
    const release = () => this.fenceRelease(ref, now, reason);
    const fenced =
      supersededStart === undefined
        ? release()
        : fenceSupersededWorker(
            this.db,
            ref,
            supersededStart,
            () => !this.wasNamedByHuman(ref) && release()
          );
    return fenced ? 'fenced' : 'live';
  }

  fenceRelease(ref: WorkRef, now: number, reason = 'finished todo'): boolean {
    if (this.doingTodoOn(ref, null, LIVE_TODO_STATES)) return false;
    if (this.liveTodo(this.startedFacts(ref)?.claimedBy ?? null)) return false;
    recordWorkRelease(this.db, ref, now, reason);
    return true;
  }

  claimWorker(
    ref: WorkRef,
    todoId: string | null,
    role = 'do',
    model?: string,
    effort?: string,
    shareWith: readonly string[] = []
  ): boolean {
    return claimTodoWorker(this.db, ref, todoId, role, model, effort, {
      liveTodo: (id) => this.liveTodo(id),
      isBound: (states) => !!this.doingTodoOn(ref, null, states, todoId),
      liveStates: LIVE_TODO_STATES,
      shareWith,
    });
  }

  unclaimWorker(todoId: string, ref: WorkRef, role = 'do'): void {
    unclaimTodoWorker(this.db, todoId, ref, role);
  }

  private startedFacts(ref: WorkRef) {
    return readStartedWork(this.db).find(
      (worker) => worker.adapter === ref.adapter && worker.id === ref.id
    );
  }

  private liveTodo(todoId: string | null): boolean {
    const todo = todoId ? new NeoAskTodoRepository(this.db).getTodo(todoId) : null;
    return !!todo && LIVE_TODO_STATES.includes(todo.state);
  }

  recordReleased(todoId: string, released: unknown, scope: string | null = null): void {
    this.writeCoreFact(todoId, `released${scope ?? ''}`, released);
  }

  recordPrepared(todoId: string, ref: WorkRef): void {
    const { adapter, id, daemon } = ref;
    this.writeCoreFact(todoId, `prepared:${JSON.stringify([adapter, id, daemon])}`, ref);
  }

  recordProbe(ref: WorkRef, todoId: string): void {
    recordStartedWork(this.db, ref, Date.now(), false, true, { todoId }, 'worker');
  }

  reuseFacts(todoId: string) {
    return releaseReuseFacts(this.db, todoId);
  }

  startedIdentity(ref: WorkRef) {
    return readStartedIdentity(this.db, ref);
  }

  workerSendState(ref: WorkRef) {
    return {
      record: readSendRecord(this.db, ref),
      otherTodo: !!this.doingTodoOn(ref, null, ['doing', 'blocked']),
    };
  }

  cleanWorkerFacts(todoId: string) {
    const todo = new NeoAskTodoRepository(this.db).getTodo(todoId);
    const target = this.get(todoId);
    if (!todo || target?.verb !== 'send') return null;
    const ref = target.ref;
    const { record, role, sameMatter } = readCleanWorkerRecord(this.db, todoId, todo.askId, ref);
    return {
      record,
      sameTodo: neoWorkerKey(this.readRef(todoId)) === neoWorkerKey(ref) || !!role,
      named: !!todo.named?.session,
      sameMatter: !!sameMatter,
      otherTodo: !!this.doingTodoOn(ref, null, ['doing', 'blocked'], todoId),
    };
  }

  recordWorkerReuse(
    todoId: string,
    value: { worker: WorkRef; turnId?: string; [field: string]: unknown }
  ): void {
    const { turnId, ...rest } = value;
    const compactions = turnId ? [{ worker: value.worker, turnId }] : [];
    this.writeCoreFact(todoId, 'worker_reuse', { ...rest, compactions }, '$.compactions');
  }

  reusesMatterWorker(todoId: string): boolean {
    const todo = new NeoAskTodoRepository(this.db).getTodo(todoId);
    const target = this.get(todoId);
    if (!todo || todo.named?.session || target?.verb !== 'send' || this.readRef(todoId))
      return false;
    const { ref } = target;
    return (
      !this.doingTodoOn(ref, null, ['doing', 'blocked'], todoId) &&
      readSameMatterWorkers(this.db, todo.askId, todoId, ref.adapter, ref.daemon).some(
        ({ id }) => id === ref.id
      )
    );
  }

  otherReleases(todoId: string): unknown[] {
    const ref = this.readRef(todoId);
    return ref ? readOtherReleases(this.db, ref, todoId) : [];
  }

  recordReleaseKept(todoId: string, kept: unknown): void {
    this.writeCoreFact(todoId, 'release_kept', kept);
  }

  recordReleasePending(
    todoId: string,
    pending: {
      code: string;
      reason: string;
      since: number;
      at: number;
      searchedAt?: number;
      notified: boolean;
      leftoversTold: boolean;
    },
    scope: string | null = null
  ): void {
    this.writeCoreFact(todoId, `release_pending${scope ?? ''}`, pending);
  }

  turnCursor(id: string, ref: WorkRef) {
    const current = this.readRef(id);
    if (current?.adapter !== ref.adapter || current.id !== ref.id || current.daemon !== ref.daemon)
      return null;
    return { anchor: this.readFollowAnchor(id), sentReceipt: this.readSent(id)?.receipt };
  }

  turnReportFacts(id: string, ref: WorkRef) {
    if (neoWorkerKey(this.readRef(id)) !== neoWorkerKey(ref)) return null;
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getTodo(id);
    if (!todo) return null;
    return { todo, questionOpen: neoTodoCovered(todo, store.todoCards(todo)) };
  }

  turnContext(id: string, ref: WorkRef) {
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getTodo(id);
    if (!todo) return null;
    const ask = store.getMatter(todo.askId);
    if (ask?.status !== 'open') return null;
    const cursor = this.turnCursor(id, ref);
    if (!cursor) return null;
    return {
      todo,
      ask,
      cursor,
      priorStatus: this.readLiveStatus(id),
      inputs: this.inputs.list(ref).map(({ id, todoId, acceptedAt, outcome }) => ({
        id,
        todoId,
        acceptedAt,
        outcome,
      })),
    };
  }

  isContinuing(id: string): boolean {
    return this.get(id)?.verb === 'send' || this.readFollowAnchor(id) !== null;
  }

  hasUncheckedStatus(ids: readonly string[]): boolean {
    return ids.some((id) => this.readCardCheck(id)?.unchecked);
  }

  reportContext(todoId: string, ref: WorkRef) {
    if (neoWorkerKey(this.readRef(todoId)) !== neoWorkerKey(ref)) return null;
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getTodo(todoId);
    const ask = todo && store.getMatter(todo.askId);
    if (!todo || !ask) return null;
    const working = isNeoTodoWorking(todo);
    return {
      todo,
      ask,
      ref,
      startedAt: working ? this.readStartedAt(todoId) : null,
      sent: working ? this.readSent(todoId) : null,
      nudge: working ? this.readNudge(todoId) : null,
    };
  }

  awaitingReports(): { todoId: string; ref: WorkRef }[] {
    return (
      this.db
        .prepare(
          `SELECT s.todo_id AS todoId, s.ref FROM neo_todo_sessions s
             JOIN neo_todos t ON t.id = s.todo_id
             JOIN neo_matters a ON a.id = t.matter_id
            WHERE s.ref IS NOT NULL AND a.status = 'open'`
        )
        .all() as { todoId: string; ref: string }[]
    ).map((row) => ({ todoId: row.todoId, ref: JSON.parse(row.ref) as WorkRef }));
  }
}

export const neoTodoSessionReads = defineRepositoryOp(
  'neo.todoSessionReads',
  'read',
  NeoTodoSessionRepository,
  [
    'readCard',
    'unrecordedStarts',
    'startRecovery',
    'awaitingReports',
    'reportContext',
    'turnCursor',
    'turnContext',
    'turnReportFacts',
    'isContinuing',
    'hasUncheckedStatus',
    'nudgeContext',
    'nudgeFacts',
    'stopContext',
    'stalledContext',
    'folderRecheck',
    'followContext',
    'turnReportContext',
    'checkedWorkerStatus',
    'queuedTarget',
    'workerTargetContext',
    'queueFacts',
    'neoStepFacts',
    'inboxStepFacts',
    'workerName',
    'syncedActivity',
    'syncedLive',
    'wasNamedByHuman',
    'releaseState',
    'doingTodoOn',
    'finishedWorkers',
    'otherReleases',
    'reuseFacts',
    'reusesMatterWorker',
    'workerSendState',
    'cleanWorkerFacts',
    'startedIdentity',
    'workerMatter',
  ],
  ['finishedWorkers', 'neoStepFacts', 'queueFacts']
);
export const neoTodoSessionWrites = defineRepositoryOp(
  'neo.todoSessionWrites',
  'write',
  NeoTodoSessionRepository,
  [
    'recordLive',
    'recordFollowAnchor',
    'recordDispatch',
    'recordIdentity',
    'recordProgress',
    'claimNeedsYou',
    'stageTurnQuestion',
    'finishTurnQuestionWake',
    'endTurnQuestion',
    'claimNudge',
    'finishNudge',
    'markWorkerUnusable',
    'queueOn',
    'fenceRelease',
    'fenceWorkerRelease',
    'claimWorker',
    'unclaimWorker',
    'bindStarted',
    'recordReleased',
    'recordPrepared',
    'recordProbe',
    'recordWorkerReuse',
    'recordReleaseKept',
    'recordReleasePending',
  ]
);
