import { createNeoPlanSignoffCard } from './plan-signoff-card.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { observeTodoStart } from './todo-start-observation.ts';
import type {
  RecoveredStart,
  TodoStartRecovery,
} from '../../storage/repositories/neo-todo-start-recovery.ts';
import { type GoalStepReopenResult, neoGoalStepId } from './goal-sink.ts';
import { todoEvidenceFile } from '../work-locations.ts';
import type { NeoWorkerNameSource } from './worker-name.ts';
import { Logger } from '../logger.ts';
import { neoTrackerReads } from '../../storage/repositories/neo-tracker-mirror.ts';
import { planNeoTrackerStarts } from './tracker-start-gate.ts';
import { workerSandboxOn } from '../drivers/worker-sandbox.ts';
import { gitWorktreeProject } from '../drivers/worktree-project.ts';
import {
  todoDispatchMarker,
  withWorkerDeliveryId,
  withWorkerProvenance,
} from '../drivers/worker-provenance.ts';
import { createWorkQueue } from '../work-queue/sweep.ts';
import {
  liveTurnQuestionStage,
  turnQuestionStage,
  type TurnQuestionStage,
} from '../work-queue/follow-through.ts';
import {
  isNeoCardWait,
  isNeoTodoWorking,
  NEO_TODO_FAILURE_NEXT,
  neoQuestionCoversTodo,
} from './todo-state.ts';
import { neoStartRetryDue } from './daemon-cards.ts';
import { neoTodoPrerequisiteRefusal, neoTodoStartRefusal } from './todo-start-gate.ts';
import type { RunDbOp } from '../../storage/db-gateway/db-op.ts';
import type { NeoMemory } from '../../storage/repositories/neo-memory-repository.ts';
import { neoTodoMutations } from '../../storage/repositories/neo-todo-mutation-commit.ts';
import { neoTodoRunnerWrites } from '../../storage/repositories/neo-todo-runner-state.ts';
import { parseNeoWorkerBlocker } from './worker-blocker.ts';
import { readNeoTodoWait } from './todo-operations.ts';
import { neoPlanCheckWrites } from '../../storage/repositories/neo-plan-check-worker.ts';
import { neoSyncedWorkers, neoWorkerStatusDue } from './worker-status-gate.ts';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoWork } from '@hyperneo/shared/types/neo-context';
import type { NeoWorkGoal } from '@hyperneo/shared/types/neo-snapshot';
import { createNeoPlanChecker, planBreakdownLine } from './plan-check.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type {
  NeoAskTodoRepository,
  NeoTodoPatch,
} from '../../storage/repositories/neo-ask-todo-repository.ts';
import {
  neoWorkerKey,
  type NeoTodoSessionRepository,
} from '../../storage/repositories/neo-todo-session-repository.ts';
import type { Place, WorkRef, WorkTurnQuestion } from '../drivers/types.ts';
import {
  isBusyWork,
  WORK_MESSAGE_MAX,
  WorkAdaptersResultSchema,
  WorkFolderResultSchema,
} from '../drivers/work-operations.ts';
import { replyMessageBodyLength } from '../messaging/session-reply.ts';
import { planLimitedTodo } from './todo-limit.ts';
import type { DriverHealth } from '@hyperneo/shared/types/settings';
import { globalSettingsWrites } from '../../storage/repositories/global-settings-writes.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import type { OperationCaller } from '../operations/registry.ts';
import {
  driverWorkCall,
  driverWorkCaller,
  messageOpening,
  type NeoDriverTarget,
  type NeoTodoTarget,
  neoCardSent,
  readDriverActivity,
  readDriverIdentity,
  readDriverInputs,
  readDriverFollowUp,
  readDriverFolder,
  isWaitingOnPrompt,
  readDriverLastInputAt,
  readDriverHolds,
  readDriverLive,
  readDriverOutcome,
  readDriverSendBaseline,
  readDriverSent,
  readDriverTurnCut,
  readDriverTurnEnds,
  withWorkGoal,
} from './driver-work.ts';
import { neoHumanInSession, neoTurnQuestionLine } from './session-watch.ts';
import type { NeoPack, NeoTodoCheckResult, NeoTodoJudgement } from './pack-contract.ts';
import { type NeoDriverSettleDeps, settleNeoDriverWork } from './settle-driver-work.ts';
import type { NeoAttentionEvent } from './attention/decide.ts';
import { neoPackWaiting } from './attention/sweep.ts';
import { type NeoWorkerFolder, planWorktreeRecheck, sameNeoTodoCheck } from './todo-completion.ts';
import {
  canNudgeWorker,
  decideNeoTodoNudge,
  mayContinueCutTurn,
  type NudgeLive,
  needsTranscriptInput,
  planNudge,
} from './nudge.ts';
import {
  isNeoTodoWorkerWait,
  neoReservedWorkerWait,
  neoTodoWorkerWaitKey,
  planNeoTodoWaits,
} from './todo-worker-wait.ts';
import { planNeoTurnReportSweep } from './turn-report-sweep.ts';
import {
  BREAKDOWN_OBSOLETE,
  breakdownPolicy,
  decidePlanBreakdown,
  needsPlanBreakdown,
  type PlanBreakdownDecision,
} from './plan-breakdown.ts';
import { compactBeforeReuse, planCleanWorker } from '../drivers/worker-compaction.ts';
import { releaseNeoTodoWorkers, type WorkerCompact } from './todo-release.ts';
import { neoTurnOrigin } from './turn-origin.ts';
import { deliverNeoTurnReport } from './turn-report.ts';
import { neoDerivedId } from './derived-id.ts';
import { createNeoTodoRetarget } from './todo-retarget.ts';

const log = new Logger('neo-todo-runner');

type Rejection = { ok: false; reason: string };
type Recorded = { ok: true; todo: NeoTodo; records: string[] };
type Continued = {
  ok: true;
  todo: NeoTodo;
  records?: string[];
  sent?: { input: string } | { delivered: boolean };
};
type Gate<T> = { value: T } | { reason: Rejection | Recorded };
const record = (todo: NeoTodo, reason: string): { reason: Recorded } => ({
  reason: { ok: true, todo, records: [reason] },
});
type Startable = {
  todo: NeoTodo;
  ask: NeoAsk;
  target: Extract<NeoDriverTarget, { verb: 'start' | 'send' }>;
  moved?: string;
  replaced?: WorkRef;
};

const fail = (reason: string): { reason: Rejection } => ({ reason: { ok: false, reason } });
const oversizedWorkMessage = (message: string): string | null => {
  const units = replyMessageBodyLength(message);
  if (units <= WORK_MESSAGE_MAX) return null;
  const bytes = Buffer.byteLength(message.slice(0, units));
  return `Reply body is ${units} UTF-16 units (${bytes} UTF-8 bytes), over the ${WORK_MESSAGE_MAX}-unit limit.`;
};
const TARGET_WAIT = 'Waiting for a session: ';

export interface NeoTodoRunnerDeps {
  write: RunDbOp;
  queueFollowUp?: (
    todoId: string,
    message: string,
    origin: string,
    ref?: WorkRef,
    continuation?: boolean
  ) => Promise<string>;
  workerTemplate?: (ref: WorkRef) => string | undefined;
  memories?: (query: string) => Promise<readonly NeoMemory[]>;
  workerNames?: () => NeoWorkerNameSource | undefined;
  workerCompact?: WorkerCompact;
  store: NeoAskTodoRepository;
  sessions: NeoTodoSessionRepository;
  invoke(
    caller: OperationCaller,
    name: string,
    input: Record<string, unknown>
  ): Promise<OperationOutcome>;
  packs(): readonly NeoPack[];
  enabledPacks?(): readonly NeoPack[];
  tell(
    ask: NeoAsk,
    todo: NeoTodo,
    note: string,
    key: string,
    kind: 'turn.human_work' | 'todo.worker_release',
    since: number
  ): Promise<void>;
  attend(event: NeoAttentionEvent): Promise<unknown>;
  changed(): void;
  limits(): { running: number; perGroup: number; hold?: string | null };
}

const CARD_STATUS: Record<NeoTodo['state'], NeoWork['status']> = {
  todo: 'proposed',
  doing: 'queued',
  blocked: 'queued',
  done: 'reported',
  removed: 'cancelled',
};

export function neoTodoCard(todo: NeoTodo, ask: NeoAsk, workerRules?: string): NeoWork {
  return {
    id: todo.id,
    requestKey: todo.id,
    projectId: ask.projectId,
    originSessionId: ask.sessionId,
    originMessageId: ask.originMessageId,
    title: todo.title,
    instruction: [todo.instruction ?? '', workerRules].filter(Boolean).join('\n\n'),
    sessionId: null,
    status: todo.state === 'doing' && todo.report ? 'reported' : CARD_STATUS[todo.state],
    report: todo.report,
    createdAt: todo.createdAt,
    updatedAt: todo.updatedAt,
  };
}

export function isNeoTodoStartable(todo: NeoTodo): boolean {
  return todo.state === 'todo';
}

export function requireNeoTodoStartable(read: {
  todo: NeoTodo | null;
  ask: NeoAsk | null;
  target: NeoDriverTarget | null;
}): Gate<Startable> {
  const { todo, ask, target } = read;
  if (!todo || !ask) return fail('not_found: no such todo.');
  if (ask.status !== 'open')
    return record(todo, `ask_settled: this ask is ${ask.status}; no work was dispatched.`);
  if (!isNeoTodoStartable(todo)) return fail(`already_started: this todo is ${todo.state}.`);
  if (!todo.instruction || !target)
    return fail('no_session: this todo has no instruction and target; the daemon checks it.');
  if (target.verb === 'read' || target.verb === 'adopt')
    return fail(`unsupported_target: a todo cannot ${target.verb} a session.`);
  return { value: { todo, ask, target } };
}

export function requireNeoTodoContinuable(read: {
  todo: NeoTodo | null;
  ask: NeoAsk | null;
  ref: WorkRef | null;
  family: readonly NeoTodo[];
}): Gate<{ todo: NeoTodo; ask: NeoAsk; ref: WorkRef }> {
  const { todo, ask, ref, family } = read;
  if (!todo || !ask) return fail('not_found: no such todo.');
  if (ask.status !== 'open')
    return record(todo, `ask_settled: this ask is ${ask.status}; no work was dispatched.`);
  if (todo.state === 'todo' || todo.state === 'removed' || !ref)
    return record(todo, `not_started: this todo is ${todo.state} and has no session to continue.`);
  const waiting = neoTodoPrerequisiteRefusal(todo, family);
  if (waiting) return fail(waiting);
  return { value: { todo, ask, ref } };
}

export const neoTodoTurnQuestionNote = (
  todo: Pick<NeoTodo, 'id' | 'title'>,
  question: WorkTurnQuestion
) =>
  question.answerInApp
    ? `Todo "${todo.title}": its session is paused on a native prompt: ${neoTurnQuestionLine(question)} Relay it with neo.question.ask {kind:relay,todoId:${JSON.stringify(todo.id)},text,options}. Include [] for options if the prompt offers none. The human answers in the app.`
    : `Todo "${todo.title}": its session ended its turn with a question: ${neoTurnQuestionLine(question)} If the plan, saved rules or your authority settle it, answer with neo.todo.continue. If not, relay it with neo.question.ask {kind:relay,todoId:${JSON.stringify(todo.id)},text,options}.`;

export function neoTurnQuestionDue(
  question: WorkTurnQuestion,
  facts: {
    noted: string | undefined;
    notedWait?: number;
    anchor: number;
    lastInputAt: number | null;
  },
  now: number
): boolean {
  if (question.wait !== undefined)
    return (
      question.id !== facts.noted ||
      (question.wait !== 0 && facts.notedWait !== undefined && question.wait !== facts.notedWait)
    );
  return (
    question.id !== facts.noted &&
    question.at > facts.anchor &&
    (question.answerInApp || !neoHumanInSession(facts.lastInputAt, now))
  );
}

function turnQuestionEvent(
  todo: NeoTodo,
  question: WorkTurnQuestion,
  coveredBySameCard: boolean
): NeoAttentionEvent {
  return {
    kind: 'turn.report',
    subject: { type: 'todo', id: todo.id },
    since: question.at,
    facts: {
      text: neoTodoTurnQuestionNote(todo, question),
      question: true,
      ...(isNeoCardWait(todo) && !coveredBySameCard && { cardWaitProgress: true }),
      ...(question.wait !== undefined && { wakeKey: `${question.id}:${question.wait}` }),
    },
  };
}

const turnQuestionWakeHandedOff = (outcome: unknown) =>
  !!outcome &&
  typeof outcome === 'object' &&
  ('told' in outcome ||
    ('dropped' in outcome && outcome.dropped === 'superseded by a newer report'));

export const neoTurnQuestionGone = (
  noted: string | undefined,
  live: { turnQuestion?: WorkTurnQuestion } | null
) => !!noted && !!live && live.turnQuestion?.id !== noted;

export function neoTodoNeedsYouNote(
  todo: Pick<NeoTodo, 'title'>,
  live: {
    waitingFor?: string;
    link?: string;
    remoteLink?: string;
  },
  ref?: WorkRef
): string {
  const link = ref?.adapter === 'claude-desktop' ? live.link : (live.remoteLink ?? live.link);
  return `Todo "${todo.title}": its session is waiting on the human (${live.waitingFor ?? 'a prompt or question'}). Ask the human once to answer it there${link ? `: ${link}` : ''}. Do not send to it until it runs again.`;
}

export const neoTodoFailed = (todo: Pick<NeoTodo, 'state' | 'blockedBy'>) =>
  todo.state === 'blocked' && todo.blockedBy === 'failure';

