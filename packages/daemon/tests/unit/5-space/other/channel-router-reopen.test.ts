import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { SpaceWorkflow, WorkflowChannel } from '@hyperneo/shared';
import type { DaemonInternalEventMap } from '../../../../src/lib/internal-event-bus.ts';
import type { SpaceWorkflowRunReopenedEvent } from '../../../../../space/src/internal-events.ts';
import { InternalEventBus } from '../../../../src/lib/internal-event-bus.ts';
import { SpaceWorkflowManager } from '../../../../../space/src/workflows/workflow-manager.ts';
import {
  ActivationError,
  ARCHIVED_TASK_ERROR_MESSAGE,
  ChannelRouter,
} from '../../../../../space/src/messaging/channel-router.ts';
import { ChannelCycleRepository } from '../../../../../space/src/storage/channel-cycle-repository.ts';
import { NodeExecutionRepository } from '../../../../../space/src/storage/node-execution-repository.ts';
import { SpaceLongHorizonAgentRepository } from '../../../../../space/src/storage/space-long-horizon-agent-repository.ts';
import { SpaceTaskRepository } from '../../../../../space/src/storage/space-task-repository.ts';
import { SpaceWorkflowRepository } from '../../../../../space/src/storage/space-workflow-repository.ts';
import { SpaceWorkflowRunRepository } from '../../../../../space/src/storage/space-workflow-run-repository.ts';
import { runMigrations } from '../../../../src/storage/schema/index.ts';
import { seedUnifiedAgentMirror } from '../../helpers/seed-unified-agent';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';

function makeDb(): BunDatabase {
  const db = new BunDatabase(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db, () => {});
  return db;
}

function seedSpace(db: BunDatabase, spaceId: string): void {
  db.prepare(
    `INSERT INTO spaces (id, workspace_path, name, description, background_context, instructions,
     allowed_models, session_ids, slug, status, created_at, updated_at)
     VALUES (?, '/tmp/ws', ?, '', '', '', '[]', '[]', ?, 'active', ?, ?)`
  ).run(spaceId, `Space ${spaceId}`, spaceId, Date.now(), Date.now());
}

function seedAgent(db: BunDatabase, agentId: string, spaceId: string): void {
  seedUnifiedAgentMirror(db, { id: agentId, spaceId, name: `Agent ${agentId}` });
}

class RecordingCollector {
  readonly events: Array<SpaceWorkflowRunReopenedEvent> = [];
  private unsub: () => void;

  constructor(bus: InternalEventBus<DaemonInternalEventMap>) {
    this.unsub = bus.subscribe(
      'space.workflowRun.reopened',
      (payload) => {
        this.events.push(payload as SpaceWorkflowRunReopenedEvent);
      },
      { subscriberName: 'test-collector:space.workflowRun.reopened' }
    );
  }

  reopens(): Array<SpaceWorkflowRunReopenedEvent> {
    return this.events;
  }

  destroy(): void {
    this.unsub();
  }
}

