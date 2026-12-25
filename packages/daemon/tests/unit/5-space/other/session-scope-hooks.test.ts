import { describe, expect, mock, test } from 'bun:test';
import type { Session, Space } from '@hyperneo/shared';
import { createSpaceScopeHooks } from '../../../../../space/src/rpc/family-operations/space';
import type { SpaceFamilyContext } from '../../../../../space/src/rpc/family-operations/space-context';

const active = { id: 'space-1', status: 'active', paused: false, stopped: false } as Space;

function agentSession(context: Session['context'] = { spaceId: 'space-1' }): Session {
  return {
    id: 'parent',
    context,
    metadata: { promptProvenance: { agentId: 'agent-1' } },
  } as Session;
}

function harness(space: Space = active, agentOwnsParent = true) {
  const addSession = mock(async () => space);
  const removeSession = mock(async () => space);
  const reattachMemberSpaceTools = mock(async () => {});
  const publish = mock(async () => {});
  const hooks = createSpaceScopeHooks({
    deps: {
      db: { getSession: () => agentSession() },
      internalEventBus: { publish },
    },
    spaceManager: { getSpace: async () => space, addSession, removeSession },
    spaceRuntimeService: { reattachMemberSpaceTools },
    spaceTaskRepo: { getTask: () => null, getTaskBySessionId: () => null },
    nodeExecutionRepo: { getByAgentSessionId: () => null, getById: () => null },
    longHorizonAgentRepo: {
      getById: () =>
        agentOwnsParent ? { spaceId: 'space-1', status: 'active', sessionId: 'parent' } : null,
    },
    hasDirectWorkerProvenance: () => false,
    resolveDirectWorker: () => null,
  } as unknown as SpaceFamilyContext);
  return { hooks, addSession, removeSession, reattachMemberSpaceTools, publish };
}

describe('Space session scope hooks', () => {
  test('copies an active Space agent session and any session outside a Space', async () => {
    expect(await harness().hooks.copyRefusal!(agentSession())).toBeNull();
    expect(await harness().hooks.copyRefusal!(agentSession({}))).toBeNull();
  });

  test('refuses to copy a Space session that is not its agent', async () => {
    expect(await harness(active, false).hooks.copyRefusal!(agentSession())).toBe(
      'Only a Space agent session can be cloned'
    );
  });

  test('refuses a copy and a report while the Space is paused', async () => {
    const { hooks } = harness({ ...active, paused: true } as Space);
    expect(await hooks.copyRefusal!(agentSession())).toBe('Space is not active: space-1');
    expect(await hooks.reportRefusal!(agentSession())).toBe('Space is not active: space-1');
  });

  test('a copy of a Space session joins the Space and gets its tools', async () => {
    const h = harness();
    await h.hooks.copied!(agentSession(), 'child');
    expect(h.addSession).toHaveBeenCalledWith('space-1', 'child');
    expect(h.reattachMemberSpaceTools).toHaveBeenCalledWith('child');
  });

  test('a removed session leaves the Space and announces it', async () => {
    const h = harness();
    await h.hooks.removed!('parent', 'space-1');
    expect(h.removeSession).toHaveBeenCalledWith('space-1', 'parent');
    expect(h.publish).toHaveBeenCalledWith('space.updated', {
      sessionId: 'global',
      spaceId: 'space-1',
      space: active,
    });
  });
});
