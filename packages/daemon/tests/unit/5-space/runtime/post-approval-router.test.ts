import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';
import { runMigrations } from '../../../../src/storage/schema/index.ts';
import { SpaceTaskRepository } from '../../../../src/storage/repositories/space-task-repository.ts';
import { SpawnSupersededError } from '../../../../../space/src/workflows/node-execution-validation.ts';
import { TransientSpawnError } from '../../../../../space/src/session/transient-spawn-error.ts';
import {
  mapPostApprovalDispatchWarning,
  selectFirstDispatchablePostApprovalRoute,
} from '../../../../../space/src/workflows/post-approval-route-selection.ts';
import { PostApprovalRouter } from '../../../../../space/src/workflows/post-approval-router.ts';
import type { SpaceTask, SpaceWorkflow } from '@hyperneo/shared';
import { writeSpaceTaskOn } from '../../helpers/run-db-op';

const SPACE_ID = 'space-par-test';

function makeDb(): BunDatabase {
  const db = new BunDatabase(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db, () => {});
  db.prepare(
    `INSERT INTO spaces (id, workspace_path, name, description, background_context, instructions,
     allowed_models, session_ids, slug, status, created_at, updated_at)
     VALUES (?, '/tmp/ws', ?, '', '', '', '[]', '[]', ?, 'active', ?, ?)`
  ).run(SPACE_ID, `Space ${SPACE_ID}`, SPACE_ID, Date.now(), Date.now());
  return db;
}

function makeApprovedTask(taskRepo: SpaceTaskRepository): SpaceTask {
  const task = taskRepo.createTask({
    spaceId: SPACE_ID,
    title: 'Ship it',
    description: 'Do the thing',
    status: 'in_progress',
  });
  const approved = taskRepo.updateTask(task.id, {
    status: 'approved',
    approvalSource: 'agent',
    approvedAt: Date.now(),
  });
  if (!approved) throw new Error('failed to seed approved task');
  return approved;
}

function stubWorkflow(overrides: Partial<SpaceWorkflow> = {}): SpaceWorkflow {
  return {
    id: 'wf-1',
    spaceId: SPACE_ID,
    name: 'Test WF',
    description: '',
    version: 1,
    completionAutonomyLevel: 3,
    startNodeId: 'n1',
    endNodeId: 'n1',
    nodes: [],
    channels: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  } as SpaceWorkflow;
}

interface Delegates {
  spawned: Array<{ taskId: string; targetAgent: string; kickoffMessage: string }>;
  spawner: {
    spawnPostApprovalSubSession: (args: {
      task: SpaceTask;
      workflow: SpaceWorkflow;
      targetAgent: string;
      kickoffMessage: string;
    }) => Promise<{ sessionId: string }>;
  };
  liveness: { isSessionAlive: (id: string) => boolean };
  aliveSessions: Set<string>;
}

function makeDelegates(): Delegates {
  const d: Delegates = {
    spawned: [],
    aliveSessions: new Set(),
    spawner: {
      async spawnPostApprovalSubSession(args) {
        const sessionId = `spawned-session-${d.spawned.length + 1}`;
        d.spawned.push({
          taskId: args.task.id,
          targetAgent: args.targetAgent,
          kickoffMessage: args.kickoffMessage,
        });
        d.aliveSessions.add(sessionId);
        return { sessionId };
      },
    },
    liveness: {
      isSessionAlive(id: string) {
        return d.aliveSessions.has(id);
      },
    },
  };
  return d;
}

