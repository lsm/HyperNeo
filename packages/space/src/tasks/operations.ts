import { createStartTaskOperation, type DirectStartOperationDependencies } from './start-task.ts';
import type { CancelPolicyContext } from './cancel-task.ts';
import { createSpaceCreateTaskOperation, type SpaceCreateTaskDependencies } from './create-task.ts';
import {
  createTaskCompletion,
  type CompleteTaskDependencies,
} from '../../../daemon/src/lib/tasks/complete-task.ts';
import {
  createOwnedPendingCompletionOperations,
  type OwnedPendingCompletionDependencies,
} from './owned-pending-completion.ts';
import type { SpaceTaskDependencyDependencies } from '../../../daemon/src/lib/tasks/dependencies.ts';
import {
  createSpaceTransitionTaskOperation,
  type SpaceTransitionTaskDependencies,
} from './transition-task.ts';
import type { Database } from '../../../daemon/src/storage/database.ts';
import type { SpaceTaskRepository } from '../../../daemon/src/storage/repositories/space-task-repository.ts';
import type { JobQueueRepository } from '../../../daemon/src/storage/repositories/job-queue-repository.ts';
import type { NodeExecutionRepository } from '../../../daemon/src/storage/repositories/node-execution-repository.ts';
import type { SpaceLongHorizonAgentRepository } from '../../../daemon/src/storage/repositories/space-long-horizon-agent-repository.ts';
import type { SpaceWorkflowRunRepository } from '../../../daemon/src/storage/repositories/space-workflow-run-repository.ts';
import type { SessionManager } from '../../../daemon/src/lib/session/session-manager.ts';
import { listTaskCores } from '../../../daemon/src/storage/tasks/list-tasks.ts';
import { readTaskCore } from '../../../daemon/src/storage/tasks/task-reader.ts';
import { listTasksWithSpaceFields, spaceTaskBatchReader } from './list-tasks-with-space-fields.ts';
import { createSpaceOperationCatalog } from './catalog-operations.ts';
import type {
  OperationDefinition,
  OperationRegistry,
} from '../../../daemon/src/lib/operations/registry.ts';
import {
  createSpaceTaskMetadataEditor,
  type SpaceTaskMetadataDependencies,
} from '../../../daemon/src/lib/tasks/metadata.ts';
import {
  createListTaskMembersOperation,
  type TaskMemberRepositories,
} from './list-task-members.ts';
import { createRetryTaskOperation, type RetryTaskDependencies } from './retry-task.ts';
import { expediteDirectStart } from '../../../daemon/src/lib/tasks/direct-start-request.ts';
import {
  createHandoffWorkerSessionOperation,
  type HandoffWorkerSessionDependencies,
} from './handoff-worker-session.ts';
import {
  admitTaskOwner,
  listScopedTasks,
  readScopedTask,
  readScopedTaskByNumber,
} from '../../../daemon/src/lib/tasks/scoped-task-reads.ts';
import {
  stampActiveAttempt,
  stampActiveAttempts,
} from '../../../daemon/src/lib/tasks/direct-attempt-flag.ts';
import {
  createSetPreferredWorkflowOperation,
  type SetPreferredWorkflowDependencies,
} from '../../../daemon/src/lib/tasks/set-preferred-workflow.ts';
import { createSendSessionMessageOperation } from '../../../daemon/src/lib/messaging/session-message-send.ts';
import {
  createSendTaskMessageOperation,
  type TaskMessageSendDependencies,
} from '../../../daemon/src/lib/messaging/task-message-send.ts';
import { enqueueDirectOutcome } from '../../../daemon/src/lib/tasks/direct-outcome-jobs.ts';
import type { SessionReportHandler } from '../../../daemon/src/lib/messaging/message-send.ts';

interface RetryTaskCapability {
  getTaskManager: RetryTaskDependencies['getTaskManager'];
  recoverWorkflowTask?: RetryTaskDependencies['recoverWorkflowTask'];
}

interface HandoffWorkerSessionCapability {
  handoffWorkerSession?: HandoffWorkerSessionDependencies['handoff'];
}

interface TaskNumberRepository {
  taskRepo?: Pick<SpaceTaskRepository, 'getTaskByNumber'>;
}