export function requireNeoTodoRetryable(read: {
  todo: NeoTodo | null;
  ref: WorkRef | null;
  target: NeoDriverTarget | null;
  interrupted: boolean;
  ask: NeoAsk | null;
}): Gate<NeoTodo> {
  const { todo, target } = read;
  if (!todo) return fail('not_found: no such todo.');
  if (read.ask && read.ask.status !== 'open')
    return record(todo, `ask_settled: this ask is ${read.ask.status}; no work was dispatched.`);
  if (read.interrupted)
    return fail(
      'start_uncertain: the start failed after the driver may have opened a session; find it with work.find before starting again.'
    );
  if (!neoTodoFailed(todo) || !target || !['start', 'send'].includes(target.verb))
    return record(
      todo,
      'not_retryable: no retry was needed or no worker target is recorded; no work was dispatched.'
    );
  return { value: todo };
}

function planNeoTodoBlocked(
  todo: NeoTodo,
  blockedBy: NonNullable<NeoTodo['blockedBy']>,
  blockedReason: string,
  nextAction: string
): NeoTodoPatch | null {
  return todo.state === 'blocked' &&
    todo.blockedBy === blockedBy &&
    todo.blockedReason === blockedReason
    ? null
    : { state: 'blocked', blockedBy, blockedReason, nextAction };
}

const START_RECOVERY_NOTICE_MS = 5 * 60_000;

const NEO_TODO_STALL_NEXT = 'Continue it with new direction, reassign it, or close it.';

const idleMinutes = (incident: { since: number }, now: number) =>
  Math.round((now - incident.since) / 60_000);

const neoTodoIdleReason = (minutes: number) =>
  `its worker has been idle with no progress for ${minutes} min.`;

const neoTodoStallNote = (
  todo: Pick<NeoTodo, 'title'>,
  reason: string,
  next = NEO_TODO_STALL_NEXT
) => `Todo "${todo.title}" is stalled: ${reason}\nNext: ${next}`;

const neoTodoUnreachableNote = (todo: Pick<NeoTodo, 'id' | 'title'>) =>
  `Todo "${todo.title}" (${todo.id}) has nobody working on it and the daemon cannot restart it. Continue it, remove it, or ask the human with neo.question.ask only if they must decide.`;

const neoTodoMovedNote = (todo: Pick<NeoTodo, 'title'>, minutes: number) =>
  `Todo "${todo.title}" sat idle ${minutes} min with no progress, so the daemon moved it to a fresh worker.`;

const neoTodoHandoff = (todo: Pick<NeoTodo, 'title' | 'doneWhen'>) =>
  `Take over the todo "${todo.title}". It is done when: ${todo.doneWhen}. Its previous worker stopped making progress; read what it did, then finish the work.`;

export function neoTodoIdleReminder(todo: Pick<NeoTodo, 'title' | 'doneWhen'>, minutes: number) {
  return `Todo "${todo.title}" is not done yet (done when: ${todo.doneWhen}), and your session has been stopped for ${minutes} min. Continue it, or report what blocks you.`;
}

export const NEO_TODO_CUT_TURN =
  'Your last turn, or a background command it left running, was cut off by a restart. Check your worktree for what it already did, then carry on with the todo from there.';

export function planNeoTodoFailure(todo: NeoTodo, reason: string): NeoTodoPatch | null {
  return planNeoTodoBlocked(todo, 'failure', reason, NEO_TODO_FAILURE_NEXT);
}

export function planNeoTodoSettled(
  todo: NeoTodo,
  settled: { status: 'reported' | 'failed'; report: string }
): NeoTodoPatch | null {
  if (settled.status === 'failed') return planNeoTodoFailure(todo, settled.report);
  return todo.report === settled.report ? null : { report: settled.report };
}

export function planNeoTodoCheck(
  todo: NeoTodo,
  result: NeoTodoCheckResult | null,
  now: number
): NeoTodoPatch | null {
  if (!result || todo.state === 'done') return null;
  if (result.done && !result.failed)
    return { state: 'done', evidence: result.evidence, finishedAt: now };
  if (
    neoTodoFailed(todo) ||
    todo.blockedBy === 'held' ||
    (todo.blockedBy === 'waiting' && !isNeoCardWait(todo))
  )
    return null;
  if (result.failed) return planNeoTodoFailure(todo, result.failed);
  if (result.blocked)
    return todo.state === 'blocked' && todo.blockedBy !== 'check'
      ? null
      : planNeoTodoBlocked(todo, 'check', result.blocked.reason, result.blocked.nextAction);
  return null;
}

export function neoTodoNote(todo: NeoTodo): string {
  if (todo.state === 'done' && todo.evidence)
    return `Todo "${todo.title}" is done: ${todo.evidence}`;
  if (todo.state === 'done')
    return `Todo "${todo.title}" reported and is done:\n${todo.report ?? ''}`;
  if (isNeoTodoWorking(todo))
    return `Todo "${todo.title}" reported, and nothing checks it: record evidence for "${todo.doneWhen}"; closing it without a passed outcome check leaves it blocked, never done.\nIts report:\n${todo.report ?? ''}`;
  return `Todo "${todo.title}" is blocked: ${todo.blockedReason ?? ''}\nNext: ${
    todo.nextAction ?? ''
  }\nIts last report:\n${todo.report ?? '(none)'}`;
}

export function neoTodoStateEvent(todo: NeoTodo, wasCardWait = false): NeoAttentionEvent | null {
  const failed = neoTodoFailed(todo);
  if (failed && !wasCardWait) return null;
  const cardWaitProgress = isNeoCardWait(todo) || (failed && wasCardWait);
  return {
    kind:
      todo.state === 'done'
        ? 'todo.done'
        : todo.state === 'blocked' && !cardWaitProgress
          ? 'todo.blocked'
          : 'turn.report',
    subject: { type: 'todo', id: todo.id },
    since: todo.updatedAt,
    facts: {
      text: neoTodoNote(todo),
      ...(cardWaitProgress && { cardWaitProgress, blocked: failed }),
    },
  };
}

const neoRefreshableWait = (todo: NeoTodo | null) =>
  todo?.blockedBy === 'waiting' && todo.wait && !todo.wait.driverLimit
    ? { value: todo.wait }
    : { reason: null };