describe('PostApprovalRouter.route', () => {
  let db: BunDatabase;
  let taskRepo: SpaceTaskRepository;

  beforeEach(() => {
    db = makeDb();
    taskRepo = new SpaceTaskRepository(db);
  });
  afterEach(() => {
    db.close();
  });

  test('no postApproval → closes task directly (done)', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const result = await router.route(task, stubWorkflow(), {
      approvalSource: 'agent',
      spaceId: SPACE_ID,
    });

    expect(result.mode).toBe('no-route');
    if (result.mode === 'no-route') {
      expect(result.taskStatus).toBe('done');
    }
    const final = taskRepo.getTask(task.id);
    expect(final?.status).toBe('done');
    expect(delegates.spawned).toHaveLength(0);
  });

  test('a superseded spawn maps to a benign skipped route — task stays approved for a later tick (PR #2770 review)', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const throwingSpawner = {
      spawnPostApprovalSubSession: () => {
        throw new SpawnSupersededError('exec-post-approval', 'fresh-create-bind');
      },
    };
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: throwingSpawner,
      livenessProbe: delegates.liveness,
    });

    const workflow = stubWorkflow({
      postApproval: {
        targetAgent: 'deployer',
        instructions: 'Deploy {{task_title}} now.',
      },
    });

    const result = await router.route(task, workflow, {
      approvalSource: 'agent',
      task_title: task.title,
      spaceId: SPACE_ID,
    });

    expect(result.mode).toBe('skipped');
    if (result.mode === 'skipped') {
      expect(result.reason).toContain('superseded');
    }
    expect(taskRepo.getTask(task.id)?.status).toBe('approved');
    expect(taskRepo.getTask(task.id)?.postApprovalBlockedReason).toContain('superseded');
  });

  test('targetAgent pointing at node agent → spawn sub-session + stamp', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const workflow = stubWorkflow({
      postApproval: {
        targetAgent: 'deployer',
        instructions: 'Deploy {{task_title}} now.',
      },
    });
    const before = Date.now();
    const result = await router.route(task, workflow, {
      approvalSource: 'agent',
      task_title: task.title,
    });
    const after = Date.now();

    expect(result.mode).toBe('spawn');
    expect(delegates.spawned).toHaveLength(1);
    expect(delegates.spawned[0].targetAgent).toBe('deployer');
    expect(delegates.spawned[0].kickoffMessage).toContain(task.title ?? '');
    expect(delegates.spawned[0].kickoffMessage).toContain(
      'invoke(name="task.transition", input={ taskId: "<task id>", status: "done" })'
    );
    expect(delegates.spawned[0].kickoffMessage).toContain('Do NOT call `task.approve`');
    expect(delegates.spawned[0].kickoffMessage).not.toContain('request_human_input');
    expect(delegates.spawned[0].kickoffMessage).toMatch(/NON-result artifact/);
    expect(delegates.spawned[0].kickoffMessage).toContain('shape:"note", kind:"blocked"');

    const final = taskRepo.getTask(task.id);
    expect(final?.postApprovalSessionId).toBe('spawned-session-1');
    expect(final?.postApprovalStartedAt).toBeGreaterThanOrEqual(before);
    expect(final?.postApprovalStartedAt).toBeLessThanOrEqual(after);
    expect(final?.status).toBe('approved');
  });

  test('node-level postApproval on submitting node overrides legacy workflow route', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const workflow = stubWorkflow({
      startNodeId: 'n1',
      endNodeId: 'n2',
      postApproval: {
        targetAgent: 'legacy',
        instructions: 'Legacy route should not run.',
      },
      nodes: [
        {
          id: 'n1',
          name: 'Build',
          agents: [{ agentId: 'coder-id', name: 'coder' }],
        },
        {
          id: 'n2',
          name: 'Review',
          agents: [{ agentId: 'reviewer-id', name: 'reviewer' }],
          postApproval: {
            targetAgent: 'reviewer',
            instructions: 'Merge {{task_title}}.',
          },
        },
      ],
    });

    const result = await router.route({ ...task, postApprovalSourceNodeId: 'n2' }, workflow, {
      approvalSource: 'agent',
      task_title: task.title,
    });

    expect(result.mode).toBe('spawn');
    expect(delegates.spawned).toHaveLength(1);
    expect(delegates.spawned[0].targetAgent).toBe('reviewer');
    expect(delegates.spawned[0].kickoffMessage).toContain('Merge Ship it.');
    expect(delegates.spawned[0].kickoffMessage).not.toContain('Legacy route');
    const final = taskRepo.getTask(task.id);
    expect(final?.pendingCompletionSubmittedByNodeId).toBeNull();
  });

  test('postApproval on any node fires on approval regardless of submitting node (fan-out)', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const workflow = stubWorkflow({
      startNodeId: 'n1',
      endNodeId: 'n2',
      nodes: [
        {
          id: 'n1',
          name: 'Standalone',
          agents: [{ agentId: 'coder-id', name: 'coder' }],
        },
        {
          id: 'n2',
          name: 'Review',
          agents: [{ agentId: 'reviewer-id', name: 'reviewer' }],
          postApproval: {
            targetAgent: 'reviewer',
            instructions: 'Merge {{task_title}}.',
          },
        },
      ],
    });

    const result = await router.route({ ...task, postApprovalSourceNodeId: 'n1' }, workflow, {
      approvalSource: 'human',
      task_title: task.title,
    });

    expect(result.mode).toBe('spawn');
    expect(delegates.spawned).toHaveLength(1);
    expect(delegates.spawned[0].targetAgent).toBe('reviewer');
    expect(delegates.spawned[0].kickoffMessage).toContain('Merge Ship it.');
    const final = taskRepo.getTask(task.id);
    expect(final?.status).toBe('approved');
  });

  test('multi-route degrades to single dispatch: only the first declared route fires', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const workflow = stubWorkflow({
      startNodeId: 'n1',
      endNodeId: 'n1',
      nodes: [
        {
          id: 'n1',
          name: 'Build',
          agents: [{ agentId: 'coder-id', name: 'coder' }],
          postApproval: { targetAgent: 'coder', instructions: 'Tag release.' },
        },
        {
          id: 'n2',
          name: 'Merge',
          agents: [{ agentId: 'merger-id', name: 'merger' }],
          postApproval: { targetAgent: 'merger', instructions: 'Merge PR.' },
        },
      ],
    });

    const result = await router.route(task, workflow, { approvalSource: 'agent' });

    expect(result.mode).toBe('spawn');
    expect(delegates.spawned).toHaveLength(1);
    expect(delegates.spawned[0].targetAgent).toBe('coder');
    expect(delegates.spawned[0].kickoffMessage).toContain('Tag release.');
    const final = taskRepo.getTask(task.id);
    expect(final?.postApprovalSessionId).toBe('spawned-session-1');
  });

  test('already-routed (live session) → no re-spawn', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, {
      postApprovalSessionId: 'session-alive-1',
    });
    const updated = taskRepo.getTask(task.id);
    expect(updated?.postApprovalSessionId).toBe('session-alive-1');

    const delegates = makeDelegates();
    delegates.aliveSessions.add('session-alive-1');

    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const workflow = stubWorkflow({
      postApproval: { targetAgent: 'deployer', instructions: 'deploy it' },
    });

    const result = await router.route({ ...updated! }, workflow, { approvalSource: 'agent' });

    expect(result.mode).toBe('already-routed');
    if (result.mode === 'already-routed') {
      expect(result.postApprovalSessionId).toBe('session-alive-1');
    }
    expect(delegates.spawned).toHaveLength(0);
  });

  test('stale postApprovalSessionId (dead session) → re-spawns', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, { postApprovalSessionId: 'session-dead-1' });
    const updated = taskRepo.getTask(task.id)!;

    const delegates = makeDelegates();

    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const workflow = stubWorkflow({
      postApproval: { targetAgent: 'deployer', instructions: 'retry deploy' },
    });

    const result = await router.route({ ...updated }, workflow, { approvalSource: 'agent' });
    expect(result.mode).toBe('spawn');
    expect(delegates.spawned).toHaveLength(1);
  });

  test('empty instructions on spawn path → skipped and clears pending completion state', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, {
      pendingCheckpointType: 'task_completion',
      pendingCompletionSubmittedByNodeId: 'validation-node',
      pendingCompletionSubmittedAt: Date.now(),
      pendingCompletionReason: 'needs approval',
    });
    const updated = taskRepo.getTask(task.id)!;
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const result = await router.route(
      updated,
      stubWorkflow({ postApproval: { targetAgent: 'deployer', instructions: '' } }),
      { approvalSource: 'agent' }
    );
    expect(result.mode).toBe('skipped');
    expect(delegates.spawned).toHaveLength(0);
    const final = taskRepo.getTask(task.id);
    expect(final?.pendingCheckpointType).toBeNull();
    expect(final?.pendingCompletionSubmittedByNodeId).toBeNull();
  });

  test('unresolved {{pr_url}} → skipped, nothing spawned, reason recorded', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const result = await router.route(
      task,
      stubWorkflow({
        postApproval: {
          targetAgent: 'deployer',
          instructions: 'You implemented PR {{pr_url}}; run gh pr view {{pr_url}}.',
        },
      }),
      { approvalSource: 'human', task_id: task.id }
    );

    expect(result.mode).toBe('skipped');
    expect(delegates.spawned).toHaveLength(0);
    expect(taskRepo.getTask(task.id)?.postApprovalBlockedReason).toContain('pr_url');
  });

  test('a resolved {{pr_url}} still dispatches, so the gate keys on the value not the token', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const result = await router.route(
      task,
      stubWorkflow({
        postApproval: { targetAgent: 'deployer', instructions: 'Merge {{pr_url}} now.' },
      }),
      { approvalSource: 'human', task_id: task.id, pr_url: 'https://github.com/o/r/pull/7' }
    );

    expect(result.mode).toBe('spawn');
    expect(delegates.spawned).toHaveLength(1);
    expect(delegates.spawned[0]?.kickoffMessage).toContain('https://github.com/o/r/pull/7');
    expect(delegates.spawned[0]?.kickoffMessage).not.toContain('{{');
  });

  test('task not in approved → skipped', async () => {
    const task = taskRepo.createTask({
      spaceId: SPACE_ID,
      title: 'T',
      description: '',
      status: 'in_progress',
    });
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });
    const result = await router.route(task, stubWorkflow(), { approvalSource: 'agent' });
    expect(result.mode).toBe('skipped');
  });

  test('legacy task-agent target → filtered out, task closes (no-route, no spawn)', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, {
      pendingCheckpointType: 'task_completion',
      pendingCompletionSubmittedByNodeId: 'validation-node',
      pendingCompletionSubmittedAt: Date.now(),
      pendingCompletionReason: 'needs approval',
    });
    const updated = taskRepo.getTask(task.id)!;
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
    });

    const workflow = stubWorkflow({
      postApproval: {
        targetAgent: 'task-agent',
        instructions: 'Deploy task {{task_id}} to production.',
      },
    });
    const result = await router.route(updated, workflow, {
      approvalSource: 'agent',
      spaceId: SPACE_ID,
      autonomyLevel: 4,
      task_id: task.id,
    });

    expect(result.mode).toBe('no-route');
    expect(delegates.spawned).toHaveLength(0);
    const final = taskRepo.getTask(task.id);
    expect(final?.status).toBe('done');
  });
});