interface PreferredWorkflowCapability {
  getWorkflow?: SetPreferredWorkflowDependencies['getWorkflow'];
}

interface SessionMessagingCapability {
  sessionManager?: Pick<SessionManager, 'getCachedSession' | 'getSessionAsync' | 'sendUserMessage'>;
}

interface TaskMessageSendCapability {
  longHorizonAgentRepo?: SpaceLongHorizonAgentRepository;
  workflowRunRepo?: Pick<SpaceWorkflowRunRepository, 'getRun'>;
  getWorkflowForRun?: TaskMessageSendDependencies['getWorkflowForRun'];
  nodeExecutionRepo?: Pick<NodeExecutionRepository, 'listByWorkflowRun' | 'getById'>;
  taskAgentManager?: TaskMessageSendDependencies['taskAgentManager'];
  ensureTargetSession?: TaskMessageSendDependencies['ensureTargetSession'];
  activateNode?: TaskMessageSendDependencies['activateNode'];
  messageResolverFactory?: TaskMessageSendDependencies['messageResolverFactory'];
  longTermAgentDelivery?: TaskMessageSendDependencies['longTermAgentDelivery'];
  replyRoutingRegistry?: TaskMessageSendDependencies['replyRoutingRegistry'];
  audit?: TaskMessageSendDependencies['audit'];
}