function buildSimpleWorkflow(
  spaceId: string,
  workflowManager: SpaceWorkflowManager,
  nodes: Array<{ id: string; name: string; agentId: string }>,
  channels: WorkflowChannel[] = []
): SpaceWorkflow {
  return workflowManager.createWorkflow({
    spaceId,
    name: `WF ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    description: '',
    nodes: nodes.map((n) => ({ id: n.id, name: n.name, agentId: n.agentId })),
    transitions: [],
    startNodeId: nodes[0].id,
    endNodeId: nodes[nodes.length - 1].id,
    rules: [],
    tags: [],
    channels,
    completionAutonomyLevel: 3,
  });
}

describe('ChannelRouter — reopen on inbound activity (archive tombstone)', () => {
  let db: BunDatabase;

  let taskRepo: SpaceTaskRepository;
  let workflowRunRepo: SpaceWorkflowRunRepository;
  let workflowManager: SpaceWorkflowManager;
  let longHorizonAgentRepo: SpaceLongHorizonAgentRepository;
  let channelCycleRepo: ChannelCycleRepository;
  let bus: InternalEventBus<DaemonInternalEventMap>;
  let collector: RecordingCollector;
  let router: ChannelRouter;

  const SPACE_ID = 'space-reopen-1';
  const AGENT_A = 'agent-a';
  const AGENT_B = 'agent-b';
  const NODE_A = 'node-a';
  const NODE_B = 'node-b';

  beforeEach(() => {
    db = makeDb();
    seedSpace(db, SPACE_ID);
    seedAgent(db, AGENT_A, SPACE_ID);
    seedAgent(db, AGENT_B, SPACE_ID);

    taskRepo = new SpaceTaskRepository(db);
    workflowRunRepo = new SpaceWorkflowRunRepository(db);
    channelCycleRepo = new ChannelCycleRepository(db);

    workflowManager = new SpaceWorkflowManager(new SpaceWorkflowRepository(db));

    (workflowRunRepo as unknown as { createRun: typeof workflowRunRepo.createRun }).createRun = ((
      params: Parameters<typeof workflowRunRepo.createRun>[0]
    ) => {
      const rawWorkflow = workflowManager.getWorkflow(params.workflowId);
      if (!rawWorkflow) throw new Error(`Test workflow not found: ${params.workflowId}`);
      const run = workflowRunRepo.createPinnedRun({ ...params, rawWorkflow });
      taskRepo.createTask({
        spaceId: params.spaceId,
        title: params.title,
        description: params.description ?? '',
        status: 'open',
        workflowRunId: run.id,
      });
      return run;
    }) as typeof workflowRunRepo.createRun;

    longHorizonAgentRepo = new SpaceLongHorizonAgentRepository(db);
    bus = new InternalEventBus<DaemonInternalEventMap>();
    collector = new RecordingCollector(bus);

    router = new ChannelRouter({
      taskRepo,
      workflowRunRepo,
      workflowManager,
      agentExists: (id) => longHorizonAgentRepo.getById(id) !== null,
      channelCycleRepo,
      db,
      nodeExecutionRepo: new NodeExecutionRepository(db),
      internalEventBus: bus,
    });
  });

  afterEach(() => {
    collector.destroy();
    db.close();
  });

  describe('activateNode', () => {
    test('reopens a done run, activates the target, and emits workflow_run_reopened', async () => {
      const workflow = buildSimpleWorkflow(SPACE_ID, workflowManager, [
        { id: NODE_A, name: 'A', agentId: AGENT_A },
        { id: NODE_B, name: 'B', agentId: AGENT_B },
      ]);

      const run = workflowRunRepo.createRun({
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Reopenable Done',
      });
      workflowRunRepo.updateStatusUnchecked(run.id, 'done');

      const tasks = await router.activateNode(run.id, NODE_B, {
        allowTerminalReopen: true,
        reopenReason: 'user followup',
        reopenBy: 'user',
      });
      expect(tasks.length).toBeGreaterThan(0);

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      const reopens = collector.reopens();
      expect(reopens).toHaveLength(1);
      expect(reopens[0].fromStatus).toBe('done');
      expect(reopens[0].by).toBe('user');
      expect(reopens[0].runId).toBe(run.id);
      expect(reopens[0].spaceId).toBe(SPACE_ID);
      expect(reopens[0].reason).toBe('user followup');
    });

    test('reopens a cancelled run and emits workflow_run_reopened with fromStatus=cancelled', async () => {
      const workflow = buildSimpleWorkflow(SPACE_ID, workflowManager, [
        { id: NODE_A, name: 'A', agentId: AGENT_A },
      ]);

      const run = workflowRunRepo.createRun({
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Reopenable Cancelled',
      });
      workflowRunRepo.transitionStatus(run.id, 'cancelled');

      await router.activateNode(run.id, NODE_A, {
        allowTerminalReopen: true,
        reopenReason: 'peer ping',
        reopenBy: 'agent:buddy',
      });

      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
      const reopens = collector.reopens();
      expect(reopens).toHaveLength(1);
      expect(reopens[0].fromStatus).toBe('cancelled');
      expect(reopens[0].by).toBe('agent:buddy');
    });

    test('rejects with ARCHIVED_TASK_ERROR_MESSAGE when parent task is archived', async () => {
      const workflow = buildSimpleWorkflow(SPACE_ID, workflowManager, [
        { id: NODE_A, name: 'A', agentId: AGENT_A },
      ]);

      const run = workflowRunRepo.createRun({
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Archived',
      });
      workflowRunRepo.updateStatusUnchecked(run.id, 'done');
      for (const t of taskRepo.listByWorkflowRunIncludingArchived(run.id)) {
        taskRepo.archiveTask(t.id);
      }

      await expect(router.activateNode(run.id, NODE_A)).rejects.toBeInstanceOf(ActivationError);
      await expect(router.activateNode(run.id, NODE_A)).rejects.toThrow(
        ARCHIVED_TASK_ERROR_MESSAGE
      );
      expect(collector.reopens()).toHaveLength(0);
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('done');
    });

    test('does not emit workflow_run_reopened when the run is already in_progress', async () => {
      const workflow = buildSimpleWorkflow(SPACE_ID, workflowManager, [
        { id: NODE_A, name: 'A', agentId: AGENT_A },
      ]);

      const run = workflowRunRepo.createRun({
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Fresh Run',
      });
      workflowRunRepo.transitionStatus(run.id, 'in_progress');

      await router.activateNode(run.id, NODE_A);
      expect(collector.reopens()).toHaveLength(0);
    });
  });

  describe('deliverMessage attribution', () => {
    test('forwards fromRole as agent:<name> when reopening via peer send_message', async () => {
      const workflow = buildSimpleWorkflow(SPACE_ID, workflowManager, [
        { id: NODE_A, name: 'A', agentId: AGENT_A },
        { id: NODE_B, name: 'B', agentId: AGENT_B },
      ]);

      const run = workflowRunRepo.createRun({
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Peer reopen attribution',
      });
      workflowRunRepo.updateStatusUnchecked(run.id, 'done');

      await router.deliverMessage(run.id, 'A', 'B', 'hello');

      const reopens = collector.reopens();
      expect(reopens).toHaveLength(1);
      expect(reopens[0].by).toBe('agent:A');
      expect(reopens[0].fromStatus).toBe('done');
      expect(reopens[0].reason).toContain('peer send_message');
      expect(reopens[0].reason).toContain('"A"');
      expect(reopens[0].reason).toContain('"B"');
    });
  });

  describe('resilience', () => {
    test('a throwing InternalEventBus subscriber does not break activation', async () => {
      const throwingBus = new InternalEventBus<DaemonInternalEventMap>();
      throwingBus.subscribe(
        'space.workflowRun.reopened',
        () => {
          throw new Error('boom');
        },
        { subscriberName: 'test-throwing-subscriber' }
      );

      const localRouter = new ChannelRouter({
        taskRepo,
        workflowRunRepo,
        workflowManager,
        agentExists: (id) => longHorizonAgentRepo.getById(id) !== null,
        channelCycleRepo,
        db,
        nodeExecutionRepo: new NodeExecutionRepository(db),
        internalEventBus: throwingBus,
      });

      const workflow = buildSimpleWorkflow(SPACE_ID, workflowManager, [
        { id: NODE_A, name: 'A', agentId: AGENT_A },
      ]);
      const run = workflowRunRepo.createRun({
        spaceId: SPACE_ID,
        workflowId: workflow.id,
        title: 'Resilient',
      });
      workflowRunRepo.updateStatusUnchecked(run.id, 'done');

      await localRouter.activateNode(run.id, NODE_A, { allowTerminalReopen: true });
      expect(workflowRunRepo.getRun(run.id)?.status).toBe('in_progress');
    });
  });
});
