import { describe, expect, mock, test } from 'bun:test';
import type { Session, Space } from '@hyperneo/shared';
import { createSpaceScopeHooks } from '../../../../../space/src/rpc/family-operations/space';
import type { SpaceFamilyContext } from '../../../../../space/src/rpc/family-operations/space-context';

const active = { id: 'space-1', status: 'active', paused: false, stopped: false } as Space;

function agentSession(context: Session['context'] = { spaceId: 'space-1' }): Session {
  return { id: 'parent', context } as Session;
}

function harness(space: Space = active) {
  const removeSession = mock(async () => space);
  const publish = mock(async () => {});
  const hooks = createSpaceScopeHooks({
    deps: {
      db: { getSession: () => agentSession() },
      internalEventBus: { publish },
    },
    spaceManager: { removeSession },
  } as unknown as SpaceFamilyContext);
  return { hooks, removeSession, publish };
}

describe('Space session scope hooks', () => {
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
