import { EXTENSION_SCOPE } from '../../../daemon/src/lib/mcp/resolve-mcp-servers.ts';
import { writeToolDefaults } from '../../../daemon/src/lib/tools/write-tool-defaults.ts';
import type {
  MessageHub,
  SpaceMcpSetEnabledRequest,
  SpaceMcpSetEnabledResponse,
  SpaceMcpClearOverrideRequest,
  SpaceMcpClearOverrideResponse,
} from '@hyperneo/shared';
import type {
  DaemonInternalEventMap,
  InternalEventBus,
} from '../../../daemon/src/lib/internal-event-bus.ts';
import type { Database } from '../../../daemon/src/storage/database.ts';
import type { SpaceManager } from '../managers/space-manager.ts';
import { Logger } from '../../../daemon/src/lib/logger.ts';

const log = new Logger('space-mcp-handlers');

function emitChanged(internalEventBus: InternalEventBus<DaemonInternalEventMap>): void {
  internalEventBus.publish('mcp.registry.changed', { sessionId: 'global' }).catch((err) => {
    log.warn('Failed to emit mcp.registry.changed:', err);
  });
}

async function assertSpaceExists(spaceManager: SpaceManager, spaceId: string): Promise<void> {
  const space = await spaceManager.getSpace(spaceId);
  if (!space) {
    throw new Error(`Space not found: ${spaceId}`);
  }
}

async function writeExtensionMcpDefault(
  db: Pick<Database, 'gateway'>,
  extensionScopeId: string,
  serverId: string,
  enabled: boolean | null
) {
  const result = await writeToolDefaults(db, {
    extensionScopeId,
    mutations:
      enabled === null
        ? [
            {
              repository: 'overrides',
              method: 'clearOverride',
              args: [EXTENSION_SCOPE, extensionScopeId, serverId],
            },
          ]
        : [
            {
              repository: 'overrides',
              method: 'setOverride',
              args: [EXTENSION_SCOPE, extensionScopeId, serverId, enabled],
            },
          ],
    edits: [{ key: `mcp:${serverId}`, selected: enabled }],
  });
  return { changed: result.changed, deleted: enabled === null && result.results[0] === true };
}

export function setupSpaceMcpHandlers(
  messageHub: MessageHub,
  internalEventBus: InternalEventBus<DaemonInternalEventMap>,
  db: Database,
  spaceManager: SpaceManager
): void {
  messageHub.onRequest('space.mcp.setEnabled', async (data) => {
    const { spaceId, serverId, enabled } = data as SpaceMcpSetEnabledRequest;
    if (!spaceId || typeof spaceId !== 'string') {
      throw new Error('spaceId is required');
    }
    if (!serverId || typeof serverId !== 'string') {
      throw new Error('serverId is required');
    }
    if (typeof enabled !== 'boolean') {
      throw new Error('enabled must be a boolean');
    }
    await assertSpaceExists(spaceManager, spaceId);

    const server = db.appMcpServers.get(serverId);
    if (!server) {
      throw new Error(`MCP server not found: ${serverId}`);
    }

    await writeExtensionMcpDefault(db, spaceId, serverId, enabled);
    emitChanged(internalEventBus);
    log.info(
      `space.mcp.setEnabled: space=${spaceId} server=${serverId} (${server.name}) enabled=${enabled}`
    );
    return { ok: true } satisfies SpaceMcpSetEnabledResponse;
  });

  messageHub.onRequest('space.mcp.clearOverride', async (data) => {
    const { spaceId, serverId } = data as SpaceMcpClearOverrideRequest;
    if (!spaceId || typeof spaceId !== 'string') {
      throw new Error('spaceId is required');
    }
    if (!serverId || typeof serverId !== 'string') {
      throw new Error('serverId is required');
    }
    await assertSpaceExists(spaceManager, spaceId);

    const cleared = await writeExtensionMcpDefault(db, spaceId, serverId, null);
    if (cleared.deleted || cleared.changed) {
      emitChanged(internalEventBus);
      log.info(`space.mcp.clearOverride: space=${spaceId} server=${serverId}`);
    }
    return { ok: true } satisfies SpaceMcpClearOverrideResponse;
  });
}
