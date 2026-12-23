import { runMigration418 } from '../../../../src/storage/schema/m418-sdk-message-bodies';
import { createDirectTaskStarter } from '../../../../../space/src/tasks/start-direct-task';
import { classifyReportableTerminal } from '../../../../../space/src/goals/reportable-terminal-gates.ts';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository';
import { DirectTaskExecutionRepository } from '../../../../src/storage/repositories/direct-task-execution-repository';
import type { AgentSession } from '../../../../src/lib/agent/agent-session';
import { TASK_SLOT_STATUSES, availableTaskSlots } from '../../../../../space/src/tasks/capacity.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { NodeExecution, SpaceTask, SpaceWorkflow } from '@hyperneo/shared';
import type { DaemonInternalEventMap } from '../../../../src/lib/internal-event-bus.ts';
import { InternalEventBus } from '../../../../src/lib/internal-event-bus.ts';
import { SpaceManager } from '../../../../../space/src/managers/space-manager.ts';
import { SpaceTaskManager } from '../../../../../space/src/tasks/task-manager.ts';
import { SpaceWorkflowManager } from '../../../../src/lib/workflows/workflow-manager.ts';
import { MAX_BLOCKED_RUN_RETRIES } from '../../../../../space/src/runtime/constants.ts';
import type { SpaceRuntimeConfig } from '../../../../../space/src/runtime/space-runtime.ts';
import { SpaceRuntime } from '../../../../../space/src/runtime/space-runtime.ts';
import {
  PermanentSpawnError,
  SpawnSupersededError,
} from '../../../../../space/src/workflows/node-execution-validation.ts';
import { TransientSpawnError } from '../../../../src/lib/session/transient-spawn-error.ts';
import { NodeExecutionRepository } from '../../../../src/storage/repositories/node-execution-repository';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository';
import { SpaceGoalOutcomeNotificationRepository } from '../../../../src/storage/repositories/space-goal-outcome-notification-repository.ts';
import { SpaceGoalRepository } from '../../../../src/storage/repositories/space-goal-repository.ts';
import { SpaceLongHorizonAgentRepository } from '../../../../src/storage/repositories/space-long-horizon-agent-repository.ts';
import { SpaceTaskRepository } from '../../../../src/storage/repositories/space-task-repository.ts';
import { SpaceWorkflowRepository } from '../../../../src/storage/repositories/space-workflow-repository.ts';
import { SpaceWorkflowRunRepository } from '../../../../src/storage/repositories/space-workflow-run-repository.ts';
import { ToolContinuationRecoveryRepository } from '../../../../src/storage/repositories/tool-continuation-recovery-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';
import { seedRuntimeSession } from '../../helpers/seed-runtime-session.ts';
import { seedUnifiedAgentMirror } from '../../helpers/seed-unified-agent';
import { createPinnedWorkflowRun } from '../../helpers/create-pinned-workflow-run.ts';

function makeDb(): BunDatabase {
  const db = new BunDatabase(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db, () => {});
  createTables(db);
  db.exec(`
		CREATE TABLE IF NOT EXISTS sdk_messages (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			message_type TEXT NOT NULL,
			message_subtype TEXT,
			sdk_message TEXT NOT NULL,
			timestamp TEXT NOT NULL,
			send_status TEXT,
			origin TEXT,
			is_renderable INTEGER NOT NULL DEFAULT 1,
			is_terminal INTEGER NOT NULL DEFAULT 0,
			conversation_turn_index INTEGER,
			parent_tool_use_id TEXT,
			task_id TEXT,
			sdk_uuid TEXT,
			replacement_metadata_normalized INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE IF NOT EXISTS sdk_message_replacements (
			source_message_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			task_id TEXT,
			target_uuid TEXT NOT NULL,
			kind TEXT NOT NULL CHECK(kind IN ('superseded', 'retracted')),
			PRIMARY KEY (source_message_id, target_uuid, kind)
		);
		CREATE INDEX IF NOT EXISTS idx_sdk_messages_task_id ON sdk_messages(task_id);
	`);
  return db;
}

function seedSpaceRow(
  db: BunDatabase,
  spaceId: string,
  workspacePath = '/tmp/workspace',
  maxConcurrentTasks = 1
): void {
  db.prepare(
    `INSERT INTO spaces (id, workspace_path, name, description, background_context, instructions,
     allowed_models, session_ids, slug, status, max_concurrent_tasks, created_at, updated_at)
     VALUES (?, ?, ?, '', '', '', '[]', '[]', ?, 'active', ?, ?, ?)`
  ).run(
    spaceId,
    workspacePath,
    `Space ${spaceId}`,
    spaceId,
    maxConcurrentTasks,
    Date.now(),
    Date.now()
  );
}

function seedAgentRow(db: BunDatabase, agentId: string, spaceId: string, name: string): void {
  seedUnifiedAgentMirror(db, { id: agentId, spaceId, name });
}

function buildLinearWorkflow(
  spaceId: string,
  workflowManager: SpaceWorkflowManager,
  nodes: Array<{ id: string; name: string; agentId: string; instructions?: string }>,
  conditions: Array<{ type: 'always' | 'human'; description?: string }> = []
): SpaceWorkflow {
  const transitions = nodes.slice(0, -1).map((step, i) => ({
    from: step.id,
    to: nodes[i + 1].id,
    condition: conditions[i] ?? { type: 'always' as const },
    order: 0,
  }));

  return workflowManager.createWorkflow({
    spaceId,
    name: `Test Workflow ${Date.now()}-${Math.random()}`,
    description: 'Test',
    nodes,
    transitions,
    startNodeId: nodes[0].id,
    rules: [],
    tags: [],
    completionAutonomyLevel: 3,
  });
}

function makeMockTaskAgentManager(
  taskRepo: SpaceTaskRepository,
  nodeExecutionRepo: NodeExecutionRepository,
  overrides: {
    isSpawning?: (taskId: string) => boolean;
    isTaskAgentAlive?: (taskId: string) => boolean;
    spawnWorkflowNodeAgent?: (task: unknown) => Promise<string>;
    isExecutionSpawning?: (executionId: string) => boolean;
    isSessionAlive?: (sessionId: string) => boolean;
    isSessionInMemory?: (sessionId: string) => boolean;
    spawnWorkflowNodeAgentForExecution?: (
      task: unknown,
      space: unknown,
      workflow: unknown,
      run: unknown,
      execution: unknown
    ) => Promise<string>;
    rehydrate?: () => Promise<void>;
    cancelBySessionId?: (sessionId: string) => void;
    interruptBySessionId?: (sessionId: string) => Promise<void>;
    restartStuckSubSession?: (sessionId: string) => Promise<void>;
    resumePersistedSubSession?: (sessionId: string) => Promise<boolean>;
    injectRuntimeRecoveryMessage?: (sessionId: string, message: string) => Promise<string>;
    getAgentSessionById?: (sessionId: string) => unknown;
    prepareSubSessionForWorkflowResume?: (sessionId: string) => Promise<boolean>;
  } = {}
) {
  const spawned: string[] = [];
  const sessionToTask = new Map<string, string>();
  const spawnExecutionImpl =
    overrides.spawnWorkflowNodeAgentForExecution ??
    (async (
      task: unknown,
      _space: unknown,
      _workflow: unknown,
      _run: unknown,
      execution: unknown
    ) => {
      if (overrides.spawnWorkflowNodeAgent) {
        const legacySessionId = await overrides.spawnWorkflowNodeAgent(task);
        const t = task as { id?: string };
        const e = execution as { id?: string };
        if (t.id && legacySessionId) sessionToTask.set(legacySessionId, t.id);
        if (t.id) spawned.push(t.id);
        if (e.id) {
          nodeExecutionRepo.update(e.id, {
            status: 'in_progress',
            agentSessionId: legacySessionId,
            startedAt: Date.now(),
            completedAt: null,
          });
        }
        return legacySessionId;
      }
      const e = execution as { id?: string };
      const t = task as { id?: string };
      const executionId = e.id ?? t.id ?? `exec-${Math.random().toString(36).slice(2)}`;
      const taskId = t.id ?? executionId;
      const sessionId = `session:${executionId}`;
      sessionToTask.set(sessionId, taskId);
      spawned.push(taskId);
      if (e.id) {
        nodeExecutionRepo.update(e.id, {
          status: 'in_progress',
          agentSessionId: sessionId,
          startedAt: Date.now(),
          completedAt: null,
        });
      }
      return sessionId;
    });
  const spawnImpl =
    overrides.spawnWorkflowNodeAgent ??
    (async (task: unknown) => {
      const t = task as { id: string };
      spawned.push(t.id);
      taskRepo.updateTask(t.id, { taskAgentSessionId: `session:${t.id}` });
      sessionToTask.set(`session:${t.id}`, t.id);
      return `session:${t.id}`;
    });
  const aliveByTaskAgent =
    overrides.isSessionAlive ??
    ((sessionId: string) => {
      if (!overrides.isTaskAgentAlive) return false;
      const taskId = sessionToTask.get(sessionId);
      return taskId ? overrides.isTaskAgentAlive(taskId) : false;
    });
  return {
    isSpawning: overrides.isSpawning ?? (() => false),
    isTaskAgentAlive: overrides.isTaskAgentAlive ?? (() => false),
    spawnWorkflowNodeAgent: spawnImpl,
    isExecutionSpawning: overrides.isExecutionSpawning ?? (() => false),
    isSessionAlive: aliveByTaskAgent,
    isSessionInMemory: overrides.isSessionInMemory ?? aliveByTaskAgent,
    spawnWorkflowNodeAgentForExecution: spawnExecutionImpl,
    rehydrate: overrides.rehydrate ?? (async () => {}),
    cancelBySessionId: overrides.cancelBySessionId ?? (() => {}),
    interruptBySessionId: overrides.interruptBySessionId ?? (async () => {}),
    restartStuckSubSession: overrides.restartStuckSubSession ?? (async () => {}),
    resumePersistedSubSession: overrides.resumePersistedSubSession ?? (async () => false),
    injectRuntimeRecoveryMessage:
      overrides.injectRuntimeRecoveryMessage ??
      (async (sessionId: string) => `runtime-nag:${sessionId}`),
    getAgentSessionById: overrides.getAgentSessionById ?? (() => null),
    prepareSubSessionForWorkflowResume:
      overrides.prepareSubSessionForWorkflowResume ?? (async () => true),
    injectIntoTaskAgent: async () => ({ injected: false, reason: 'no-session' }),
    _spawned: spawned,
  };
}

