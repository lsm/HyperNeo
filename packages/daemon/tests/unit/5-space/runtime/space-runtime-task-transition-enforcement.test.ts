import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import type {
  SpaceTask,
  SpaceTaskStatus,
  SpaceWorkflowRun,
  UpdateSpaceTaskParams,
} from '@hyperneo/shared';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';
import { runMigrations } from '../../../../src/storage/schema/index.ts';
import { SpaceWorkflowRepository } from '../../../../src/storage/repositories/space-workflow-repository.ts';
import { SpaceWorkflowRunRepository } from '../../../../src/storage/repositories/space-workflow-run-repository.ts';
import { SpaceTaskRepository } from '../../../../src/storage/repositories/space-task-repository.ts';
import { SpaceLongHorizonAgentRepository } from '../../../../src/storage/repositories/space-long-horizon-agent-repository.ts';
import { NodeExecutionRepository } from '../../../../src/storage/repositories/node-execution-repository';
import { SpaceWorkflowManager } from '../../../../src/lib/workflows/workflow-manager.ts';
import { SpaceManager } from '../../../../../space/src/managers/space-manager.ts';
import {
  SpaceTaskManager,
  VALID_SPACE_TASK_TRANSITIONS,
} from '../../../../../space/src/tasks/task-manager.ts';
import { SpaceRuntime } from '../../../../../space/src/runtime/space-runtime.ts';
import type { SpaceRuntimeConfig } from '../../../../../space/src/runtime/space-runtime.ts';
import { seedUnifiedAgentMirror } from '../../helpers/seed-unified-agent';

const SPACE_ID = 'space-transition-enforcement';

const ALL_STATUSES = Object.keys(VALID_SPACE_TASK_TRANSITIONS) as SpaceTaskStatus[];

type UpdateTaskAndEmitFn = (
  spaceId: string,
  taskId: string,
  params: UpdateSpaceTaskParams
) => Promise<SpaceTask | null>;

type ReconcileTerminalRunTasksFn = (run: SpaceWorkflowRun) => Promise<void>;

function makeDb(): BunDatabase {
  const db = new BunDatabase(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db, () => {});
  db.prepare(
    `INSERT INTO spaces (id, workspace_path, name, description, background_context, instructions,
     allowed_models, session_ids, slug, status, max_concurrent_tasks, created_at, updated_at)
     VALUES (?, '/tmp/ws', ?, '', '', '', '[]', '[]', ?, 'active', 1, ?, ?)`
  ).run(SPACE_ID, `Space ${SPACE_ID}`, SPACE_ID, Date.now(), Date.now());
  seedUnifiedAgentMirror(db, { id: 'agent-enf-1', spaceId: SPACE_ID, name: 'Enforcer' });
  return db;
}

