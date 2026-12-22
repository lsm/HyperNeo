import type { Database } from '../../../daemon/src/storage/database.ts';
import { transitionStandaloneTask } from '../../../daemon/src/storage/tasks/transition-task.ts';
import { listTaskCores } from '../../../daemon/src/storage/tasks/list-tasks.ts';
import {
  createStandaloneTask,
  type CreateStandaloneTaskInput,
} from '../../../daemon/src/storage/tasks/create-task.ts';
import type { TransitionStandaloneTaskInput } from '../../../daemon/src/storage/tasks/transition-task.ts';
import { readTaskCore } from '../../../daemon/src/storage/tasks/task-reader.ts';
import type { OperationDefinition } from '../../../daemon/src/lib/operations/registry.ts';
import { FAIL_CLOSED_LONG_HORIZON_AGENT_REPO } from '../../../daemon/src/lib/session-resolution/space-mcp-session-policy.ts';
import {
  createAgentReferenceLookups,
  createAgentSessionResolver,
  createResolveAgentOperation,
  type EnsureReferencedAgentSession,
} from '../../../daemon/src/lib/agents/agent-reference.ts';
import { createDatabaseOperationCatalog } from '../../../daemon/src/lib/operations/database-catalog.ts';
import type { JobQueueRepository } from '../../../daemon/src/storage/repositories/job-queue-repository.ts';
import type { SessionReportHandler } from '../../../daemon/src/lib/messaging/message-send.ts';
import { createTransitionTaskOperation } from '../../../daemon/src/lib/tasks/transition-operation.ts';
import { createUpdateTaskOperation } from '../../../daemon/src/lib/tasks/update-operation.ts';
import { createListTasksOperation } from '../../../daemon/src/lib/tasks/list-operation.ts';
import { createCreateTaskOperation } from '../../../daemon/src/lib/tasks/create-operation.ts';
import { createGetTaskOperation } from '../../../daemon/src/lib/tasks/get-operation.ts';
import { createStandaloneTaskMetadataEditor } from '../../../daemon/src/lib/tasks/metadata-standalone.ts';
import {
  listScopedTasks,
  readScopedTask,
} from '../../../daemon/src/lib/tasks/scoped-task-reads.ts';

export interface TaskOperationDependencies {
  members?: OperationDefinition;
  pendingCompletion?: readonly OperationDefinition[];
  start?: OperationDefinition;
  setPreferredWorkflow?: OperationDefinition;
  create?: OperationDefinition;
  transition?: OperationDefinition;
  retry?: OperationDefinition;
  sendSessionMessage?: OperationDefinition;
  sendTaskMessage?: OperationDefinition;
  readTask: Parameters<typeof createGetTaskOperation>[0];
  readTaskByNumber?: Parameters<typeof createGetTaskOperation>[1];
  createTask: Parameters<typeof createCreateTaskOperation<CreateStandaloneTaskInput>>[0];
  listTasks: Parameters<typeof createListTasksOperation>[0];
  editTask: Parameters<typeof createUpdateTaskOperation>[0];
  transitionTask: Parameters<
    typeof createTransitionTaskOperation<TransitionStandaloneTaskInput>
  >[0];
}

const FALLBACK_TASK_READ_ADMISSION = {
  getSession: () => null,
  longHorizonAgentRepo: FAIL_CLOSED_LONG_HORIZON_AGENT_REPO,
};

export function createTaskCatalogOperations(
  db: Database,
  overrides: Partial<TaskOperationDependencies> = {}
): OperationDefinition[] {
  const tasks: TaskOperationDependencies = {
    readTask: (taskId, caller) =>
      readScopedTask(
        db.getDatabase(),
        caller,
        FALLBACK_TASK_READ_ADMISSION,
        (id) => readTaskCore(db.getDatabase(), id),
        taskId
      ),
    createTask: (input, creatorSessionId) =>
      db.runSpaceTaskOp(createStandaloneTask, { input, creatorSessionId }),
    listTasks: (input, caller) =>
      listScopedTasks(
        caller,
        FALLBACK_TASK_READ_ADMISSION,
        (listInput) => listTaskCores(db.getDatabase(), listInput),
        input
      ),
    editTask: (input, caller) =>
      createStandaloneTaskMetadataEditor(db.getDatabase(), db.runSpaceTaskOp)(input, caller),
    transitionTask: (input) => db.runSpaceTaskOp(transitionStandaloneTask, input),
    ...overrides,
  };
  return [
    createGetTaskOperation(tasks.readTask, tasks.readTaskByNumber),
    tasks.create ?? createCreateTaskOperation(tasks.createTask),
    createListTasksOperation(tasks.listTasks),
    createUpdateTaskOperation(tasks.editTask),
    tasks.transition ?? createTransitionTaskOperation(tasks.transitionTask),
    ...(tasks.members ? [tasks.members] : []),
    ...(tasks.retry ? [tasks.retry] : []),
    ...(tasks.pendingCompletion ?? []),
    ...(tasks.start ? [tasks.start] : []),
    ...(tasks.setPreferredWorkflow ? [tasks.setPreferredWorkflow] : []),
    ...(tasks.sendSessionMessage ? [tasks.sendSessionMessage] : []),
    ...(tasks.sendTaskMessage ? [tasks.sendTaskMessage] : []),
  ];
}

export function createSpaceDefaultOperations(db: Database): OperationDefinition[] {
  return [
    ...createTaskCatalogOperations(db),
    createResolveAgentOperation(createAgentReferenceLookups(() => db.getDatabase())),
  ];
}

export function createSpaceOperationCatalog(
  db: Database,
  jobQueue: JobQueueRepository,
  {
    workerReport,
    ...tasks
  }: Partial<TaskOperationDependencies> & { workerReport?: SessionReportHandler },
  extra: readonly OperationDefinition[],
  ensureAgentSession?: EnsureReferencedAgentSession
) {
  return createDatabaseOperationCatalog(
    db,
    jobQueue,
    {
      workerReport,
      ...(ensureAgentSession
        ? {
            resolveMessageAgent: createAgentSessionResolver(
              createAgentReferenceLookups(() => db.getDatabase()),
              ensureAgentSession
            ),
          }
        : {}),
    },
    [...createTaskCatalogOperations(db, tasks), ...extra]
  );
}
