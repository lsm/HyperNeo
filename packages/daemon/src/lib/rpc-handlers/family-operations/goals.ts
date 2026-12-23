import { GoalRoundRepository } from '../../../storage/repositories/goal-round-repository.ts';
import { GoalStepRepository } from '../../../storage/repositories/goal-step-repository.ts';
import { JobQueueRepository } from '../../../storage/repositories/job-queue-repository.ts';
import { McpAuditLogRepository } from '../../../storage/repositories/mcp-audit-log-repository.ts';
import { NeoTodoSessionRepository } from '../../../storage/repositories/neo-todo-session-repository.ts';
import { NeoMatterRepository } from '../../../storage/repositories/neo-matter-repository.ts';
import { SessionGoalRepository } from '../../../storage/repositories/session-goal-repository.ts';
import {
  createGoalRoundActions,
  GOAL_STEP_SUBMIT,
  runGoalStepSubmit,
  settleDeadGoalStepSubmit,
} from '../../goals/goal-round-actions.ts';
import { NeoGoalAskLink } from '../../neo/goal-ask-link.ts';
import { neoTodoPolicies } from '../../neo/packs/todo-policies.ts';
import { neoAskStartPlace, neoGoalSinks, runNeoGoalNeedsHuman } from '../../neo/goal-sink.ts';
import { createGoalAnswerOperation } from '../../goals/goal-answer.ts';
import { invokeOperation } from '../../operations/invoke.ts';
import { createGoalRoundOperations } from '../../goals/goal-rounds.ts';
import { createGoalStepOperations } from '../../goals/goal-steps.ts';
import { createSessionGoalOperations } from '../../goals/session-goal-operations.ts';
import { goalParentProblem, startGoalSession } from '../../goals/goal-session-start.ts';
import { runGoalPlace } from '../../goals/goal-place.ts';
import {
  GOAL_NEEDS_HUMAN,
  GOAL_PLACE,
  GOAL_ROUND_START,
  GOAL_WAKE,
} from '../../goals/goal-round-admit.ts';
import {
  endGoalRoundOnFailedPrompt,
  endGoalRoundWhenIdle,
  endStrandedGoalRounds,
  sessionIdle,
  runGoalRoundStart,
  settleDeadGoalRoundStart,
} from '../../goals/goal-round-start.ts';
import { handoffPromptToMailbox } from '../../mailbox/handoff.ts';
import type { OperationDefinition } from '../../operations/registry.ts';
import type { FamilyOperationContext } from './context.ts';

