import { EXTENSION_SCOPE } from '../mcp/resolve-mcp-servers.ts';
import type { Database } from '../../storage/database.ts';
import {
  toolDefaultTransitions,
  type ToolDefaultTransition,
} from '../../storage/repositories/tool-default-transition.ts';

export async function writeToolDefaults(
  db: Pick<Database, 'gateway'>,
  request: ToolDefaultTransition
) {
  const result = await db.gateway.call(toolDefaultTransitions, 'apply', request);
  if (!result.ok) throw new Error(result.reason);
  return result;
}
export async function writeExtensionMcpDefault(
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
