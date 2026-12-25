import type { SessionHooks } from '../../../daemon/src/lib/extensions/contract.ts';
import type {
  DaemonInternalEventMap,
  InternalEventBus,
} from '../../../daemon/src/lib/internal-event-bus.ts';
import type { SpaceManager } from '../managers/space-manager.ts';

export function createSpaceSessionRemoval(
  spaceManager: Pick<SpaceManager, 'removeSession'>,
  internalEventBus: Pick<InternalEventBus<DaemonInternalEventMap>, 'publish'>
): NonNullable<SessionHooks['removed']> {
  return async (sessionId, spaceId) => {
    try {
      const space = await spaceManager.removeSession(spaceId, sessionId);
      internalEventBus
        .publish('space.updated', { sessionId: 'global', spaceId, space })
        .catch(() => {});
    } catch {}
  };
}
