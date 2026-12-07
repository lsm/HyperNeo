import type { MessageHub } from '@hyperneo/shared';
import { healthSessionCountReads } from '../../storage/repositories/health-session-count-read.ts';
import type { HealthStatus } from '@hyperneo/shared';
import type { SessionManager } from '../session-manager.ts';
import { BUILD_METADATA } from '../build-metadata.ts';
import { getDataDir } from '../data-dir.ts';
import { readDesktopAppHealth } from '../desktop/app-build.ts';
const startTime = Date.now();

export function setupSystemHandlers(
  messageHub: MessageHub,
  sessionManager: SessionManager,
  migration: () => HealthStatus['dataMigration'] = () => undefined
): void {
  messageHub.onRequest('system.health', async () => {
    const response: HealthStatus = {
      status: 'ok',
      dataMigration: migration(),
      version: BUILD_METADATA.version,
      uptime: Date.now() - startTime,
      sessions: {
        active: sessionManager.getActiveSessions(),
        total: await sessionManager
          .getDatabase()
          .gateway.call(healthSessionCountReads, 'countHumanSessions'),
      },
      desktopApp: await readDesktopAppHealth(getDataDir(), BUILD_METADATA.commit),
    };

    return response;
  });
}
