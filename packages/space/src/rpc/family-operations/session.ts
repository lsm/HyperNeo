import { Logger } from '../../../../daemon/src/lib/logger.ts';
import type { OperationDefinition } from '../../../../daemon/src/lib/operations/registry.ts';
import { McpAuditLogRepository } from '../../../../daemon/src/storage/repositories/mcp-audit-log-repository.ts';
import { createSessionOperations } from '../../session/operations.ts';
import type { SpaceFamilyContext } from './space-context.ts';

const log = new Logger('session-operations');

export function registerSpaceSessionOperations(context: SpaceFamilyContext): OperationDefinition[] {
  const { deps } = context;
  const hooks = deps.extensions.sessions;
  return createSessionOperations({
    getDatabase: () => deps.db.getDatabase(),
    getLiveSession: (sessionId) =>
      hooks.liveSession?.(sessionId) ?? deps.sessionManager.getCachedSession(sessionId),
    getSession: (sessionId) => deps.db.getSession(sessionId),
    updateSession: (sessionId, updates) => deps.db.updateSession(sessionId, updates),
    sessionSpaceId: (session) => hooks.sessionSpaceId?.(session),
    audit: (entry) => {
      try {
        new McpAuditLogRepository(deps.db.getDatabase()).createEntry({
          sessionId: entry.caller.sessionId,
          agentName: entry.caller.agentName,
          toolName: entry.toolName,
          spaceId: entry.spaceId,
          paramsSummary: JSON.stringify(entry.paramsSummary),
        });
      } catch (err) {
        log.warn('session audit write failed:', err);
      }
    },
  });
}
