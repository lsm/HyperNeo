import { describe, expect, it } from 'bun:test';
import type { Session } from '@hyperneo/shared';
import {
  createSpaceSessionRunHooks,
  taskForSession,
} from '../../../../../space/src/runtime/session-run-hooks.ts';
import type {
  DaemonInternalEventMap,
  InternalEventBus,
} from '../../../../src/lib/internal-event-bus.ts';
import type { NodeExecutionRepository } from '../../../../../space/src/storage/node-execution-repository.ts';
import type { SpaceLongHorizonAgentRepository } from '../../../../../space/src/storage/space-long-horizon-agent-repository.ts';
import type { SpaceTaskRepository } from '../../../../../space/src/storage/space-task-repository.ts';
import type { Database } from '../../../../src/storage/sqlite-compat.ts';

const task = { id: 'task-1' };

function tasks(bound: unknown, byId: unknown): SpaceTaskRepository {
  return {
    getTaskBySessionId: () => bound,
    getTask: (id: string) => (id === 'task-1' ? byId : null),
  } as unknown as SpaceTaskRepository;
}

function hooks(bound: unknown, byId: unknown) {
  return createSpaceSessionRunHooks(
    {} as Database,
    tasks(bound, byId),
    {
      getByAgentSessionId: (id: string) => (id === 's1' ? { workflowRunId: 'run-1' } : null),
    } as unknown as NodeExecutionRepository,
    {} as SpaceLongHorizonAgentRepository,
    {} as InternalEventBus<DaemonInternalEventMap>
  );
}

describe('Space session run hooks', () => {
  it('prefers the task bound to the session', () => {
    const session = { id: 's1', context: {} } as Session;
    expect(taskForSession(tasks(task, null), session)).toBe(task as never);
  });

  it('falls back to the task named in the session context', () => {
    const session = { id: 's1', context: { taskId: 'task-1' } } as Session;
    expect(taskForSession(tasks(null, task), session)).toBe(task as never);
  });

  it('returns null without a bound or named task', () => {
    expect(taskForSession(tasks(null, task), { id: 's1', context: {} } as Session)).toBeNull();
  });

  it('escalates a stalled session only with its Space, task and workflow run', async () => {
    const stalled = { attempts: 5, episode: 1 };
    const session = { id: 'other', context: { spaceId: 'space-1', taskId: 'task-1' } } as Session;
    expect(await hooks(null, null).escalateStalledRequery!(session, stalled)).toBe(false);
  });
});