export function registerSessionGoalOperations(
  context: FamilyOperationContext
): OperationDefinition[] {
  const audit = new McpAuditLogRepository(context.deps.db.getDatabase());
  const db = context.deps.db.getDatabase();
  const goals = new SessionGoalRepository(db, context.deps.reactiveDb);
  const rounds = new GoalRoundRepository(db);
  const steps = new GoalStepRepository(db);
  const asks = new NeoMatterRepository(db);
  context.deps.jobProcessor.register(GOAL_PLACE, (job) => runGoalPlace(job, rounds));
  context.deps.jobProcessor.register(GOAL_WAKE, (job) => runGoalPlace(job, rounds));
  context.deps.jobProcessor.register(GOAL_NEEDS_HUMAN, (job) =>
    runNeoGoalNeedsHuman(job, {
      store: asks,
      db,
      rounds,
      steps,
      goals,
      neoSession: async () => context.defaultNeoSession?.() ?? context.ensureNeo?.(),
    })
  );
  context.deps.jobProcessor.register(
    GOAL_STEP_SUBMIT,
    (job) =>
      runGoalStepSubmit(job, {
        steps,
        rounds,
        sinks: neoGoalSinks((goalId) => asks.listGoalMatters(goalId), {
          invoke: (name, input, caller) =>
            invokeOperation(
              context.deps.sessionManager.getOperationRegistry(),
              name,
              input,
              caller
            ),
          todos: async (askId) => asks.listTodos(askId),
          startPlace: neoAskStartPlace(asks, new NeoTodoSessionRepository(db), neoTodoPolicies(db)),
        }),
      }),
    {
      dequeueMode: { kind: 'session-fifo', sessionIdPath: '$.goalId' },
      onDead: (job) => void settleDeadGoalStepSubmit(job, steps).catch(() => {}),
    }
  );
  const parentProblem = (sessionId: string) =>
    goalParentProblem(sessionId, {
      getSession: (id) => context.deps.db.getSession(id),
      getSpace: async (spaceId) => (await context.sessionSpace?.getSpace(spaceId)) ?? null,
      resolveRole: (session) => context.sessionSpace?.resolveRole(session) ?? 'universal_read',
    });
  const canReturn = (sessionId: string) => {
    const session = context.deps.db.getSession(sessionId);
    return (
      !!session?.parentSessionId &&
      !session.id.startsWith('neo:') &&
      !session.metadata?.movedUnderParent
    );
  };
  const releaseSession = async (sessionId: string) => {
    await context.deps.sessionManager.archiveSessionResources(sessionId, 'work_archive');
  };
  context.deps.jobProcessor.register(
    GOAL_ROUND_START,
    (job) =>
      runGoalRoundStart(job, {
        rounds,
        releaseSession,
        sessionExists: (sessionId) => context.deps.db.getSession(sessionId) !== null,
        workspacePath: (owner) =>
          (owner && context.deps.db.getSession(owner)?.workspacePath) ||
          context.deps.config.workspaceRoot,
        createSession: (params) => context.deps.sessionManager.createSession(params),
        brief: async (roundId) => {
          const read = await invokeOperation(
            context.deps.sessionManager.getOperationRegistry(),
            'goal.round.brief',
            { roundId },
            { source: 'internal' }
          );
          const value =
            read.kind === 'completed' ? (read.value as { brief?: string; reason?: string }) : null;
          if (value?.reason?.startsWith('goal_changed:')) return null;
          if (!value?.brief) throw new Error(`goal.round.brief failed: ${JSON.stringify(read)}`);
          return value.brief;
        },
        handoff: (args) => handoffPromptToMailbox({ ...args, jobQueue: context.deps.jobQueue }),
      }),
    {
      onDead: (job) =>
        void settleDeadGoalRoundStart(job, {
          rounds,
          releaseSession,
          sessionExists: (sessionId) => context.deps.db.getSession(sessionId) !== null,
        }).catch(() => {}),
    }
  );
  const roundSessionIdle = async (sessionId: string) =>
    sessionIdle(context.deps.db.getSession(sessionId)?.processingState) &&
    !(await rounds.deliveryPending(sessionId));
  context.deps.internalEventBus.subscribe(
    'session.updated',
    async ({ sessionId, processingState }) => {
      if (processingState?.status === 'idle')
        void endGoalRoundWhenIdle(sessionId, {
          rounds,
          releaseSession,
          isIdle: roundSessionIdle,
          settleMs: 2000,
        }).catch(() => {});
    },
    { subscriberName: 'goal-round-end' }
  );
  context.deps.internalEventBus.subscribe(
    'messages.statusChanged',
    async ({ sessionId, status }) => {
      if (sessionId && status === 'failed')
        void endGoalRoundOnFailedPrompt(sessionId, { rounds, releaseSession }).catch(() => {});
    },
    { subscriberName: 'goal-round-prompt-failed' }
  );
  context.startupTasks?.push(
    endStrandedGoalRounds({
      rounds,
      releaseSession,
      isProcessing: async (sessionId) =>
        !!context.deps.restartCutSessionIds?.includes(sessionId) ||
        !(await roundSessionIdle(sessionId)),
    })
  );
  const neoSession = (owner: string) =>
    context.defaultNeoSession?.() ?? (owner.startsWith('neo:') ? owner : undefined);
  const askLink = new NeoGoalAskLink(asks, neoSession, context.neoPacks);
  return createSessionGoalOperations({
    goals,
    withCommittedHomeDocument: context.withCommittedHomeDocument,
    askLink,
    cardSync: {
      store: asks,
      jobs: new JobQueueRepository(db),
      db,
      changed: context.neoChanged,
      wakeQueue: context.wakeGoalQueue,
    },
    sessionExists: (sessionId) => context.deps.db.getSession(sessionId) !== null,
    parentProblem,
    canReturn,
    startSession: async (parentSessionId, title) => {
      const parent = context.deps.db.getSession(parentSessionId);
      if (!parent) throw new Error(`Session not found: ${parentSessionId}`);
      return startGoalSession(parent, title, {
        isGitRepo: async (workspacePath) =>
          (await context.deps.sessionManager.getWorktreeManager().detectGitSupport(workspacePath))
            .isGitRepo,
        createSession: (params) => context.deps.sessionManager.createSession(params),
        addSpaceSession: async (spaceId, sessionId) =>
          context.sessionSpace?.addSession(spaceId, sessionId),
        attachSpaceTools: async (sessionId) => context.sessionSpace?.attachTools(sessionId),
        releaseSession,
      });
    },
    releaseSession,
    audit: (caller, toolName, summary) =>
      audit.createEntry({
        agentName: caller.agentName,
        sessionId: caller.sessionId,
        toolName,
        paramsSummary: JSON.stringify(summary),
      }),
  }).concat(
    createGoalStepOperations({ goals, rounds, steps }),
    createGoalRoundOperations({
      goals,
      rounds,
      steps,
      roundContext: (goal) => askLink.roundContext(goal, context.withCommittedHomeDocument),
    }),
    createGoalAnswerOperation({ rounds, goals }),
    createGoalRoundActions({
      withCommittedHomeDocument: context.withCommittedHomeDocument,
      goals,
      rounds,
      steps,
      language: () => context.deps.db.getGlobalSettings().language,
      changed: async () => {
        context.deps.reactiveDb?.notifyChange('neo_goals');
      },
    })
  );
}