export function createSpaceOperationRegistryProvider(
  database: Database,
  jobQueue: JobQueueRepository,
  tasks: Omit<
    SpaceTaskMetadataDependencies & SpaceTaskDependencyDependencies & SpaceCreateTaskDependencies,
    'db'
  > &
    CancelPolicyContext &
    TaskMemberRepositories &
    RetryTaskCapability &
    HandoffWorkerSessionCapability &
    TaskNumberRepository &
    PreferredWorkflowCapability &
    SessionMessagingCapability &
    TaskMessageSendCapability &
    Omit<
      CompleteTaskDependencies,
      'getTaskManager' | 'emitTaskUpdated' | 'requiresPostApprovalOwner' | 'completionGate'
    > &
    Required<Pick<CompleteTaskDependencies, 'requiresPostApprovalOwner' | 'completionGate'>>,
  pendingCompletion?: OwnedPendingCompletionDependencies,
  directStart?: DirectStartOperationDependencies,
  transition?: Omit<SpaceTransitionTaskDependencies, 'db'>,
  extra: readonly OperationDefinition[] = [],
  workerReport?: SessionReportHandler
) {
  let registry: OperationRegistry | undefined;
  return () =>
    (registry ??= createSpaceOperationCatalog(
      database,
      jobQueue,
      {
        workerReport,
        readTask: (taskId, caller) =>
          stampActiveAttempt(
            database.getDatabase(),
            readScopedTask(
              database.getDatabase(),
              caller,
              tasks,
              (id) => tasks.taskRepo?.getTask(id) ?? readTaskCore(database.getDatabase(), id),
              taskId
            )
          ),
        readTaskByNumber: tasks.taskRepo?.getTaskByNumber
          ? (spaceId, taskNumber, caller) =>
              stampActiveAttempt(
                database.getDatabase(),
                readScopedTaskByNumber(
                  caller,
                  tasks,
                  (id, number) => tasks.taskRepo?.getTaskByNumber(id, number) ?? null,
                  spaceId,
                  taskNumber
                )
              )
          : undefined,
        listTasks: (input, caller) =>
          stampActiveAttempts(
            database.getDatabase(),
            listScopedTasks(
              caller,
              tasks,
              (listInput) =>
                listTasksWithSpaceFields(
                  (coreInput) => listTaskCores(database.getDatabase(), coreInput),
                  listInput,
                  spaceTaskBatchReader(tasks.taskRepo)
                ),
              input
            )
          ),
        create: createSpaceCreateTaskOperation({
          ...tasks,
          get db() {
            return database.getDatabase();
          },
        }),
        start: directStart
          ? createStartTaskOperation(() => database.getDatabase(), jobQueue, tasks, directStart)
          : undefined,
        setPreferredWorkflow: tasks.getWorkflow
          ? createSetPreferredWorkflowOperation({
              ...tasks,
              getWorkflow: tasks.getWorkflow,
              db: database.getDatabase(),
            })
          : undefined,
        retry: createRetryTaskOperation(() => database.getDatabase(), tasks),
        members:
          tasks.taskRepo && tasks.nodeExecutionRepo
            ? createListTaskMembersOperation({
                admitTask: (taskId, caller) =>
                  'value' in admitTaskOwner(database.getDatabase(), taskId, caller, tasks),
                taskRepo: tasks.taskRepo,
                nodeExecutionRepo: tasks.nodeExecutionRepo,
                readCoreTask: (taskId) => readTaskCore(database.getDatabase(), taskId),
              })
            : undefined,
        transition: transition
          ? createSpaceTransitionTaskOperation({
              ...transition,
              get db() {
                return database.getDatabase();
              },
              requestDirectOutcome: (input) =>
                enqueueDirectOutcome(database.getDatabase(), jobQueue, input),
              expediteDirectStart: (attemptId) => {
                expediteDirectStart(database.getDatabase(), jobQueue, attemptId);
              },
              completeTask: createTaskCompletion(() => database.getDatabase(), tasks),
            })
          : undefined,
        pendingCompletion: pendingCompletion
          ? createOwnedPendingCompletionOperations(pendingCompletion)
          : undefined,
        editTask: (input, caller) =>
          createSpaceTaskMetadataEditor({
            ...tasks,
            db: database.getDatabase(),
          })(input, caller),
        sendSessionMessage: tasks.sessionManager
          ? createSendSessionMessageOperation({
              getSessionRow: (spaceId, sessionId) => {
                const row = database
                  .getDatabase()
                  .prepare(
                    `SELECT status, processing_state FROM sessions WHERE id = ? AND space_id = ?`
                  )
                  .get(sessionId, spaceId) as {
                  status: string;
                  processing_state: string | null;
                } | null;
                return row ?? null;
              },
              getLiveSession: async (sessionId) => {
                const cached = tasks.sessionManager!.getCachedSession(sessionId);
                if (cached) return cached;
                return (await tasks.sessionManager!.getSessionAsync(sessionId)) ?? null;
              },
              sendUserMessage: (data) => tasks.sessionManager!.sendUserMessage(data),
            })
          : undefined,
        sendTaskMessage:
          tasks.taskRepo &&
          tasks.workflowRunRepo &&
          tasks.nodeExecutionRepo &&
          tasks.getWorkflowForRun &&
          tasks.taskAgentManager &&
          tasks.ensureTargetSession &&
          tasks.activateNode &&
          tasks.messageResolverFactory &&
          tasks.longTermAgentDelivery
            ? createSendTaskMessageOperation({
                getTask: (taskId) => tasks.taskRepo!.getTask(taskId),
                getTaskByNumber: (spaceId, taskNumber) =>
                  tasks.taskRepo!.getTaskByNumber(spaceId, taskNumber),
                getWorkflowRun: (workflowRunId) => tasks.workflowRunRepo!.getRun(workflowRunId),
                getWorkflowForRun: tasks.getWorkflowForRun,
                listNodeExecutions: (workflowRunId) =>
                  tasks.nodeExecutionRepo!.listByWorkflowRun(workflowRunId),
                getNodeExecutionById: (executionId) =>
                  tasks.nodeExecutionRepo!.getById(executionId),
                ensureTargetSession: tasks.ensureTargetSession,
                activateNode: tasks.activateNode,
                taskAgentManager: tasks.taskAgentManager,
                messageResolverFactory: tasks.messageResolverFactory,
                longHorizonAgentRepo: tasks.longHorizonAgentRepo,
                longTermAgentDelivery: tasks.longTermAgentDelivery,
                replyRoutingRegistry: tasks.replyRoutingRegistry,
                audit: tasks.audit,
              })
            : undefined,
      },
      tasks.taskRepo && tasks.handoffWorkerSession
        ? [
            ...extra,
            createHandoffWorkerSessionOperation({
              getTask: (taskId) => tasks.taskRepo!.getTask(taskId),
              handoff: tasks.handoffWorkerSession,
            }),
          ]
        : extra,
      tasks.ensureTargetSession
    ));
}
