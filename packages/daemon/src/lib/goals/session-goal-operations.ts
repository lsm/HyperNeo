import { createHash } from 'node:crypto';
import { isLocalUser } from '../operations/caller.ts';
import { canonicalJson } from '../agent/prompt-comparison.ts';
import { goalIsSettling, MATTER_SETTLING, type NeoGoalAskLink } from '../neo/goal-ask-link.ts';
import { parseThinking } from '@hyperneo/shared/thinking';
import { canonicalNeoTarget } from '../neo/driver-work.ts';
import type { SessionGoal, SessionGoalPatch } from '@hyperneo/shared/types/session-goal';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { SessionGoalRepository } from '../../storage/repositories/session-goal-repository.ts';
import {
  applyGoalCardSync,
  queueHeldGoalStepSubmits,
  type GoalCardSyncPlan,
  type GoalCardSyncStore,
  planGoalCardSync,
  readGoalCardSyncFacts,
} from '../neo/goal-sink.ts';
import {
  defineOperation,
  isAgentSessionCaller,
  type OperationCaller,
  type OperationPolicy,
} from '../operations/registry.ts';
import {
  GOAL_READ_POLICY,
  GOAL_WRITE_POLICY,
  goalActor,
  GoalMetricsSchema,
  GoalPrioritySchema,
  GoalStatusSchema,
  GoalTypeSchema,
} from './goal-contract.ts';
import {
  MetricSchema,
  PointSchema,
  metricFields,
  metricKey,
  readMetric,
  readPoint,
} from './session-goal-metric.ts';

type Rejection = { accepted: false; reason: string };

const PARENT_REFUSALS = {
  child: 'parent_is_child: a goal session must start under a top-level session.',
  inactive:
    'parent_unavailable: a goal session must start under an active session that may be cloned.',
} as const;

const OWNER_READ_POLICY = {
  ...GOAL_READ_POLICY,
  roles: [...GOAL_READ_POLICY.roles, 'universal_read'],
} as const satisfies OperationPolicy;
const OWNER_WRITE_POLICY = {
  ...GOAL_WRITE_POLICY,
  roles: [...GOAL_WRITE_POLICY.roles, 'universal_read'],
} as const satisfies OperationPolicy;
type Gate<T> = { value: T } | { reason: Rejection };

const refuse = (reason: string): { reason: Rejection } => ({ reason: { accepted: false, reason } });

const Owner = {
  ownerSessionId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Session that owns the goal. Non-session callers must name it; session callers default to their own session. Agent sessions may name another; plain sessions only themselves.'
    ),
};

const Fields = {
  description: z.string().optional(),
  type: GoalTypeSchema.optional(),
  priority: GoalPrioritySchema.optional(),
  metrics: GoalMetricsSchema.optional().describe('Measured values, e.g. { adopters: 3 }'),
  doneTest: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe('Written test that says when the goal is met. Required for goals with a planner.'),
  summary: z.string().optional(),
  progress: z.number().int().min(0).max(100).optional(),
  mandateRef: z
    .string()
    .nullable()
    .optional()
    .describe('Mandate section that defines the goal, e.g. "mandate.md#adoption"'),
  mandateRev: z.string().nullable().optional().describe('Home repo commit the goal matches'),
};

const Planner = z
  .object(
    { provider: z.string().min(1), model: z.string().min(1), effort: z.string().min(1) },
    { error: (issue) => (issue.input === undefined ? 'Planner is required' : undefined) }
  )
  .strict();
const GoalSinkSchema = z
  .object(
    { id: z.string().min(1), settings: z.record(z.string(), z.unknown()) },
    { error: (issue) => (issue.input === undefined ? 'Sink is required' : undefined) }
  )
  .strict();