describe('mapPostApprovalDispatchWarning', () => {
  test('always states the approval was recorded', () => {
    for (const detail of ['user interrupted', 'spawn failed: ENOTFOUND', '']) {
      expect(mapPostApprovalDispatchWarning(detail)).toContain('Approval recorded');
      expect(mapPostApprovalDispatchWarning(detail)).toContain('The task is approved');
    }
  });

  test('frames SDK interrupt/abort/cancel signatures distinctly from generic errors', () => {
    expect(mapPostApprovalDispatchWarning('user interrupted')).toContain('was interrupted');
    expect(mapPostApprovalDispatchWarning('Request was aborted by the user')).toContain(
      'was interrupted'
    );
    const generic = mapPostApprovalDispatchWarning('spawn failed: ENOTFOUND');
    expect(generic).toContain('hit an error');
    expect(generic).toContain('ENOTFOUND');
    expect(generic).not.toContain('was interrupted');
  });
});

describe('PostApprovalRouter.route — routing CAS', () => {
  let db: BunDatabase;
  let taskRepo: SpaceTaskRepository;

  beforeEach(() => {
    db = makeDb();
    taskRepo = new SpaceTaskRepository(db);
  });
  afterEach(() => {
    db.close();
  });

  function routedWorkflow(): SpaceWorkflow {
    return stubWorkflow({
      postApproval: { targetAgent: 'deployer', instructions: 'Deploy {{task_title}}.' },
    });
  }

  function seedReparentTargetRun(): void {
    db.prepare(
      `INSERT INTO space_workflows (id, space_id, name, created_at, updated_at)
       VALUES ('wf-cas', ?, 'CAS WF', ?, ?)`
    ).run(SPACE_ID, Date.now(), Date.now());
    db.prepare(
      `INSERT INTO space_workflow_runs (id, space_id, workflow_id, title, status, created_at, updated_at)
       VALUES ('run-other', ?, 'wf-cas', 'Other run', 'done', ?, ?)`
    ).run(SPACE_ID, Date.now(), Date.now());
  }

  test('cancels the spawned worker and skips when the task re-parented mid-spawn', async () => {
    const task = makeApprovedTask(taskRepo);
    seedReparentTargetRun();
    const cancelled: string[] = [];
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: {
        spawnPostApprovalSubSession: async (args) => {
          taskRepo.updateTask(args.task.id, { workflowRunId: 'run-other' });
          return delegates.spawner.spawnPostApprovalSubSession(args);
        },
      },
      livenessProbe: delegates.liveness,
      cancelSpawnedWorker: (sessionId) => cancelled.push(sessionId),
    });

    const result = await router.route(task, routedWorkflow(), {
      approvalSource: 'agent',
      task_title: task.title,
    });

    expect(result.mode).toBe('skipped');
    if (result.mode === 'skipped') {
      expect(result.reason).toContain('lost the conditional write');
    }
    expect(cancelled).toEqual(['spawned-session-1']);
    const final = taskRepo.getTask(task.id);
    expect(final?.postApprovalSessionId).toBeNull();
    expect(final?.postApprovalBlockedReason).toBeNull();
  });

  test('cancels the spawned worker when the task went terminal mid-spawn', async () => {
    const task = makeApprovedTask(taskRepo);
    const cancelled: string[] = [];
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: {
        spawnPostApprovalSubSession: async (args) => {
          taskRepo.updateTask(args.task.id, { status: 'done' });
          return delegates.spawner.spawnPostApprovalSubSession(args);
        },
      },
      livenessProbe: delegates.liveness,
      cancelSpawnedWorker: (sessionId) => cancelled.push(sessionId),
    });

    const result = await router.route(task, routedWorkflow(), {
      approvalSource: 'agent',
      task_title: task.title,
    });

    expect(result.mode).toBe('skipped');
    expect(cancelled).toEqual(['spawned-session-1']);
    expect(taskRepo.getTask(task.id)?.postApprovalSessionId).toBeNull();
  });

  test('a live recorded pointer off the route slot is treated as stale and re-dispatched', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, { postApprovalSessionId: 'coder-exec-session' });
    const updated = taskRepo.getTask(task.id)!;
    const delegates = makeDelegates();
    delegates.aliveSessions.add('coder-exec-session');
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
      validateRecordedPointer: ({ sessionId, routeNodeId, routeAgentName }) =>
        sessionId === 'worker-on-slot' && routeNodeId === null && routeAgentName === 'deployer',
    });

    const result = await router.route(updated, routedWorkflow(), {
      approvalSource: 'agent',
      task_title: 'T',
    });

    expect(result.mode).toBe('spawn');
    expect(delegates.spawned).toHaveLength(1);
    expect(taskRepo.getTask(task.id)?.postApprovalSessionId).toBe('spawned-session-1');
  });

  test('a live recorded pointer on the route slot stays already-routed', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, { postApprovalSessionId: 'worker-on-slot' });
    const updated = taskRepo.getTask(task.id)!;
    const delegates = makeDelegates();
    delegates.aliveSessions.add('worker-on-slot');
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
      validateRecordedPointer: ({ sessionId }) => sessionId === 'worker-on-slot',
    });

    const result = await router.route(updated, routedWorkflow(), {
      approvalSource: 'agent',
      task_title: 'T',
    });

    expect(result.mode).toBe('already-routed');
    expect(delegates.spawned).toHaveLength(0);
  });

  test('selectFirstDispatchablePostApprovalRoute resolves the node owning the target agent', () => {
    const workflow = stubWorkflow({
      nodes: [
        {
          id: 'n-declare',
          name: 'Reviewer',
          agents: [{ agentId: 'reviewer-id', name: 'reviewer' }],
          postApproval: { targetAgent: 'deployer', instructions: 'Deploy.' },
        },
        {
          id: 'n-own',
          name: 'Deploy',
          agents: [{ agentId: 'deployer-id', name: 'deployer' }],
        },
      ],
    });
    const selected = selectFirstDispatchablePostApprovalRoute(workflow);
    expect(selected?.route.targetAgent).toBe('deployer');
    expect(selected?.nodeId).toBe('n-own');
  });

  test('selectFirstDispatchablePostApprovalRoute falls back to the declaring node when no node owns the agent', () => {
    const workflow = stubWorkflow({
      postApproval: { targetAgent: 'ghost', instructions: 'Nope.' },
      nodes: [
        {
          id: 'n1',
          name: 'Build',
          agents: [{ agentId: 'coder-id', name: 'coder' }],
        },
      ],
    });
    const selected = selectFirstDispatchablePostApprovalRoute(workflow);
    expect(selected?.route.targetAgent).toBe('ghost');
    expect(selected?.nodeId).toBeNull();
  });
});

