import type { MessageHub } from '@hyperneo/shared';
import type { SessionManager } from '../session-manager.ts';

export function registerMcpHandlers(messageHub: MessageHub, sessionManager: SessionManager): void {
  messageHub.onRequest('globalTools.getConfig', async () => {
    const config = sessionManager.getGlobalToolsConfig();
    return { config };
  });
}