const Create = z
  .object({
    ...Owner,
    ...Fields,
    title: z.string().min(1),
    stepLimit: z
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Maximum total step handoffs for this goal, including held and failed attempts. Zero allows no steps. This does not grant permission to spend.'
      ),
    newMatterId: z
      .uuid()
      .optional()
      .describe(
        'Local user only. A fresh matter ID reused for retries of one accepted mandate revision.'
      ),
    askId: z
      .string()
      .min(1)
      .optional()
      .describe('Open ask that created the goal; its review cards appear there.'),
    planner: Planner.describe('Provider, model and effort for the goal’s round sessions.'),
    sink: GoalSinkSchema.describe(
      'Where the goal’s steps go, e.g. { id: "neo.todo", settings: { target } }.'
    ),
    ownSession: z.boolean().default(false).describe('Start a dedicated session to own the goal.'),
  })
  .strict();
function admitGoalThinking(input: z.infer<typeof Create>): Gate<z.infer<typeof Create>> {
  const effort = parseThinking(input.planner.effort);
  if (effort === undefined) return refuse('unsupported_thinking');
  const { sink } = input;
  const draft = { ...input, planner: { ...input.planner, effort } };
  const target = sink.settings.target;
  if (sink.id !== 'neo.todo' || !target || typeof target !== 'object') return { value: draft };
  const canonical = canonicalNeoTarget(target);
  if ('reason' in canonical) return refuse('unsupported_thinking');
  return {
    value: { ...draft, sink: { ...sink, settings: { ...sink.settings, target: canonical.value } } },
  };
}

const Get = z.object({ ...Owner, goalId: z.string().min(1) }).strict();
const List = z.object({ ...Owner, includeClosed: z.boolean().default(false) }).strict();
const Update = z
  .object({
    ...Owner,
    ...Fields,
    goalId: z.string().min(1),
    title: z.string().min(1).optional(),
    status: GoalStatusSchema.optional(),
  })
  .strict();

const Evidence = z.object({
  kind: z.enum(['pr', 'todo', 'metric', 'url', 'commit', 'text']),
  ref: z.string().min(1),
  note: z.string().optional(),
});
const Journal = z
  .object({
    ...Owner,
    goalId: z.string().min(1),
    before: z
      .string()
      .min(1)
      .optional()
      .describe('Entry id: return the entries older than it, for paging'),
    limit: z.number().int().min(1).max(100).default(20),
  })
  .strict();
const EntrySchema = z.object({
  id: z.string(),
  goalId: z.string(),
  runId: z.string().nullable(),
  sessionId: z.string().nullable(),
  done: z.string(),
  effect: z.string(),
  evidence: z.array(Evidence),
  worked: z.string(),
  failed: z.string().nullable(),
  createdAt: z.number(),
  metricPoint: PointSchema.extend({ time: z.number() }).nullable().optional(),
});

const GoalSchema = z.object({
  id: z.string(),
  ownerSessionId: z.string(),
  title: z.string(),
  description: z.string(),
  status: GoalStatusSchema,
  type: GoalTypeSchema,
  priority: GoalPrioritySchema,
  metrics: GoalMetricsSchema,
  metric: MetricSchema.nullable(),
  doneTest: z.string().nullable(),
  summary: z.string(),
  worksNote: z.string().nullable(),
  progress: z.number(),
  nextSteps: z.array(z.string()),
  mandateRef: z.string().nullable(),
  mandateRev: z.string().nullable(),
  stepLimit: z.int().nonnegative().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  completedAt: z.number().nullable(),
  revision: z.number(),
  planner: Planner.nullable().optional(),
  sink: GoalSinkSchema.nullable().optional(),
});
const RejectionSchema = z.object({ accepted: z.literal(false), reason: z.string() });
const GoalResult = z.discriminatedUnion('accepted', [
  z.object({ accepted: z.literal(true), goal: GoalSchema }),
  RejectionSchema,
]);

export function resolveGoalOwner(
  caller: OperationCaller,
  input: { ownerSessionId?: string },
  canOwn: (sessionId: string) => boolean
): Gate<string> {
  if (caller.source !== 'mcp')
    return input.ownerSessionId
      ? { value: input.ownerSessionId }
      : refuse('owner_unresolved: ownerSessionId is required for this caller.');
  if (!caller.sessionId)
    return refuse('owner_denied: an agent session caller needs its session id to own goals.');
  if (isAgentSessionCaller(caller)) return { value: input.ownerSessionId ?? caller.sessionId };
  return canOwn(caller.sessionId) &&
    (!input.ownerSessionId || input.ownerSessionId === caller.sessionId)
    ? { value: caller.sessionId }
    : refuse('owner_denied: this session may only use goals it owns.');
}