describe('SpaceRuntime.updateTaskAndEmit — transition table enforcement (task #1194)', () => {
  let db: BunDatabase;
  let taskRepo: SpaceTaskRepository;
  let workflowManager: SpaceWorkflowManager;
  let workflowRunRepo: SpaceWorkflowRunRepository;
  let runtime: SpaceRuntime;

  beforeEach(() => {
    db = makeDb();
    taskRepo = new SpaceTaskRepository(db);
    workflowManager = new SpaceWorkflowManager(new SpaceWorkflowRepository(db));
    workflowRunRepo = new SpaceWorkflowRunRepository(db);
    const agentRepo = new SpaceLongHorizonAgentRepository(db);
    const config: SpaceRuntimeConfig = {
      db,
      spaceManager: new SpaceManager(db),
      longHorizonAgentRepo: agentRepo,
      spaceWorkflowManager: workflowManager,
      workflowRunRepo,
      taskRepo,
      nodeExecutionRepo: new NodeExecutionRepository(db),
    };
    runtime = new SpaceRuntime(config);
  });

  afterEach(() => {
    db.close();
  });

  function seedTask(status: SpaceTaskStatus): string {
    const task = taskRepo.createTask({
      spaceId: SPACE_ID,
      title: 'Enforcement probe',
      description: '',
      status,
    });
    return task.id;
  }

  function updateTaskAndEmit(taskId: string, params: UpdateSpaceTaskParams) {
    const fn = (runtime as unknown as { updateTaskAndEmit: UpdateTaskAndEmitFn }).updateTaskAndEmit;
    return fn.call(runtime, SPACE_ID, taskId, params);
  }

  test.each(
    ALL_STATUSES.flatMap((from) => VALID_SPACE_TASK_TRANSITIONS[from].map((to) => ({ from, to })))
  )('accepts legal transition $from → $to', async ({ from, to }) => {
    const taskId = seedTask(from);
    const updated = await updateTaskAndEmit(taskId, { status: to });
    expect(updated?.status).toBe(to);
    expect(taskRepo.getTask(taskId)?.status).toBe(to);
  });

  test.each(
    ALL_STATUSES.flatMap((from) =>
      ALL_STATUSES.filter(
        (to) => to !== from && !VALID_SPACE_TASK_TRANSITIONS[from].includes(to)
      ).map((to) => ({ from, to }))
    )
  )('rejects illegal transition $from → $to without writing', async ({ from, to }) => {
    const taskId = seedTask(from);
    await expect(updateTaskAndEmit(taskId, { status: to })).rejects.toThrow(
      `Invalid status transition from '${from}' to '${to}'.`
    );
    expect(taskRepo.getTask(taskId)?.status).toBe(from);
  });

  test('same-status write is not a transition and is tolerated', async () => {
    const taskId = seedTask('open');
    const updated = await updateTaskAndEmit(taskId, { status: 'open', title: 'Retitled' });
    expect(updated?.status).toBe('open');
    expect(updated?.title).toBe('Retitled');
  });

  test('fields-only write without status is tolerated', async () => {
    const taskId = seedTask('in_progress');
    const updated = await updateTaskAndEmit(taskId, { priority: 'high' });
    expect(updated?.status).toBe('in_progress');
    expect(updated?.priority).toBe('high');
  });

  test('unknown task still resolves to null instead of throwing', async () => {
    await expect(updateTaskAndEmit('task-does-not-exist', { status: 'done' })).resolves.toBeNull();
  });

  test.each(
    (['park', 'stop', 'recover'] as const).flatMap((route) =>
      ['status', 'run'].map((changed) => ({ route, changed }))
    )
  )(
    '$route rejects a stale admitted $changed before runtime side effects',
    async ({ route, changed }) => {
      const taskId = seedTask('blocked');
      const expected = {
        expectedStatus: changed === 'status' ? ('in_progress' as const) : ('blocked' as const),
        expectedWorkflowRunId: changed === 'run' ? 'previous-run' : null,
      };
      const transition =
        route === 'park'
          ? runtime.parkStoppedWorkflowTask(SPACE_ID, taskId, expected)
          : route === 'stop'
            ? runtime.stopWorkflowBackedTaskForStatus(
                SPACE_ID,
                taskId,
                { status: 'cancelled' },
                expected
              )
            : runtime.recoverWorkflowBackedTask(SPACE_ID, taskId, 'in_progress', expected);
      await expect(transition).rejects.toThrow('Task transition snapshot is stale');
      expect(taskRepo.getTask(taskId)?.status).toBe('blocked');
    }
  );

  test.each(['park', 'stop'] as const)(
    '%s guards the write after its async read',
    async (route) => {
      const taskId = seedTask('in_progress');
      const manager = new SpaceTaskManager(db, SPACE_ID);
      manager.getTask = async (id) => {
        const snapshot = taskRepo.getTask(id);
        taskRepo.updateTask(id, { status: 'blocked' });
        return snapshot;
      };
      (
        runtime as unknown as { getOrCreateTaskManager: () => SpaceTaskManager }
      ).getOrCreateTaskManager = () => manager;
      const expected = { expectedStatus: 'in_progress' as const, expectedWorkflowRunId: null };
      const transition =
        route === 'park'
          ? runtime.parkStoppedWorkflowTask(SPACE_ID, taskId, expected)
          : runtime.stopWorkflowBackedTaskForStatus(
              SPACE_ID,
              taskId,
              { status: 'cancelled' },
              expected
            );
      await expect(transition).rejects.toThrow();
      expect(taskRepo.getTask(taskId)?.status).toBe('blocked');
    }
  );

  test('cancelled-run reconcile skips terminal canonical tasks instead of throwing', async () => {
    const workflow = workflowManager.createWorkflow({
      spaceId: SPACE_ID,
      name: 'Cancelled Run Reconcile',
      description: '',
      nodes: [{ id: 'node-a', name: 'Step', agents: [{ agentId: 'agent-enf-1', name: 'Step' }] }],
      transitions: [],
      startNodeId: 'node-a',
      rules: [],
      tags: [],
      completionAutonomyLevel: 3,
    });
    const created = workflowRunRepo.createRun({
      spaceId: SPACE_ID,
      workflowId: workflow.id,
      title: 'Cancelled Run',
    });
    workflowRunRepo.transitionStatus(created.id, 'in_progress');
    const run = workflowRunRepo.transitionStatus(created.id, 'cancelled');
    const task = taskRepo.createTask({
      spaceId: SPACE_ID,
      title: 'Terminal canonical',
      description: '',
      workflowRunId: run.id,
      status: 'done',
    });

    const reconcile = (
      runtime as unknown as { reconcileTerminalRunTasks: ReconcileTerminalRunTasksFn }
    ).reconcileTerminalRunTasks;
    await expect(reconcile.call(runtime, run)).resolves.toBeUndefined();
    expect(taskRepo.getTask(task.id)?.status).toBe('done');
  });
});