describe('PostApprovalRouter.route — replacement and failure-write guards', () => {
  let db: BunDatabase;
  let taskRepo: SpaceTaskRepository;

  beforeEach(() => {
    db = makeDb();
    taskRepo = new SpaceTaskRepository(db);
  });
  afterEach(() => {
    db.close();
  });

  test('cancels the stale off-route worker after the replacement routing wins', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, { postApprovalSessionId: 'stale-off-route' });
    const updated = taskRepo.getTask(task.id)!;
    const cancelled: string[] = [];
    const delegates = makeDelegates();
    delegates.aliveSessions.add('stale-off-route');
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
      validateRecordedPointer: ({ sessionId }) => sessionId === 'worker-on-slot',
      cancelSpawnedWorker: (sessionId) => cancelled.push(sessionId),
    });
    const workflow = stubWorkflow({
      postApproval: { targetAgent: 'deployer', instructions: 'Deploy.' },
    });

    const result = await router.route(updated, workflow, { approvalSource: 'agent' });

    expect(result.mode).toBe('spawn');
    expect(cancelled).toEqual(['stale-off-route']);
    expect(taskRepo.getTask(task.id)?.postApprovalSessionId).toBe('spawned-session-1');
  });

  test('does not cancel the stale worker when the replacement CAS loses', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, { postApprovalSessionId: 'stale-off-route' });
    const updated = taskRepo.getTask(task.id)!;
    const cancelled: string[] = [];
    const delegates = makeDelegates();
    delegates.aliveSessions.add('stale-off-route');
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: {
        spawnPostApprovalSubSession: async (args) => {
          taskRepo.updateTask(args.task.id, { status: 'done' });
          return delegates.spawner.spawnPostApprovalSubSession(args);
        },
      },
      livenessProbe: delegates.liveness,
      validateRecordedPointer: () => false,
      cancelSpawnedWorker: (sessionId) => cancelled.push(sessionId),
    });
    const workflow = stubWorkflow({
      postApproval: { targetAgent: 'deployer', instructions: 'Deploy.' },
    });

    const result = await router.route(updated, workflow, { approvalSource: 'agent' });

    expect(result.mode).toBe('skipped');
    expect(cancelled).toEqual(['spawned-session-1']);
  });

  test('a transient spawn failure does not stamp the blocked reason after the task re-parented', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, { postApprovalBlockedReason: 'original-block' });
    db.prepare(
      `INSERT INTO space_workflows (id, space_id, name, created_at, updated_at)
       VALUES ('wf-guard', ?, 'Guard WF', ?, ?)`
    ).run(SPACE_ID, Date.now(), Date.now());
    db.prepare(
      `INSERT INTO space_workflow_runs (id, space_id, workflow_id, title, status, created_at, updated_at)
       VALUES ('run-moved', ?, 'wf-guard', 'Moved run', 'done', ?, ?)`
    ).run(SPACE_ID, Date.now(), Date.now());
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: {
        spawnPostApprovalSubSession: async (args) => {
          taskRepo.updateTask(args.task.id, { workflowRunId: 'run-moved' });
          throw new TransientSpawnError('spawn deferred: model pool busy');
        },
      },
      livenessProbe: delegates.liveness,
    });
    const workflow = stubWorkflow({
      postApproval: { targetAgent: 'deployer', instructions: 'Deploy.' },
    });

    const result = await router.route(task, workflow, { approvalSource: 'agent' });

    expect(result.mode).toBe('skipped');
    expect(taskRepo.getTask(task.id)?.postApprovalBlockedReason).toBe('original-block');
  });

  test('a transient spawn failure stamps the blocked reason while the approval generation holds', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: {
        spawnPostApprovalSubSession: async () => {
          throw new TransientSpawnError('spawn deferred: model pool busy');
        },
      },
      livenessProbe: delegates.liveness,
    });
    const workflow = stubWorkflow({
      postApproval: { targetAgent: 'deployer', instructions: 'Deploy.' },
    });

    const result = await router.route(task, workflow, { approvalSource: 'agent' });

    expect(result.mode).toBe('skipped');
    expect(taskRepo.getTask(task.id)?.postApprovalBlockedReason).toContain('deferred');
  });
});