export function requireGoalChange(goal: SessionGoal, patch: SessionGoalPatch): Gate<SessionGoal> {
  return Object.keys(patch).length
    ? { value: goal }
    : refuse('nothing_to_update: name at least one field to change.');
}

export function requireJournalCursor(goal: SessionGoal, known: boolean): Gate<SessionGoal> {
  return known
    ? { value: goal }
    : refuse('cursor_not_found: before names no entry of this goal; list again without it.');
}

export function requireKnownOwner(owner: string, known: boolean): Gate<string> {
  return known ? { value: owner } : refuse(`owner_unknown: no session ${owner}.`);
}

export function requireExistingGoal(goal: SessionGoal | null): Gate<SessionGoal> {
  return goal ? { value: goal } : refuse('goal_not_found');
}

export function requireGoalAccess(goal: SessionGoal, caller: OperationCaller): Gate<SessionGoal> {
  return caller.source !== 'mcp' ||
    isAgentSessionCaller(caller) ||
    goal.ownerSessionId === caller.sessionId
    ? { value: goal }
    : refuse('owner_denied: this session may only use goals it owns.');
}

export function requireGoalDoneTest<T>(
  value: T,
  goal: Partial<Pick<SessionGoal, 'doneTest' | 'planner' | 'metrics'>> & { metric?: unknown }
): Gate<T> {
  if (goal.planner)
    return goal.doneTest?.trim()
      ? { value }
      : refuse('done_test_required: give the goal a written doneTest.');
  return goal.doneTest || goal.metric || Object.keys(goal.metrics ?? {}).length
    ? { value }
    : refuse('done_test_required: give the goal metrics or a written doneTest.');
}

function patchOf(input: z.infer<typeof Update>, goal: SessionGoal): SessionGoalPatch {
  const { goalId: _goalId, ownerSessionId: _owner, ...patch } = input;
  const result = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined)
  ) as SessionGoalPatch;
  const metric = readMetric(goal);
  if (metric && result.metrics) result.metrics = { ...result.metrics, ...metricFields(metric) };
  return result;
}

export interface SessionGoalDependencies {
  readonly goals: SessionGoalRepository;
  readonly cardSync: GoalCardSyncStore;
  readonly withCommittedHomeDocument?: <T>(
    path: string,
    revision: string,
    use: (content: string | null) => T
  ) => Promise<T>;
  readonly askLink: Pick<
    NeoGoalAskLink,
    'goalAskProblem' | 'linkAsk' | 'newMatterProblem' | 'openGoalMatter'
  >;
  readonly sessionExists: (sessionId: string) => boolean;
  readonly parentProblem: (sessionId: string) => Promise<'child' | 'inactive' | null>;
  readonly canReturn: (sessionId: string) => boolean;
  readonly startSession: (parentSessionId: string, title: string) => Promise<string>;
  readonly releaseSession: (sessionId: string) => Promise<void>;
  readonly audit: (caller: OperationCaller, toolName: string, summary: object) => void;
}

type GoalUpdate = z.infer<typeof Update>;

function withMetric(goal: SessionGoal) {
  const { [metricKey]: _metric, ...metrics } = goal.metrics;
  return { ...goal, metrics, metric: readMetric(goal) };
}

const done = (goal: SessionGoal) => ({ accepted: true as const, goal: withMetric(goal) });

function requireValidGoalPatch(
  goal: SessionGoal,
  patch: SessionGoalPatch,
  input: GoalUpdate
): Gate<SessionGoal> {
  if ((patch.status === 'active' || patch.status === 'paused') && goalIsSettling(goal.id))
    return refuse(MATTER_SETTLING);
  const patched = { ...goal, ...patch };
  if ((goal.planner || patched.planner) && patch.status === 'completed')
    return refuse('complete_via_round: complete a planner goal through goal.round.complete.');
  if (!goal.planner || patch.doneTest !== undefined) {
    const result = requireGoalDoneTest(goal, {
      ...patched,
      planner: patched.planner ?? goal.planner,
    });
    if ('reason' in result) return result;
  }
  return input.metrics && metricKey in input.metrics
    ? refuse('reserved_metric_key')
    : { value: goal };
}

