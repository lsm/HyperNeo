import { beforeEach, afterEach, expect, test } from 'bun:test';
import type { SessionStatus } from '@hyperneo/shared';
import { Database } from '../../../../src/storage/sqlite-compat';
import { SpaceRepository } from '../../../../src/storage/repositories/space-repository';
import { SpaceTaskRepository } from '../../../../src/storage/repositories/space-task-repository';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository';
import { SpaceLongHorizonAgentRepository } from '../../../../src/storage/repositories/space-long-horizon-agent-repository';
import { createStandaloneTask } from '../../../../src/storage/tasks/create-task';
import { createSpaceTables } from '../../helpers/space-test-db';
import { createTestSession } from '../../../helpers/database';
import {
  admitSpaceTaskCaller,
  admitSpaceTaskMutation,
  resolveSpaceTaskOwner,
} from '../../../../../space/src/tasks/metadata';
import { fixtureChanges } from '../../helpers/run-db-op';

let db: Database;
let spaces: SpaceRepository;
let tasks: SpaceTaskRepository;
let sessions: SessionRepository;
let agents: SpaceLongHorizonAgentRepository;
let spaceId: string;

beforeEach(() => {
  db = new Database(':memory:');
  createSpaceTables(db);
  spaces = new SpaceRepository(db);
  spaceId = spaces.createSpace({ name: 'Space', slug: 'space', workspacePath: '/repo' }).id;
  tasks = new SpaceTaskRepository(db);
  sessions = new SessionRepository(db);
  agents = new SpaceLongHorizonAgentRepository(db);
});
afterEach(() => db.close());

function member(id: string, owner?: string, status: SessionStatus = 'active') {
  const base = createTestSession(id);
  const agent =
    owner === spaceId ? agents.create({ spaceId: owner, handle: id, sessionId: id }) : null;
  sessions.createSession(
    {
      ...base,
      workspacePath: '/repo',
      type: 'worker',
      status,
      context: owner ? { spaceId: owner } : {},
      metadata: agent
        ? {
            ...base.metadata,
            promptProvenance: { source: 'test', hash: 'h', agentId: agent.id },
          }
        : base.metadata,
    },
    { enforceWorkspaceOwnership: false }
  );
  return id;
}

function deps() {
  return { getSession: (id: string) => sessions.getSession(id), longHorizonAgentRepo: agents };
}

test('resolveSpaceTaskOwner returns null for a missing task', () => {
  expect(resolveSpaceTaskOwner(db, 'missing')).toBeNull();
});

test('resolveSpaceTaskOwner reports a standalone task', () => {
  const task = createStandaloneTask.run(db, { input: { title: 'Standalone' } }, fixtureChanges());
  expect(resolveSpaceTaskOwner(db, task.id)).toEqual({ kind: 'standalone' });
});

test('resolveSpaceTaskOwner reports a Space task', () => {
  const task = tasks.createTask({ spaceId, title: 'Owned', description: '' });
  expect(resolveSpaceTaskOwner(db, task.id)).toEqual({ kind: 'space', spaceId });
});

test('admitSpaceTaskCaller allows any caller for a standalone owner', () => {
  const owner = { kind: 'standalone' as const };
  const caller = { source: 'mcp' as const, sessionId: member('outsider', 'other-space') };
  expect(admitSpaceTaskCaller(owner, caller, deps())).toEqual({ value: true });
});

test('admitSpaceTaskCaller allows an rpc caller on a Space owner', () => {
  const owner = { kind: 'space' as const, spaceId };
  expect(admitSpaceTaskCaller(owner, { source: 'rpc' }, deps())).toEqual({ value: true });
});

test('admitSpaceTaskCaller allows an internal caller on a Space owner', () => {
  const owner = { kind: 'space' as const, spaceId };
  expect(admitSpaceTaskCaller(owner, { source: 'internal' }, deps())).toEqual({ value: true });
});

test('admitSpaceTaskCaller allows an mcp session in the owning Space', () => {
  const owner = { kind: 'space' as const, spaceId };
  const caller = { source: 'mcp' as const, sessionId: member('member', spaceId) };
  expect(admitSpaceTaskCaller(owner, caller, deps())).toEqual({ value: true });
});

test('admitSpaceTaskCaller rejects an mcp session in another Space', () => {
  const owner = { kind: 'space' as const, spaceId };
  const caller = { source: 'mcp' as const, sessionId: member('outsider', 'other-space') };
  expect(admitSpaceTaskCaller(owner, caller, deps())).toEqual({
    reason: 'Task metadata updates require a session in the owning Space',
  });
});

test('admitSpaceTaskCaller rejects an mcp caller with no session id', () => {
  const owner = { kind: 'space' as const, spaceId };
  const caller = { source: 'mcp' as const };
  expect(admitSpaceTaskCaller(owner, caller, deps())).toEqual({
    reason: 'Task metadata updates require a session in the owning Space',
  });
});

test('admitSpaceTaskCaller still reads a task for an ended session in the owning Space', () => {
  const owner = { kind: 'space' as const, spaceId };
  const caller = { source: 'mcp' as const, sessionId: member('stale', spaceId, 'ended') };
  expect(admitSpaceTaskCaller(owner, caller, deps())).toEqual({ value: true });
});

test.each(['ended', 'archived', 'paused', 'pending_worktree_choice'] as const)(
  'admitSpaceTaskMutation rejects a %s session in the owning Space',
  (status) => {
    const owner = { kind: 'space' as const, spaceId };
    const caller = { source: 'mcp' as const, sessionId: member(status, spaceId, status) };
    expect(admitSpaceTaskMutation(owner, caller, deps())).toEqual({
      reason: 'Task mutations require an active session in the owning Space',
    });
  }
);

test('admitSpaceTaskMutation allows an active mcp session in the owning Space', () => {
  const owner = { kind: 'space' as const, spaceId };
  const caller = { source: 'mcp' as const, sessionId: member('member', spaceId) };
  expect(admitSpaceTaskMutation(owner, caller, deps())).toEqual({ value: true });
});

test.each(['rpc', 'internal'] as const)(
  'admitSpaceTaskMutation allows a trusted %s caller without a session',
  (source) => {
    const owner = { kind: 'space' as const, spaceId };
    expect(admitSpaceTaskMutation(owner, { source }, deps())).toEqual({ value: true });
  }
);

test('admitSpaceTaskMutation keeps standalone tasks open to an ended session', () => {
  const owner = { kind: 'standalone' as const };
  const caller = { source: 'mcp' as const, sessionId: member('stale-solo', undefined, 'ended') };
  expect(admitSpaceTaskMutation(owner, caller, deps())).toEqual({ value: true });
});

test('admitSpaceTaskMutation reports scope before liveness for another Space', () => {
  const owner = { kind: 'space' as const, spaceId };
  const caller = { source: 'mcp' as const, sessionId: member('outsider-ended', 'other', 'ended') };
  expect(admitSpaceTaskMutation(owner, caller, deps())).toEqual({
    reason: 'Task metadata updates require a session in the owning Space',
  });
});