describe('PostApprovalRouter.route — cycle-3 race guards', () => {
  let db: BunDatabase;
  let taskRepo: SpaceTaskRepository;

  beforeEach(() => {
    db = makeDb();
    taskRepo = new SpaceTaskRepository(db);
  });
  afterEach(() => {
    db.close();
  });

  function routedWorkflow(): SpaceWorkflow {
    return stubWorkflow({
      postApproval: { targetAgent: 'deployer', instructions: 'Deploy.' },
    });
  }

  test('does not cancel a reused session the concurrent winner recorded', async () => {
    const task = makeApprovedTask(taskRepo);
    const cancelled: string[] = [];
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: {
        spawnPostApprovalSubSession: async (args) => {
          const spawned = await delegates.spawner.spawnPostApprovalSubSession(args);
          taskRepo.updateTask(args.task.id, { postApprovalSessionId: spawned.sessionId });
          return spawned;
        },
      },
      livenessProbe: delegates.liveness,
      cancelSpawnedWorker: (sessionId) => cancelled.push(sessionId),
    });

    const result = await router.route(task, routedWorkflow(), { approvalSource: 'agent' });

    expect(result.mode).toBe('skipped');
    expect(cancelled).toEqual([]);
    expect(taskRepo.getTask(task.id)?.postApprovalSessionId).toBe('spawned-session-1');
  });

  test('an accepted live route clears a stale blocked marker', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, {
      postApprovalSessionId: 'worker-on-slot',
      postApprovalBlockedReason: 'previously blocked',
    });
    const updated = taskRepo.getTask(task.id)!;
    const delegates = makeDelegates();
    delegates.aliveSessions.add('worker-on-slot');
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
      validateRecordedPointer: ({ sessionId }) => sessionId === 'worker-on-slot',
    });

    const result = await router.route(updated, routedWorkflow(), {
      approvalSource: 'agent',
      task_title: 'T',
    });

    expect(result.mode).toBe('already-routed');
    expect(taskRepo.getTask(task.id)?.postApprovalBlockedReason).toBeNull();
  });

  test('a losing transient failure does not stamp blocked after a concurrent routing won', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: {
        spawnPostApprovalSubSession: async (args) => {
          taskRepo.casPostApprovalRouting(
            args.task.id,
            {
              workflowRunId: args.task.workflowRunId ?? null,
              approvedAt: args.task.approvedAt ?? null,
              priorPostApprovalSessionId: null,
            },
            { postApprovalSessionId: 'winner-session', postApprovalStartedAt: Date.now() }
          );
          throw new TransientSpawnError('spawn deferred: model pool busy');
        },
      },
      livenessProbe: delegates.liveness,
    });

    const result = await router.route(task, routedWorkflow(), { approvalSource: 'agent' });

    expect(result.mode).toBe('skipped');
    expect(taskRepo.getTask(task.id)?.postApprovalBlockedReason).toBeNull();
    expect(taskRepo.getTask(task.id)?.postApprovalSessionId).toBe('winner-session');
  });

  test('a stale superseded error does not erase a newer approval checkpoint', async () => {
    const task = makeApprovedTask(taskRepo);
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: {
        spawnPostApprovalSubSession: async (args) => {
          taskRepo.updateTask(args.task.id, {
            approvedAt: Date.now() + 5000,
            pendingCheckpointType: 'task_completion',
            pendingCompletionSubmittedByNodeId: 'new-review-node',
          });
          throw new SpawnSupersededError('exec-post-approval', 'fresh-create-bind');
        },
      },
      livenessProbe: delegates.liveness,
    });

    const result = await router.route(task, routedWorkflow(), { approvalSource: 'agent' });

    expect(result.mode).toBe('skipped');
    const final = taskRepo.getTask(task.id);
    expect(final?.pendingCheckpointType).toBe('task_completion');
    expect(final?.pendingCompletionSubmittedByNodeId).toBe('new-review-node');
  });
});