function syncGoalCards(
  goal: SessionGoal,
  patch: SessionGoalPatch,
  status: SessionGoalPatch['status'],
  cards: GoalCardSyncPlan,
  caller: OperationCaller,
  goals: SessionGoalRepository,
  cardSync: GoalCardSyncStore,
  audit: SessionGoalDependencies['audit']
) {
  const now = Date.now();
  audit(caller, 'goal.session.update', { goalId: goal.id, fields: Object.keys(patch) });
  const updated = goals.update(
    goal,
    patch,
    now,
    () => {
      applyGoalCardSync(cards, cardSync, now);
      if (status === 'active')
        queueHeldGoalStepSubmits(cardSync.jobs, cardSync.db, { goalId: goal.id }, true);
    },
    goalActor(caller)
  );
  if (status) cardSync.changed?.(updated);
  if (status && status !== 'paused') cardSync.wakeQueue?.(goal.id, status === 'active');
  return done(updated);
}

export const updateSessionGoal = (superpipe({})('goal.session.update') as PipelineAPI)
  .input(['input', 'caller', 'canOwn', 'sessionExists', 'goals', 'cardSync', 'audit'])
  .pipe(resolveGoalOwner, ['caller', 'input', 'canOwn'], 'result:outcome')
  .pipe(
    (owner: string, sessionExists: SessionGoalDependencies['sessionExists']) =>
      requireKnownOwner(owner, sessionExists(owner)),
    ['outcome', 'sessionExists'],
    'result:outcome'
  )
  .pipe(
    (input: GoalUpdate, goals: SessionGoalRepository) => goals.get(input.goalId),
    ['input', 'goals'],
    'goal'
  )
  .pipe(requireExistingGoal, 'goal', 'result:outcome')
  .pipe(requireGoalAccess, ['outcome', 'caller'], 'result:outcome')
  .pipe(patchOf, ['input', 'outcome'], 'patch')
  .pipe(requireGoalChange, ['outcome', 'patch'], 'result:outcome')
  .pipe(requireValidGoalPatch, ['outcome', 'patch', 'input'], 'result:outcome')
  .pipe(
    (goal: SessionGoal, patch: SessionGoalPatch) =>
      patch.status === goal.status ? undefined : patch.status,
    ['outcome', 'patch'],
    'status'
  )
  .pipe(
    (
      goal: SessionGoal,
      status: SessionGoalPatch['status'],
      cardSync: GoalCardSyncStore,
      patch: SessionGoalPatch
    ) =>
      readGoalCardSyncFacts(
        goal.id,
        status,
        cardSync,
        patch.doneTest !== undefined && patch.doneTest !== goal.doneTest
      ),
    ['outcome', 'status', 'cardSync', 'patch'],
    'cardFacts'
  )
  .pipe(planGoalCardSync, ['status', 'cardFacts'], 'cards')
  .pipe(
    syncGoalCards,
    ['outcome', 'patch', 'status', 'cards', 'caller', 'goals', 'cardSync', 'audit'],
    'outcome'
  )
  .end('outcome');