describe('SpaceRuntime — tick loop correctness', () => {
  let db: BunDatabase;

  let workflowRunRepo: SpaceWorkflowRunRepository;
  let taskRepo: SpaceTaskRepository;
  let longHorizonAgentRepo: SpaceLongHorizonAgentRepository;
  let workflowManager: SpaceWorkflowManager;
  let spaceManager: SpaceManager;
  let nodeExecutionRepo: NodeExecutionRepository;
  let sdkMessageRepo: SDKMessageRepository;
  let internalEventBus: InternalEventBus<DaemonInternalEventMap>;

  const SPACE_ID = 'space-tick-1';
  const SPACE_ID_2 = 'space-tick-2';
  const WORKSPACE = '/tmp/tick-ws';

  const AGENT_PLANNER = 'agent-planner';
  const AGENT_CODER = 'agent-coder';

  const STEP_A = 'step-a';
  const STEP_B = 'step-b';

  function saveAssistantMessage(
    sessionId: string,
    opts: { minutesAgo: number; terminal?: boolean; toolUse?: boolean }
  ): string {
    const content = opts.toolUse
      ? [{ type: 'tool_use', id: `tool-${sessionId}`, name: 'bash', input: {} }]
      : [{ type: 'text', text: 'done' }];
    const message = {
      type: 'assistant',
      message: {
        role: 'assistant',
        content,
        stop_reason: opts.terminal ? 'end_turn' : null,
      },
    };
    seedRuntimeSession(db, sessionId);
    sdkMessageRepo.saveSDKMessage(sessionId, message as never);
    const timestamp = new Date(Date.now() - opts.minutesAgo * 60_000).toISOString();
    db.prepare(`UPDATE sdk_messages SET timestamp = ? WHERE session_id = ?`).run(
      timestamp,
      sessionId
    );
    const row = db
      .prepare(
        `SELECT id FROM sdk_messages WHERE session_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT 1`
      )
      .get(sessionId) as { id: string };
    return row.id;
  }

  function processingState(status: string) {
    return { getProcessingState: () => ({ status }) };
  }

  function saveRuntimeNagMessage(sessionId: string, messageId: string, minutesAgo = 20): void {
    const message = {
      type: 'user',
      uuid: messageId,
      message: {
        role: 'user',
        content: [{ type: 'text', text: '[Runtime recovery notice]' }],
      },
    };
    seedRuntimeSession(db, sessionId);
    db.prepare(
      `INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, send_status, origin, is_renderable, is_terminal) VALUES (?, ?, 'user', ?, ?, 'consumed', 'system', 1, 0)`
    ).run(
      messageId,
      sessionId,
      JSON.stringify(message),
      new Date(Date.now() - minutesAgo * 60_000).toISOString()
    );
  }

  beforeEach(() => {
    db = makeDb();

    seedSpaceRow(db, SPACE_ID, WORKSPACE);
    seedSpaceRow(db, SPACE_ID_2, '/tmp/tick-ws-2');
    seedAgentRow(db, AGENT_PLANNER, SPACE_ID, 'Planner');
    seedAgentRow(db, AGENT_CODER, SPACE_ID, 'Coder');
    seedAgentRow(db, `${AGENT_PLANNER}-s2`, SPACE_ID_2, 'Planner');
    seedAgentRow(db, `${AGENT_CODER}-s2`, SPACE_ID_2, 'Coder');

    workflowRunRepo = new SpaceWorkflowRunRepository(db);
    taskRepo = new SpaceTaskRepository(db);
    nodeExecutionRepo = new NodeExecutionRepository(db);
    runMigration418(db);
    sdkMessageRepo = new SDKMessageRepository(db);

    longHorizonAgentRepo = new SpaceLongHorizonAgentRepository(db);

    const workflowRepo = new SpaceWorkflowRepository(db);
    workflowManager = new SpaceWorkflowManager(workflowRepo);

    spaceManager = new SpaceManager(db);
    internalEventBus = new InternalEventBus<DaemonInternalEventMap>();
  });

  afterEach(() => {
    try {
      db.close();
    } catch {}
    try {
    } catch {}
  });

  function buildConfig(
    tam?: ReturnType<typeof makeMockTaskAgentManager>,
    overrides: Partial<SpaceRuntimeConfig> = {}
  ): SpaceRuntimeConfig {
    return {
      db,
      spaceManager,
      longHorizonAgentRepo,
      spaceWorkflowManager: workflowManager,
      workflowRunRepo,
      taskRepo,
      nodeExecutionRepo,
      sdkMessageRepo,
      internalEventBus,
      taskAgentManager: tam as never,
      ...overrides,
    };
  }

  async function processRunTick(rt: SpaceRuntime, runId: string): Promise<void> {
    await (
      rt as unknown as {
        processRunTick: (candidateRunId: string) => Promise<void>;
      }
    ).processRunTick(runId);
  }

  describe('processRunTick shell characterization', () => {
    test('workflow spawn reserves its slot before an awaited direct start can activate', async () => {
      db.exec('DROP TABLE sdk_message_replacements; DROP TABLE sdk_messages');
      createTables(db);
      const sessions = new SessionRepository(db);
      const attempts = new DirectTaskExecutionRepository(db);
      const directTask = taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'Direct competitor',
        description: '',
      });
      const start = createDirectTaskStarter({
        db,
        defaultModel: 'claude-sonnet-4-6',
        sessionDb: {
          getSession: (id) => sessions.getSession(id),
          createSession: (session) =>
            sessions.createSession(session, { enforceWorkspaceOwnership: false }),
        },
        sessionManager: {
          getCachedSession: () => undefined,
          getSessionForControl: async (id) =>
            ({
              getSessionData: () => sessions.getSession(id)!,
              isQueryActiveOrStarting: () => false,
            }) as AgentSession,
          unregisterSession: async () => {},
        },
      });
      let spawnCount = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async (value, _space, _workflow, _run, node) => {
          spawnCount++;
          expect(taskRepo.getTask((value as SpaceTask).id)?.status).toBe('in_progress');
          const competing = await start({
            taskId: directTask.id,
            requestKey: 'during-workflow-spawn',
          });
          expect(competing.started).toBe(false);
          const execution = node as NodeExecution;
          nodeExecutionRepo.update(execution.id, {
            status: 'in_progress',
            agentSessionId: 'workflow-worker',
            startedAt: Date.now(),
          });
          return 'workflow-worker';
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Workflow');
      await processRunTick(rt, run.id);
      expect(spawnCount).toBe(1);
      expect(attempts.getActive(directTask.id)?.phase).toBe('reserved');
      expect(
        taskRepo.listBySpace(SPACE_ID).filter((task) => task.status === 'in_progress')
      ).toHaveLength(1);
    });

    test.each(['unchanged', 'superseded'] as const)(
      'unstarted workflow spawn releases only its own %s reservation',
      async (mode) => {
        const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
          spawnWorkflowNodeAgentForExecution: async (value) => {
            const task = value as SpaceTask;
            expect(taskRepo.getTask(task.id)?.status).toBe('in_progress');
            if (mode === 'superseded') taskRepo.updateTask(task.id, { status: 'cancelled' });
            await Promise.resolve();
            throw new TransientSpawnError('capacity test deferral');
          },
        });
        const rt = new SpaceRuntime(buildConfig(tam));
        const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
          { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        ]);
        const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Workflow');
        await processRunTick(rt, run.id);
        expect(taskRepo.getTask(tasks[0].id)?.status).toBe(
          mode === 'unchanged' ? 'open' : 'cancelled'
        );
        expect(
          nodeExecutionRepo
            .listByWorkflowRun(run.id)
            .every((execution) => execution.status !== 'in_progress')
        ).toBe(true);
      }
    );

    test('standalone workflow attachment rechecks capacity atomically after awaited run creation starts', async () => {
      db.exec('DROP TABLE sdk_message_replacements; DROP TABLE sdk_messages');
      createTables(db);
      const sessions = new SessionRepository(db);
      const attempts = new DirectTaskExecutionRepository(db);
      const direct = taskRepo.createTask({ spaceId: SPACE_ID, title: 'Direct', description: '' });
      attempts.select(direct.id);
      const start = createDirectTaskStarter({
        db,
        defaultModel: 'claude-sonnet-4-6',
        sessionDb: {
          getSession: (id) => sessions.getSession(id),
          createSession: (session) =>
            sessions.createSession(session, { enforceWorkspaceOwnership: false }),
        },
        sessionManager: {
          getCachedSession: () => undefined,
          getSessionForControl: async (id) =>
            ({
              getSessionData: () => sessions.getSession(id)!,
              isQueryActiveOrStarting: () => false,
            }) as AgentSession,
          unregisterSession: async () => {},
        },
      });
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const parent = taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'Workflow parent',
        preferredWorkflowId: workflow.id,
      });
      const rt = new SpaceRuntime(
        buildConfig(makeMockTaskAgentManager(taskRepo, nodeExecutionRepo))
      );
      const original = rt.startWorkflowRun.bind(rt);
      let intercepted = 0;
      rt.startWorkflowRun = async (...args) => {
        intercepted++;
        expect((await start({ taskId: direct.id, requestKey: 'during-attachment' })).started).toBe(
          true
        );
        return original(...args);
      };
      await rt.executeTick();
      expect(intercepted).toBe(1);
      expect(taskRepo.getTask(parent.id)?.workflowRunId ?? null).toBeNull();
      expect(taskRepo.getTask(parent.id)?.status).toBe('open');
      expect(attempts.getActive(direct.id)?.phase).toBe('running');
      expect(
        taskRepo.listBySpace(SPACE_ID).filter((task) => task.status === 'in_progress')
      ).toHaveLength(1);
    });

    test('partial multi-agent spawn records start time despite another permanent failure', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, value) => {
          const execution = value as NodeExecution;
          if (execution.agentName === 'Planner')
            throw new PermanentSpawnError('unsupported workspace');
          nodeExecutionRepo.update(execution.id, {
            status: 'in_progress',
            agentSessionId: 'worker:surviving',
            startedAt: Date.now(),
          });
          return 'worker:surviving';
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: 'Partial start',
        description: '',
        nodes: [
          {
            id: STEP_A,
            name: 'Parallel',
            agents: [
              { agentId: AGENT_PLANNER, name: 'Planner' },
              { agentId: AGENT_CODER, name: 'Coder' },
            ],
          },
          { id: STEP_B, name: 'Done', agentId: AGENT_CODER },
        ],
        transitions: [{ from: STEP_A, to: STEP_B, condition: { type: 'always' }, order: 0 }],
        startNodeId: STEP_A,
        endNodeId: STEP_B,
        rules: [],
        tags: [],
      });
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      await processRunTick(rt, run.id);
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(taskRepo.getTask(tasks[0].id)?.startedAt).not.toBeNull();
      expect(
        nodeExecutionRepo
          .listByWorkflowRun(run.id)
          .map((execution) => execution.status)
          .sort()
      ).toEqual(['cancelled', 'in_progress']);
    });

    test.each(['missing', 'existing', 'superseded'] as const)(
      'restored workflow reservation stamps only its %s start timestamp',
      async (mode) => {
        const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
          spawnWorkflowNodeAgentForExecution: async (value, _space, _workflow, _run, node) => {
            const task = value as SpaceTask;
            if (mode === 'superseded') {
              taskRepo.updateTask(task.id, { status: 'open' });
              taskRepo.updateTask(task.id, { status: 'in_progress', startedAt: null });
            }
            const execution = node as NodeExecution;
            nodeExecutionRepo.update(execution.id, {
              status: 'in_progress',
              agentSessionId: 'restored-worker',
              startedAt: Date.now(),
            });
            return 'restored-worker';
          },
        });
        const rt = new SpaceRuntime(buildConfig(tam));
        const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
          { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        ]);
        const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
        taskRepo.updateTask(tasks[0].id, {
          status: 'in_progress',
          startedAt: mode === 'existing' ? 123 : null,
        });
        const restored = new SpaceRuntime(buildConfig(tam));
        await restored.executeTick();
        const task = taskRepo.getTask(tasks[0].id)!;
        expect(task.status).toBe('in_progress');
        if (mode === 'missing') expect(task.startedAt).toBeTypeOf('number');
        else expect(task.startedAt).toBe(mode === 'existing' ? 123 : null);
        expect(
          nodeExecutionRepo
            .listByWorkflowRun(run.id)
            .some((execution) => execution.status === 'in_progress')
        ).toBe(true);
      }
    );

    test('first worker terminal completion during a sibling spawn keeps the task start reportable', async () => {
      let spawnCount = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async (value, _space, _workflow, _run, node) => {
          spawnCount++;
          const task = value as SpaceTask;
          const execution = node as NodeExecution;
          nodeExecutionRepo.update(execution.id, {
            status: 'in_progress',
            agentSessionId: `worker:${execution.id}`,
            startedAt: Date.now(),
          });
          if (spawnCount === 2) {
            taskRepo.updateTask(task.id, { status: 'done', result: 'first worker finished' });
          }
          await Promise.resolve();
          return `worker:${execution.id}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: 'Terminal sibling race',
        description: '',
        nodes: [
          {
            id: STEP_A,
            name: 'Parallel',
            agents: [
              { agentId: AGENT_PLANNER, name: 'Planner' },
              { agentId: AGENT_CODER, name: 'Coder' },
            ],
          },
          { id: STEP_B, name: 'Done', agentId: AGENT_CODER },
        ],
        transitions: [{ from: STEP_A, to: STEP_B, condition: { type: 'always' }, order: 0 }],
        startNodeId: STEP_A,
        endNodeId: STEP_B,
        rules: [],
        tags: [],
      });
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      await processRunTick(rt, run.id);
      const task = taskRepo.getTask(tasks[0].id)!;
      expect(spawnCount).toBe(2);
      expect(task.status).toBe('done');
      expect(task.startedAt).toBeTypeOf('number');
      expect(
        classifyReportableTerminal({
          fromStatus: 'in_progress',
          toStatus: task.status,
          hasStartGeneration: task.startedAt !== null,
          hasPriorTerminalGeneration: false,
        }).action
      ).toBe('notify');
    });

    test('first-spawn stamp failure does not cancel the spawned worker or reset its execution', async () => {
      class StampFailureTaskRepo extends SpaceTaskRepository {
        updateTask(
          ...args: Parameters<SpaceTaskRepository['updateTask']>
        ): ReturnType<SpaceTaskRepository['updateTask']> {
          const [id, params, expectedStatus, expectedPendingCompletionGeneration] = args;
          if (expectedStatus === 'in_progress' && params.status === undefined) {
            throw new Error('stamp transaction failed');
          }
          return super.updateTask(id, params, expectedStatus, expectedPendingCompletionGeneration);
        }
      }
      let cancelCount = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        cancelBySessionId: () => {
          cancelCount++;
        },
        spawnWorkflowNodeAgentForExecution: async (_value, _space, _workflow, _run, node) => {
          const execution = node as NodeExecution;
          nodeExecutionRepo.update(execution.id, {
            status: 'in_progress',
            agentSessionId: 'worker:stamp-race',
            startedAt: Date.now(),
          });
          return 'worker:stamp-race';
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { taskRepo: new StampFailureTaskRepo(db) }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      await processRunTick(rt, run.id).catch(() => {});
      const task = taskRepo.getTask(tasks[0].id)!;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0]!;
      expect(cancelCount).toBe(0);
      expect(execution.status).toBe('in_progress');
      expect(execution.agentSessionId).toBe('worker:stamp-race');
      expect(task.status).toBe('in_progress');
      expect(workflowRunRepo.getRun(run.id)?.status).not.toBe('blocked');
    });

    test('missing and finished runs stop before spawn work', async () => {
      let spawnCount = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async () => {
          spawnCount++;
          return 'session:unexpected';
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');

      await processRunTick(rt, 'missing-run');
      workflowRunRepo.transitionStatus(run.id, 'done');
      await processRunTick(rt, run.id);

      expect(spawnCount).toBe(0);
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('done');
    });

    test.each(['rate_limited', 'stopped', 'blocked'] as const)(
      '%s canonical task stops before spawn work',
      async (status) => {
        let spawnCount = 0;
        const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
          spawnWorkflowNodeAgentForExecution: async () => {
            spawnCount++;
            return 'session:unexpected';
          },
        });
        const rt = new SpaceRuntime(buildConfig(tam));
        const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
          { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        ]);
        const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
        taskRepo.updateTask(tasks[0].id, { status });

        await processRunTick(rt, run.id);

        expect(tam._spawned).toEqual([]);
        expect(spawnCount).toBe(0);
        expect(nodeExecutionRepo.listByWorkflowRun(run.id)[0]?.status).toBe('pending');
      }
    );

    test('a run without executions stops before spawn work', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      db.prepare('DELETE FROM node_executions WHERE workflow_run_id = ?').run(run.id);

      await processRunTick(rt, run.id);

      expect(tam._spawned).toEqual([]);
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('open');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
    });

    test('a blocked execution blocks the run and canonical task', async () => {
      const rt = new SpaceRuntime(
        buildConfig(makeMockTaskAgentManager(taskRepo, nodeExecutionRepo))
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Pinned blocked result',
      });

      await processRunTick(rt, run.id);

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
      expect(taskRepo.getTask(tasks[0].id)).toMatchObject({
        status: 'blocked',
        result: 'Pinned blocked result',
        blockReason: 'execution_failed',
      });
    });

    test('a workflow without an end node blocks before execution processing', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const meta = (
        rt as unknown as {
          executorMeta: Map<string, { workflow: SpaceWorkflow }>;
        }
      ).executorMeta.get(run.id)!;
      meta.workflow = { ...meta.workflow, endNodeId: undefined };

      await processRunTick(rt, run.id);

      expect(tam._spawned).toEqual([]);
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
      expect(taskRepo.getTask(tasks[0].id)).toMatchObject({
        status: 'blocked',
        blockReason: 'workflow_invalid',
      });
    });

    test('a pre-tick pending execution with a live session is repaired without spawning', async () => {
      const sessionId = 'session:live-pending';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'pending',
        agentSessionId: sessionId,
        startedAt: null,
      });

      await processRunTick(rt, run.id);

      const repaired = nodeExecutionRepo.getById(execution.id)!;
      expect(repaired.status).toBe('in_progress');
      expect(repaired.agentSessionId).toBe(sessionId);
      expect(repaired.startedAt).not.toBeNull();
      expect(tam._spawned).toEqual([]);
    });

    test('an archived canonical task leaves a pending execution unspawned', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskRepo.updateTask(tasks[0].id, { status: 'archived' });

      await processRunTick(rt, run.id);

      expect(tam._spawned).toEqual([]);
      expect(nodeExecutionRepo.listByWorkflowRun(run.id)[0]?.status).toBe('pending');
    });

    test('a run without pending executions does not spawn', async () => {
      const sessionId = 'session:already-running';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: (candidate) => candidate === sessionId,
        isSessionInMemory: (candidate) => candidate === sessionId,
        getAgentSessionById: () => processingState('waiting_for_input'),
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: sessionId,
        startedAt: Date.now(),
      });
      taskRepo.updateTask(tasks[0].id, { status: 'in_progress' });

      await processRunTick(rt, run.id);

      expect(tam._spawned).toEqual([]);
      expect(nodeExecutionRepo.getById(execution.id)).toMatchObject({
        status: 'in_progress',
        agentSessionId: sessionId,
      });
    });

    test('an unbound in-progress execution resets and respawns', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: null,
        startedAt: 123,
        result: 'Stale partial spawn',
      });

      await processRunTick(rt, run.id);

      expect(tam._spawned).toEqual([tasks[0].id]);
      expect(nodeExecutionRepo.getById(execution.id)).toMatchObject({
        status: 'in_progress',
        agentSessionId: `session:${execution.id}`,
        result: null,
      });
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
    });

    test('a parked approval execution remains pending and unspawned', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, { status: 'pending', startedAt: 123 });
      taskRepo.updateTask(tasks[0].id, { status: 'review' });

      await processRunTick(rt, run.id);

      expect(tam._spawned).toEqual([]);
      expect(nodeExecutionRepo.getById(execution.id)).toMatchObject({
        status: 'pending',
        startedAt: 123,
        agentSessionId: null,
      });
    });

    test('a missing space leaves pending execution and task unchanged', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      let spaceMissing = false;
      const missingSpaceManager = {
        getSpace: async (spaceId: string) => (spaceMissing ? null : spaceManager.getSpace(spaceId)),
        listSpaces: async () => spaceManager.listSpaces(false),
      };
      const rt = new SpaceRuntime(buildConfig(tam, { spaceManager: missingSpaceManager as never }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      spaceMissing = true;

      await processRunTick(rt, run.id);

      expect(tam._spawned).toEqual([]);
      expect(nodeExecutionRepo.listByWorkflowRun(run.id)[0]?.status).toBe('pending');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('open');
    });

    test('successful spawn wins the trailing open to in_progress CAS', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');

      await processRunTick(rt, run.id);

      expect(tam._spawned).toEqual([tasks[0].id]);
      expect(taskRepo.getTask(tasks[0].id)).toMatchObject({
        status: 'in_progress',
        completedAt: null,
      });
      expect(taskRepo.getTask(tasks[0].id)?.startedAt).not.toBeNull();
    });

    test('transient spawn failure defers without changing the pending execution', async () => {
      let spawnAttempts = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async () => {
          spawnAttempts++;
          throw new TransientSpawnError('model pool busy');
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];

      await processRunTick(rt, run.id);

      expect(nodeExecutionRepo.getById(execution.id)).toMatchObject({
        status: 'pending',
        agentSessionId: null,
        startedAt: null,
      });
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(spawnAttempts).toBe(1);
      expect((rt as unknown as { taskCrashCounts: Map<string, number> }).taskCrashCounts.size).toBe(
        0
      );
    });

    test('spawn failure preserves a concurrently terminal execution', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, value) => {
          const execution = value as { id: string };
          nodeExecutionRepo.update(execution.id, {
            status: 'idle',
            result: 'concurrent terminal result',
            completedAt: 456,
          });
          throw new Error('late spawn rejection');
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];

      await processRunTick(rt, run.id);

      expect(nodeExecutionRepo.getById(execution.id)).toMatchObject({
        status: 'idle',
        result: 'concurrent terminal result',
        completedAt: 456,
      });
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
    });

    test('completed run updates the task outcome and quiesces a live sibling', async () => {
      const interrupted: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: () => true,
        interruptBySessionId: async (sessionId) => {
          interrupted.push(sessionId);
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const sibling = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(sibling.id, {
        status: 'in_progress',
        agentSessionId: 'session:sibling',
        startedAt: 123,
      });
      const terminal = nodeExecutionRepo.createOrIgnore({
        workflowRunId: run.id,
        workflowNodeId: STEP_B,
        agentName: 'Coder',
        agentId: AGENT_CODER,
        status: 'idle',
      });
      nodeExecutionRepo.update(terminal.id, {
        status: 'idle',
        agentSessionId: 'session:terminal',
        result: 'Pinned completion result',
        completedAt: 456,
      });
      taskRepo.updateTask(tasks[0].id, { status: 'done', result: null });

      await processRunTick(rt, run.id);
      await Promise.resolve();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('done');
      expect(taskRepo.getTask(tasks[0].id)).toMatchObject({
        status: 'done',
        result: 'Pinned completion result',
      });
      expect(nodeExecutionRepo.getById(sibling.id)?.status).toBe('idle');
      expect(nodeExecutionRepo.getById(terminal.id)?.status).toBe('idle');
      expect(interrupted).toEqual(['session:sibling']);
    });
  });

  describe('tick picks up new tasks from workflow runs', () => {
    test('tick spawns agent for task created by startWorkflowRun before first tick', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);

      const { tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      expect(tasks[0].status).toBe('open');

      await rt.executeTick();

      expect(tam._spawned).toContain(tasks[0].id);
      const updated = taskRepo.getTask(tasks[0].id)!;
      expect(updated.status).toBe('in_progress');
    });

    test('promotion repair reconciles an open task in the same tick', async () => {
      const sessionId = 'session:promotion-repair';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, { agentSessionId: sessionId });
      taskRepo.updateTask(tasks[0].id, { startedAt: 123, completedAt: 456 });

      await processRunTick(rt, run.id);

      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
      expect(taskRepo.getTask(tasks[0].id)).toMatchObject({
        status: 'in_progress',
        startedAt: 123,
        completedAt: null,
      });
    });

    test('a blocked task with a live execution stays blocked and keeps its pending goal outcome (#3823)', async () => {
      const sessionId = 'session:blocked-goal-reopen';
      const notificationRepo = new SpaceGoalOutcomeNotificationRepository(db);
      const goal = new SpaceGoalRepository(db).create({
        spaceId: SPACE_ID,
        title: 'Activation goal',
      });
      const transitions: Array<{ taskId: string; fromStatus: string | null | undefined }> = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, {
          goalService: {
            supersedeOutcomeNotificationsForTask: (taskId) =>
              notificationRepo.supersedeForTask(taskId),
          } as never,
          onTaskUpdated: ({ task, fromStatus }) => {
            transitions.push({ taskId: task.id, fromStatus });
          },
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const task = tasks[0];
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: sessionId,
        startedAt: 123,
      });
      taskRepo.updateTask(task.id, {
        status: 'blocked',
        goalId: goal.id,
        result: 'Stale blocked result',
        blockReason: 'execution_failed',
        reportedSummary: 'Stale blocked summary',
        approvalSource: 'human',
        approvalReason: 'Stale approval',
        approvedAt: 456,
        postApprovalSessionId: 'session:stale-post-approval',
        postApprovalStartedAt: 457,
        postApprovalBlockedReason: 'Stale post-approval block',
        postApprovalSourceNodeId: STEP_A,
      });
      const notification = notificationRepo.create({
        spaceId: SPACE_ID,
        goalId: goal.id,
        taskId: task.id,
        terminalGeneration: 1,
        goalRevision: goal.revision,
        payload: {
          summary: 'Blocked',
          taskStatus: 'blocked',
          taskTitle: task.title,
          goalTitle: goal.title,
        },
      });

      await processRunTick(rt, run.id);

      expect(taskRepo.getTask(task.id)).toMatchObject({
        status: 'blocked',
        result: 'Stale blocked result',
        blockReason: 'execution_failed',
        reportedSummary: 'Stale blocked summary',
        postApprovalSessionId: 'session:stale-post-approval',
      });
      expect(notificationRepo.getById(notification.id)?.status).toBe('pending');
      expect(transitions.filter((t) => t.fromStatus === 'blocked')).toEqual([]);
    });

    test('a blocked task with a live execution does not attempt goal supersession on ticks (#3823)', async () => {
      const sessionId = 'session:blocked-goal-rollback';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, {
          goalService: {
            supersedeOutcomeNotificationsForTask: () => {
              throw new Error('supersession failed');
            },
          } as never,
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const task = tasks[0];
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: sessionId,
        startedAt: 123,
      });
      taskRepo.updateTask(task.id, { status: 'blocked' });

      await processRunTick(rt, run.id);

      expect(taskRepo.getTask(task.id)?.status).toBe('blocked');
    });

    test('tick picks up workflow run created between ticks', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: (taskId: string) => {
          const task = taskRepo.getTask(taskId);
          return !!task?.taskAgentSessionId;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      await rt.executeTick();
      expect(tam._spawned).toHaveLength(0);

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Late Run');

      await rt.executeTick();

      expect(tam._spawned).toContain(tasks[0].id);
      expect(taskRepo.getTask(tasks[0].id)!.status).toBe('in_progress');
    });

    test('tick picks up tasks added to an existing run between ticks', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: () => true,
        isTaskAgentAlive: (taskId: string) => {
          const task = taskRepo.getTask(taskId);
          return !!task?.taskAgentSessionId;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');

      await rt.executeTick();
      expect(tam._spawned).toContain(tasks[0].id);
      const firstSpawnCount = tam._spawned.length;

      const newTask = taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'Code',
        description: '',
        workflowRunId: run.id,
        status: 'open',
      });
      nodeExecutionRepo.createOrIgnore({
        workflowRunId: run.id,
        workflowNodeId: STEP_B,
        agentName: newTask.title,
        agentId: AGENT_CODER,
        status: 'pending',
      });

      await rt.executeTick();
      expect(tam._spawned.length).toBeGreaterThan(firstSpawnCount);
      expect(taskRepo.getTask(tasks[0].id)!.status).toBe('in_progress');
      expect(taskRepo.getTask(newTask.id)!.status).toBe('archived');
    });
  });

  describe('multiple ticks do not duplicate executors', () => {
    test('executor count stays 1 after multiple ticks for the same active run', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: () => true,
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');

      await rt.executeTick();
      expect(rt.executorCount).toBe(1);

      await rt.executeTick();
      expect(rt.executorCount).toBe(1);

      await rt.executeTick();
      expect(rt.executorCount).toBe(1);
    });

    test('two different runs produce exactly two executors across multiple ticks', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: () => true,
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const wf1 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const wf2 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);

      const { run: run1 } = await rt.startWorkflowRun(SPACE_ID, wf1.id, 'Run 1');
      const { run: run2 } = await rt.startWorkflowRun(SPACE_ID, wf2.id, 'Run 2');

      await rt.executeTick();
      expect(rt.executorCount).toBe(2);
      expect(rt.getExecutor(run1.id)).toBeDefined();
      expect(rt.getExecutor(run2.id)).toBeDefined();

      await rt.executeTick();
      expect(rt.executorCount).toBe(2);
    });
  });

  describe('tick skips already-running tasks', () => {
    test('in_progress task with alive agent is not re-spawned', async () => {
      let spawnCount = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: () => true,
        spawnWorkflowNodeAgent: async (task: unknown) => {
          const t = task as { id: string };
          spawnCount++;
          taskRepo.updateTask(t.id, { taskAgentSessionId: `session:${t.id}` });
          return `session:${t.id}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');

      await rt.executeTick();
      expect(spawnCount).toBe(1);

      await rt.executeTick();
      await rt.executeTick();
      await rt.executeTick();
      expect(spawnCount).toBe(1);
    });
  });

  describe('processCompletedTasks error isolation', () => {
    test('error in one run does not prevent processing the other run', async () => {
      const spawned: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: (taskId: string) => {
          const task = taskRepo.getTask(taskId);
          return !!task?.taskAgentSessionId;
        },
        spawnWorkflowNodeAgent: async (task: unknown) => {
          const t = task as { id: string };
          spawned.push(t.id);
          taskRepo.updateTask(t.id, { taskAgentSessionId: `session:${t.id}` });
          return `session:${t.id}`;
        },
      });

      const realRt = new SpaceRuntime(buildConfig(tam));
      const wf1 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const wf2 = buildLinearWorkflow(SPACE_ID_2, workflowManager, [
        { id: STEP_B, name: 'Code', agentId: `${AGENT_CODER}-s2` },
      ]);
      await realRt.startWorkflowRun(SPACE_ID, wf1.id, 'Failing Run');
      const { tasks: tasks2 } = await realRt.startWorkflowRun(SPACE_ID_2, wf2.id, 'Good Run');

      const faultySpaceManager = {
        getSpace: async (id: string) => {
          if (id === SPACE_ID) {
            throw new Error('Simulated DB corruption for space-tick-1');
          }
          return spaceManager.getSpace(id);
        },
        listSpaces: async () => spaceManager.listSpaces(false),
      };
      const faultyRt = new SpaceRuntime({
        ...buildConfig(tam),
        spaceManager: faultySpaceManager as never,
      });

      await expect(faultyRt.executeTick()).rejects.toThrow('Simulated DB corruption');

      expect(spawned).toContain(tasks2[0].id);
      expect(taskRepo.getTask(tasks2[0].id)!.status).toBe('in_progress');
    });

    test('run errors do not prevent standalone admission in another space', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const realRt = new SpaceRuntime(buildConfig(tam));
      const failingWorkflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      await realRt.startWorkflowRun(SPACE_ID, failingWorkflow.id, 'Failing Run');
      const deferred = taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'Deferred standalone task',
        status: 'open',
        preferredWorkflowId: failingWorkflow.id,
      });
      const admittedWorkflow = buildLinearWorkflow(SPACE_ID_2, workflowManager, [
        { id: STEP_B, name: 'Code', agentId: `${AGENT_CODER}-s2` },
      ]);
      const standalone = taskRepo.createTask({
        spaceId: SPACE_ID_2,
        title: 'Standalone task',
        status: 'open',
        preferredWorkflowId: admittedWorkflow.id,
      });
      const faultySpaceManager = {
        getSpace: async (id: string) => {
          if (id === SPACE_ID) throw new Error('failing run lookup');
          return spaceManager.getSpace(id);
        },
        listSpaces: async () => spaceManager.listSpaces(false),
      };
      const faultyRt = new SpaceRuntime({
        ...buildConfig(tam),
        spaceManager: faultySpaceManager as never,
      });

      await expect(faultyRt.executeTick()).rejects.toThrow('failing run lookup');

      expect(taskRepo.getTask(standalone.id)).toMatchObject({
        status: 'in_progress',
      });
      expect(taskRepo.getTask(standalone.id)?.workflowRunId).not.toBeNull();
      expect(taskRepo.getTask(deferred.id)).toMatchObject({ status: 'open' });
      expect(taskRepo.getTask(deferred.id)?.workflowRunId ?? null).toBeNull();
    });

    test('first error is re-thrown after all runs are processed', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const realRt = new SpaceRuntime(buildConfig(tam));

      const wf1 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const wf2 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);
      await realRt.startWorkflowRun(SPACE_ID, wf1.id, 'Run 1');
      await realRt.startWorkflowRun(SPACE_ID, wf2.id, 'Run 2');

      const faultySpaceManager = {
        getSpace: async () => {
          throw new Error('getSpace always fails');
        },
        listSpaces: async () => spaceManager.listSpaces(false),
      };
      const faultyRt = new SpaceRuntime({
        ...buildConfig(tam),
        spaceManager: faultySpaceManager as never,
      });

      await expect(faultyRt.executeTick()).rejects.toThrow('getSpace always fails');

      expect(faultyRt.executorCount).toBe(2);
    });
  });

  describe('rehydration graceful failure handling', () => {
    test('rehydration skips run without a definition pin (no throw)', async () => {
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);

      const run = workflowRunRepo.createRun({
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Orphan Run',
      });
      workflowRunRepo.transitionStatus(run.id, 'in_progress');

      const freshRt = new SpaceRuntime(buildConfig());
      await expect(freshRt.executeTick()).resolves.toBeUndefined();
      expect(freshRt.executorCount).toBe(0);
    });

    test('restart recovery reconciles a live run task before counting capacity', async () => {
      const sessionId = 'session:rehydrated-live';
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const run = createPinnedWorkflowRun(workflowRunRepo, workflowManager, {
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Rehydrate Run',
      });
      workflowRunRepo.transitionStatus(run.id, 'in_progress');
      const task = taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'Plan',
        description: '',
        workflowRunId: run.id,
        status: 'open',
      });
      const execution = nodeExecutionRepo.createOrIgnore({
        workflowRunId: run.id,
        workflowNodeId: STEP_A,
        agentName: 'Planner',
        agentId: AGENT_PLANNER,
        agentSessionId: sessionId,
        status: 'in_progress',
      });
      nodeExecutionRepo.update(execution.id, { startedAt: Date.now() });
      const freshRt = new SpaceRuntime(
        buildConfig(
          makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
            isSessionInMemory: (candidate) => candidate === sessionId,
          })
        )
      );

      await freshRt.executeTick();

      const recovered = taskRepo.getTask(task.id)!;
      expect(recovered.status).toBe('in_progress');
      expect(recovered.startedAt).not.toBeNull();
      const space = await spaceManager.getSpace(SPACE_ID);
      expect(
        availableTaskSlots(space, 0) -
          availableTaskSlots(space, taskRepo.countByStatuses(SPACE_ID, TASK_SLOT_STATUSES))
      ).toBe(1);
      expect(freshRt.executorCount).toBe(1);
    });

    test('rehydration does not duplicate executors on second tick', async () => {
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const run = createPinnedWorkflowRun(workflowRunRepo, workflowManager, {
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Rehydrate Run',
      });
      workflowRunRepo.transitionStatus(run.id, 'in_progress');
      taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'Plan',
        description: '',
        workflowRunId: run.id,
        status: 'open',
      });
      const freshRt = new SpaceRuntime(buildConfig());

      await freshRt.executeTick();
      expect(freshRt.executorCount).toBe(1);

      await freshRt.executeTick();
      expect(freshRt.executorCount).toBe(1);
    });

    test('live execution at the concurrency limit defers standalone task admission', async () => {
      const sessionId = 'session:capacity-live';
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const run = createPinnedWorkflowRun(workflowRunRepo, workflowManager, {
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Live Run',
      });
      workflowRunRepo.transitionStatus(run.id, 'in_progress');
      taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'Live Run',
        workflowRunId: run.id,
        status: 'open',
      });
      const execution = nodeExecutionRepo.createOrIgnore({
        workflowRunId: run.id,
        workflowNodeId: STEP_A,
        agentName: 'Planner',
        agentId: AGENT_PLANNER,
        agentSessionId: sessionId,
        status: 'in_progress',
      });
      nodeExecutionRepo.update(execution.id, { startedAt: Date.now() });
      const waiting = taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'Waiting task',
        status: 'open',
        preferredWorkflowId: workflow.id,
      });
      const freshRt = new SpaceRuntime(
        buildConfig(
          makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
            isSessionInMemory: (candidate) => candidate === sessionId,
          })
        )
      );

      await freshRt.executeTick();

      expect(taskRepo.getTask(waiting.id)?.status).toBe('open');
      expect(taskRepo.getTask(waiting.id)?.workflowRunId ?? null).toBeNull();
    });

    test('rehydration loads runs from multiple spaces', async () => {
      const wf1 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const wf2 = buildLinearWorkflow(SPACE_ID_2, workflowManager, [
        { id: STEP_B, name: 'Code', agentId: `${AGENT_CODER}-s2` },
      ]);

      const run1 = createPinnedWorkflowRun(workflowRunRepo, workflowManager, {
        spaceId: SPACE_ID,
        workflowId: wf1.id,
        title: 'Run S1',
      });
      workflowRunRepo.transitionStatus(run1.id, 'in_progress');

      const run2 = createPinnedWorkflowRun(workflowRunRepo, workflowManager, {
        spaceId: SPACE_ID_2,
        workflowId: wf2.id,
        title: 'Run S2',
      });
      workflowRunRepo.transitionStatus(run2.id, 'in_progress');

      const freshRt = new SpaceRuntime(buildConfig());
      await freshRt.executeTick();

      expect(freshRt.executorCount).toBe(2);
      expect(freshRt.getExecutor(run1.id)).toBeDefined();
      expect(freshRt.getExecutor(run2.id)).toBeDefined();
    });
  });

  describe('Layer 1 runtime anti-stuck recovery', () => {
    test('nags only the stale agent in a multi-agent node', async () => {
      const nags: Array<{ sessionId: string; message: string }> = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          nags.push({ sessionId, message });
          return `runtime-nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: `Multi-agent ${Date.now()}`,
        description: 'Test',
        nodes: [
          {
            id: STEP_A,
            name: 'Build',
            agents: [
              { agentId: AGENT_PLANNER, name: 'Planner' },
              { agentId: AGENT_CODER, name: 'Coder' },
            ],
          },
          {
            id: STEP_B,
            name: 'Done',
            agents: [{ agentId: AGENT_PLANNER, name: 'Finisher' }],
          },
        ],
        transitions: [{ from: STEP_A, to: STEP_B, condition: { type: 'always' }, order: 0 }],
        startNodeId: STEP_A,
        endNodeId: STEP_B,
        rules: [],
        tags: [],
        completionAutonomyLevel: 3,
      });
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      for (const execution of nodeExecutionRepo.listByWorkflowRun(run.id)) {
        const sessionId = `session:${execution.agentName}`;
        nodeExecutionRepo.update(execution.id, {
          status: 'in_progress',
          agentSessionId: sessionId,
          startedAt: Date.now() - 20 * 60_000,
        });
        saveAssistantMessage(sessionId, {
          minutesAgo: execution.agentName === 'Planner' ? 20 : 0,
          toolUse: execution.agentName === 'Planner',
        });
      }

      await rt.executeTick();

      expect(nags).toHaveLength(1);
      expect(nags[0].sessionId).toBe('session:Planner');
      expect(nags[0].message).toContain('[Runtime recovery notice]');
      expect(
        nodeExecutionRepo.listByWorkflowRun(run.id).filter((e) => e.status === 'in_progress')
      ).toHaveLength(2);
    });

    test('skips nag and restart supervision for a blocked task with an idle restored worker (#3823)', async () => {
      const nags: string[] = [];
      const restarts: string[] = [];
      const sessionId = 'session:blocked-idle-worker';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: () => true,
        getAgentSessionById: () => processingState('idle'),
        injectRuntimeRecoveryMessage: async (target: string) => {
          nags.push(target);
          return `runtime-nag:${target}`;
        },
        restartStuckSubSession: async (target: string) => {
          restarts.push(target);
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: sessionId,
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage(sessionId, { minutesAgo: 20, toolUse: true });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked', blockReason: 'execution_failed' });

      for (let i = 0; i < 3; i += 1) {
        await rt.executeTick();
      }

      expect(nags).toEqual([]);
      expect(restarts).toEqual([]);
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('blocked');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
    });

    test('stuck supervision re-reads the task and skips a blocked flip after the tick snapshot (#3823)', async () => {
      const nags: string[] = [];
      const restarts: string[] = [];
      const sessionId = 'session:blocked-flip-during-tick';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: () => true,
        getAgentSessionById: () => processingState('idle'),
        injectRuntimeRecoveryMessage: async (target: string) => {
          nags.push(target);
          return `runtime-nag:${target}`;
        },
        restartStuckSubSession: async (target: string) => {
          restarts.push(target);
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: sessionId,
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage(sessionId, { minutesAgo: 20, toolUse: true });
      const snapshot = taskRepo.getTask(tasks[0].id)!;
      taskRepo.updateTask(tasks[0].id, { status: 'blocked', blockReason: 'execution_failed' });

      const internals = rt as unknown as {
        handleAliveStuckExecutions: (
          runId: string,
          spaceId: string,
          canonicalTask: SpaceTask,
          nodeExecutions: NodeExecution[],
          tam: unknown,
          workflow: SpaceWorkflow,
          space?: unknown
        ) => Promise<string>;
      };
      await expect(
        internals.handleAliveStuckExecutions(
          run.id,
          SPACE_ID,
          snapshot,
          nodeExecutionRepo.listByWorkflowRun(run.id),
          tam,
          workflow,
          { id: SPACE_ID }
        )
      ).resolves.toBe('none');

      expect(nags).toEqual([]);
      expect(restarts).toEqual([]);
    });

    test('a blocked task halts before waiting-rebind recovery revives it (#3823)', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'waiting_rebind',
        agentSessionId: 'session:rebind-parked',
      });
      const continuationRepo = new ToolContinuationRecoveryRepository(db);
      continuationRepo.ensureSchema();
      continuationRepo.recordToolUse({
        toolUseId: 'tool-use-rebind-parked',
        sessionId: 'session:rebind-parked',
        ttlMs: 60_000,
        owner: { executionId: execution.id, workflowRunId: run.id },
      });
      continuationRepo.queueContinuation({
        toolUseId: 'tool-use-rebind-parked',
        sessionId: 'session:rebind-parked',
        requestBody: {},
        reason: 'orphaned tool_result queued for retry',
        ttlMs: 60_000,
      });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked' });

      await processRunTick(rt, run.id);

      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('waiting_rebind');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('blocked');
    });

    test('blocks a ghost worker instead of silently handing off to a fresh session', async () => {
      const nags: Array<{ sessionId: string; message: string }> = [];
      const spawned: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        isSessionInMemory: () => false,
        getAgentSessionById: () => null,
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          nags.push({ sessionId, message });
          return `runtime-nag:${sessionId}`;
        },
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, execution) => {
          const exec = execution as { id: string; agentName: string };
          spawned.push(exec.id);
          const sessionId = `session:${exec.agentName}:respawn`;
          nodeExecutionRepo.update(exec.id, {
            status: 'in_progress',
            agentSessionId: sessionId,
            startedAt: Date.now(),
            completedAt: null,
          });
          return sessionId;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Build', agentId: AGENT_CODER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:ghost-db',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:ghost-db', { minutesAgo: 20, toolUse: true });

      await rt.executeTick();

      expect(nags).toHaveLength(0);
      expect(spawned).toEqual([]);
      const updated = nodeExecutionRepo.getById(execution.id)!;
      expect(updated.agentSessionId).toBe('session:ghost-db');
      expect(updated.status).toBe('blocked');
    });

    test('restores a ghost worker under its original execution binding', async () => {
      const restored: string[] = [];
      const spawned: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: () => false,
        resumePersistedSubSession: async (sessionId) => {
          restored.push(sessionId);
          return true;
        },
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, execution) => {
          spawned.push((execution as NodeExecution).id);
          return 'session:unwanted';
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Build', agentId: AGENT_CODER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:ghost-db',
      });

      await rt.executeTick();

      expect(restored).toEqual(['session:ghost-db']);
      expect(spawned).toEqual([]);
      expect(nodeExecutionRepo.getById(execution.id)?.agentSessionId).toBe('session:ghost-db');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
    });

    test('restarts only the nagged stale agent in the same session when no progress follows', async () => {
      const restarted: string[] = [];
      const injected: Array<{ sessionId: string; message: string }> = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: (sessionId) => sessionId !== 'session:Planner:new',
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          injected.push({ sessionId, message });
          return `runtime-nag:${sessionId}:${injected.length}`;
        },
        restartStuckSubSession: async (sessionId) => {
          restarted.push(sessionId);
        },
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, execution) => {
          const exec = execution as { id: string; agentName: string };
          const sessionId = `session:${exec.agentName}:new`;
          nodeExecutionRepo.update(exec.id, {
            status: 'in_progress',
            agentSessionId: sessionId,
            startedAt: Date.now(),
            completedAt: null,
          });
          return sessionId;
        },
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, { agentNoProgressThresholdMs: 60_000, agentStuckNagGraceMs: 0 })
      );
      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: `Multi-agent restart ${Date.now()}`,
        description: 'Test',
        nodes: [
          {
            id: STEP_A,
            name: 'Build',
            agents: [
              { agentId: AGENT_PLANNER, name: 'Planner' },
              { agentId: AGENT_CODER, name: 'Coder' },
            ],
          },
          {
            id: STEP_B,
            name: 'Done',
            agents: [{ agentId: AGENT_PLANNER, name: 'Finisher' }],
          },
        ],
        transitions: [{ from: STEP_A, to: STEP_B, condition: { type: 'always' }, order: 0 }],
        startNodeId: STEP_A,
        endNodeId: STEP_B,
        rules: [],
        tags: [],
        completionAutonomyLevel: 3,
      });
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      for (const execution of nodeExecutionRepo.listByWorkflowRun(run.id)) {
        const sessionId = `session:${execution.agentName}`;
        nodeExecutionRepo.update(execution.id, {
          status: 'in_progress',
          agentSessionId: sessionId,
          startedAt: Date.now() - 20 * 60_000,
        });
        saveAssistantMessage(sessionId, {
          minutesAgo: execution.agentName === 'Planner' ? 20 : 0,
          toolUse: execution.agentName === 'Planner',
        });
      }

      await rt.executeTick();
      await rt.executeTick();
      await rt.executeTick();

      expect(restarted).toEqual(['session:Planner']);
      const executions = nodeExecutionRepo.listByWorkflowRun(run.id);
      expect(executions.find((e) => e.agentName === 'Planner')?.agentSessionId).toBe(
        'session:Planner'
      );
      expect(executions.find((e) => e.agentName === 'Planner')?.status).toBe('in_progress');
      expect(executions.find((e) => e.agentName === 'Coder')?.agentSessionId).toBe('session:Coder');
      expect(injected.some((entry) => entry.message.includes('[Runtime session recovery]'))).toBe(
        true
      );
    });

    test('blocks and preserves the old session when same-session recovery fails', async () => {
      const spawned: string[] = [];
      const sessionId = 'session:restore-failed';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (target) => `runtime-nag:${target}`,
        restartStuckSubSession: async () => {
          throw new Error('SDK transcript unavailable');
        },
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, execution) => {
          spawned.push((execution as NodeExecution).id);
          return 'session:unwanted';
        },
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, { agentNoProgressThresholdMs: 60_000, agentStuckNagGraceMs: 0 })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: sessionId,
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage(sessionId, { minutesAgo: 20, toolUse: true });

      await rt.executeTick();
      await rt.executeTick();
      await rt.executeTick();

      expect(nodeExecutionRepo.getById(execution.id)?.agentSessionId).toBe(sessionId);
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('blocked');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('blocked');
      expect(taskRepo.getTask(tasks[0].id)?.blockReason).toBe('agent_handoff_required');
      expect(taskRepo.getTask(tasks[0].id)?.result).toContain('manual handoff required');
      expect(spawned).toEqual([]);
    });

    test('does not discard the resumed session when restart notice injection fails', async () => {
      const injected: Array<{ sessionId: string; message: string }> = [];
      const cancelled: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: (sessionId) => sessionId !== 'session:restart-notice-failed:new',
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          injected.push({ sessionId, message });
          if (message.includes('[Runtime session recovery]')) {
            throw new Error('notice write failed');
          }
          return `runtime-nag:${sessionId}:${injected.length}`;
        },
        restartStuckSubSession: async () => {},
        cancelBySessionId: (sessionId) => {
          cancelled.push(sessionId);
        },
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, execution) => {
          const exec = execution as { id: string };
          const sessionId = 'session:restart-notice-failed:new';
          nodeExecutionRepo.update(exec.id, {
            status: 'in_progress',
            agentSessionId: sessionId,
            startedAt: Date.now(),
            completedAt: null,
          });
          return sessionId;
        },
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, { agentNoProgressThresholdMs: 60_000, agentStuckNagGraceMs: 0 })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:restart-notice-failed',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:restart-notice-failed', { minutesAgo: 20, toolUse: true });

      await rt.executeTick();
      await rt.executeTick();
      await rt.executeTick();
      await Promise.resolve();

      expect(cancelled).toEqual([]);
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
      expect(nodeExecutionRepo.getById(execution.id)?.agentSessionId).toBe(
        'session:restart-notice-failed'
      );
      expect(injected.some((entry) => entry.message.includes('[Runtime session recovery]'))).toBe(
        true
      );
    });

    test('waits for nag grace before restarting a still-stale live session', async () => {
      const restarted: string[] = [];
      const injected: Array<{ sessionId: string; message: string }> = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          injected.push({ sessionId, message });
          return `runtime-nag:${sessionId}:${injected.length}`;
        },
        restartStuckSubSession: async (sessionId) => {
          restarted.push(sessionId);
        },
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, { agentNoProgressThresholdMs: 60_000, agentStuckNagGraceMs: 60_000 })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:queued-nag',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:queued-nag', { minutesAgo: 20, toolUse: true });

      await rt.executeTick();
      await rt.executeTick();

      expect(injected).toHaveLength(1);
      expect(injected[0].message).toContain('[Runtime recovery notice]');
      expect(restarted).toEqual([]);
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
      expect(nodeExecutionRepo.getById(execution.id)?.agentSessionId).toBe('session:queued-nag');
    });

    test('ignores consumed runtime nag when deciding whether progress occurred', async () => {
      const restarted: string[] = [];
      const injected: Array<{ sessionId: string; message: string }> = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          injected.push({ sessionId, message });
          return `runtime-nag:${sessionId}:${injected.length}`;
        },
        restartStuckSubSession: async (sessionId) => {
          restarted.push(sessionId);
        },
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, execution) => {
          const exec = execution as { id: string; agentName: string };
          const sessionId = `session:${exec.agentName}:after-nag`;
          nodeExecutionRepo.update(exec.id, {
            status: 'in_progress',
            agentSessionId: sessionId,
            startedAt: Date.now(),
            completedAt: null,
          });
          return sessionId;
        },
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, { agentNoProgressThresholdMs: 60_000, agentStuckNagGraceMs: 0 })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:runtime-nag-progress',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:runtime-nag-progress', { minutesAgo: 20, toolUse: true });

      await rt.executeTick();
      saveRuntimeNagMessage(
        'session:runtime-nag-progress',
        'runtime-nag:session:runtime-nag-progress:1'
      );
      await rt.executeTick();
      await rt.executeTick();

      expect(
        injected.filter((entry) => entry.message.includes('[Runtime recovery notice]'))
      ).toHaveLength(1);
      expect(restarted).toEqual(['session:runtime-nag-progress']);
      expect(nodeExecutionRepo.getById(execution.id)?.agentSessionId).toBe(
        'session:runtime-nag-progress'
      );
    });

    test('nags alive sessions with no SDK messages after the threshold', async () => {
      const nags: Array<{ sessionId: string; message: string }> = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          nags.push({ sessionId, message });
          return `runtime-nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:no-sdk-output',
        startedAt: Date.now() - 20 * 60_000,
      });

      await rt.executeTick();

      expect(nags).toHaveLength(1);
      expect(nags[0].sessionId).toBe('session:no-sdk-output');
      expect(nags[0].message).toContain('no SDK messages were recorded');
    });

    test('uses per-slot timeout as the no-progress threshold when configured', async () => {
      const nags: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `runtime-nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: `Per-slot threshold ${Date.now()}`,
        description: 'Test',
        nodes: [
          {
            id: STEP_A,
            name: 'Build',
            agents: [{ agentId: AGENT_PLANNER, name: 'Planner', timeoutMs: 30_000 }],
          },
        ],
        transitions: [],
        startNodeId: STEP_A,
        endNodeId: STEP_A,
        rules: [],
        tags: [],
        completionAutonomyLevel: 3,
      });
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:slot-timeout',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:slot-timeout', { minutesAgo: 1, toolUse: true });

      await rt.executeTick();

      expect(nags).toEqual(['session:slot-timeout']);
    });

    test('allows per-slot timeout to extend the no-progress threshold', async () => {
      const nags: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `runtime-nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: `Extended per-slot threshold ${Date.now()}`,
        description: 'Test',
        nodes: [
          {
            id: STEP_A,
            name: 'Build',
            agents: [{ agentId: AGENT_PLANNER, name: 'Planner', timeoutMs: 10 * 60_000 }],
          },
        ],
        transitions: [],
        startNodeId: STEP_A,
        endNodeId: STEP_A,
        rules: [],
        tags: [],
        completionAutonomyLevel: 3,
      });
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:slot-timeout-extended',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:slot-timeout-extended', { minutesAgo: 2, toolUse: true });

      await rt.executeTick();

      expect(nags).toEqual([]);
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
    });

    test('records SDK tool_use events for production active-tool recovery guard', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const run = createPinnedWorkflowRun(workflowRunRepo, workflowManager, {
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Run',
      });
      workflowRunRepo.updateStatusUnchecked(run.id, 'in_progress');
      const execution = nodeExecutionRepo.create({
        workflowRunId: run.id,
        workflowNodeId: STEP_A,
        agentName: 'Plan',
        agentId: AGENT_PLANNER,
        status: 'in_progress',
        agentSessionId: 'session:production-tool',
      });

      await internalEventBus.publish('sdk.toolUse.created', {
        sessionId: 'session:production-tool',
        toolUseId: 'tool-production-path',
        toolName: 'Bash',
        timestamp: Date.now(),
      });

      const repo = new ToolContinuationRecoveryRepository(db);
      expect(repo.hasActiveToolUseForExecution(execution.id)).toBe(true);

      await internalEventBus.publish('sdk.toolUse.consumed', {
        sessionId: 'session:production-tool',
        toolUseId: 'tool-production-path',
        timestamp: Date.now(),
      });

      expect(repo.hasActiveToolUseForExecution(execution.id)).toBe(false);

      await rt.stop();
      await internalEventBus.publish('sdk.toolUse.created', {
        sessionId: 'session:production-tool',
        toolUseId: 'tool-after-stop',
        toolName: 'Bash',
        timestamp: Date.now(),
      });

      expect(repo.hasActiveToolUseForExecution(execution.id)).toBe(false);

      rt.start();
      await rt.stop();
      await internalEventBus.publish('sdk.toolUse.created', {
        sessionId: 'session:production-tool',
        toolUseId: 'tool-after-restart',
        toolName: 'Bash',
        timestamp: Date.now(),
      });
      expect(repo.hasActiveToolUseForExecution(execution.id)).toBe(false);
    });

    test('does not restart while the execution still has an active tool call', async () => {
      const restarted: string[] = [];
      const nags: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `runtime-nag:${sessionId}`;
        },
        restartStuckSubSession: async (sessionId) => {
          restarted.push(sessionId);
        },
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, { agentNoProgressThresholdMs: 60_000, agentStuckNagGraceMs: 0 })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:active-tool',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:active-tool', { minutesAgo: 20, toolUse: true });
      new ToolContinuationRecoveryRepository(db).recordToolUse({
        toolUseId: 'tool-active-tool',
        sessionId: 'session:active-tool',
        ttlMs: 60_000,
        owner: { executionId: execution.id, workflowRunId: run.id },
      });

      await rt.executeTick();
      await rt.executeTick();

      expect(nags).toEqual([]);
      expect(restarted).toEqual([]);
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
      expect(nodeExecutionRepo.getById(execution.id)?.agentSessionId).toBe('session:active-tool');
    });

    test('requires manual handoff when stopping the stuck session fails', async () => {
      const restarted: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => `runtime-nag:${sessionId}`,
        restartStuckSubSession: async (sessionId) => {
          restarted.push(sessionId);
          if (restarted.length === 1) throw new Error('stop failed');
        },
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, { agentNoProgressThresholdMs: 60_000, agentStuckNagGraceMs: 0 })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:restart-fails-once',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:restart-fails-once', { minutesAgo: 20, toolUse: true });

      await rt.executeTick();
      await rt.executeTick();
      await rt.executeTick();

      expect(restarted).toEqual(['session:restart-fails-once']);
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('blocked');
      expect(nodeExecutionRepo.getById(execution.id)?.agentSessionId).toBe(
        'session:restart-fails-once'
      );
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
    });

    test('does not nag terminal or waiting-for-input sessions', async () => {
      const nags: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: (sessionId) =>
          processingState(sessionId === 'session:waiting' ? 'waiting_for_input' : 'processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `runtime-nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: `No nag ${Date.now()}`,
        description: 'Test',
        nodes: [
          {
            id: STEP_A,
            name: 'Build',
            agents: [
              { agentId: AGENT_PLANNER, name: 'Terminal' },
              { agentId: AGENT_CODER, name: 'Waiting' },
            ],
          },
          {
            id: STEP_B,
            name: 'Done',
            agents: [{ agentId: AGENT_PLANNER, name: 'Finisher' }],
          },
        ],
        transitions: [{ from: STEP_A, to: STEP_B, condition: { type: 'always' }, order: 0 }],
        startNodeId: STEP_A,
        endNodeId: STEP_B,
        rules: [],
        tags: [],
        completionAutonomyLevel: 3,
      });
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      for (const execution of nodeExecutionRepo.listByWorkflowRun(run.id)) {
        const sessionId =
          execution.agentName === 'Terminal' ? 'session:terminal' : 'session:waiting';
        nodeExecutionRepo.update(execution.id, {
          status: 'in_progress',
          agentSessionId: sessionId,
          startedAt: Date.now() - 20 * 60_000,
        });
        saveAssistantMessage(sessionId, {
          minutesAgo: 20,
          terminal: execution.agentName === 'Terminal',
          toolUse: execution.agentName !== 'Terminal',
        });
      }

      await rt.executeTick();

      expect(nags).toEqual([]);
    });

    test('nudges naturally idle incomplete executions after threshold', async () => {
      const nudges: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => false,
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nudges.push(sessionId);
          return `nudge:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'idle',
        agentSessionId: 'session:idle',
      });
      saveAssistantMessage('session:idle', { minutesAgo: 20, toolUse: true });

      await rt.executeTick();

      const updated = nodeExecutionRepo.getById(execution.id);
      expect(updated?.status).toBe('idle');
      expect(updated?.agentSessionId).toBe('session:idle');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(nudges).toEqual(['session:idle']);
      const state = (
        rt as unknown as { nonTerminalIdleStates: Map<string, { nudgeCount: number }> }
      ).nonTerminalIdleStates.get(`${run.id}:${execution.id}`);
      expect(state?.nudgeCount).toBe(1);
    });

    test('does not nudge idle incomplete executions while space is paused', async () => {
      const nudges: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => false,
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nudges.push(sessionId);
          return `nudge:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      db.prepare(`UPDATE spaces SET paused = 1 WHERE id = ?`).run(SPACE_ID);
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'idle',
        agentSessionId: 'session:paused-idle',
      });
      saveAssistantMessage('session:paused-idle', { minutesAgo: 20, toolUse: true });

      await rt.executeTick();

      const updated = nodeExecutionRepo.getById(execution.id);
      expect(updated?.status).toBe('idle');
      expect(updated?.agentSessionId).toBe('session:paused-idle');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(nudges).toEqual([]);
    });

    test('backs off then retries failed idle nudge attempts', async () => {
      let attempts = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => false,
        injectRuntimeRecoveryMessage: async (sessionId) => {
          attempts += 1;
          if (attempts === 1) throw new Error('session gone');
          return `nudge:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'idle',
        agentSessionId: 'session:failed-idle-nudge',
      });
      saveAssistantMessage('session:failed-idle-nudge', { minutesAgo: 20, toolUse: true });

      await rt.executeTick();
      await rt.executeTick();

      type IdleStateForTest = {
        nudgeCount: number;
        failedNudgeCount: number;
        lastNudgeAt: number;
      };
      const states = (rt as unknown as { nonTerminalIdleStates: Map<string, IdleStateForTest> })
        .nonTerminalIdleStates;
      const state = states.get(`${run.id}:${execution.id}`)!;
      expect(attempts).toBe(1);
      expect(state.nudgeCount).toBe(1);
      expect(state.failedNudgeCount).toBe(1);

      state.lastNudgeAt = Date.now() - 61_000;
      await rt.executeTick();

      expect(attempts).toBe(2);
      expect(state.nudgeCount).toBe(2);
      expect(state.failedNudgeCount).toBe(0);
    });

    test('does NOT nag an actively-working agent whose lastActivityAt is fresh', async () => {
      const nags: Array<{ sessionId: string; message: string }> = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          nags.push({ sessionId, message });
          return `runtime-nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:actively-working',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:actively-working', { minutesAgo: 20, toolUse: true });
      nodeExecutionRepo.touchLastActivity(execution.id, Date.now());

      await rt.executeTick();

      expect(nags).toEqual([]);
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
    });

    test('nags a genuinely-stuck agent whose lastActivityAt is stale', async () => {
      const nags: Array<{ sessionId: string; message: string }> = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          nags.push({ sessionId, message });
          return `runtime-nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:stuck',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:stuck', { minutesAgo: 20, toolUse: true });
      nodeExecutionRepo.touchLastActivity(execution.id, Date.now() - 20 * 60_000);

      await rt.executeTick();

      expect(nags).toHaveLength(1);
      expect(nags[0].sessionId).toBe('session:stuck');
      expect(nags[0].message).toContain('[Runtime recovery notice]');
    });

    test('does NOT nag when a recent SDK message is newer than a stale lastActivityAt', async () => {
      const nags: Array<{ sessionId: string; message: string }> = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId, message) => {
          nags.push({ sessionId, message });
          return `runtime-nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:recent-sdk',
        startedAt: Date.now() - 20 * 60_000,
      });
      nodeExecutionRepo.touchLastActivity(execution.id, Date.now() - 20 * 60_000);
      saveAssistantMessage('session:recent-sdk', { minutesAgo: 0, toolUse: true });

      await rt.executeTick();

      expect(nags).toEqual([]);
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
    });
  });

  describe('paused/stopped spaces stay quiet under supervision', () => {
    test('paused space emits no nags or restarts for a stale live session across ticks', async () => {
      const nags: string[] = [];
      const restarted: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `runtime-nag:${sessionId}`;
        },
        restartStuckSubSession: async (sessionId) => {
          restarted.push(sessionId);
        },
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, { agentNoProgressThresholdMs: 60_000, agentStuckNagGraceMs: 0 })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      db.prepare(`UPDATE spaces SET paused = 1 WHERE id = ?`).run(SPACE_ID);
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:paused-stuck',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:paused-stuck', { minutesAgo: 20, toolUse: true });

      for (let i = 0; i < 5; i++) {
        await rt.executeTick();
      }

      expect(nags).toEqual([]);
      expect(restarted).toEqual([]);
      const updated = nodeExecutionRepo.getById(execution.id);
      expect(updated?.status).toBe('in_progress');
      expect(updated?.agentSessionId).toBe('session:paused-stuck');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
    });

    test('active space control: stale live session is still nagged and restarted', async () => {
      const nags: string[] = [];
      const restarted: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `runtime-nag:${sessionId}`;
        },
        restartStuckSubSession: async (sessionId) => {
          restarted.push(sessionId);
        },
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, { agentNoProgressThresholdMs: 60_000, agentStuckNagGraceMs: 0 })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:active-stuck',
        startedAt: Date.now() - 20 * 60_000,
      });
      saveAssistantMessage('session:active-stuck', { minutesAgo: 20, toolUse: true });

      await rt.executeTick();
      await rt.executeTick();

      expect(nags).toEqual(['session:active-stuck', 'session:active-stuck']);
      expect(restarted).toEqual(['session:active-stuck']);
    });

    test('stopped space does not auto-retry a blocked run across ticks', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked' });
      workflowRunRepo.transitionStatus(run.id, 'blocked');
      db.prepare(`UPDATE spaces SET stopped = 1 WHERE id = ?`).run(SPACE_ID);

      for (let i = 0; i < 3; i++) {
        await rt.executeTick();
      }

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('blocked');
      expect(nodeExecutionRepo.getById(execution.id)?.result).toBe('Agent session crashed');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('blocked');
    });

    test('active space control: blocked run is auto-retried back to in_progress', async () => {
      const retries: Array<{ runId: string; attemptNumber: number; maxAttempts: number }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.retry',
        (payload) => {
          retries.push(payload);
        },
        { subscriberName: 'test-blocked-recovery:retry-budget' }
      );
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked' });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('pending');
      expect(nodeExecutionRepo.getById(execution.id)?.result).toBeNull();
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(retries).toEqual([
        expect.objectContaining({
          runId: run.id,
          attemptNumber: 1,
          maxAttempts: MAX_BLOCKED_RUN_RETRIES,
        }),
      ]);
    });

    test('a blocked task does not burn crash recovery for a dead-bound execution (#3823)', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:dead-bound',
        startedAt: Date.now(),
      });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked', blockReason: 'execution_failed' });

      for (let i = 0; i < 3; i += 1) {
        await rt.executeTick();
      }

      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('blocked');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
    });

    test('auto-retry resumes parked workers preserved by blocked-run recovery (#3823)', async () => {
      const sessionId = 'session:auto-retry-parked';
      const prepared: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
        prepareSubSessionForWorkflowResume: async (target: string) => {
          prepared.push(target);
          return true;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
        agentSessionId: sessionId,
      });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked' });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();
      await rt.executeTick();

      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('in_progress');
      expect(prepared).toContain(sessionId);
    });

    test('blocked-run recovery reconciles an open task with a live session to in_progress', async () => {
      const sessionId = 'session:blocked-open-task';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
        agentSessionId: sessionId,
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      const recoveredTask = taskRepo.getTask(tasks[0].id);
      expect(recoveredTask?.status).toBe('in_progress');
      expect(recoveredTask?.startedAt).not.toBeNull();
    });

    test('blocked-run recovery reconciles an open task when a sibling execution holds the live session', async () => {
      const siblingSessionId = 'session:sibling-live';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === siblingSessionId,
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      nodeExecutionRepo.createOrIgnore({
        workflowRunId: run.id,
        workflowNodeId: STEP_B,
        agentName: 'Coder',
        agentId: AGENT_CODER,
        agentSessionId: siblingSessionId,
        status: 'in_progress',
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      const recoveredTask = taskRepo.getTask(tasks[0].id);
      expect(recoveredTask?.status).toBe('in_progress');
      expect(recoveredTask?.startedAt).not.toBeNull();
    });

    test('blocked-run recovery ignores a quiesced idle sibling session retained for messaging', async () => {
      const siblingSessionId = 'session:quiesced-sibling';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === siblingSessionId,
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      nodeExecutionRepo.createOrIgnore({
        workflowRunId: run.id,
        workflowNodeId: STEP_B,
        agentName: 'Coder',
        agentId: AGENT_CODER,
        agentSessionId: siblingSessionId,
        status: 'idle',
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('open');
    });

    test('blocked-run recovery does not reopen an open task cancelled during run transition', async () => {
      const sessionId = 'session:cancelled-during-recovery';
      const retries: Array<{ runId?: string }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.retry',
        (payload) => {
          retries.push({ runId: payload.runId });
        },
        { subscriberName: 'test-blocked-recovery:cancelled-race' }
      );
      let taskId = '';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, {
          onWorkflowRunUpdated: () => {
            taskRepo.updateTask(taskId, { status: 'cancelled' });
          },
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskId = tasks[0].id;
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
        agentSessionId: sessionId,
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      expect(taskRepo.getTask(taskId)?.status).toBe('cancelled');
      expect(retries.filter((r) => r.runId === run.id)).toEqual([]);
    });

    test('blocked-run recovery reconciles an open task when a waiting_rebind sibling holds the live session', async () => {
      const siblingSessionId = 'session:waiting-rebind-sibling';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === siblingSessionId,
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      nodeExecutionRepo.createOrIgnore({
        workflowRunId: run.id,
        workflowNodeId: STEP_B,
        agentName: 'Coder',
        agentId: AGENT_CODER,
        agentSessionId: siblingSessionId,
        status: 'waiting_rebind',
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      const recoveredTask = taskRepo.getTask(tasks[0].id);
      expect(recoveredTask?.status).toBe('in_progress');
      expect(recoveredTask?.startedAt).not.toBeNull();
    });

    test('blocked-run recovery reverts the repaired run when promotion loses to a concurrent block', async () => {
      const sessionId = 'session:blocked-during-recovery';
      const retries: Array<{ runId?: string }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.retry',
        (payload) => {
          retries.push({ runId: payload.runId });
        },
        { subscriberName: 'test-blocked-recovery:block-race' }
      );
      let taskId = '';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, {
          onWorkflowRunUpdated: () => {
            taskRepo.updateTask(taskId, { status: 'blocked' });
          },
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskId = tasks[0].id;
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
        agentSessionId: sessionId,
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      expect(taskRepo.getTask(taskId)?.status).toBe('blocked');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('blocked');
      expect(retries.filter((r) => r.runId === run.id)).toEqual([]);
      const retryCounts = (rt as unknown as { blockedRetryCounts: Map<string, number> })
        .blockedRetryCounts;
      expect(retryCounts.get(run.id) ?? 0).toBe(MAX_BLOCKED_RUN_RETRIES);

      await rt.executeTick();

      expect(taskRepo.getTask(taskId)?.status).toBe('blocked');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
      expect(retries.filter((r) => r.runId === run.id)).toEqual([]);
    });

    test('a restart preserves suppression after blocked-run recovery loses to a concurrent block', async () => {
      const retries: Array<{ runId?: string }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.retry',
        (payload) => {
          retries.push({ runId: payload.runId });
        },
        { subscriberName: 'test-blocked-recovery:restart-suppression' }
      );
      let taskId = '';
      const firstRuntime = new SpaceRuntime(
        buildConfig(makeMockTaskAgentManager(taskRepo, nodeExecutionRepo), {
          onWorkflowRunUpdated: () => {
            taskRepo.updateTask(taskId, { status: 'blocked' });
          },
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await firstRuntime.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskId = tasks[0].id;
      (firstRuntime as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await firstRuntime.executeTick();
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');

      const restartedRuntime = new SpaceRuntime(
        buildConfig(makeMockTaskAgentManager(taskRepo, nodeExecutionRepo))
      );
      await restartedRuntime.executeTick();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('blocked');
      expect(taskRepo.getTask(taskId)?.status).toBe('blocked');
      expect(retries.filter((retry) => retry.runId === run.id)).toEqual([]);
    });

    test('blocked-run recovery reverts when the promoted task is reopened during the emit', async () => {
      const sessionId = 'session:reopened-during-emit';
      const retries: Array<{ runId?: string }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.retry',
        (payload) => {
          retries.push({ runId: payload.runId });
        },
        { subscriberName: 'test-blocked-recovery:reopen-race' }
      );
      let taskId = '';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, {
          onTaskUpdated: (payload) => {
            if (payload.task.id === taskId && payload.fromStatus === 'open') {
              taskRepo.updateTask(taskId, { status: 'open' });
            }
          },
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskId = tasks[0].id;
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
        agentSessionId: sessionId,
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      expect(taskRepo.getTask(taskId)?.status).toBe('open');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
      expect(retries.filter((r) => r.runId === run.id)).toEqual([]);
    });

    test('blocked-run recovery rechecks liveness before promoting an open task', async () => {
      const sessionId = 'session:dies-during-emit';
      let sessionAlive = true;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId && sessionAlive,
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, {
          onWorkflowRunUpdated: () => {
            sessionAlive = false;
          },
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
        agentSessionId: sessionId,
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('open');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
    });

    test('blocked-run recovery rollback restores each blocked execution snapshot', async () => {
      let taskId = '';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(
        buildConfig(tam, {
          onWorkflowRunUpdated: () => {
            taskRepo.updateTask(taskId, { status: 'blocked' });
          },
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskId = tasks[0].id;
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const planner = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(planner.id, {
        status: 'blocked',
        result: 'Planner node failed',
        startedAt: 222,
        updatedAt: 2222,
      });
      const coder = nodeExecutionRepo.createOrIgnore({
        workflowRunId: run.id,
        workflowNodeId: STEP_B,
        agentName: 'Coder',
        agentId: AGENT_CODER,
        status: 'blocked',
      });
      nodeExecutionRepo.update(coder.id, {
        status: 'blocked',
        result: 'Coder node failed',
        startedAt: 111,
        updatedAt: 1111,
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');
      workflowRunRepo.updateRun(run.id, { startedAt: 555, completedAt: 777 });

      await rt.executeTick();

      expect(taskRepo.getTask(taskId)?.status).toBe('blocked');
      const rolledBackRun = workflowRunRepo.getRun(run.id);
      expect(rolledBackRun?.status).toBe('blocked');
      expect(rolledBackRun?.startedAt).toBe(555);
      expect(rolledBackRun?.completedAt).toBe(777);
      const rolledBackPlanner = nodeExecutionRepo.getById(planner.id);
      expect(rolledBackPlanner?.status).toBe('blocked');
      expect(rolledBackPlanner?.result).toBe('Planner node failed');
      expect(rolledBackPlanner?.startedAt).toBe(222);
      expect(rolledBackPlanner?.updatedAt).toBe(2222);
      const rolledBackCoder = nodeExecutionRepo.getById(coder.id);
      expect(rolledBackCoder?.status).toBe('blocked');
      expect(rolledBackCoder?.result).toBe('Coder node failed');
      expect(rolledBackCoder?.startedAt).toBe(111);
      expect(rolledBackCoder?.updatedAt).toBe(1111);
    });

    test('blocked-run recovery skips the retry notification for a bindingless task cancelled during the run update', async () => {
      const retries: Array<{ runId?: string }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.retry',
        (payload) => {
          retries.push({ runId: payload.runId });
        },
        { subscriberName: 'test-blocked-recovery:no-binding-cancel-race' }
      );
      let taskId = '';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(
        buildConfig(tam, {
          onWorkflowRunUpdated: () => {
            taskRepo.updateTask(taskId, { status: 'cancelled' });
          },
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskId = tasks[0].id;
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      expect(taskRepo.getTask(taskId)?.status).toBe('cancelled');
      expect(retries.filter((r) => r.runId === run.id)).toEqual([]);
    });

    test('blocked-run recovery accepts a concurrent explicit promotion instead of rolling back', async () => {
      const sessionId = 'session:explicit-recovery-race';
      const retries: Array<{ runId?: string }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.retry',
        (payload) => {
          retries.push({ runId: payload.runId });
        },
        { subscriberName: 'test-blocked-recovery:explicit-recovery-race' }
      );
      let taskId = '';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (candidate) => candidate === sessionId,
      });
      const rt = new SpaceRuntime(
        buildConfig(tam, {
          onWorkflowRunUpdated: () => {
            taskRepo.updateTask(taskId, { status: 'in_progress' });
          },
        })
      );
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskId = tasks[0].id;
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
        agentSessionId: sessionId,
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();

      expect(taskRepo.getTask(taskId)?.status).toBe('in_progress');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(retries.filter((r) => r.runId === run.id)).toHaveLength(1);
    });

    test('blocked-run recovery keeps an open task without a live session capacity-gated', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'Running task',
        description: '',
        status: 'in_progress',
      });
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');

      await rt.executeTick();
      await rt.executeTick();

      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('open');
      expect(tam._spawned).toEqual([]);
    });

    test('stopped space emits no needs_attention once blocked-run retries are exhausted', async () => {
      const notifications: Array<{ runId?: string }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.needsAttention',
        (payload) => {
          notifications.push({ runId: payload.runId });
        },
        { subscriberName: 'test-quiet-supervision:stopped' }
      );
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked' });
      workflowRunRepo.transitionStatus(run.id, 'blocked');
      (rt as unknown as { blockedRetryCounts: Map<string, number> }).blockedRetryCounts.set(
        run.id,
        MAX_BLOCKED_RUN_RETRIES
      );
      db.prepare(`UPDATE spaces SET stopped = 1 WHERE id = ?`).run(SPACE_ID);

      for (let i = 0; i < 3; i++) {
        await rt.executeTick();
      }

      expect(notifications).toEqual([]);
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('blocked');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('blocked');
    });

    test('active space control: exhausted blocked-run retries still emit needs_attention', async () => {
      const notifications: Array<{
        runId: string;
        reason: string;
        retriesExhausted: number;
      }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.needsAttention',
        (payload) => {
          notifications.push(payload);
        },
        { subscriberName: 'test-quiet-supervision:active' }
      );
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked' });
      workflowRunRepo.transitionStatus(run.id, 'blocked');
      (rt as unknown as { blockedRetryCounts: Map<string, number> }).blockedRetryCounts.set(
        run.id,
        MAX_BLOCKED_RUN_RETRIES
      );

      await rt.executeTick();

      expect(notifications).toEqual([
        expect.objectContaining({
          runId: run.id,
          reason: 'Agent session crashed',
          retriesExhausted: MAX_BLOCKED_RUN_RETRIES,
        }),
      ]);
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');
      expect(nodeExecutionRepo.getById(execution.id)).toMatchObject({
        status: 'blocked',
        result: 'Agent session crashed',
      });
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('blocked');
      expect(tam._spawned).toEqual([]);
    });

    test('exhausted blocked-run retries escalate once, not on every tick', async () => {
      const notifications: Array<{ runId: string; retriesExhausted: number }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.needsAttention',
        (payload) => {
          notifications.push(payload);
        },
        { subscriberName: 'test-quiet-supervision:once' }
      );
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Awaiting an owner ruling',
      });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked' });
      workflowRunRepo.transitionStatus(run.id, 'blocked');
      (rt as unknown as { blockedRetryCounts: Map<string, number> }).blockedRetryCounts.set(
        run.id,
        MAX_BLOCKED_RUN_RETRIES
      );

      await rt.executeTick();
      await rt.executeTick();
      await rt.executeTick();

      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        runId: run.id,
        retriesExhausted: MAX_BLOCKED_RUN_RETRIES,
      });
    });

    test('a recovered run can escalate again after a later exhaustion', async () => {
      const notifications: Array<{ runId: string }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.needsAttention',
        (payload) => {
          notifications.push(payload);
        },
        { subscriberName: 'test-quiet-supervision:re-escalate' }
      );
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const retryCounts = (rt as unknown as { blockedRetryCounts: Map<string, number> })
        .blockedRetryCounts;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];

      const exhaust = () => {
        nodeExecutionRepo.update(execution.id, { status: 'blocked', result: 'Blocked again' });
        taskRepo.updateTask(tasks[0].id, { status: 'blocked' });
        workflowRunRepo.transitionStatus(run.id, 'blocked');
        retryCounts.set(run.id, MAX_BLOCKED_RUN_RETRIES);
      };

      exhaust();
      await rt.executeTick();
      await rt.executeTick();
      expect(notifications).toHaveLength(1);

      taskRepo.updateTask(tasks[0].id, { status: 'in_progress' });
      await rt.executeTick();

      exhaust();
      await rt.executeTick();

      expect(notifications).toHaveLength(2);
      expect(notifications[1]).toMatchObject({ runId: run.id });
    });

    test('human-reopened task repairs blocked executions even after retries are exhausted', async () => {
      const retries: Array<{ runId: string; attemptNumber: number; maxAttempts: number }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.retry',
        (payload) => {
          retries.push(payload);
        },
        { subscriberName: 'test-blocked-recovery:reopened-budget' }
      );
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: '[MCP invariant] Workflow sub-session still missing required MCP servers',
        agentSessionId: 'session:ghost-after-restart',
        completedAt: Date.now(),
      });
      taskRepo.updateTask(tasks[0].id, {
        status: 'blocked',
        blockReason: 'execution_failed',
        result: 'Workflow run stalled across daemon restart',
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');
      (rt as unknown as { blockedRetryCounts: Map<string, number> }).blockedRetryCounts.set(
        run.id,
        MAX_BLOCKED_RUN_RETRIES
      );

      taskRepo.updateTask(tasks[0].id, {
        status: 'in_progress',
        blockReason: null,
        result: null,
      });

      await rt.executeTick();
      await rt.executeTick();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      const repaired = nodeExecutionRepo.getById(execution.id);
      expect(repaired?.status).toBe('in_progress');
      expect(repaired?.agentSessionId).not.toBe('session:ghost-after-restart');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(tam._spawned.length).toBeGreaterThanOrEqual(1);
      expect(retries).toEqual([
        expect.objectContaining({
          runId: run.id,
          attemptNumber: 1,
          maxAttempts: MAX_BLOCKED_RUN_RETRIES,
        }),
      ]);
    });

    test('human-reopened task drops bindings whose indexed session ended in an execution error', async () => {
      const erroredSession = 'session:errored-worker';
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionInMemory: (sessionId) => sessionId === erroredSession,
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session failed',
        agentSessionId: erroredSession,
        completedAt: Date.now(),
      });
      seedRuntimeSession(db, erroredSession);
      db.prepare(
        `INSERT INTO sdk_messages (id, session_id, message_type, message_subtype, sdk_message, timestamp, send_status, origin, is_renderable, is_terminal)
         VALUES (?, ?, 'result', 'error_during_execution', ?, ?, 'consumed', 'system', 1, 1)`
      ).run(
        'msg-errored-worker',
        erroredSession,
        JSON.stringify({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
        }),
        new Date().toISOString()
      );
      taskRepo.updateTask(tasks[0].id, {
        status: 'blocked',
        blockReason: 'execution_failed',
        result: 'Agent session failed',
      });
      workflowRunRepo.transitionStatus(run.id, 'blocked');
      (rt as unknown as { blockedRetryCounts: Map<string, number> }).blockedRetryCounts.set(
        run.id,
        MAX_BLOCKED_RUN_RETRIES
      );

      taskRepo.updateTask(tasks[0].id, {
        status: 'in_progress',
        blockReason: null,
        result: null,
      });

      await rt.executeTick();
      await rt.executeTick();

      const repaired = nodeExecutionRepo.getById(execution.id);
      expect(repaired?.agentSessionId).not.toBe(erroredSession);
      expect(repaired?.status).toBe('in_progress');
      expect(tam._spawned.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('space stop parks work — stopped spaces stay parked and resume cleanly', () => {
    test('stopped space with parked executions: ticks spawn nothing, nag nothing, and change no statuses', async () => {
      const nags: string[] = [];
      const restarted: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `runtime-nag:${sessionId}`;
        },
        restartStuckSubSession: async (sessionId) => {
          restarted.push(sessionId);
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:before-stop',
        startedAt: Date.now(),
      });
      taskRepo.updateTask(tasks[0].id, { status: 'in_progress' });

      rt.parkInFlightExecutionsForSpace(SPACE_ID);
      db.prepare(`UPDATE spaces SET stopped = 1 WHERE id = ?`).run(SPACE_ID);

      for (let i = 0; i < 4; i++) {
        await rt.executeTick();
      }

      expect(tam._spawned).toEqual([]);
      expect(nags).toEqual([]);
      expect(restarted).toEqual([]);
      const parked = nodeExecutionRepo.getById(execution.id)!;
      expect(parked.status).toBe('pending');
      expect(parked.agentSessionId).toBeNull();
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      const crashCounts = (rt as unknown as { taskCrashCounts: Map<string, number> })
        .taskCrashCounts;
      expect(crashCounts.size).toBe(0);
    });

    test('stopped space: dead in-flight session triggers no crash accounting (stop-interrupt window)', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => false,
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:interrupted-by-stop',
        startedAt: Date.now(),
      });
      taskRepo.updateTask(tasks[0].id, { status: 'in_progress' });
      db.prepare(`UPDATE spaces SET stopped = 1 WHERE id = ?`).run(SPACE_ID);

      for (let i = 0; i < 3; i++) {
        await rt.executeTick();
      }

      const unchanged = nodeExecutionRepo.getById(execution.id)!;
      expect(unchanged.status).toBe('in_progress');
      expect(unchanged.agentSessionId).toBe('session:interrupted-by-stop');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      const crashCounts = (rt as unknown as { taskCrashCounts: Map<string, number> })
        .taskCrashCounts;
      expect(crashCounts.size).toBe(0);
    });

    test('start after stop re-drives the parked execution via kickoff spawn without crash accounting', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:before-stop',
        startedAt: Date.now(),
      });
      taskRepo.updateTask(tasks[0].id, { status: 'in_progress' });
      rt.parkInFlightExecutionsForSpace(SPACE_ID);
      db.prepare(`UPDATE spaces SET stopped = 1 WHERE id = ?`).run(SPACE_ID);

      await rt.executeTick();
      expect(tam._spawned).toEqual([]);

      db.prepare(`UPDATE spaces SET stopped = 0 WHERE id = ?`).run(SPACE_ID);
      await rt.executeTick();

      expect(tam._spawned).toEqual([tasks[0].id]);
      const executionAfter = nodeExecutionRepo.getById(execution.id)!;
      expect(executionAfter.status).toBe('in_progress');
      expect(executionAfter.agentSessionId).toBe(`session:${execution.id}`);
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      const crashCounts = (rt as unknown as { taskCrashCounts: Map<string, number> })
        .taskCrashCounts;
      expect(crashCounts.size).toBe(0);
    });

    test('review task with mid-turn submitter and spawned sibling: parked rows stay parked across ticks while stopped', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const submitter = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(submitter.id, {
        status: 'in_progress',
        agentSessionId: `space:${SPACE_ID}:task:${tasks[0].id}:exec:${submitter.id}`,
        startedAt: Date.now(),
      });
      const sibling = nodeExecutionRepo.createOrIgnore({
        workflowRunId: run.id,
        workflowNodeId: STEP_B,
        agentName: 'Code',
        agentId: AGENT_CODER,
        status: 'pending',
      });
      nodeExecutionRepo.update(sibling.id, {
        status: 'in_progress',
        agentSessionId: `space:${SPACE_ID}:task:${tasks[0].id}:exec:${sibling.id}`,
        startedAt: Date.now(),
      });
      taskRepo.updateTask(tasks[0].id, { status: 'review' });

      rt.parkInFlightExecutionsForSpace(SPACE_ID);
      db.prepare(`UPDATE spaces SET stopped = 1 WHERE id = ?`).run(SPACE_ID);

      for (let i = 0; i < 3; i++) {
        await rt.executeTick();
      }

      expect(tam._spawned).toEqual([]);
      for (const exec of [submitter, sibling]) {
        const parked = nodeExecutionRepo.getById(exec.id)!;
        expect(parked.status).toBe('pending');
        expect(parked.agentSessionId).toBeNull();
      }
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('review');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      const crashCounts = (rt as unknown as { taskCrashCounts: Map<string, number> })
        .taskCrashCounts;
      expect(crashCounts.size).toBe(0);
    });

    test('review task parked at stop: reject then space.start re-drives the submitter via kickoff spawn', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const submitter = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(submitter.id, {
        status: 'in_progress',
        agentSessionId: `space:${SPACE_ID}:task:${tasks[0].id}:exec:${submitter.id}`,
        startedAt: Date.now(),
      });
      taskRepo.updateTask(tasks[0].id, { status: 'review' });
      rt.parkInFlightExecutionsForSpace(SPACE_ID);
      db.prepare(`UPDATE spaces SET stopped = 1 WHERE id = ?`).run(SPACE_ID);

      await rt.executeTick();
      expect(tam._spawned).toEqual([]);

      const taskManager = new SpaceTaskManager(db, SPACE_ID);
      const rejected = await taskManager.setTaskStatus(tasks[0].id, 'in_progress');
      expect(rejected.status).toBe('in_progress');
      expect(rejected.pendingCheckpointType).toBeNull();

      db.prepare(`UPDATE spaces SET stopped = 0 WHERE id = ?`).run(SPACE_ID);
      await rt.executeTick();

      expect(tam._spawned).toEqual([tasks[0].id]);
      const executionAfter = nodeExecutionRepo.getById(submitter.id)!;
      expect(executionAfter.status).toBe('in_progress');
      expect(executionAfter.agentSessionId).toBe(`session:${submitter.id}`);
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      const crashCounts = (rt as unknown as { taskCrashCounts: Map<string, number> })
        .taskCrashCounts;
      expect(crashCounts.size).toBe(0);
    });

    test('stopped space defers run-completion reconciliation and post-approval dispatch until start', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'idle',
        result: 'work finished just before stop',
        agentSessionId: 'session:finished',
        completedAt: Date.now(),
      });
      taskRepo.updateTask(tasks[0].id, { status: 'in_progress', reportedStatus: 'done' });
      db.prepare(`UPDATE spaces SET stopped = 1 WHERE id = ?`).run(SPACE_ID);

      await rt.executeTick();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('idle');
      expect(tam._spawned).toEqual([]);

      db.prepare(`UPDATE spaces SET stopped = 0 WHERE id = ?`).run(SPACE_ID);
      await rt.executeTick();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('done');
    });

    test('blocked-only run with exhausted retry budget: stop then start retries instead of escalating', async () => {
      const notifications: Array<{ kind: string; runId?: string }> = [];
      internalEventBus.subscribe(
        'space.workflowRun.needsAttention',
        (payload) => {
          notifications.push({ kind: 'needs_attention', runId: payload.runId });
        },
        { subscriberName: 'test-stop-park:blocked-budget-attention' }
      );
      internalEventBus.subscribe(
        'space.workflowRun.retry',
        (payload) => {
          notifications.push({ kind: 'task_retry', runId: payload.runId });
        },
        { subscriberName: 'test-stop-park:blocked-budget-retry' }
      );
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { recoveryDone: boolean }).recoveryDone = true;
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'blocked',
        result: 'Agent session crashed',
      });
      taskRepo.updateTask(tasks[0].id, { status: 'blocked' });
      workflowRunRepo.transitionStatus(run.id, 'blocked');
      (rt as unknown as { blockedRetryCounts: Map<string, number> }).blockedRetryCounts.set(
        run.id,
        MAX_BLOCKED_RUN_RETRIES
      );

      rt.parkInFlightExecutionsForSpace(SPACE_ID);
      db.prepare(`UPDATE spaces SET stopped = 1 WHERE id = ?`).run(SPACE_ID);

      await rt.executeTick();
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('blocked');

      db.prepare(`UPDATE spaces SET stopped = 0 WHERE id = ?`).run(SPACE_ID);
      await rt.executeTick();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(nodeExecutionRepo.getById(execution.id)?.status).toBe('pending');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('in_progress');
      expect(notifications.filter((n) => n.kind === 'needs_attention')).toEqual([]);
      expect(notifications.some((n) => n.kind === 'task_retry' && n.runId === run.id)).toBe(true);
    });
  });

  describe('cleanupTerminalExecutors', () => {
    test('removes executor for done run', async () => {
      const rt = new SpaceRuntime(buildConfig());

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      expect(rt.executorCount).toBe(1);

      workflowRunRepo.transitionStatus(run.id, 'done');

      await rt.executeTick();

      expect(rt.getExecutor(run.id)).toBeUndefined();
      expect(rt.executorCount).toBe(0);
    });

    test('clears alive-stuck recovery state when removing done run executor', async () => {
      const nags: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:terminal-stuck-state',
        startedAt: Date.now() - 10 * 60_000,
      });
      saveAssistantMessage('session:terminal-stuck-state', { minutesAgo: 10, toolUse: true });

      await rt.executeTick();
      expect(nags).toEqual(['session:terminal-stuck-state']);

      for (const task of taskRepo.listByWorkflowRun(run.id)) {
        taskRepo.updateTask(task.id, { status: 'done' });
      }
      workflowRunRepo.transitionStatus(run.id, 'done');
      await rt.executeTick();

      expect(rt.getExecutor(run.id)).toBeUndefined();
      expect(
        (rt as unknown as { agentStuckRecovery: Map<string, unknown> }).agentStuckRecovery.size
      ).toBe(0);
    });

    test('clears preserved idle state when removing done run executor', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => false,
      });
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'idle',
        agentSessionId: 'session:terminal-idle-state',
        startedAt: Date.now() - 10 * 60_000,
      });
      saveAssistantMessage('session:terminal-idle-state', { minutesAgo: 10, toolUse: true });

      await rt.executeTick();
      expect(
        (rt as unknown as { nonTerminalIdleStates: Map<string, unknown> }).nonTerminalIdleStates
          .size
      ).toBe(1);

      for (const task of taskRepo.listByWorkflowRun(run.id)) {
        taskRepo.updateTask(task.id, { status: 'done' });
      }
      workflowRunRepo.transitionStatus(run.id, 'done');
      await rt.executeTick();

      expect(rt.getExecutor(run.id)).toBeUndefined();
      expect(
        (rt as unknown as { nonTerminalIdleStates: Map<string, unknown> }).nonTerminalIdleStates
          .size
      ).toBe(0);
    });

    test('removes executor for cancelled run', async () => {
      const rt = new SpaceRuntime(buildConfig());

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      expect(rt.executorCount).toBe(1);

      workflowRunRepo.transitionStatus(run.id, 'cancelled');

      await rt.executeTick();

      expect(rt.getExecutor(run.id)).toBeUndefined();
      expect(rt.executorCount).toBe(0);
    });

    test('removes executor when run record is deleted from DB', async () => {
      const rt = new SpaceRuntime(buildConfig());

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      expect(rt.executorCount).toBe(1);
      for (const task of taskRepo.listByWorkflowRun(run.id)) {
        taskRepo.updateTask(task.id, { status: 'done' });
      }

      db.prepare('DELETE FROM space_workflow_runs WHERE id = ?').run(run.id);

      await rt.executeTick();

      expect(rt.getExecutor(run.id)).toBeUndefined();
      expect(rt.executorCount).toBe(0);
    });

    test('active executor with no run tasks is a safe no-op', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      taskRepo.updateTask(tasks[0].id, { workflowRunId: null });

      await rt.executeTick();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(taskRepo.listByWorkflowRun(run.id)).toHaveLength(0);
      expect(rt.getExecutor(run.id)).toBeDefined();
      expect(nodeExecutionRepo.listByWorkflowRun(run.id)[0]?.status).toBe('pending');
    });

    test('active executor with no metadata is a safe no-op', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      (rt as unknown as { executorMeta: Map<string, unknown> }).executorMeta.delete(run.id);

      await rt.executeTick();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('open');
      expect(rt.getExecutor(run.id)).toBeDefined();
      expect(nodeExecutionRepo.listByWorkflowRun(run.id)[0]?.status).toBe('pending');
    });

    test('active executor with no node executions is a safe no-op', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      db.prepare('DELETE FROM node_executions WHERE workflow_run_id = ?').run(run.id);

      await rt.executeTick();

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      expect(taskRepo.getTask(tasks[0].id)?.status).toBe('open');
      expect(rt.getExecutor(run.id)).toBeDefined();
      expect(nodeExecutionRepo.listByWorkflowRun(run.id)).toHaveLength(0);
    });

    test('cleanupTerminalExecutors leaves in_progress runs alone', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: () => true,
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const wf1 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const wf2 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);

      const { run: run1 } = await rt.startWorkflowRun(SPACE_ID, wf1.id, 'Run 1');
      const { run: run2 } = await rt.startWorkflowRun(SPACE_ID, wf2.id, 'Run 2');

      workflowRunRepo.transitionStatus(run1.id, 'cancelled');

      await rt.executeTick();

      expect(rt.getExecutor(run1.id)).toBeUndefined();
      expect(rt.getExecutor(run2.id)).toBeDefined();
      expect(rt.executorCount).toBe(1);
    });
  });

  describe('approval-gate and success-result nag suppression', () => {
    test('does not nag when task is pending task_completion approval', async () => {
      const nags: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:awaiting-approval',
        startedAt: Date.now() - 20 * 60_000,
      });
      taskRepo.updateTask(tasks[0].id, {
        status: 'review',
        pendingCheckpointType: 'task_completion',
      });

      await rt.executeTick();

      expect(nags).toHaveLength(0);
    });

    test('does not nag when execution has a result and task is in review', async () => {
      const nags: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isSessionAlive: () => true,
        getAgentSessionById: () => processingState('processing'),
        injectRuntimeRecoveryMessage: async (sessionId) => {
          nags.push(sessionId);
          return `nag:${sessionId}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam, { agentNoProgressThresholdMs: 60_000 }));
      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const execution = nodeExecutionRepo.listByWorkflowRun(run.id)[0];
      nodeExecutionRepo.update(execution.id, {
        status: 'in_progress',
        agentSessionId: 'session:has-result',
        startedAt: Date.now() - 20 * 60_000,
        result: 'PR #42 opened at https://github.com/example/repo/pull/42',
      });
      taskRepo.updateTask(tasks[0].id, {
        status: 'review',
      });

      await rt.executeTick();

      expect(nags).toHaveLength(0);
    });
  });

  describe('multiple independent workflow runs in same tick', () => {
    test('tick spawns agents for tasks across multiple runs', async () => {
      db.prepare(`UPDATE spaces SET max_concurrent_tasks = ? WHERE id = ?`).run(2, SPACE_ID);

      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: (taskId: string) => {
          const task = taskRepo.getTask(taskId);
          return !!task?.taskAgentSessionId;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const wf1 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const wf2 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);

      const { tasks: tasks1 } = await rt.startWorkflowRun(SPACE_ID, wf1.id, 'Run 1');
      const { tasks: tasks2 } = await rt.startWorkflowRun(SPACE_ID, wf2.id, 'Run 2');

      await rt.executeTick();

      expect(tam._spawned).toContain(tasks1[0].id);
      expect(tam._spawned).toContain(tasks2[0].id);

      expect(taskRepo.getTask(tasks1[0].id)!.status).toBe('in_progress');
      expect(taskRepo.getTask(tasks2[0].id)!.status).toBe('in_progress');
    });

    test('one run completing does not affect sibling run processing', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: () => true,
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const wf1 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const wf2 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);

      const { run: run1 } = await rt.startWorkflowRun(SPACE_ID, wf1.id, 'Run 1');
      const { run: run2 } = await rt.startWorkflowRun(SPACE_ID, wf2.id, 'Run 2');

      await rt.executeTick();
      expect(rt.executorCount).toBe(2);

      workflowRunRepo.transitionStatus(run1.id, 'done');

      await rt.executeTick();

      expect(rt.getExecutor(run1.id)).toBeUndefined();
      expect(rt.getExecutor(run2.id)).toBeDefined();
      expect(rt.executorCount).toBe(1);
    });
  });

  describe('start() / stop() lifecycle', () => {
    test('start() is idempotent — calling twice does not create duplicate timers', async () => {
      const origSetInterval = globalThis.setInterval;
      let intervalCount = 0;
      globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
        intervalCount++;
        return origSetInterval(...args);
      }) as typeof setInterval;

      try {
        const rt = new SpaceRuntime(buildConfig());
        rt.start();
        rt.start();

        expect(intervalCount).toBe(1);
        await rt.stop();
      } finally {
        globalThis.setInterval = origSetInterval;
      }
    });

    test('stop() clears the timer — clearInterval is called', async () => {
      const origClearInterval = globalThis.clearInterval;
      let clearCalled = false;
      globalThis.clearInterval = ((...args: Parameters<typeof clearInterval>) => {
        clearCalled = true;
        return origClearInterval(...args);
      }) as typeof clearInterval;

      try {
        const rt = new SpaceRuntime(buildConfig());
        rt.start();
        expect(clearCalled).toBe(false);

        await rt.stop();
        expect(clearCalled).toBe(true);
      } finally {
        globalThis.clearInterval = origClearInterval;
      }
    });

    test('stop() when not started is a no-op', async () => {
      const rt = new SpaceRuntime(buildConfig());

      await expect(rt.stop()).resolves.toBeUndefined();
    });

    test('start() can be called again after stop() — creates a new timer', async () => {
      const origSetInterval = globalThis.setInterval;
      let intervalCount = 0;
      globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
        intervalCount++;
        return origSetInterval(...args);
      }) as typeof setInterval;

      try {
        const rt = new SpaceRuntime(buildConfig());

        rt.start();
        expect(intervalCount).toBe(1);

        await rt.stop();

        rt.start();
        expect(intervalCount).toBe(2);

        await rt.stop();
      } finally {
        globalThis.setInterval = origSetInterval;
      }
    });
  });

  describe('tick handles spawn failure gracefully', () => {
    test('spawn failure for one task does not prevent spawning another task', async () => {
      db.prepare(`UPDATE spaces SET max_concurrent_tasks = ? WHERE id = ?`).run(2, SPACE_ID);

      let callCount = 0;
      const spawned: string[] = [];
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: (taskId: string) => {
          const task = taskRepo.getTask(taskId);
          return !!task?.taskAgentSessionId;
        },
        spawnWorkflowNodeAgent: async (task: unknown) => {
          const t = task as { id: string };
          callCount++;
          if (callCount === 1) {
            throw new Error('Simulated spawn failure');
          }
          spawned.push(t.id);
          taskRepo.updateTask(t.id, { taskAgentSessionId: `session:${t.id}` });
          return `session:${t.id}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const wf1 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const wf2 = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_B, name: 'Code', agentId: AGENT_CODER },
      ]);

      const { tasks: tasks1 } = await rt.startWorkflowRun(SPACE_ID, wf1.id, 'Run 1');
      const { tasks: tasks2 } = await rt.startWorkflowRun(SPACE_ID, wf2.id, 'Run 2');

      await rt.executeTick();

      expect(callCount).toBe(2);
      expect(taskRepo.getTask(tasks1[0].id)!.status).toBe('in_progress');
      expect(spawned).toContain(tasks2[0].id);
      expect(taskRepo.getTask(tasks2[0].id)!.status).toBe('in_progress');
    });

    test('spawn failure keeps task in open status for retry on next tick', async () => {
      let failOnce = true;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: (taskId: string) => {
          const task = taskRepo.getTask(taskId);
          return !!task?.taskAgentSessionId;
        },
        spawnWorkflowNodeAgent: async (task: unknown) => {
          const t = task as { id: string };
          if (failOnce) {
            failOnce = false;
            throw new Error('Transient failure');
          }
          taskRepo.updateTask(t.id, { taskAgentSessionId: `session:${t.id}` });
          return `session:${t.id}`;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');

      await rt.executeTick();
      const tasks = taskRepo.listByWorkflowRun(workflowRunRepo.listBySpace(SPACE_ID)[0].id);
      expect(tasks[0].status).toBe('in_progress');
      const runExecsAfterFail = nodeExecutionRepo.listByWorkflowRun(tasks[0].workflowRunId!);
      expect(runExecsAfterFail.some((exec) => exec.status === 'pending')).toBe(true);

      await rt.executeTick();
      const updated = taskRepo.getTask(tasks[0].id)!;
      expect(updated.status).toBe('in_progress');
      expect(updated.taskAgentSessionId).toBeTruthy();
    });

    test('a superseded spawn skips for this tick without cancelling, blocking, or retrying (superpipe P5)', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, execution) => {
          const exec = execution as { id: string; agentName: string };
          if (exec.agentName === 'Planner') {
            throw new SpawnSupersededError(exec.id, 'reserve-task-spawn');
          }
          const sessionId = `session:${exec.agentName}:new`;
          nodeExecutionRepo.update(exec.id, {
            status: 'in_progress',
            agentSessionId: sessionId,
            startedAt: Date.now(),
            completedAt: null,
          });
          return sessionId;
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: `Superseded spawn ${Date.now()}`,
        description: 'Test',
        nodes: [
          {
            id: STEP_A,
            name: 'Build',
            agents: [
              { agentId: AGENT_PLANNER, name: 'Planner' },
              { agentId: AGENT_CODER, name: 'Coder' },
            ],
          },
          {
            id: STEP_B,
            name: 'Done',
            agents: [{ agentId: AGENT_PLANNER, name: 'Finisher' }],
          },
        ],
        transitions: [{ from: STEP_A, to: STEP_B, condition: { type: 'always' }, order: 0 }],
        startNodeId: STEP_A,
        endNodeId: STEP_B,
        rules: [],
        tags: [],
        completionAutonomyLevel: 3,
      });
      const { tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      await rt.executeTick();

      const executions = nodeExecutionRepo.listByWorkflowRun(tasks[0].workflowRunId!);
      const planner = executions.find((exec) => exec.agentName === 'Planner');
      const coder = executions.find((exec) => exec.agentName === 'Coder');
      expect(planner?.status).toBe('pending');
      expect(planner?.agentSessionId).toBeNull();
      expect(coder?.status).toBe('in_progress');
      expect(coder?.agentSessionId).toBe('session:Coder:new');

      const run = workflowRunRepo.getRun(tasks[0].workflowRunId!);
      expect(run?.status).toBe('in_progress');
      expect(taskRepo.getTask(tasks[0].id)!.status).toBe('in_progress');
    });

    test('a park landing mid-spawn-pass is not undone by the trailing open→in_progress update (PR #2770 review)', async () => {
      let parked = false;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async (_task, _space, _workflow, _run, execution) => {
          const exec = execution as { id: string; agentName: string };
          if (!parked) {
            parked = true;
            taskRepo.updateTask(
              taskRepo.listByWorkflowRun(workflowRunRepo.listBySpace(SPACE_ID)[0].id)[0].id,
              { status: 'stopped' }
            );
          }
          throw new SpawnSupersededError(exec.id, 'reserve-task-spawn');
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: `Park mid-spawn ${Date.now()}`,
        description: 'Test',
        nodes: [
          {
            id: STEP_A,
            name: 'Build',
            agents: [
              { agentId: AGENT_PLANNER, name: 'Planner' },
              { agentId: AGENT_CODER, name: 'Coder' },
            ],
          },
          {
            id: STEP_B,
            name: 'Done',
            agents: [{ agentId: AGENT_PLANNER, name: 'Finisher' }],
          },
        ],
        transitions: [{ from: STEP_A, to: STEP_B, condition: { type: 'always' }, order: 0 }],
        startNodeId: STEP_A,
        endNodeId: STEP_B,
        rules: [],
        tags: [],
        completionAutonomyLevel: 3,
      });
      const { tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      await rt.executeTick();

      expect(taskRepo.getTask(tasks[0].id)).toMatchObject({
        status: 'stopped',
        startedAt: null,
      });
      const executions = nodeExecutionRepo.listByWorkflowRun(tasks[0].workflowRunId!);
      expect(executions.every((exec) => exec.status === 'pending')).toBe(true);
    });

    test('persistent worktree creation failure fails closed with bounded retry then blocked task', async () => {
      const WORKTREE_ERROR =
        'Task worktree creation failed for workflow task; refusing to spawn a node agent in the shared space workspace: git worktree add failed';
      let spawnAttempts = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async () => {
          spawnAttempts++;
          throw new Error(WORKTREE_ERROR);
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const runId = tasks[0].workflowRunId!;

      await rt.executeTick();
      await rt.executeTick();
      let execution = nodeExecutionRepo.listByWorkflowRun(runId)[0];
      expect(execution.status).toBe('pending');
      expect(execution.agentSessionId).toBeNull();

      await rt.executeTick();
      execution = nodeExecutionRepo.listByWorkflowRun(runId)[0];
      expect(execution.status).toBe('blocked');
      expect(execution.result).toContain('worktree');
      expect(execution.result).toContain('3 times');

      const task = taskRepo.getTask(tasks[0].id)!;
      expect(task.status).toBe('blocked');
      expect(task.result).toContain('worktree');
      expect(task.blockReason).toBe('agent_crashed');
      expect(workflowRunRepo.getRun(runId)?.status).toBe('blocked');
      expect(spawnAttempts).toBe(3);
    });

    test('permanent worktree failure (non-git workspace) cancels the execution and blocks the task on the first attempt (#3589)', async () => {
      let spawnAttempts = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        spawnWorkflowNodeAgentForExecution: async () => {
          spawnAttempts++;
          throw new PermanentSpawnError(
            'Task worktree creation failed for workflow task; refusing to spawn a node agent in the shared space workspace /space/non-git: Workspace is not a git repository: /space/non-git'
          );
        },
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const runId = tasks[0].workflowRunId!;

      await rt.executeTick();

      const execution = nodeExecutionRepo.listByWorkflowRun(runId)[0];
      expect(execution.status).toBe('cancelled');
      expect(execution.result).toContain('not a git repository');

      const task = taskRepo.getTask(tasks[0].id)!;
      expect(task.status).toBe('blocked');
      expect(task.result).toContain('not a git repository');
      expect(task.blockReason).toBe('workflow_invalid');

      expect(spawnAttempts).toBe(1);
    });
  });

  describe('rehydration does not duplicate executors from startWorkflowRun', () => {
    test('startWorkflowRun before first tick — rehydration skips already-registered executor', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        isTaskAgentAlive: () => true,
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      const workflow = buildLinearWorkflow(SPACE_ID, workflowManager, [
        { id: STEP_A, name: 'Plan', agentId: AGENT_PLANNER },
      ]);
      const { run } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');

      expect(rt.executorCount).toBe(1);

      await rt.executeTick();
      expect(rt.executorCount).toBe(1);
      expect(rt.getExecutor(run.id)).toBeDefined();
    });
  });

  describe('rehydration happens exactly once', () => {
    test('rehydrate is called exactly once across multiple ticks', async () => {
      let rehydrateCount = 0;
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo, {
        rehydrate: async () => {
          rehydrateCount++;
        },
        isTaskAgentAlive: () => true,
      });
      const rt = new SpaceRuntime(buildConfig(tam));

      await rt.executeTick();
      await rt.executeTick();
      await rt.executeTick();

      expect(rehydrateCount).toBe(1);
    });
  });

  describe('auto-resume of rate/usage-limited tasks', () => {
    test('restores a paused task whose resetAt has passed (cross-restart backstop)', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));

      const task = taskRepo.createTask({
        spaceId: SPACE_ID,
        title: 'capped',
        description: '',
      });
      taskRepo.updateTask(task.id, { status: 'usage_limited' });
      taskRepo.updateTask(task.id, {
        status: 'usage_limited',
        restrictions: {
          type: 'usage_limit',
          limit: 'parsed-reset',
          resetAt: Date.now() - 60_000,
          sessionRole: 'worker',
        },
      });

      await rt.executeTick();

      const restored = taskRepo.getTask(task.id)!;
      expect(restored.status).toBe('in_progress');
      expect(restored.restrictions).toBeNull();
    });

    test('leaves a paused task whose resetAt is still in the future', async () => {
      const tam = makeMockTaskAgentManager(taskRepo, nodeExecutionRepo);
      const rt = new SpaceRuntime(buildConfig(tam));

      const task = taskRepo.createTask({ spaceId: SPACE_ID, title: 'capped', description: '' });
      const futureReset = Date.now() + 60 * 60 * 1000;
      taskRepo.updateTask(task.id, {
        status: 'rate_limited',
        restrictions: {
          type: 'rate_limit',
          limit: 'backoff-ladder',
          resetAt: futureReset,
          sessionRole: 'worker',
        },
      });

      await rt.executeTick();

      const still = taskRepo.getTask(task.id)!;
      expect(still.status).toBe('rate_limited');
      expect(still.restrictions?.resetAt).toBe(futureReset);
    });
  });

  describe('KNOWN-BUG phase-0: park-during-spawn (task #1190, stagedRun ADR 0004)', () => {
    test('KNOWN-BUG phase-0: task parked stopped between spawn-loop iterations still spawns the next agent', async () => {
      const events: string[] = [];
      const liveSessions = new Set<string>();
      let releaseFirstSpawn!: () => void;
      let signalFirstSpawnStarted!: () => void;
      const firstSpawnStarted = new Promise<void>((resolve) => {
        signalFirstSpawnStarted = resolve;
      });
      const firstSpawnGate = new Promise<void>((resolve) => {
        releaseFirstSpawn = resolve;
      });
      const tam = {
        rehydrate: async () => {},
        isExecutionSpawning: () => false,
        isSessionAlive: (sessionId: string) => liveSessions.has(sessionId),
        getAgentSessionById: () => null,
        restartStuckSubSession: async () => {},
        injectRuntimeRecoveryMessage: async (sessionId: string) => `runtime-nag:${sessionId}`,
        cancelBySessionId: () => {},
        interruptBySessionId: async () => {},
        getSubSessionIdsForTasks: () => [],
        stopSessionsVerified: async (sessionIds: string[]) => {
          for (const sessionId of sessionIds) liveSessions.delete(sessionId);
          return sessionIds.map((sessionId) => ({ sessionId, stopped: true }));
        },
        cleanup: async () => {},
        spawnWorkflowNodeAgentForExecution: async (
          _task: unknown,
          _space: unknown,
          _workflow: unknown,
          _run: unknown,
          execution: unknown
        ) => {
          const exec = execution as { id: string };
          events.push(`spawn:${exec.id}`);
          const sessionId = `session:${exec.id}`;
          liveSessions.add(sessionId);
          nodeExecutionRepo.update(exec.id, {
            status: 'in_progress',
            agentSessionId: sessionId,
            startedAt: Date.now(),
            completedAt: null,
          });
          if (events.length === 1) {
            signalFirstSpawnStarted();
            await firstSpawnGate;
          }
          return sessionId;
        },
      };

      const rt = new SpaceRuntime({
        ...buildConfig(),
        taskAgentManager: tam as never,
      });
      const workflow = workflowManager.createWorkflow({
        spaceId: SPACE_ID,
        name: `Park During Spawn ${Date.now()}-${Math.random()}`,
        description: 'Test',
        nodes: [
          {
            id: STEP_A,
            name: 'Build',
            agents: [
              { agentId: AGENT_PLANNER, name: 'Planner' },
              { agentId: AGENT_CODER, name: 'Coder' },
            ],
          },
          {
            id: STEP_B,
            name: 'Finish',
            agents: [{ agentId: AGENT_PLANNER, name: 'Finisher' }],
          },
        ],
        transitions: [{ from: STEP_A, to: STEP_B, condition: { type: 'always' }, order: 0 }],
        startNodeId: STEP_A,
        endNodeId: STEP_B,
        rules: [],
        tags: [],
        completionAutonomyLevel: 3,
      });
      const { run, tasks } = await rt.startWorkflowRun(SPACE_ID, workflow.id, 'Run');
      const task = tasks[0];
      taskRepo.updateTask(task.id, { status: 'in_progress' });
      expect(nodeExecutionRepo.listByWorkflowRun(run.id)).toHaveLength(2);

      const tickPromise = rt.executeTick();
      await firstSpawnStarted;
      const parked = await rt.parkStoppedWorkflowTask(SPACE_ID, task.id);
      expect(parked?.status).toBe('stopped');
      events.push('park');
      releaseFirstSpawn();
      await tickPromise;

      expect(events).toHaveLength(3);
      expect(events[1]).toBe('park');
      const firstSpawnedExecutionId = events[0]!.slice('spawn:'.length);
      const secondSpawnedExecutionId = events[2]!.slice('spawn:'.length);
      expect(secondSpawnedExecutionId).not.toBe(firstSpawnedExecutionId);

      expect(taskRepo.getTask(task.id)?.status).toBe('stopped');
      const parkedExecution = nodeExecutionRepo.getById(firstSpawnedExecutionId)!;
      expect(parkedExecution.status).toBe('pending');
      expect(parkedExecution.agentSessionId).toBeNull();
      const spawnedDespitePark = nodeExecutionRepo.getById(secondSpawnedExecutionId)!;
      expect(spawnedDespitePark.status).toBe('in_progress');
      expect(spawnedDespitePark.agentSessionId).toBe(`session:${secondSpawnedExecutionId}`);
    });
  });
});