export function createNeoTodoRunner(deps: NeoTodoRunnerDeps) {
  const note = (
    kind: string,
    todo: Pick<NeoTodo, 'id'>,
    since: number,
    text: string,
    facts: Record<string, unknown> = {}
  ) =>
    deps.attend({ kind, subject: { type: 'todo', id: todo.id }, since, facts: { ...facts, text } });
  const noteState = async (todo: NeoTodo, wasCardWait = false) => {
    const event = neoTodoStateEvent(todo, wasCardWait);
    if (event) await deps.attend(event);
  };
  const statusSeen = new Map<string, string>();
  const workerLive = async (ask: NeoAsk, ref: WorkRef): Promise<NudgeLive | null> => {
    const synced = await sessions.read('syncedLive', ref);
    if (synced) return synced;
    const outcome = await deps.invoke(caller(ask), 'work.status', { ref });
    const live = readDriverLive(outcome);
    return live && { ...live, lastInputAt: readDriverLastInputAt(outcome) };
  };
  const formatGoal = (instruction: string, goal: NeoWorkGoal | null) =>
    (deps.packs().find((pack) => pack.workGoal)?.workGoal ?? withWorkGoal)(instruction, goal);
  const { store, sessions } = deps;
  const enabledPacks = () => deps.enabledPacks?.() ?? deps.packs();
  const checkPlan = createNeoPlanChecker(deps, enabledPacks);
  const signoffCard = createNeoPlanSignoffCard(deps, enabledPacks);
  const workerMemoryBlock = (memories: readonly NeoMemory[]) =>
    memories.length
      ? [
          "Neo's saved memories that may apply to this task:",
          ...memories.map(({ key, content }) => `- ${key}: ${content.slice(0, 500)}`),
        ].join('\n')
      : undefined;
  const workerBrief = (
    todo: NeoTodo,
    instruction: string,
    harness: string,
    existing: boolean,
    memoryBlock: string | undefined,
    template?: string
  ) => {
    if (
      todo.check?.pack === 'core' &&
      todo.check.kind === 'evidence' &&
      todo.check.params.path === todoEvidenceFile(todo.id)
    ) {
      instruction += `\n\nThis legacy check requires ${todoEvidenceFile(todo.id)}. Satisfy it privately; if it is outside your sandbox, report blocked until authorized access is available.`;
    }
    instruction += `\n\nWhen available on hyperneo-operations, use report {kind, text} for milestones (done, blocked, question or failed). It uses your assigned todo and sending Neo automatically. Use operations_list to find operations, operations_describe {name} for their schemas, and invoke {name, input} to run them.\n\nEven when told to stay quiet, report questions or blockers requiring a human decision with kind question or blocked and question: {title: short question, options: 2–6 short options, language: en or zh-Hans} in the human's configured language. For coordination questions, omit the question field. If report is unavailable or cannot find your assignment, use message.send with to: the sending Neo and include todoId: "${todo.id}" inside the question field when present. Do not keep working while waiting for a human decision.`;
    instruction = [
      ...enabledPacks().map((pack) =>
        template && pack.workerTemplate?.(todo) === template ? null : pack.workerContext?.()
      ),
      memoryBlock,
      instruction,
    ]
      .filter(Boolean)
      .join('\n\n');
    const pack = deps.packs().find((candidate) => candidate.id === todo.check?.pack);
    const recorded = existing ? sessions.readCard(todo.id) : null;
    if (!existing) return instruction;
    return (
      (pack?.workerBrief ?? withWorkerProvenance)(instruction, {
        model: recorded?.model ?? null,
        effort: recorded?.effort ?? null,
        harness,
      }) ?? instruction
    );
  };
  const refreshIdentity = (superpipe({})('neo.todo.refresh-identity') as PipelineAPI)
    .input(['todoId', 'ref', 'ask'])
    .pipe(
      (ref: WorkRef, ask: NeoAsk) => deps.invoke(caller(ask), 'work.status', { ref }),
      ['ref', 'ask'],
      'status'
    )
    .pipe(
      async (todoId: string, ref: WorkRef, status: OperationOutcome) => {
        const identity = readDriverIdentity(status);
        if (identity) await sessions.write('recordIdentity', todoId, ref, identity);
        return status;
      },
      ['todoId', 'ref', 'status'],
      'status'
    )
    .endAsync('status') as (todoId: string, ref: WorkRef, ask: NeoAsk) => Promise<OperationOutcome>;
  const starting = new Map<Promise<unknown>, string>();
  let drainingStarts = false;
  const compacting = new Map<string, () => void>();
  let reportCursor = 0;
  const caller = (ask: NeoAsk) => driverWorkCaller({ originSessionId: ask.sessionId });
  const readFolder = async (todo: NeoTodo): Promise<NeoWorkerFolder | null> => {
    const ref = sessions.readRef(todo.id);
    const ask = store.getMatter(todo.askId);
    if (!ref || !ask) return null;
    const outcome = await deps.invoke(caller(ask), 'work.folder.status', { ref });
    if (outcome.kind !== 'completed') return { state: 'unreadable', error: outcome.message };
    const result = WorkFolderResultSchema.safeParse(outcome.value);
    if (!result.success)
      return { state: 'unreadable', error: 'its daemon sent an unusable reply.' };
    return result.data.ok ? result.data.value : { state: 'unreadable', error: result.data.detail };
  };
  const tellLeftovers = async (after: NeoTodo, message: string) => {
    const told = await proceed(after.id, message, false);
    if (!('sent' in told))
      await note(
        'todo.blocked',
        after,
        after.updatedAt,
        `Todo "${after.title}" is blocked: ${after.blockedReason}\nIts worker could not be told (${told.ok ? (told.records?.join(' ') ?? 'no delivery') : told.reason}). Continue it or give the files to someone who can settle them.`
      );
  };
  const recompute = (superpipe({})('neo.todo.recompute-committed') as PipelineAPI)
    .input(['todo', 'patch', 'now', 'judgement'])
    .pipe(
      (todo: NeoTodo, patch?: NeoTodoPatch, judgement?: NeoTodoJudgement) =>
        patch?.state === 'done' || judgement?.state === 'done' ? readFolder(todo) : null,
      ['todo', 'patch', 'judgement'],
      'folder'
    )
    .pipe(
      (
        todo: NeoTodo,
        folder: NeoWorkerFolder | null,
        patch: NeoTodoPatch = {},
        now = Date.now(),
        judgement: NeoTodoJudgement = { state: 'no_opinion' }
      ) =>
        deps.write(neoTodoRunnerWrites, {
          method: 'recompute',
          args: [todo.id, todo.check, patch, now, judgement, folder, todo.updatedAt],
        }),
      ['todo', 'folder', 'patch', 'now', 'judgement'],
      'receipt'
    )
    .pipe(
      async (
        receipt: ReturnType<InstanceType<typeof neoTodoRunnerWrites.Repository>['recompute']>,
        todo: NeoTodo
      ) => {
        if (receipt.changed) deps.changed();
        if (receipt.startNext) await advance();
        if (receipt.todo && receipt.leftovers) await tellLeftovers(receipt.todo, receipt.leftovers);
        return receipt.todo ?? todo;
      },
      ['receipt', 'todo'],
      'todo'
    )
    .pipe(
      async (
        receipt: ReturnType<InstanceType<typeof neoTodoRunnerWrites.Repository>['recompute']>,
        todo: NeoTodo,
        now = Date.now()
      ) => {
        const { remaining } = receipt;
        if (!remaining) return todo;
        const result = await proceed(todo.id, remaining.message);
        const sent = result.ok && 'sent' in result ? result.sent : undefined;
        if (sent) {
          const input = 'input' in sent ? sent.input : null;
          const asked = { ...remaining.asked, at: Date.now(), input };
          await deps.write(neoPlanCheckWrites, { method: 'recordAsked', args: [todo.id, asked] });
          return todo;
        }
        const reason = `remaining_unsent: the question to its doer was not sent (${result.ok ? (result.records?.join(' ') ?? 'no delivery') : result.reason}).`;
        const blocked = { state: 'blocked', blockedBy: 'check', blockedReason: reason } as const;
        await deps.write(neoTodoRunnerWrites, {
          method: 'recompute',
          args: [
            todo.id,
            todo.check,
            { ...blocked, nextAction: reason },
            now,
            { state: 'no_opinion' },
          ],
        });
        deps.changed();
        return store.getTodo(todo.id) ?? todo;
      },
      ['receipt', 'todo', 'now'],
      'todo'
    )
    .endAsync('todo') as (
    todo: NeoTodo,
    patch?: NeoTodoPatch,
    now?: number,
    judgement?: NeoTodoJudgement
  ) => Promise<NeoTodo>;
  const finish = async (todo: NeoTodo, ask: NeoAsk, patch: NeoTodoPatch | null, now: number) => {
    if (!patch) return todo;
    const next = await recompute(todo, patch, now);
    if (todo.blockedBy === 'worktree' && next.blockedBy === 'worktree') return next;
    if (next.state === 'done' || next.state === 'blocked')
      await noteState(next, isNeoCardWait(todo));
    return next;
  };

  const startFailed = async (todo: NeoTodo, ask: NeoAsk, failure: string) => {
    const now = Date.now();
    const reason = `Could not start: ${failure}`;
    if (sessions.readStartInterrupted(todo.id))
      return {
        ok: true as const,
        todo: await finish(todo, ask, planNeoTodoFailure(todo, reason), now),
      };
    if (neoStartRetryDue(sessions.readRetries(todo.id))) {
      await recompute(todo, planNeoTodoFailure(todo, reason) ?? {}, now);
      return retry(todo.id, true);
    }
    const blocked = await recompute(todo, planNeoTodoFailure(todo, failure) ?? {}, now);
    await noteState(blocked);
    return { ok: true as const, todo: blocked };
  };

  const dispatch = async ({ todo, ask, target, moved, replaced }: Startable) => {
    const templates = new Set(
      enabledPacks().flatMap((pack) => {
        const key = pack.workerTemplate?.(todo);
        return key ? [key] : [];
      })
    );
    const template = templates.size === 1 ? templates.values().next().value : undefined;
    const localTemplate = (adapter: string, daemon?: string) =>
      adapter === 'hyperneo' && !daemon ? template : undefined;
    let excluded: WorkRef | undefined;
    if (target.verb === 'send') {
      if (
        deps.workerTemplate?.(target.ref) !== localTemplate(target.ref.adapter, target.ref.daemon)
      )
        return startFailed(
          todo,
          ask,
          'Start a new worker for this todo. The session uses a different worker template.'
        );
      const facts = await sessions.read('cleanWorkerFacts', todo.id);
      const compact = deps.workerCompact?.(target.ref.adapter)?.compact;
      let decision = planCleanWorker({
        sameTodo: facts?.sameTodo ?? false,
        named: facts?.named ?? false,
        started: !!facts?.record,
        remote: !!target.ref.daemon,
        sameMatter: facts?.sameMatter ?? false,
        released: !!facts?.record?.releasedAt,
        otherTodo: facts?.otherTodo ?? false,
        canCompact: !!compact,
      });
      if (decision.action === 'compact') {
        compacting.get(todo.id)?.();
        const confirmed = await compactBeforeReuse(
          { ref: target.ref, sameMatter: true, compact },
          caller(ask),
          (text, error) => log.warn(text, { todoId: todo.id }, error)
        );
        if (!confirmed) decision = { action: 'fresh', reason: 'not_confirmed' };
        else
          await sessions.write('recordWorkerReuse', todo.id, {
            worker: target.ref,
            result: 'compacted',
            ...confirmed,
          });
      }
      const current = store.getTodo(todo.id);
      if (current && current.state !== 'doing') return { ok: true as const, todo: current };
      if (decision.action === 'fresh' && facts?.record) {
        const record = facts.record;
        const old = target.ref;
        await sessions.write('recordWorkerReuse', todo.id, {
          worker: old,
          result: 'fresh',
          reason: decision.reason,
        });
        const pack = deps.packs().find((item) => item.id === todo.check?.pack);
        const preparationRequired =
          !!record.preparation || (!!pack?.prepareExecution && workerSandboxOn(target.sandbox));
        let refusal: string | null = null;
        if (record.preparation && (!workerSandboxOn(true) || !pack?.prepareExecution))
          refusal = 'The replacement cannot preserve its sandbox under the current settings.';
        else if (preparationRequired && target.preparationParameters === undefined)
          refusal =
            'Name the target or PR, head and prerequisite commits in a start before replacing this worker.';
        if (refusal) {
          log.warn('Clean worker replacement refused', { todoId: todo.id, reason: refusal });
          return {
            ok: true as const,
            todo: await finish(todo, ask, planNeoTodoFailure(todo, refusal), Date.now()),
          };
        }
        if (!record.folder || !record.machine)
          return startFailed(todo, ask, 'The worker start record has no folder or machine.');
        const folder = await gitWorktreeProject(record.folder);
        excluded = old;
        replaced = old;
        moved = `The previous worker could not be reused cleanly; the daemon moved this todo to a fresh worker.`;
        target = {
          verb: 'start',
          adapter: old.adapter,
          place: { machine: record.machine, folder, name: folder },
          ...(record.provider ? { provider: record.provider } : {}),
          ...(record.model ? { model: record.model } : {}),
          ...(record.effort ? { effort: record.effort } : {}),
          ...(record.preparation ? { sandbox: true } : { sandbox: target.sandbox }),
          preparationParameters: target.preparationParameters,
        };
      }
    }
    const status = target.verb === 'send' ? await refreshIdentity(todo.id, target.ref, ask) : null;
    const prepare = deps.packs().find((pack) => pack.id === todo.check?.pack);
    const exclusions =
      target.verb === 'start' ? await prepare?.workerStartExclusions?.(todo) : undefined;
    if (exclusions && 'reason' in exclusions) return startFailed(todo, ask, exclusions.reason);
    const workerTemplate =
      target.verb === 'start'
        ? localTemplate(target.adapter, target.place?.daemon)
        : deps.workerTemplate?.(target.ref);
    const templateBrief = workerTemplate
      ? enabledPacks()
          .find((pack) => pack.workerTemplate?.(todo) === workerTemplate)
          ?.workerTemplateBrief?.(todo)
      : undefined;
    let memoryBlock: string | undefined;
    if (target.verb === 'start' && templateBrief === undefined && deps.memories) {
      try {
        memoryBlock = workerMemoryBlock(
          await deps.memories(`${todo.title}\n${todo.instruction ?? ''}`)
        );
      } catch (error) {
        log.warn('Worker brief memory lookup failed', { todoId: todo.id }, error);
      }
    }
    const card = neoTodoCard(todo, ask, prepare?.workerRules);
    card.instruction =
      templateBrief === undefined
        ? workerBrief(
            todo,
            [card.instruction, todo.report && `Latest worker report:\n${todo.report}`]
              .filter(Boolean)
              .join('\n\n'),
            target.verb === 'start' ? target.adapter : target.ref.adapter,
            target.verb === 'send',
            memoryBlock,
            workerTemplate
          )
        : [
            ...enabledPacks().map((pack) => pack.workerTemplateContext?.(workerTemplate!)),
            templateBrief,
          ]
            .filter(Boolean)
            .join('\n\n');
    const localStart = target.verb === 'start' && !target.place?.daemon;
    const names = localStart ? deps.workerNames?.() : undefined;
    const deliver = async () => {
      if (target.verb === 'start' && templateBrief === undefined && prepare?.workerStartBrief) {
        const oldStatus =
          replaced && !replaced.daemon
            ? await deps.invoke(caller(ask), 'work.status', { ref: replaced }).catch(() => null)
            : null;
        const folder = oldStatus ? readDriverFolder(oldStatus) : undefined;
        card.instruction = await prepare.workerStartBrief(
          card.instruction,
          replaced
            ? {
                ...target.preparationParameters,
                replacedWorker: { ...replaced, ...(folder ? { folder } : {}) },
              }
            : target.preparationParameters
        );
      }
      const marker = todoDispatchMarker(todo.id, todo.startedAt!);
      card.instruction = `${marker}\n${card.instruction}`;
      const call = driverWorkCall(
        target,
        card,
        {
          workId: todo.id,
          goal: null,
          doneWhen: todo.doneWhen,
          checkKind: todo.check?.kind ?? null,
        },
        templateBrief === undefined ? formatGoal : (instruction) => instruction,
        target.verb === 'start' && !target.name
          ? await names?.(target.adapter, target.place)
          : undefined
      );
      if (target.verb === 'start' && prepare?.prepareExecution && workerSandboxOn(target.sandbox))
        call.input.preparation = {
          pack: prepare.id,
          parameters: target.preparationParameters ?? {},
          sandbox: true,
        };
      call.input.todoId = todo.id;
      if (target.verb === 'start') {
        call.input.role = 'do';
        call.input.provenance = templateBrief === undefined;
        if (exclusions || excluded)
          call.input.excludeRefs = [...(exclusions?.value ?? []), ...(excluded ? [excluded] : [])];
      }
      const message = String(call.input.message);
      const oversized = oversizedWorkMessage(message);
      call.input.message = message;
      const probe =
        target.verb === 'send'
          ? {
              baseline: readDriverSendBaseline(status!, Date.now(), !!target.ref.daemon),
              sent: readDriverSent(status!, message, todo.createdAt),
            }
          : null;
      const baseline = probe ? probe.baseline : Date.now();
      return {
        message,
        probe,
        baseline,
        outcome: oversized
          ? {
              kind: 'completed' as const,
              value: { ok: false as const, reason: 'message_too_large', detail: oversized },
            }
          : await deps.invoke(
              { ...caller(ask), ...(workerTemplate ? { workerTemplate } : {}) },
              call.name,
              call.input
            ),
      };
    };
    const { message, probe, baseline, outcome } = await (target.verb === 'start' && names
      ? names.withStart(target.adapter, target.place, deliver)
      : deliver());
    const result = readDriverOutcome(target, outcome);
    if (!('ref' in result) && result.reason === 'worker_busy') {
      const waiting = store.getTodo(todo.id);
      if (waiting?.state === 'todo' && sessions.get(todo.id)?.verb === 'send') {
        deps.changed();
        return { ok: true as const, todo: waiting };
      }
    }
    const limitWait =
      !('ref' in result) &&
      result.reason === 'usage_limited' &&
      !!result.retryAt &&
      (await waitForLimit(
        todo.id,
        result.retryAt,
        result.failure.replace(/^usage_limited: /, ''),
        'start'
      ));
    if (limitWait) return { ok: true as const, todo: store.getTodo(todo.id) ?? todo };
    if (!('ref' in result) && !result.reason) sessions.recordStartInterrupted(todo.id);
    if (!('ref' in result) && result.reason !== 'needs_you')
      return startFailed(todo, ask, result.failure);
    if (!('ref' in result))
      return {
        ok: true as const,
        todo: await finish(
          todo,
          ask,
          planNeoTodoBlocked(
            todo,
            'failure',
            `Could not start: ${result.failure}`,
            'Ask the human to open Claude Desktop, then retry this todo.'
          ),
          Date.now()
        ),
      };
    const opening = messageOpening(message);
    const committed = await sessions.write('recordDispatch', {
      todoId: todo.id,
      askId: ask.id,
      ref: result.ref,
      startedAt: result.startedAt ?? ('queued' in result ? undefined : (baseline ?? undefined)),
      link: result.link,
      observed: { model: result.model, effort: result.effort },
      keepIdentity: target.verb === 'send',
      target,
      sent: probe
        ? probe.sent && { ...probe.sent, receipt: result.receipt, delivery: result.delivery }
        : opening
          ? { inputBefore: 0, opening, ...(result.receipt ? { receipt: result.receipt } : {}) }
          : null,
    });
    sessions.clearRetries(todo.id);
    if (!committed.matterOpen)
      await deps.invoke(caller(ask), 'work.stop', { ref: result.ref }).catch(() => null);
    if (moved)
      await note('todo.line_moved', todo, Date.now(), moved).catch((error) =>
        log.warn('Line-moved note not recorded', { todoId: todo.id }, error)
      );
    deps.changed();
    return { ok: true as const, todo: committed.todo ?? todo };
  };

  const trackerHolds = async () => {
    const adapters = (deps.enabledPacks?.() ?? deps.packs()).flatMap((pack) => pack.tracker ?? []);
    if (!adapters.length) return {};
    const facts = (await deps.write(neoTrackerReads, { method: 'facts', args: [] })) as ReturnType<
      import('../../storage/repositories/neo-tracker-mirror.ts').NeoTrackerMirrorRepository['facts']
    >;
    const enabled = facts.todos.flatMap((todo) => {
      const ask = facts.asks.find((ask) => ask.id === todo.askId && ask.status === 'open');
      if (!ask || todo.state !== 'todo' || todo.startedAt !== null) return [];
      return adapters
        .filter((adapter) => adapter.enabled({ kind: 'todo', ask, todo }))
        .map((adapter) => ({ todoId: todo.id, tracker: adapter.id }));
    });
    const plan = planNeoTrackerStarts(facts, enabled);
    for (const todo of plan.missing)
      await note(
        'driver.health',
        todo,
        todo.updatedAt,
        `Todo "${todo.title}" (${todo.id}): its tracker item is missing after three failures; work continues.`
      ).catch((error) => log.warn('Missing tracker note pending', { todoId: todo.id }, error));
    return plan.holds;
  };
  const readQueueFacts = async () => sessions.read('queueFacts', await trackerHolds());

  type QueueFacts = ReturnType<NeoTodoSessionRepository['queueFacts']>;
  const readBusyWorkers = async ({
    candidates,
  }: {
    candidates: readonly { id: string; worker: string | null; ref: WorkRef | null }[];
  }) => {
    const targets = new Map(
      candidates.flatMap((row) => (row.ref && row.worker ? [[row.worker, row]] : []))
    );
    const busy: string[] = [];
    for (const [worker, { id, ref }] of targets) {
      const ask = store.getMatter(store.getTodo(id)?.askId ?? '');
      if (!ask || !ref || ref.adapter === 'space') continue;
      const synced = await sessions.read('syncedLive', ref);
      if (
        isBusyWork(synced?.status) ||
        readDriverHolds(await deps.invoke(caller(ask), 'work.status', { ref }))
      )
        busy.push(worker);
    }
    return busy;
  };

  type WorkerWait = ReturnType<typeof planNeoTodoWaits>['waits'][number];
  const recordWaits = async (
    { waits }: { waits: readonly (Pick<WorkerWait, 'id' | 'reason'> & Partial<WorkerWait>)[] },
    now: number
  ): Promise<void> => {
    const openPrs = new Map<string, string | null>();
    for (const { id, worker, reservation, reason: working } of waits) {
      const holder = reservation ? store.getTodo(reservation) : null;
      let url = holder && openPrs.get(holder.id);
      if (holder && url === undefined) {
        const pack = deps.packs().find((pack) => pack.id === holder.check?.pack);
        url =
          (await pack?.todos?.openPr?.(holder.id).catch((error) => {
            log.warn('Worker reservation check pending', { todoId: holder.id }, error);
            return null;
          })) ?? null;
        openPrs.set(holder.id, url);
      }
      const reason =
        worker && holder && url ? neoReservedWorkerWait(worker, holder.title, url) : working;
      const todo = store.getTodo(id);
      const ask = todo && store.getMatter(todo.askId);
      if (!todo || !ask) continue;
      const waited = isNeoTodoWorkerWait(todo.reason);
      if (reason && neoTodoWorkerWaitKey(reason) !== neoTodoWorkerWaitKey(todo.reason))
        restartLadder(id, now);
      if (reason !== todo.reason && (reason || waited)) {
        store.updateTodo(todo, { reason }, now);
        deps.changed();
      }
      const incident = reason && sessions.readNudge(id);
      const plan = incident ? planNudge(incident, now) : null;
      if (!incident || !reason || !plan) continue;
      sessions.recordNudge(id, { ...incident, nudges: plan.nudges });
      if (plan.kind === 'escalate')
        await note(
          'todo.stalled',
          todo,
          incident.since,
          neoTodoStallNote(
            todo,
            reason,
            url
              ? 'Wait for that PR, or add a replacement todo for another worker to the same ask first, then remove this todo with replacedBy so the ask keeps its link.'
              : undefined
          )
        );
    }
  };

  const readQueue = (superpipe({})('neo.todo.read-queue') as PipelineAPI)
    .input(['now'])
    .pipe(() => readQueueFacts(), 'now', 'facts')
    .pipe(readBusyWorkers, 'facts', 'busy')
    .pipe(planNeoTodoWaits, ['facts', 'busy'], 'plan')
    .pipe(recordWaits, ['plan', 'now'], 'recorded')
    .pipe(
      ({ candidates }: QueueFacts, { running }: ReturnType<typeof planNeoTodoWaits>) => ({
        candidates,
        running,
      }),
      ['facts', 'plan'],
      'queue'
    )
    .endAsync('queue') as (now: number) => Promise<Pick<QueueFacts, 'candidates' | 'running'>>;

  const awaitFreeWorker = async (todoId: string) => {
    const todo = store.getTodo(todoId);
    const target = sessions.get(todoId);
    if (todo?.state !== 'todo' || todo.startedAt !== null || target?.verb !== 'send')
      return { value: null };
    const clean = await sessions.read('cleanWorkerFacts', todoId);
    if (clean?.record && !clean.sameTodo && !clean.named && !target.ref.daemon) {
      await recordWaits({ waits: [{ id: todoId, reason: null }] }, Date.now());
      return { value: null };
    }
    const worker = neoWorkerKey(target.ref);
    const facts = await readQueueFacts();
    const candidate = { id: todoId, worker, ref: target.ref };
    const busy = await readBusyWorkers({ candidates: [candidate] });
    if (!busy.length) {
      await recordWaits({ waits: [{ id: todoId, reason: null }] }, Date.now());
      return { value: null };
    }
    await recordWaits(planNeoTodoWaits({ ...facts, candidates: [candidate] }, busy), Date.now());
    return { reason: { ok: true as const, todo: store.getTodo(todoId) ?? todo } };
  };

  const chooseTarget = async (
    todoId: string,
    hold: string | null
  ): Promise<Gate<NeoTodoTarget | null> & { note?: string }> => {
    const todo = store.getTodo(todoId);
    const ask = todo && store.getMatter(todo.askId);
    const target = sessions.get(todoId);
    const pack = deps.packs().find((candidate) => candidate.id === todo?.check?.pack);
    if (
      !todo?.instruction ||
      ask?.status !== 'open' ||
      !pack?.workerTarget ||
      todo.state !== 'todo' ||
      todo.startedAt !== null ||
      (target?.verb !== 'start' && target?.verb !== 'send') ||
      neoTodoStartRefusal(todo, store.listFamilyTodos(ask.id), store.gateQuestions(ask), hold)
    )
      return { value: null };
    const decision = await pack.workerTarget(todo, target, (ref) =>
      deps.invoke(caller(ask), 'work.status', { ref })
    );
    if ('reason' in decision) {
      const reason = `${TARGET_WAIT}${decision.reason}`;
      if (todo.reason === reason) return record(todo, reason);
      const waiting = store.updateTodo(todo, { reason }, Date.now());
      deps.changed();
      await note('todo.unworked', waiting, waiting.updatedAt, reason, { reason: 'queue' });
      return record(waiting, reason);
    }
    if (!decision.value) return { value: null };
    if (todo.reason?.startsWith(TARGET_WAIT)) {
      store.updateTodo(todo, { reason: null }, Date.now());
      deps.changed();
    }
    const chosen = decision.value;
    if (
      chosen.verb === 'send' &&
      (target.verb !== 'send' || neoWorkerKey(target.ref) !== neoWorkerKey(chosen.ref))
    )
      await sessions.write('queueOn', todoId, chosen.ref, '');
    return chosen.verb === 'start'
      ? { value: chosen, ...(decision.note ? { note: decision.note } : {}) }
      : { value: null };
  };

  const readBreakdownReadiness = async (plan: NeoTodo | null) => {
    const policy = breakdownPolicy(plan, enabledPacks());
    if (!plan || !policy || !needsPlanBreakdown(plan, store.listFamilyTodos(plan.askId)))
      return null;
    const ready = await policy.ready(plan);
    return 'ready' in ready && ready.merged && policy.consentNeeded(plan) ? null : ready;
  };

  const claimAndDispatch = (superpipe({})('neo.todo.start') as PipelineAPI)
    .input(['todoId', 'replaced'])
    .pipe(async (todoId: string) => (await trackerHolds())[todoId] ?? null, 'todoId', 'hold')
    .pipe(chooseTarget, ['todoId', 'hold'], 'chosen')
    .pipe(
      (chosen: Gate<NeoTodoTarget | null>) =>
        'reason' in chosen ? { reason: chosen.reason } : { value: chosen.value },
      'chosen',
      'result:outcome'
    )
    .pipe(awaitFreeWorker, 'todoId', 'result:outcome')
    .pipe(
      async (id: string) => {
        const binding = store.getTodo(id)?.breakdown;
        if (!binding) return { value: null };
        const ready = await readBreakdownReadiness(store.getCheckable(binding.planId));
        return ready && 'ready' in ready && ready.revision === binding.revision
          ? { value: null }
          : fail('breakdown_design_not_ready');
      },
      'todoId',
      'result:outcome'
    )
    .pipe(
      (todoId: string, hold: string | null) =>
        deps.write(neoTodoRunnerWrites, { method: 'claim', args: [todoId, Date.now(), hold] }),
      ['todoId', 'hold'],
      'receipt'
    )
    .pipe(
      async (
        receipt: ReturnType<InstanceType<typeof neoTodoRunnerWrites.Repository>['claim']>,
        chosen: { value: NeoTodoTarget | null; note?: string },
        todoId: string,
        replaced?: WorkRef
      ): Promise<Gate<Startable>> => {
        if (receipt.changed) deps.changed();
        const refused = !receipt.ok && chosen.value?.verb === 'start' && store.getTodo(todoId);
        if (refused)
          await deps
            .packs()
            .find((pack) => pack.id === refused.check?.pack)
            ?.workerTargetRefused?.(refused);
        return !receipt.ok
          ? fail(receipt.reason)
          : receipt.ask && receipt.target
            ? {
                value: {
                  todo: receipt.todo,
                  ask: receipt.ask,
                  target:
                    receipt.target.verb === 'start' && chosen.value?.verb === 'start'
                      ? chosen.value
                      : receipt.target,
                  ...(chosen.note ? { moved: chosen.note } : {}),
                  ...(replaced ? { replaced } : {}),
                },
              }
            : { reason: { ok: true, todo: receipt.todo, records: receipt.records ?? [] } };
      },
      ['receipt', 'chosen', 'todoId', 'replaced'],
      'result:outcome'
    )
    .pipe(dispatch, 'outcome', 'outcome')
    .endAsync('outcome') as (
    todoId: string,
    replaced?: WorkRef
  ) => Promise<{ ok: true; todo: NeoTodo; records?: string[] } | Rejection>;

  const startQueued = async (todoId: string) => {
    try {
      return await start(todoId);
    } catch (error) {
      const todo = store.getTodo(todoId);
      if (todo)
        await note(
          'todo.unworked',
          todo,
          todo.updatedAt,
          `Todo "${todo.title}" (${todo.id}) could not start: ${String(error)}`
        );
      throw error;
    } finally {
      compacting.delete(todoId);
    }
  };

  const queue = createWorkQueue<NudgeClaim>(
    {
      queue: () => readQueueFacts(),
      waiting: () => readQueue(Date.now()),
      claim: (todoId, now, move) => nudge(todoId, now, move),
      act: (claim, now) => act(claim, now),
      start: (todoId) => {
        const yielded = new Promise<void>((resolve) => compacting.set(todoId, resolve));
        return Promise.race([startQueued(todoId), yielded]);
      },
    },
    deps.limits
  );
  const fill = () => queue.fill();
  const advance = () => fill().catch(() => undefined);

  const trackStart = <T>(todoId: string, pending: Promise<T>) => {
    starting.set(pending, todoId);
    return pending.finally(() => starting.delete(pending));
  };

  const start = async (todoId: string, replaced?: WorkRef) =>
    drainingStarts
      ? fail('daemon_stopping: queued work will start after restart.').reason
      : trackStart(todoId, claimAndDispatch(todoId, replaced));

  const recoverStart = (superpipe({})('neo.todo.recover-committed-start') as PipelineAPI)
    .input(['todoId'])
    .pipe(
      async (todoId: string) => {
        const candidate = await sessions.read('startRecovery', todoId);
        return candidate ? { value: candidate } : { reason: null };
      },
      'todoId',
      'result:candidate'
    )
    .pipe(
      async (candidate: TodoStartRecovery) => {
        if (candidate.ask.status !== 'open') return { value: null };
        const observation = await observeTodoStart(candidate, (name, input) =>
          deps.invoke(caller(candidate.ask), name, input)
        );
        if ('reason' in observation && Date.now() - candidate.claimedAt >= START_RECOVERY_NOTICE_MS)
          await note(
            'todo.stalled',
            candidate.todo,
            candidate.claimedAt,
            `Todo "${candidate.todo.title}" is waiting for worker confirmation after a restart. The daemon will keep checking.`
          );
        return observation;
      },
      'candidate',
      'result:recovery'
    )
    .pipe(
      (candidate: TodoStartRecovery, recovered: RecoveredStart | null) =>
        deps.write(neoTodoRunnerWrites, {
          method: 'recover',
          args: [candidate.todo.id, candidate.claimedAt, recovered, Date.now()],
        }),
      ['candidate', 'recovery'],
      'receipt'
    )
    .pipe(
      (receipt: ReturnType<InstanceType<typeof neoTodoRunnerWrites.Repository>['recover']>) => {
        if (receipt.changed) deps.changed();
      },
      'receipt',
      'notified'
    )
    .endAsync('notified') as (todoId: string) => Promise<void | null>;

  const drainStarts = async (timeoutMs = 5_000) => {
    drainingStarts = true;
    if (!starting.size) return;
    const timer = new AbortController();
    try {
      await Promise.race([
        Promise.allSettled(starting.keys()),
        delay(timeoutMs, undefined, { signal: timer.signal }),
      ]);
    } finally {
      timer.abort();
    }
  };

  type TurnQuestionNote = { event: NeoAttentionEvent; question?: WorkTurnQuestion };
  const noteTurnQuestion = (superpipe({})('neo.todo.note-turn-question') as PipelineAPI)
    .input(['todoId', 'question', 'lastInputAt'])
    .pipe(
      (
        todoId: string,
        question: WorkTurnQuestion,
        lastInputAt: number | null
      ): { value: TurnQuestionNote } | { reason: undefined } => {
        const todo = store.getTodo(todoId);
        if (!todo) return { reason: undefined };
        const followed =
          isNeoTodoWorking(todo) || ['worker', 'waiting'].includes(todo.blockedBy ?? '');
        const incident = sessions.readNudge(todoId);
        if (
          (followed || todo.blockedBy === 'stalled') &&
          question.wait !== undefined &&
          incident?.turnQuestion === question.id &&
          incident.turnQuestionWake
        )
          return { value: { event: incident.turnQuestionWake } };
        if (!followed) return { reason: undefined };
        const due = neoTurnQuestionDue(
          question,
          {
            noted: incident?.turnQuestion,
            notedWait: incident?.turnQuestionWait,
            anchor: sessions.readStartedAt(todoId) ?? sessions.readSent(todoId)?.inputBefore ?? 0,
            lastInputAt,
          },
          Date.now()
        );
        if (!due) return { reason: undefined };
        const relay = incident?.turnQuestionCard;
        const card =
          question.wait !== undefined && relay?.questionId === question.id
            ? store.getQuestion(relay.cardId)
            : null;
        return {
          value: {
            question,
            event: turnQuestionEvent(todo, question, !!card && neoQuestionCoversTodo(card, todo)),
          },
        };
      },
      ['todoId', 'question', 'lastInputAt'],
      'result:note'
    )
    .pipe(
      async ({ question, event }: TurnQuestionNote) => {
        if (!question || question.wait !== undefined) return event;
        await deps.attend(event);
        return undefined;
      },
      'note',
      'wake'
    )
    .pipe(
      async (
        todoId: string,
        { question }: TurnQuestionNote,
        wake: NeoAttentionEvent | undefined
      ) => {
        if (question) await sessions.write('stageTurnQuestion', todoId, question, Date.now(), wake);
        return wake;
      },
      ['todoId', 'note', 'wake'],
      'stagedWake'
    )
    .pipe(
      async (todoId: string, wake: NeoAttentionEvent | undefined) => {
        if (wake && turnQuestionWakeHandedOff(await deps.attend(wake)))
          await sessions.write('finishTurnQuestionWake', todoId, wake);
      },
      ['todoId', 'stagedWake'],
      'noted'
    )
    .endAsync('noted') as (
    todoId: string,
    question: WorkTurnQuestion,
    lastInputAt: number | null
  ) => Promise<void>;

  const noteNeedsYou = async (todoId: string, outcome: OperationOutcome, ref: WorkRef) => {
    const live = readDriverLive(outcome);
    if (!live || live.status !== 'needs_you') return;
    if (live.turnQuestion)
      return noteTurnQuestion(todoId, live.turnQuestion, readDriverLastInputAt(outcome));
    const now = Date.now();
    const todo = await sessions.write('claimNeedsYou', todoId, now);
    if (!todo) return;
    await note('turn.report', todo, now, neoTodoNeedsYouNote(todo, live, ref), {
      ...(isNeoCardWait(todo) && { cardWaitProgress: true }),
    });
  };

  const readWaitStatus = async <T extends OperationOutcome | null>(
    todoId: string,
    ref: WorkRef,
    read: () => Promise<T>,
    confirmingStop = false
  ) => {
    const stage = turnQuestionStage(sessions.readNudge(todoId));
    const outcome = await read();
    const live = outcome && readDriverLive(outcome);
    const stopped = !!live && ['done', 'failed', 'stopped'].includes(live.status);
    const ended = await endGoneQuestion(todoId, ref, stage, live, confirmingStop ? stopped : null);
    return { outcome, live, stopped, ended };
  };
  const endGoneQuestion = async (
    todoId: string,
    ref: WorkRef,
    stage: TurnQuestionStage | null,
    live: ReturnType<typeof readDriverLive>,
    stopped: boolean | null = null
  ) => {
    const ended =
      stage &&
      live &&
      (stopped ?? (live.status !== 'needs_you' || live.turnQuestion?.id !== stage.id))
        ? await sessions.write('endTurnQuestion', todoId, ref, stage, Date.now())
        : null;
    if (ended === 'retired') deps.changed();
    return ended;
  };
  const notePromptDuringWait = async (
    todoId: string,
    ref: WorkRef,
    stage: TurnQuestionStage | null,
    outcome: OperationOutcome
  ) => {
    if (await sessions.write('recordProgress', todoId, ref, null, outcome, Date.now()))
      deps.changed();
    const live = readDriverLive(outcome);
    if (!live) return;
    const ended = await endGoneQuestion(todoId, ref, stage, live);
    if (ended === 'stale' || ended === 'retired') return;
    await noteNeedsYou(todoId, outcome, ref);
  };

  const continuingCuts = new Set<string>();
  const continueCut = (superpipe({})('neo.todo.continue-cut-turn') as PipelineAPI)
    .input(['todoId', 'ref', 'cutAt'])
    .pipe((todoId: string) => sessions.read('nudgeFacts', todoId), 'todoId', 'facts')
    .pipe(
      (facts: NudgeFacts | null, ref: WorkRef, cutAt: number) =>
        facts &&
        neoWorkerKey(facts.ref) === neoWorkerKey(ref) &&
        mayContinueCutTurn(facts, sessions.inputs.list(ref), cutAt)
          ? { value: facts.todo.id }
          : { reason: null },
      ['facts', 'ref', 'cutAt'],
      'result:continued'
    )
    .pipe((todoId: string) => proceed(todoId, NEO_TODO_CUT_TURN), 'continued', 'continued')
    .endAsync('continued') as (todoId: string, ref: WorkRef, cutAt: number) => Promise<unknown>;
  const continueCutTurn = async (todoId: string, ref: WorkRef, cutAt: number) => {
    if (continuingCuts.has(todoId)) return;
    continuingCuts.add(todoId);
    await continueCut(todoId, ref, cutAt).finally(() => continuingCuts.delete(todoId));
  };

  const settleDeps = (
    ask: NeoAsk,
    wasCardWait: boolean,
    refuse: () => void,
    refused: () => boolean
  ): NeoDriverSettleDeps => ({
    readStartedAt: (id) => sessions.readStartedAt(id),
    readSent: (id) => {
      const todo = store.getTodo(id);
      return neoCardSent(sessions.readSent(id), todo ? neoTodoCard(todo, ask) : null);
    },
    isContinuing: (id) =>
      sessions.get(id)?.verb === 'send' || sessions.readFollowAnchor(id) !== null,
    readStatus: async (card, ref, since, receipt) => {
      const { outcome, ended } = await readWaitStatus(card.id, ref, () =>
        deps.invoke(caller(ask), 'work.status', {
          ref,
          ...(since !== null ? { since } : {}),
          ...(receipt ? { receipt } : {}),
        })
      );
      const cutAt = readDriverTurnCut(outcome);
      if (ended === 'stale' || cutAt === null) refuse();
      else await observe(card.id, outcome, ref);
      if (cutAt) await continueCutTurn(card.id, ref, cutAt);
      return outcome;
    },
    recordProgress: (id, ref, landed, outcome, now) =>
      refused()
        ? Promise.resolve(false)
        : sessions.write('recordProgress', id, ref, landed, outcome, now),
    notifyChanged: () => deps.changed(),
    noteUnsettled: async (card, ref, outcome) => {
      if (!refused()) await noteNeedsYou(card.id, outcome, ref);
    },
    forgetActivity: () => {},
    transition: (card, settled) => {
      const todo = store.getTodo(card.id);
      if (
        refused() ||
        !todo ||
        !isNeoTodoWorking(todo) ||
        todo.updatedAt !== card.updatedAt ||
        isNeoCardWait(todo) !== wasCardWait
      ) {
        refuse();
        return null;
      }
      const now = Date.now();
      const patch =
        todo.breakdown && settled.status === 'reported' ? null : planNeoTodoSettled(todo, settled);
      return patch ? neoTodoCard(store.updateTodo(todo, patch, now), ask) : null;
    },
    anchorFollow: (id, at) => sessions.recordFollowAnchor(id, at),
    returnReport: async (card) => {
      const todo = store.getTodo(card.id);
      if (todo && (!isNeoTodoWorking(todo) || !todo.check)) await noteState(todo, wasCardWait);
    },
  });

  const settle = async (todoId: string, ref: WorkRef) => {
    const todo = store.getTodo(todoId);
    const ask = todo ? store.getMatter(todo.askId) : null;
    let refused = false;
    if (todo && ask)
      await settleNeoDriverWork(
        settleDeps(
          ask,
          isNeoCardWait(todo),
          () => {
            refused = true;
          },
          () => refused
        ),
        neoTodoCard(todo, ask),
        ref
      );
    return !refused;
  };

  const check = async (todo: NeoTodo, now: number) => {
    const packs = deps
      .packs()
      .filter((candidate) => !todo.check || candidate.id === todo.check.pack)
      .flatMap((candidate) => candidate.todos ?? []);
    const ask = store.getMatter(todo.askId);
    let passed = false;
    if (!packs.length || !ask) return passed;
    for (const rule of packs) {
      const pack =
        todo.check && deps.packs().find((candidate) => candidate.id === todo.check?.pack);
      const judgement =
        pack && pack.readFacts && pack.judge ? pack.judge(todo, await pack.readFacts(todo)) : null;
      const result = judgement ? null : await rule.check(todo);
      const completion =
        judgement ??
        (result?.done && !result.failed
          ? { state: 'done' as const, evidence: result.evidence }
          : null);
      const live = await store.read('getCheckable', todo.id);
      if (!live?.check || !sameNeoTodoCheck(todo, live)) continue;
      passed ||= completion?.state === 'done';
      if (neoTodoFailed(live) && completion?.state !== 'done') continue;
      const next = completion
        ? await recompute(live, {}, now, completion)
        : await finish(live, ask, planNeoTodoCheck(live, result, now), now);
      if (
        completion &&
        (next.state !== live.state || next.blockedReason !== live.blockedReason) &&
        ['done', 'blocked'].includes(next.state)
      )
        await noteState(next, isNeoCardWait(live));
    }
    deps.changed();
    return passed;
  };

  const recheckFolder = async (todoId: string, passed: boolean, now: number) => {
    const todo = store.getTodo(todoId);
    const ask = todo && store.getMatter(todo.askId);
    if (!ask || todo.state !== 'blocked' || todo.blockedBy !== 'worktree' || passed) return;
    const folder = todo.check ? await readFolder(todo) : null;
    await finish(todo, ask, planWorktreeRecheck(todo, folder, now), now);
  };

  const endWait = async (id: string, todo: NeoTodo, wait: NonNullable<NeoTodo['wait']>) => {
    const condition = wait.until;
    const due = wait.reviewAt !== undefined && Date.now() >= wait.reviewAt;
    const result = condition
      ? await deps
          .packs()
          .find((pack) => pack.id === condition.pack)
          ?.todos?.wait?.read(condition, id)
      : !wait.probe && due && { merged: true as const };
    if (!result || result === 'pending' || (!result.merged && wait.failed)) return;
    const receipt = await deps.write(neoTodoMutations, {
      input: {
        kind: 'edit',
        todoId: id,
        wait: result.merged ? null : undefined,
        waitResult: { since: wait.since, failure: result.merged ? undefined : result },
      },
      now: Date.now(),
    });
    if (!receipt.ok || !('startNext' in receipt)) return;
    deps.changed();
    if (!result.merged) return;
    const released = `Todo (${id}) stopped waiting ${'url' in result ? `after ${result.url} ${result.event ?? 'merged'}` : 'at its review time'}.`;
    let continued = false;
    try {
      if (wait.resumeWorker && receipt.todo.blockedBy === 'worker') {
        const sent = await proceed(id, `${released} Continue the todo where you left off.`);
        continued = 'sent' in sent;
      }
    } finally {
      await note(
        'todo.wait_ended',
        todo,
        wait.since,
        released +
          (continued
            ? ' The daemon requested a continuation.'
            : receipt.todo.startedAt === null
              ? ''
              : ' Please continue its worker.'),
        { since: wait.since }
      );
    }
  };
  const refreshWait = (superpipe({})('neo.todo.refresh-wait') as PipelineAPI)
    .input(['todoId'])
    .pipe((todoId: string) => store.read('getCheckable', todoId), 'todoId', 'todo')
    .pipe(neoRefreshableWait, 'todo', 'result:wait')
    .pipe(endWait, ['todoId', 'todo', 'wait'], 'ended')
    .endAsync('ended') as (todoId: string) => Promise<void>;

  const observe = async (id: string, outcome: OperationOutcome, ref: WorkRef) => {
    const todo = store.getTodo(id);
    const turns = readDriverTurnEnds(outcome);
    if (!turns.length) return;
    const ask = todo && store.getMatter(todo.askId);
    const current = sessions.readRef(id);
    if (
      !todo ||
      !ask ||
      ask.status !== 'open' ||
      current?.adapter !== ref.adapter ||
      current.id !== ref.id ||
      current.daemon !== ref.daemon
    )
      return;
    const inputs = sessions.inputs.list(ref);
    const priorStatus = sessions.readLiveStatus(id);
    const latestAt = Math.max(...turns.map((turn) => turn.at));
    for (const turn of turns) {
      const temporalDispatch = inputs.findLast((input) => {
        const result = input.outcome;
        return (
          input.acceptedAt <= turn.at &&
          result &&
          'ref' in result &&
          result.ref.adapter === ref.adapter &&
          result.ref.id === ref.id &&
          result.ref.daemon === ref.daemon
        );
      });
      const anchor = sessions.readFollowAnchor(id) ?? todo.startedAt ?? todo.createdAt;
      const previous = turns
        .filter((item) => item.at < turn.at)
        .reduce((at, item) => Math.max(at, item.at), -Infinity);
      const receipts = inputs.flatMap((item) =>
        item.outcome && 'ref' in item.outcome && item.outcome.receipt
          ? [{ inputId: item.outcome.receipt.inputId, dispatchId: item.id }]
          : []
      );
      const sentReceipt = sessions.readSent(id)?.receipt;
      if (sentReceipt)
        receipts.push({
          inputId: sentReceipt.inputId,
          dispatchId: temporalDispatch?.id ?? sentReceipt.inputId,
        });
      const origin = neoTurnOrigin(readDriverInputs(outcome) ?? [], turn, previous, receipts);
      if (origin.humanInput !== undefined) {
        if (turn.at <= anchor) continue;
        await deliverNeoTurnReport(
          ask,
          todo,
          'human',
          ref,
          readDriverLive(outcome),
          { ...turn, humanInput: origin.humanInput },
          ({ facts }) =>
            deps.tell(
              ask,
              todo,
              String(facts.text),
              neoDerivedId(JSON.stringify(['neo-human-turn', ref, turn.id, facts.text])),
              'turn.human_work',
              turn.at
            ),
          sessions.turnReports
        );
        await sessions.write('recordFollowAnchor', id, turn.at);
        continue;
      }
      const dispatch = origin.dispatchId
        ? (inputs.find((item) => item.id === origin.dispatchId) ?? { id: origin.dispatchId })
        : temporalDispatch;
      if (!['doing', 'blocked'].includes(todo.state)) continue;
      if (dispatch && turn === turns.reduce((last, item) => (item.at >= last.at ? item : last))) {
        const now = Date.now();
        const packs = deps.packs();
        const blocker = parseNeoWorkerBlocker(turn.message, packs);
        const until =
          blocker?.kind === 'waiting'
            ? readNeoTodoWait(
                { todoId: id, reason: blocker.reason, until: blocker.until },
                packs,
                null
              ).until
            : undefined;
        if (blocker && (blocker.kind !== 'waiting' || until)) {
          const receipt = (await deps.write(neoTodoRunnerWrites, {
            method: 'blocker',
            args: [todo, ref, dispatch.id, turn, now, until ? { ...blocker, until } : blocker],
          })) as ReturnType<InstanceType<typeof neoTodoRunnerWrites.Repository>['blocker']>;
          if (receipt.changed) deps.changed();
        }
      }
      const notice = dispatch && 'todoId' in dispatch && dispatch.todoId === null;
      if (dispatch && (notice || !('todoId' in dispatch) || dispatch.todoId === id)) {
        const reportTodo = store.getTodo(todo.id) ?? todo;
        const questions = store.todoCards(reportTodo);
        await deliverNeoTurnReport(
          ask,
          reportTodo,
          dispatch.id,
          ref,
          readDriverLive(outcome),
          notice ? { ...turn, notice } : turn,
          deps.attend,
          sessions.turnReports,
          {
            priorStatus,
            state: reportTodo.state,
            blockedBy: reportTodo.blockedBy,
            questionOpen: questions.some((question) => neoQuestionCoversTodo(question, reportTodo)),
          },
          latestAt
        );
      }
    }
  };

  const restartLadder = (todoId: string, now: number, preserveStage = true) => {
    const prior = sessions.readNudge(todoId);
    sessions.recordNudge(todoId, {
      ...(preserveStage && liveTurnQuestionStage(prior)),
      since: now,
      nudges: 0,
      ...(prior?.redispatched ? { redispatched: true } : {}),
    });
  };
  const follow = (superpipe({})('neo-todo-follow') as PipelineAPI)
    .input(['todo', 'now'])
    .pipe(
      (todo: NeoTodo) => {
        const ref = sessions.readRef(todo.id);
        const ask = store.getMatter(todo.askId);
        return ((todo.state === 'doing' && todo.report) ||
          (todo.state === 'blocked' &&
            todo.blockedBy !== 'held' &&
            (todo.blockedBy !== 'waiting' || isNeoCardWait(todo)))) &&
          ref &&
          ask?.status === 'open'
          ? { value: { ref, ask } }
          : { reason: null };
      },
      'todo',
      'result:target'
    )
    .pipe(
      async (todo: NeoTodo, target: { ref: WorkRef; ask: NeoAsk }, now: number) => {
        const since = sessions.readFollowAnchor(todo.id) ?? todo.updatedAt;
        const sent = sessions.readSent(todo.id);
        const { outcome, live, ended } = await readWaitStatus(todo.id, target.ref, () =>
          deps.invoke(caller(target.ask), 'work.status', {
            ref: target.ref,
            since: sent?.inputBefore ?? since,
            ...(sent?.receipt ? { receipt: sent.receipt } : {}),
          })
        );
        if (ended === 'stale') return;
        await observe(todo.id, outcome, target.ref);
        if (ended === 'retired') return;
        if (await sessions.write('recordProgress', todo.id, target.ref, null, outcome, now))
          deps.changed();
        const incident = sessions.readNudge(todo.id);
        const relay = incident?.turnQuestionCard;
        const card = relay && isNeoCardWait(todo) ? store.getQuestion(relay.cardId) : null;
        if (
          incident?.turnQuestionWait === undefined &&
          card?.state === 'open' &&
          card.todoId === todo.id &&
          neoWorkerKey(card.sourceSession) === neoWorkerKey(target.ref) &&
          neoTurnQuestionGone(relay?.questionId, live) &&
          !store.questionAnswers.pending().some((route) => route.todoId === todo.id)
        ) {
          store.retireQuestion(card, 'The worker moved on from this question.', null, now);
          if (incident?.turnQuestion === relay?.questionId) restartLadder(todo.id, now, false);
          deps.changed();
          return;
        }
        if (!isNeoTodoWorking(todo) && !['worker', 'stalled'].includes(todo.blockedBy ?? ''))
          return;
        await noteNeedsYou(todo.id, outcome, target.ref);
        if (
          todo.state === 'blocked' &&
          !isNeoCardWait(todo) &&
          (live?.status === 'running' ||
            (live && live.status !== 'queued' && live.lastActivityAt > todo.updatedAt) ||
            (await sessions.read('doingTodoOn', target.ref, todo.updatedAt)))
        ) {
          const current = store.getTodo(todo.id);
          if (current?.state !== todo.state || current.updatedAt !== todo.updatedAt) return;
          if (todo.blockedBy === 'stalled') restartLadder(todo.id, now);
          todo = store.updateTodo(todo, { state: 'doing' }, now);
        }
        deps.changed();
        const report = readDriverFollowUp(outcome, since, sent);
        if (report && report !== todo.report) {
          const current = store.getTodo(todo.id);
          if (current?.state !== todo.state || current.updatedAt !== todo.updatedAt) return;
          if (todo.blockedBy === 'stalled') restartLadder(todo.id, now);
          store.updateTodo(
            todo,
            {
              report: [report, todo.report].filter(Boolean).join('\n\n'),
              ...(todo.state === 'blocked' ? { state: 'doing' } : {}),
            },
            now
          );
          sessions.recordFollowAnchor(todo.id, readDriverActivity(outcome)?.lastActivityAt ?? now);
        }
      },
      ['todo', 'target', 'now'],
      'followed'
    )
    .endAsync('followed') as (todo: NeoTodo, now: number) => Promise<void>;

  type NudgeContext = NonNullable<ReturnType<typeof sessions.nudgeContext>>;
  type NudgeFacts = NonNullable<ReturnType<typeof sessions.nudgeFacts>>;
  type NudgeDecision = NonNullable<ReturnType<typeof decideNeoTodoNudge>>;
  type NudgeClaim = Pick<NudgeContext, 'todo' | 'ask' | 'ref'> & {
    incident: NudgeDecision['incident'];
    plan: NonNullable<NudgeDecision['plan']>;
  };
  const releaseNudge = async ({ todo, incident, plan }: NudgeClaim, error: unknown) => {
    await sessions.write('finishNudge', todo.id, incident.since, plan.nudges, incident.nudges);
    throw error;
  };

  const retireWorker = ({ todo, ref }: NudgeClaim) =>
    ['done', 'removed'].includes(store.getTodo(todo.id)?.state ?? 'removed')
      ? null
      : sessions.write('markWorkerUnusable', ref);

  const stallTodo = (superpipe({})('neo.todo.stall') as PipelineAPI)
    .input(['claim', 'reason', 'now'])
    .pipe(
      (claim: NudgeClaim) =>
        ['done', 'removed'].includes(store.getTodo(claim.todo.id)?.state ?? 'removed')
          ? { reason: null }
          : { value: claim },
      'claim',
      'result:claim'
    )
    .pipe(retireWorker, 'claim', 'retired')
    .pipe(
      (claim: NudgeClaim, reason: string) =>
        note(
          'todo.stalled',
          claim.todo,
          claim.incident.since,
          neoTodoStallNote(claim.todo, reason)
        ).catch((error: unknown) => releaseNudge(claim, error)),
      ['claim', 'reason'],
      'told'
    )
    .pipe(
      ({ todo }: NudgeClaim, reason: string, now: number) => {
        const current = store.getTodo(todo.id) ?? todo;
        if (['done', 'removed'].includes(current.state)) return current;
        return recompute(
          current,
          planNeoTodoBlocked(current, 'stalled', reason, NEO_TODO_STALL_NEXT) ?? {},
          now
        );
      },
      ['claim', 'reason', 'now'],
      'stalled'
    )
    .endAsync('stalled') as (claim: NudgeClaim, reason: string, now: number) => Promise<NeoTodo>;

  const redispatchTodo = (superpipe({})('neo.todo.redispatch') as PipelineAPI)
    .input(['claim', 'now'])
    .pipe(({ todo }: NudgeClaim) => stop(todo, true), 'claim', 'refused')
    .pipe(
      (refused: string | null) =>
        refused
          ? {
              reason: {
                stall: `No fresh worker took it. ${refused}`,
              },
            }
          : { value: null },
      'refused',
      'result:moved'
    )
    .pipe(retireWorker, 'claim', 'retired')
    .pipe(
      ({ todo }: NudgeClaim, now: number) =>
        store.updateTodo(todo, { state: 'todo', startedAt: null, finishedAt: null }, now),
      ['claim', 'now'],
      'reopened'
    )
    .pipe((reopened: NeoTodo) => start(reopened.id), 'reopened', 'started')
    .pipe(
      ({ todo }: NudgeClaim) => {
        const moved = store.getTodo(todo.id);
        return moved?.state === 'todo'
          ? { reason: { stall: 'No fresh worker could take it.' } }
          : moved?.state === 'doing'
            ? { value: moved }
            : { reason: null };
      },
      ['claim', 'started'],
      'result:moved'
    )
    .pipe(
      ({ todo, incident }: NudgeClaim, now: number) =>
        note(
          'todo.stalled',
          todo,
          incident.since,
          neoTodoMovedNote(todo, idleMinutes(incident, now))
        ),
      ['claim', 'now'],
      'moved'
    )
    .endAsync('moved') as (
    claim: NudgeClaim,
    now: number
  ) => Promise<{ stall: string } | null | void>;

  const remindTodo = (superpipe({})('neo.todo.remind') as PipelineAPI)
    .input(['claim', 'now'])
    .pipe(
      ({ ask, ref, todo, incident }: NudgeClaim, now: number) =>
        deps
          .invoke(caller(ask), 'work.send', {
            ref,
            todoId: todo.id,
            message: neoTodoIdleReminder(todo, idleMinutes(incident, now)),
          })
          .catch(() => null),
      ['claim', 'now'],
      'sent'
    )
    .pipe(
      (sent: OperationOutcome | null) => {
        const value =
          sent?.kind === 'completed'
            ? (sent.value as {
                ok?: boolean;
                detail?: string;
                reason?: string;
                notSent?: boolean;
              } | null)
            : null;
        if (value?.ok) return { reason: null };
        return {
          value: {
            bounced: value?.notSent === true,
            detail: value?.detail ?? value?.reason ?? null,
          },
        };
      },
      'sent',
      'result:unreached'
    )
    .pipe(
      (claim: NudgeClaim, unreached: { bounced: boolean; detail: string | null }, now: number) =>
        unreached.bounced
          ? stallTodo(
              claim,
              `${neoTodoIdleReason(idleMinutes(claim.incident, now))} The reminder did not reach its worker${unreached.detail ? ` (${unreached.detail})` : ''}.`,
              now
            )
          : note(
              'todo.stalled',
              claim.todo,
              claim.incident.since,
              `Todo "${claim.todo.title}" has made no progress since ${new Date(claim.incident.since).toISOString()}, and its worker could not be reached.`
            ).catch((error: unknown) => releaseNudge(claim, error)),
      ['claim', 'unreached', 'now'],
      'stalled'
    )
    .endAsync('stalled') as (claim: NudgeClaim, now: number) => Promise<unknown>;

  const act = async (claim: NudgeClaim, now: number) => {
    const idle = neoTodoIdleReason(idleMinutes(claim.incident, now));
    if (claim.plan.kind === 'stall') return void (await stallTodo(claim, idle, now));
    if (claim.plan.kind === 'remind') return void (await remindTodo(claim, now));
    const moved = await redispatchTodo(claim, now);
    if (moved && 'stall' in moved) await stallTodo(claim, `${idle} ${moved.stall}`, now);
  };

  const nudge = (superpipe({})('neo.todo.nudge') as PipelineAPI)
    .input(['todoId', 'now', 'mayMove'])
    .pipe((todoId: string) => sessions.read('nudgeContext', todoId), 'todoId', 'snapshot')
    .pipe(
      (snapshot: NudgeContext | null) =>
        snapshot && canNudgeWorker(snapshot) ? { value: snapshot } : { reason: null },
      'snapshot',
      'result:admission'
    )
    .pipe((context: NudgeContext) => workerLive(context.ask, context.ref), 'admission', 'live')
    .pipe(
      async (context: NudgeContext) =>
        (await neoPackWaiting(deps.packs(), [context.todo], 'parked')).has(context.todo.id)
          ? { reason: null }
          : { value: context },
      'admission',
      'result:admission'
    )
    .pipe((mayMove: () => Promise<boolean>) => mayMove(), 'mayMove', 'move')
    .pipe(
      (todoId: string, live: NudgeLive | null) => live && sessions.read('nudgeFacts', todoId),
      ['todoId', 'live'],
      'facts'
    )
    .pipe(
      async ({ ask, ref }: NudgeContext, facts: NudgeFacts | null, live: NudgeLive | null) =>
        facts && live && needsTranscriptInput(facts, live)
          ? readDriverLastInputAt(await deps.invoke(caller(ask), 'work.status', { ref }))
          : (live?.lastInputAt ?? null),
      ['admission', 'facts', 'live'],
      'lastInputAt'
    )
    .pipe(
      (
        context: NudgeContext,
        facts: NudgeFacts | null,
        live: NudgeLive | null,
        lastInputAt: number | null,
        now: number,
        move: boolean
      ) => {
        const decision =
          facts &&
          live &&
          facts.todo.updatedAt === context.todo.updatedAt &&
          JSON.stringify(facts.ref) === JSON.stringify(context.ref) &&
          decideNeoTodoNudge(facts, { ...live, lastInputAt }, now, move);
        return decision ? { value: decision } : { reason: null };
      },
      ['admission', 'facts', 'live', 'lastInputAt', 'now', 'move'],
      'result:admission'
    )
    .pipe(
      async (facts: NudgeFacts, { incident, plan, next }: NudgeDecision) =>
        (await sessions.write('claimNudge', facts, next)) && plan
          ? { value: { todo: facts.todo, ask: facts.ask, ref: facts.ref, incident, plan } }
          : { reason: null },
      ['facts', 'admission'],
      'result:admission'
    )
    .endAsync('admission') as (
    todoId: string,
    now: number,
    mayMove: () => Promise<boolean>
  ) => Promise<NudgeClaim | null>;

  type Stalled = { todo: NeoTodo; ask: NeoAsk; ref: WorkRef };
  const carded = ({ todo, ask }: Stalled) =>
    store
      .listQuestions(ask.id)
      .some((q) => q.todoId === todo.id && (q.state === 'open' || q.createdAt >= todo.updatedAt));
  const rescued = ({ todo }: Stalled) =>
    sessions.readNudge(todo.id)?.unreachableToldAt === todo.updatedAt;

  const tellUnreachable = async (stalled: Stalled, now: number) => {
    if (carded(stalled)) return;
    const { todo } = stalled;
    await note('todo.stalled', todo, todo.updatedAt, neoTodoUnreachableNote(todo));
    if (!rescued(stalled))
      sessions.recordNudge(todo.id, {
        ...(sessions.readNudge(todo.id) ?? { since: now, nudges: 0 }),
        unreachableToldAt: todo.updatedAt,
      });
  };

  const findPlace = async ({ ask, ref }: Stalled) => {
    const found = await deps.invoke(caller(ask), 'work.find', {
      id: ref.id,
      adapters: [ref.adapter],
      includeClosed: true,
    });
    const groups =
      found.kind === 'completed'
        ? ((found.value as { places?: { work?: { ref: WorkRef; place?: Place }[] }[] }).places ??
          [])
        : [];
    return groups.flatMap((group) => group.work ?? []).find((work) => work.ref.id === ref.id)
      ?.place;
  };

  type Rescue = Stalled & { place: Place };
  const rescueTodo = (superpipe({})('neo.todo.rescue-stalled') as PipelineAPI)
    .input(['todo', 'now'])
    .pipe(
      (listed: NeoTodo): { value: Stalled } | { reason: null } => {
        const todo = store.getTodo(listed.id) ?? listed;
        const ask = store.getMatter(todo.askId);
        const ref = sessions.readRef(todo.id);
        return !drainingStarts &&
          todo.state === 'blocked' &&
          todo.blockedBy === 'stalled' &&
          ask?.status === 'open' &&
          ref
          ? { value: { todo, ask, ref } }
          : { reason: null };
      },
      'todo',
      'result:rescue'
    )
    .pipe(
      async (stalled: Stalled, now: number): Promise<{ value: Stalled } | { reason: null }> => {
        if (rescued(stalled)) await tellUnreachable(stalled, now);
        if (carded(stalled) || rescued(stalled)) return { reason: null };
        if (
          !stalled.ask.originMessageId?.startsWith('neo-track:') &&
          !sessions.readNudge(stalled.todo.id)?.redispatched
        )
          return { value: stalled };
        await tellUnreachable(stalled, now);
        return { reason: null };
      },
      ['rescue', 'now'],
      'result:rescue'
    )
    .pipe(
      async (stalled: Stalled, now: number) =>
        (await queue.takeMove(now)) ? { value: stalled } : { reason: null },
      ['rescue', 'now'],
      'result:rescue'
    )
    .pipe(
      async (stalled: Stalled, now: number): Promise<{ value: Rescue } | { reason: null }> => {
        const place = await findPlace(stalled);
        if (place) return { value: { ...stalled, place } };
        await tellUnreachable(stalled, now);
        return { reason: null };
      },
      ['rescue', 'now'],
      'result:rescue'
    )
    .pipe(
      ({ todo }: Rescue, now: number) => {
        sessions.recordNudge(todo.id, { since: now, nudges: 0, redispatched: true });
        return store.updateTodo(todo, { state: 'doing', startedAt: now, finishedAt: null }, now);
      },
      ['rescue', 'now'],
      'reopened'
    )
    .pipe(
      async ({ ask, ref, place }: Rescue, reopened: NeoTodo) => {
        const record = await sessions.read('startedIdentity', ref);
        if (drainingStarts) return null;
        const pending = dispatch({
          todo: { ...reopened, instruction: reopened.instruction ?? neoTodoHandoff(reopened) },
          ask,
          target: {
            verb: 'start',
            adapter: ref.adapter,
            place,
            ...(record?.provider ? { provider: record.provider } : {}),
            ...(record?.model ? { model: record.model } : {}),
            ...(record?.effort ? { effort: record.effort } : {}),
          },
        });
        return trackStart(reopened.id, pending);
      },
      ['rescue', 'reopened'],
      'dispatched'
    )
    .pipe(
      async (rescue: Rescue, now: number) => {
        const { todo, ref } = rescue;
        const current = store.getTodo(todo.id);
        if (current?.state === 'doing' && sessions.readRef(todo.id)?.id !== ref.id)
          return note(
            'todo.stalled',
            todo,
            current.updatedAt,
            `Todo "${todo.title}" was stalled, so the daemon started a fresh worker for it where its last worker ran.`
          );
        if (current && current.state === 'blocked' && current.blockedBy === 'failure') {
          const restored = await recompute(
            current,
            {
              state: 'blocked',
              blockedBy: 'stalled',
              blockedReason: `No fresh worker could start: ${current.blockedReason ?? current.reason ?? 'the start was refused'}`,
              nextAction: NEO_TODO_STALL_NEXT,
              finishedAt: null,
            },
            now
          );
          await tellUnreachable({ ...rescue, todo: restored }, now);
        }
      },
      ['rescue', 'now', 'dispatched'],
      'rescued'
    )
    .endAsync('rescued') as (todo: NeoTodo, now: number) => Promise<void | null>;

  const read = (todoId: string) => {
    const todo = store.getTodo(todoId);
    return {
      todo,
      ask: todo ? store.getMatter(todo.askId) : null,
      ref: todo ? sessions.readRef(todo.id) : null,
      target: todo ? sessions.get(todo.id) : null,
      interrupted: todo ? sessions.readStartInterrupted(todo.id) : false,
      family: todo ? store.listFamilyTodos(todo.askId) : [],
    };
  };

  const reopenGoalStep = (todo: NeoTodo): Promise<GoalStepReopenResult> =>
    neoGoalStepId(todo)
      ? (deps.write(neoTodoRunnerWrites, {
          method: 'reopenGoalStep',
          args: [todo.id],
        }) as Promise<GoalStepReopenResult>)
      : Promise.resolve({ value: null });

  const continuingGoalSteps = new Set<string>();
  const withGoalStepReopened = async <Receipt extends { ok: boolean }>(
    todo: NeoTodo,
    send: () => Promise<Receipt>
  ) => {
    if (!neoGoalStepId(todo)) return send();
    if (continuingGoalSteps.has(todo.id))
      return fail('follow_up_in_progress: this goal step is already being continued.').reason;
    continuingGoalSteps.add(todo.id);
    try {
      const reopened = await reopenGoalStep(todo);
      if ('reason' in reopened) return fail(reopened.reason).reason;
      let accepted = false;
      try {
        const receipt = await send();
        accepted = receipt.ok;
        return receipt;
      } finally {
        if (!accepted && reopened.value)
          await deps.write(neoTodoRunnerWrites, {
            method: 'restoreGoalStep',
            args: [todo.id, reopened.value, Date.now()],
          });
      }
    } finally {
      continuingGoalSteps.delete(todo.id);
    }
  };

  const proceed = async (
    todoId: string,
    message: string,
    continuation = true
  ): Promise<Continued | Rejection> => {
    const pending = read(todoId);
    const queueFollowUp = deps.queueFollowUp;
    const targetAdapter =
      pending.target?.verb === 'start'
        ? pending.target.adapter
        : pending.target && 'ref' in pending.target
          ? pending.target.ref.adapter
          : undefined;
    if (
      queueFollowUp &&
      targetAdapter !== 'space' &&
      pending.todo?.state === 'todo' &&
      pending.ask?.status === 'open' &&
      !pending.ref &&
      !(pending.target?.verb === 'start' && pending.target.place?.daemon) &&
      !(pending.target?.verb === 'send' && pending.target.ref.daemon)
    ) {
      const { todo, ask } = pending;
      return withGoalStepReopened(todo, async () => {
        const inputId = await queueFollowUp(todoId, message, ask.sessionId);
        return {
          ok: true as const,
          todo,
          records: [`queued: follow-up ${inputId} waits for the worker to start.`],
          sent: { input: inputId },
        };
      });
    }
    const gate = requireNeoTodoContinuable(pending);
    if ('reason' in gate) return gate.reason;
    const { todo, ask, ref } = gate.value;
    const text = withWorkerDeliveryId(message);
    const oversized = oversizedWorkMessage(text);
    if (oversized) return fail(`message_too_large: ${oversized}`).reason;
    const status = await refreshIdentity(todo.id, ref, ask);
    const live = readDriverLive(status);
    if (live && isWaitingOnPrompt(live))
      return fail(
        'needs_you: its session is waiting on the human; ask them to answer it there, then continue.'
      ).reason;
    if (queueFollowUp && !ref.daemon && ref.adapter !== 'space')
      return withGoalStepReopened(todo, async () => {
        const inputId = await queueFollowUp(todoId, text, ask.sessionId, ref, continuation);
        return {
          ok: true as const,
          todo,
          records: [`queued: follow-up ${inputId} is saved.`],
          sent: { input: inputId },
        };
      });
    const baseline = readDriverSendBaseline(status, Date.now(), !!ref.daemon);
    const sent = readDriverSent(status, text, todo.createdAt);
    const receipt = await withGoalStepReopened(todo, async () => {
      const delivered = readDriverOutcome(
        { verb: 'send', ref },
        await deps.invoke(caller(ask), 'work.send', { ref, message: text, todoId: todo.id })
      );
      return 'ref' in delivered
        ? { ok: true as const, delivered }
        : { ok: false as const, reason: delivered.failure };
    });
    if (!receipt.ok) return receipt;
    const { delivered } = receipt;
    if (!continuation)
      return { ok: true as const, todo: store.getTodo(todo.id)!, sent: { delivered: true } };
    sessions.completeFollowUp(
      todo.id,
      { ...delivered, startedAt: delivered.startedAt ?? baseline ?? undefined },
      sent && { ...sent, receipt: delivered.receipt, delivery: delivered.delivery },
      Date.now()
    );
    return { ok: true as const, todo: store.getTodo(todo.id)!, sent: { delivered: true } };
  };

  const waitForLimit = async (
    todoId: string,
    until: number,
    reason: string,
    resume: 'continue' | 'start'
  ) => {
    const input = {
      kind: 'edit' as const,
      todoId,
      wait: reason,
      reviewAt: until,
      driverLimit: resume,
    };
    const receipt = await deps.write(neoTodoMutations, { input, now: Date.now() });
    if (receipt.ok) deps.changed();
    return receipt.ok;
  };

  const readDriverHealth = async (ask: NeoAsk, daemon: string | undefined) => {
    if (!daemon) {
      const local = (await deps.write(globalSettingsWrites, {
        method: 'readDriverHealth',
        args: [],
      })) as Record<string, DriverHealth>;
      return new Map(Object.entries(local));
    }
    const outcome = await deps.invoke(caller(ask), 'work.adapters', { daemon });
    const reply = outcome.kind === 'completed' && WorkAdaptersResultSchema.safeParse(outcome.value);
    return reply && reply.success && reply.data.ok
      ? new Map(reply.data.value.map((adapter) => [adapter.id, adapter.health]))
      : null;
  };

  const resumeLimited = async (
    todo: NeoTodo,
    ask: NeoAsk,
    since: number,
    resume: 'continue' | 'start'
  ) => {
    const input = { kind: 'edit' as const, todoId: todo.id, wait: null, waitResult: { since } };
    const receipt = await deps.write(neoTodoMutations, { input, now: Date.now() });
    if (!receipt.ok || !('startNext' in receipt)) return;
    deps.changed();
    if (isNeoCardWait(receipt.todo)) return;
    const started = resume === 'continue' && sessions.readRef(todo.id) !== null;
    if (!started)
      store.updateTodo(
        receipt.todo,
        { state: 'todo', startedAt: null, finishedAt: null },
        Date.now()
      );
    const sent = started
      ? await proceed(todo.id, 'Your usage limit has reset. Continue the todo where you left off.')
      : null;
    const refusal = sent && !('ok' in sent && sent.ok) ? String(sent.reason) : null;
    if (refusal?.startsWith('usage_limited')) {
      await waitForLimit(todo.id, Date.now(), refusal.replace(/^usage_limited: /, ''), 'continue');
      return;
    }
    if (refusal && !refusal.startsWith('needs_you')) {
      const failure = `Could not continue after the usage limit reset: ${refusal}`;
      await finish(
        store.getTodo(todo.id) ?? todo,
        ask,
        planNeoTodoFailure(todo, failure),
        Date.now()
      );
      return;
    }
    await note(
      'todo.wait_ended',
      todo,
      since,
      `Todo (${todo.id}) stopped waiting at its usage limit reset; ${refusal ? 'its worker waits on the human' : sent ? 'the daemon continued its worker' : 'it starts as usual'}.`,
      { since }
    );
  };

  const followLimit = async (
    todoId: string,
    health: (ask: NeoAsk, daemon?: string) => ReturnType<typeof readDriverHealth>
  ) => {
    const todo = store.getTodo(todoId);
    if (!todo || (todo.state !== 'doing' && !todo.wait?.driverLimit)) return;
    const ask = store.getMatter(todo.askId);
    const ref = sessions.readRef(todoId);
    const target = sessions.get(todoId);
    const worker =
      ref ??
      (target?.verb === 'send' ? target.ref : undefined) ??
      (target?.verb === 'start' ? { adapter: target.adapter, daemon: target.place?.daemon } : null);
    if (!ask || !worker) return;
    const { adapter, daemon } = worker;
    const drivers = await health(ask, daemon);
    if (!drivers) return;
    const live = sessions.readMany([todoId]).get(todoId)?.live;
    const idle = ['done', 'stopped', 'failed'].includes(live ?? '');
    const step = planLimitedTodo(todo, drivers.get(adapter), Date.now(), idle);
    const resume = todo.wait?.driverLimit ?? 'continue';
    if (step.kind === 'wait') await waitForLimit(todo.id, step.until, step.reason, resume);
    if (step.kind === 'resume') await resumeLimited(todo, ask, todo.wait!.since, resume);
  };

  const retry = async (todoId: string, automatic = false, message?: string) => {
    const gate = requireNeoTodoRetryable(read(todoId));
    if ('reason' in gate) return gate.reason;
    if (automatic) sessions.recordRetry(todoId);
    else sessions.clearRetries(todoId);
    if (sessions.readRef(todoId))
      return proceed(todoId, message ?? gate.value.instruction ?? 'Retry this todo.');
    const reopened = await reopenGoalStep(gate.value);
    if ('reason' in reopened) return fail(reopened.reason).reason;
    store.updateTodo(gate.value, { state: 'todo', startedAt: null, finishedAt: null }, Date.now());
    return start(todoId);
  };

  type StopContext = NonNullable<ReturnType<NeoTodoSessionRepository['stopContext']>>;
  const stop = (superpipe({})('neo.todo.stop-current-worker') as PipelineAPI)
    .input(['todo', 'confirm', 'fromRef'])
    .pipe(
      (todo: NeoTodo, fromRef?: WorkRef) =>
        fromRef
          ? { todo, ask: store.getMatter(todo.askId), ref: fromRef, adopted: false, live: null }
          : sessions.read('stopContext', todo.id),
      ['todo', 'fromRef'],
      'context'
    )
    .pipe(
      (context: StopContext | null, confirm?: boolean) =>
        context?.ref &&
        context.ask &&
        (!context.adopted || confirm) &&
        (context.todo.state === 'doing' ||
          !['done', 'failed', 'stopped'].includes(context.live ?? ''))
          ? { value: context as StopContext & { ask: NeoAsk; ref: WorkRef } }
          : { reason: null },
      ['context', 'confirm'],
      'result:outcome'
    )
    .pipe(
      (context: StopContext) =>
        context.adopted
          ? { reason: 'stop_failed: an adopted worker cannot be stopped for redispatch.' }
          : { value: context },
      'outcome',
      'result:outcome'
    )
    .pipe((context: StopContext) => context, 'outcome', 'worker')
    .pipe(
      ({ ask, ref }: StopContext & { ask: NeoAsk; ref: WorkRef }) =>
        deps
          .invoke(caller(ask), 'work.stop', { ref })
          .catch((error: unknown) => ({ kind: 'failed' as const, message: String(error) })),
      'outcome',
      'stopped'
    )
    .pipe(
      (stopped: OperationOutcome, confirm?: boolean) => {
        if (stopped.kind !== 'completed')
          return {
            reason: `stop_failed: ${(stopped as { message?: string }).message ?? 'the stop did not complete'}`,
          };
        const value = stopped.value as { ok?: boolean; reason?: string; detail?: string } | null;
        return (
          confirm
            ? value?.ok !== true
            : value?.ok === false && value.reason !== 'unsupported'
        )
          ? { reason: `stop_failed: ${value?.detail ?? value?.reason ?? 'the driver refused'}` }
          : { value: null };
      },
      ['stopped', 'confirm'],
      'result:outcome'
    )
    .pipe(
      async (
        { ask, ref, todo }: StopContext & { ask: NeoAsk; ref: WorkRef },
        confirm?: boolean
      ) => {
        if (!confirm) return null;
        const { stopped, ended } = await readWaitStatus(
          todo.id,
          ref,
          () => deps.invoke(caller(ask), 'work.status', { ref }).catch(() => null),
          true
        );
        if (!stopped) return 'stop_unconfirmed: the worker is still live or its status is unknown.';
        if (ended === 'stale')
          return 'stop_stage_changed: the stop was confirmed, but the todo or its prompt changed during confirmation.';
        return null;
      },
      ['worker', 'confirm', 'outcome'],
      'outcome'
    )
    .endAsync('outcome') as (
    todo: NeoTodo,
    confirm?: boolean,
    fromRef?: WorkRef
  ) => Promise<string | null>;

  const moves = createNeoTodoRetarget(
    deps.write,
    store,
    async (id, ref) => {
      const todo = store.getTodo(id);
      return todo ? stop(todo, true, ref) : 'not_found: no such todo.';
    },
    start,
    (id, text, at) => note('todo.stalled', { id }, at, text),
    deps.changed
  );

  const reconcileBreakdown = (superpipe({})('neo.plan.breakdown') as PipelineAPI)
    .input(['plan', 'jobs'])
    .pipe(readBreakdownReadiness, 'plan', 'ready')
    .pipe(decidePlanBreakdown, ['ready', 'jobs'], 'decision')
    .pipe(
      (decision: PlanBreakdownDecision, plan: NeoTodo | null, jobs: readonly NeoTodo[]) => {
        const plans = new Set([plan?.id, ...jobs.map(({ breakdown }) => breakdown?.planId)]);
        plans.delete(undefined);
        const busy = [...starting.values()].some((id) =>
          plans.has(store.getTodo(id)?.breakdown?.planId)
        );
        return busy ? { remove: [], add: null, restart: [] } : decision;
      },
      ['decision', 'plan', 'jobs'],
      'decision'
    )
    .pipe(
      ({ add, restart }: PlanBreakdownDecision, plan: NeoTodo | null) =>
        plan && (add || restart.length)
          ? planBreakdownLine(enabledPacks(), store.getMatter(plan.askId)?.projectId)
          : null,
      ['decision', 'plan'],
      'line'
    )
    .pipe(
      async (
        { add, remove, restart }: PlanBreakdownDecision,
        plan: NeoTodo | null,
        line: Awaited<ReturnType<typeof planBreakdownLine>>
      ) => {
        for (const job of remove) {
          const refusal = await stop(job, true);
          if (refusal) throw new Error(refusal);
          const now = Date.now();
          const current = store.getTodo(job.id);
          if (current && current.state !== 'done')
            await recompute(
              current,
              { state: 'removed', reason: BREAKDOWN_OBSOLETE, finishedAt: now },
              now
            );
        }
        if (!line) return;
        for (const job of restart)
          if (await store.write('restartBreakdown', job.id, job.updatedAt, line, Date.now()))
            deps.changed();
        if (!add || !plan) return;
        const context = breakdownPolicy(plan, enabledPacks())?.breakdownBrief?.(plan, add);
        const instruction = `${context ?? plan.evidence ?? ''}\nDraft the implementation steps. Use report (or message.send to the assigning Neo) with kind done and steps: [{title, instruction, doneWhen, check, after}]. From Bash use hyperneo send <neo> --breakdown '<steps JSON>' "Drafted implementation steps". Use at most 20 steps. Use check: {pack, kind, params} and up to 20 zero-based indexes in after. The daemon attaches each step to the plan. Stop after drafting.`;
        if (
          await store.write(
            'queueBreakdown',
            plan.id,
            add,
            plan.updatedAt,
            instruction,
            line,
            Date.now()
          )
        )
          deps.changed();
      },
      ['decision', 'plan', 'line'],
      'stored'
    )
    .endAsync('stored') as (plan: NeoTodo | null, jobs: readonly NeoTodo[]) => Promise<void>;

  return {
    start,
    retarget: moves.retarget,
    async recoverMoves() {
      await moves.recoverMoves();
      await fill();
    },
    async refreshIdentity(todoId: string) {
      const { ref, ask } = read(todoId);
      if (ref && ask) await refreshIdentity(todoId, ref, ask);
    },
    fill,
    advance,
    recompute,
    readFolder,
    tellLeftovers,
    async readWorkerStatus(todoId: string) {
      const { ref, ask } = read(todoId);
      return ref && ask ? deps.invoke(caller(ask), 'work.status', { ref }) : null;
    },
    proceed: (todoId: string, message: string) => proceed(todoId, message),
    stop,
    retry: (todoId: string, message?: string) => retry(todoId, false, message),
    async checkNow(
      selection: readonly string[] | { questionId: string },
      warn: (message: string, error: unknown) => void
    ): Promise<void> {
      for (const todo of (await store.read('listCheckable')).filter((item) =>
        'questionId' in selection
          ? item.check?.pack === 'core' &&
            item.check.kind === 'human_confirmed' &&
            item.check.params.questionId === selection.questionId
          : selection.includes(item.id)
      )) {
        await check(todo, Date.now()).catch((error) => warn('Todo check pending', error));
      }
    },
    drainStarts,
    recheckPlan: checkPlan,
    async refresh(warn: (message: string, error: unknown) => void): Promise<void> {
      for (const todoId of await sessions.read('unrecordedStarts')) {
        if (drainingStarts || [...starting.values()].includes(todoId)) continue;
        await recoverStart(todoId).catch((error) => warn('Todo start recovery pending', error));
      }
      const candidates = [];
      const synced = neoSyncedWorkers(
        await sessions.read('syncedActivity').catch((error) => {
          warn('Synced workers unavailable', error);
          return [];
        })
      );
      const whenChanged = async (
        kind: string,
        todoId: string,
        ref: WorkRef,
        read: () => Promise<unknown>,
        staged: readonly string[] = [todoId]
      ) => {
        const key = `${kind}:${todoId}`;
        const fact = synced.get(neoWorkerKey(ref) ?? '');
        if (staged.some((id) => sessions.readNudge(id)?.turnQuestionWake)) {
          statusSeen.delete(key);
          await read();
        } else if (neoWorkerStatusDue(fact, statusSeen.get(key))) {
          const known = (await read()) !== false;
          const unknown = staged.some((id) => sessions.readCardCheck(id)?.unchecked);
          if (known && fact && !unknown) statusSeen.set(key, fact);
        }
      };
      for (const { todoId, ref } of await sessions.read('awaitingReports')) {
        const todo = store.getTodo(todoId);
        if (todo && isNeoTodoWorking(todo)) {
          const landing = sessions.readStartedAt(todoId) === null;
          await (landing
            ? settle(todoId, ref)
            : whenChanged('settle', todoId, ref, () => settle(todoId, ref))
          ).catch((error) => warn('Todo session refresh pending', error));
        } else if (todo) candidates.push({ todo, ref, ask: store.getMatter(todo.askId)! });
      }
      const plan = planNeoTurnReportSweep(candidates, reportCursor);
      reportCursor = plan.next;
      for (const { todo, ref, ask, steps, waiting } of plan.selected) {
        const since = sessions.readFollowAnchor(todo.id) ?? todo.startedAt ?? todo.createdAt;
        const waitingIds = waiting.map(({ id }) => id);
        await whenChanged(
          'report',
          steps.map(({ id }) => id).join(','),
          ref,
          async () => {
            const stages = waitingIds.map((id) => turnQuestionStage(sessions.readNudge(id)));
            const outcome = await deps.invoke(caller(ask), 'work.status', { ref, since });
            await observe(todo.id, outcome, ref);
            for (const [index, id] of waitingIds.entries())
              await notePromptDuringWait(id, ref, stages[index], outcome);
          },
          waitingIds
        ).catch((error) => warn('Worker human turn report pending', error));
      }
      const healthByDaemon = new Map<string, ReturnType<typeof readDriverHealth>>();
      const health = (ask: NeoAsk, daemon?: string) => {
        const key = daemon ?? '';
        if (!healthByDaemon.has(key)) healthByDaemon.set(key, readDriverHealth(ask, daemon));
        return healthByDaemon.get(key)!;
      };
      const checkable = await store.read('listCheckable');
      const jobs = await store.read('listLiveBreakdowns');
      const plans = new Set(checkable.filter((todo) => todo.plan).map(({ id }) => id));
      for (const job of jobs) if (job.breakdown) plans.add(job.breakdown.planId);
      for (const id of plans) {
        await reconcileBreakdown(
          store.getCheckable(id),
          jobs.filter(({ breakdown }) => breakdown?.planId === id)
        ).catch((error) => warn('Plan breakdown pending', error));
        await checkPlan(id, Date.now()).catch((error) => warn('Plan checker pending', error));
        await signoffCard(id).catch((error) => warn('Plan sign-off pending', error));
      }
      for (const listed of checkable) {
        await followLimit(listed.id, health).catch((error) =>
          warn('Todo limit wait pending', error)
        );
        const todo = store.getTodo(listed.id) ?? listed;
        const followed = sessions.readRef(todo.id);
        await (followed
          ? whenChanged('follow', todo.id, followed, () => follow(todo, Date.now()))
          : follow(todo, Date.now())
        ).catch((error) => warn('Todo follow pending', error));
        await check(store.getTodo(todo.id) ?? todo, Date.now())
          .then((passed) => recheckFolder(todo.id, passed, Date.now()))
          .catch((error) => warn('Todo check pending', error));
        await refreshWait(todo.id).catch((error) => warn('Todo wait refresh pending', error));
        await queue
          .followThrough(todo.id, Date.now())
          .catch((error) => warn('Todo nudge pending', error));
        await rescueTodo(todo, Date.now()).catch((error) =>
          warn('Stalled todo rescue pending', error)
        );
      }
      await fill().catch((error) => warn('Queued todo start pending', error));
      await releaseNeoTodoWorkers(
        sessions,
        deps.invoke,
        warn,
        Date.now(),
        async (row, reason) => {
          const todo = store.getTodo(row.todoId);
          const ask = todo && store.getMatter(todo.askId);
          if (!todo || !ask) throw new Error('Pending worker todo or ask is missing');
          await deps.tell(
            ask,
            todo,
            `Finished todo "${todo.title}" (${todo.id}) has a worker (${row.ref.adapter}:${row.ref.id}) that ${reason}.`,
            neoDerivedId(JSON.stringify(['worker-release', todo.id, row.ref, reason])),
            'todo.worker_release',
            Date.now()
          );
        },
        deps.workerCompact,
        async (row, message) => {
          const todo = store.getTodo(row.todoId);
          const ask = todo && store.getMatter(todo.askId);
          if (!ask) throw new Error('Pending worker todo or ask is missing');
          const asked = readDriverOutcome(
            { verb: 'send', ref: row.ref },
            await deps.invoke(caller(ask), 'work.send', {
              ref: row.ref,
              message: withWorkerDeliveryId(message),
              notice: true,
            })
          );
          if ('failure' in asked) throw new Error(asked.failure);
        }
      );
    },
  };
}

export type NeoTodoRunner = ReturnType<typeof createNeoTodoRunner>;