describe('PostApprovalRouter.route — cycle-13 guards', () => {
  let db: BunDatabase;
  let taskRepo: SpaceTaskRepository;

  beforeEach(() => {
    db = makeDb();
    taskRepo = new SpaceTaskRepository(db);
  });
  afterEach(() => {
    db.close();
  });

  test('selectFirstDispatchablePostApprovalRoute resolves the slot name for agentId targets', () => {
    const workflow = stubWorkflow({
      nodes: [
        {
          id: 'n1',
          name: 'Deploy',
          agents: [{ agentId: 'deployer-id', name: 'deployer' }],
          postApproval: { targetAgent: 'deployer-id', instructions: 'Deploy.' },
        },
      ],
    });
    const selected = selectFirstDispatchablePostApprovalRoute(workflow);
    expect(selected?.nodeId).toBe('n1');
    expect(selected?.agentName).toBe('deployer');
  });

  test('no-route completion cancels a retained post-approval worker', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, {
      postApprovalSessionId: 'retained-worker',
      postApprovalStartedAt: 99,
    });
    const updated = taskRepo.getTask(task.id)!;
    const cancelled: string[] = [];
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
      cancelSpawnedWorker: (sessionId) => cancelled.push(sessionId),
      ownsRecordedPointer: () => true,
    });

    const result = await router.route(updated, stubWorkflow(), { approvalSource: 'agent' });

    expect(result.mode).toBe('no-route');
    expect(cancelled).toEqual(['retained-worker']);
    const final = taskRepo.getTask(task.id);
    expect(final?.status).toBe('done');
    expect(final?.postApprovalSessionId).toBeNull();
  });
});