export function createSessionGoalOperations({
  goals,
  cardSync,
  askLink,
  withCommittedHomeDocument,
  sessionExists,
  parentProblem,
  canReturn,
  startSession,
  releaseSession,
  audit,
}: SessionGoalDependencies) {
  const canOwn = (sessionId: string) =>
    canReturn(sessionId) && goals.list(sessionId, true).length > 0;
  const owner = (pipeline: PipelineAPI) =>
    pipeline
      .input(['input', 'caller'])
      .pipe(
        (caller: OperationCaller, input: { ownerSessionId?: string }) =>
          resolveGoalOwner(caller, input, canOwn),
        ['caller', 'input'],
        'result:outcome'
      )
      .pipe(
        (owned: string) => requireKnownOwner(owned, sessionExists(owned)),
        'outcome',
        'result:outcome'
      );
  const owned = (pipeline: PipelineAPI) =>
    owner(pipeline)
      .pipe((input: { goalId: string }) => goals.get(input.goalId), 'input', 'goal')
      .pipe(requireExistingGoal, 'goal', 'result:outcome')
      .pipe(requireGoalAccess, ['outcome', 'caller'], 'result:outcome');
  const linkedResult = (
    parent: string,
    input: z.infer<typeof Create>,
    requestHash: string | null,
    saved?: string | null
  ) => {
    const problem = input.newMatterId
      ? askLink.newMatterProblem(input.newMatterId, parent, input)
      : input.askId
        ? askLink.goalAskProblem(input.askId, parent, input, saved)
        : null;
    if (!problem) return null;
    if (problem.goalId && requestHash) {
      const goal = goals.get(problem.goalId, requestHash);
      if (goal && goal.mandateRef === input.mandateRef && goal.mandateRev === input.mandateRev)
        return done(goal);
    }
    return refuse(problem.reason).reason;
  };
  const create = owner(superpipe({})('goal.session.create') as PipelineAPI)
    .pipe(requireGoalDoneTest, ['outcome', 'input'], 'result:outcome')
    .pipe(
      (owner: string, input: z.infer<typeof Create>) =>
        input.metrics && metricKey in input.metrics
          ? refuse('reserved_metric_key')
          : { value: owner },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (parent: string, input: z.infer<typeof Create>, caller: OperationCaller) => {
        if (input.newMatterId) {
          if (!isLocalUser(caller)) return refuse('local_user_required');
          if (input.askId || input.ownSession) return refuse('conflicting_goal_destination');
          if (!input.mandateRef?.trim() || !input.mandateRev?.trim())
            return refuse('mandate_revision_required');
        }
        return { value: parent };
      },
      ['outcome', 'input', 'caller'],
      'result:outcome'
    )
    .pipe(
      (parent: string, input: z.infer<typeof Create>) =>
        (input.askId || input.newMatterId) && input.mandateRef?.trim() && input.mandateRev?.trim()
          ? createHash('sha256')
              .update(canonicalJson({ ...input, ownerSessionId: parent }))
              .digest('hex')
          : null,
      ['outcome', 'input'],
      'requestHash'
    )
    .pipe(
      (parent: string, input: z.infer<typeof Create>, requestHash: string | null) => {
        const existing = linkedResult(parent, input, requestHash);
        return existing ? { reason: existing } : { value: parent };
      },
      ['outcome', 'input', 'requestHash'],
      'result:outcome'
    )
    .pipe(
      async (parent: string, input: z.infer<typeof Create>) => {
        const problem = input.ownSession ? await parentProblem(parent) : null;
        return problem ? refuse(PARENT_REFUSALS[problem]) : { value: parent };
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (parent: string, input: z.infer<typeof Create>) => {
        const admitted = admitGoalThinking(input);
        return 'reason' in admitted ? admitted : { value: { parent, draft: admitted.value } };
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      async (
        { parent, draft: input }: { parent: string; draft: z.infer<typeof Create> },
        caller: OperationCaller,
        requestHash: string | null
      ) => {
        const path = input.askId && `goals/${input.askId}/mandate.md`;
        const withMandate = <T>(use: (content: string | null) => T) =>
          path &&
          input.mandateRef?.split('#')[0] === path &&
          input.mandateRev &&
          withCommittedHomeDocument
            ? withCommittedHomeDocument(path, input.mandateRev, use)
            : use(null);
        if (input.ownSession && path) {
          const refused = await withMandate((saved) =>
            linkedResult(parent, input, requestHash, saved)
          );
          if (refused) return refused;
        }
        const { ownerSessionId: _owner, ownSession, askId, newMatterId, ...draft } = input;
        const owned = ownSession ? await startSession(parent, `Goal: ${input.title}`) : parent;
        let goal: SessionGoal;
        let saved: string | null = null;
        try {
          goal = await withMandate((content) => {
            saved = content;
            return goals.create(
              owned,
              draft,
              Date.now(),
              (created) => {
                if (newMatterId) askLink.openGoalMatter(newMatterId, created);
                else if (askId) askLink.linkAsk(askId, created.id, parent, created, saved);
              },
              requestHash ?? undefined
            );
          });
        } catch (error) {
          if (ownSession) await releaseSession(owned);
          const existing = linkedResult(parent, input, requestHash, saved);
          if (existing) return existing;
          throw error;
        }
        if (newMatterId || askId) cardSync.changed?.(goal);
        audit(caller, 'goal.session.create', { goalId: goal.id, ownerSessionId: owned });
        return done(goal);
      },
      ['outcome', 'caller', 'requestHash'],
      'outcome'
    )
    .endAsync('outcome');

  const get = owned(superpipe({})('goal.session.get') as PipelineAPI)
    .pipe(done, 'outcome', 'outcome')
    .endAsync('outcome');

  const list = owner(superpipe({})('goal.session.list') as PipelineAPI)
    .pipe(
      (owned: string, input: z.infer<typeof List>) => ({
        accepted: true as const,
        goals: goals.list(owned, input.includeClosed).map(withMetric),
      }),
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome');

  const journal = owned(superpipe({})('goal.journal.list') as PipelineAPI)
    .pipe(
      (goal: SessionGoal, input: z.infer<typeof Journal>) =>
        requireJournalCursor(
          goal,
          !input.before || goals.journalEntry(goal.id, { id: input.before }) !== null
        ),
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (goal: SessionGoal, input: z.infer<typeof Journal>) => ({
        accepted: true as const,
        entries: goals
          .listJournal(goal.id, input.before ?? null, input.limit)
          .map((entry) => ({ ...entry, metricPoint: readPoint(entry) })),
      }),
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome');

  type Run = (input: unknown, caller: OperationCaller) => Promise<unknown>;
  return [
    defineOperation({
      name: 'goal.session.create',
      description:
        'Create a goal. A planner (provider, model, effort) and a sink are required so the goal runs in rounds. Give a written doneTest. askId links the open ask the goal works through. Retrying the same request with that askId, mandateRef and mandateRev returns the linked goal without restarting it.',
      policy: OWNER_WRITE_POLICY,
      inputSchema: Create,
      resultSchema: GoalResult,
      execute: async (input, caller) => (create as Run)(input, caller) as never,
    }),
    defineOperation({
      name: 'goal.session.get',
      description: 'Read one goal owned by a session.',
      policy: OWNER_READ_POLICY,
      inputSchema: Get,
      resultSchema: GoalResult,
      execute: async (input, caller) => (get as Run)(input, caller) as never,
    }),
    defineOperation({
      name: 'goal.session.list',
      description: 'List a session’s goals, active and paused unless includeClosed.',
      policy: OWNER_READ_POLICY,
      inputSchema: List,
      resultSchema: z.discriminatedUnion('accepted', [
        z.object({ accepted: z.literal(true), goals: z.array(GoalSchema) }),
        RejectionSchema,
      ]),
      execute: async (input, caller) => (list as Run)(input, caller) as never,
    }),
    defineOperation({
      name: 'goal.session.update',
      description:
        'Update a session-owned goal. Structured metrics are set at creation and cannot be changed here. Paused and active pause and resume its rounds; completed or archived close it.',
      policy: OWNER_WRITE_POLICY,
      inputSchema: Update,
      resultSchema: GoalResult,
      execute: async (input, caller) =>
        updateSessionGoal(input, caller, canOwn, sessionExists, goals, cardSync, audit) as never,
    }),
    defineOperation({
      name: 'goal.journal.list',
      description: 'Read a session goal’s journal, newest first.',
      policy: OWNER_READ_POLICY,
      inputSchema: Journal,
      resultSchema: z.discriminatedUnion('accepted', [
        z.object({ accepted: z.literal(true), entries: z.array(EntrySchema) }),
        RejectionSchema,
      ]),
      execute: async (input, caller) => (journal as Run)(input, caller) as never,
    }),
  ];
}
