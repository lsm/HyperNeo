import type { McpEnablementOverride, SessionMcpListResponse } from '@hyperneo/shared';
import { scopeChainForSession } from '../../lib/mcp/resolve-mcp-servers.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import { AppMcpServerRepository } from './app-mcp-server-repository.ts';
import { McpEnablementRepository } from './mcp-enablement-repository.ts';
import { SessionRepository } from './session-repository.ts';

export const sessionMcpListRead = defineDbOp<string, SessionMcpListResponse>({
  name: 'session.mcp.list',
  mode: 'read',
  run(db, sessionId, changes) {
    const session = new SessionRepository(db).getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    const registry = new AppMcpServerRepository(db, changes).list();
    const overrides = new McpEnablementRepository(db, changes).listForScopes(
      scopeChainForSession(session)
    );
    const sessionOverrides = new Map<string, McpEnablementOverride>();
    const spaceOverrides = new Map<string, McpEnablementOverride>();
    for (const item of overrides) {
      const scope = item.scopeType === 'session' ? sessionOverrides : spaceOverrides;
      scope.set(item.serverId, item);
    }
    return {
      entries: registry.map((server) => {
        const override = sessionOverrides.get(server.id) ?? spaceOverrides.get(server.id);
        return override
          ? { server, enabled: override.enabled, source: override.scopeType, override }
          : { server, enabled: server.enabled, source: 'registry' as const };
      }),
    };
  },
});