describe('PostApprovalRouter.route — pointer ownership before cancel', () => {
  let db: BunDatabase;
  let taskRepo: SpaceTaskRepository;

  beforeEach(() => {
    db = makeDb();
    taskRepo = new SpaceTaskRepository(db);
  });
  afterEach(() => {
    db.close();
  });

  test('no-route completion spares a pointer owned by another task', async () => {
    const task = makeApprovedTask(taskRepo);
    taskRepo.updateTask(task.id, {
      postApprovalSessionId: 'foreign-worker',
      postApprovalStartedAt: 99,
    });
    const updated = taskRepo.getTask(task.id)!;
    const cancelled: string[] = [];
    const delegates = makeDelegates();
    const router = new PostApprovalRouter({
      taskRepo,
      writeTask: writeSpaceTaskOn(db),
      spawner: delegates.spawner,
      livenessProbe: delegates.liveness,
      cancelSpawnedWorker: (sessionId) => cancelled.push(sessionId),
      ownsRecordedPointer: ({ taskId }) => taskId === 'some-other-task',
    });

    const result = await router.route(updated, stubWorkflow(), { approvalSource: 'agent' });

    expect(result.mode).toBe('no-route');
    expect(cancelled).toEqual([]);
    expect(taskRepo.getTask(task.id)?.postApprovalSessionId).toBeNull();
  });
});
