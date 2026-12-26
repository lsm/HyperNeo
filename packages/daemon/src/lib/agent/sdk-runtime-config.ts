import type { Session, ThinkingEffort } from '@hyperneo/shared';
import type { QueryLike } from './query-like.ts';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import type { Database } from '../../storage/database.ts';
import type { Logger } from '../logger.ts';
import type { SettingsManager } from '../settings-manager.ts';
import type { ContextTracker } from './context-tracker.ts';
import { ContextFetcher } from './context-fetcher.ts';
import { DISABLE_THINKING_ENV } from './query-options-builder.ts';
import { resolveSessionContextModelInfo } from '../model-service.ts';
import { neoCompactionView } from '../neo/session-policy.ts';
import { codexSessionRefusal } from './session-engine.ts';
import { isOxapHarness } from '@hyperneo/shared/types/oxap-harnesses';

export interface SDKRuntimeConfigContext {
  readonly session: Session;
  readonly db: Database;
  readonly internalEventBus: InternalEventBus<DaemonInternalEventMap>;
  readonly settingsManager: SettingsManager;
  readonly logger: Logger;
  readonly contextTracker: ContextTracker;

  readonly queryObject: QueryLike | null;
  readonly firstMessageReceived: boolean;

  restartQuery(): Promise<{ blocked: boolean }>;
}

interface ConfigUpdateResult {
  success: boolean;
  error?: string;
}

export class SDKRuntimeConfig {
  constructor(private ctx: SDKRuntimeConfigContext) {}

  private unenforced(config: Partial<Session['config']>): ConfigUpdateResult | undefined {
    if (!isOxapHarness(this.ctx.session.config.harness)) return undefined;
    const error = codexSessionRefusal(config, false, false);
    return error ? { success: false, error } : undefined;
  }

  private async updateSetting(
    change: Partial<Session['config']>,
    source: 'thinking-tokens' | 'permission-mode',
    failure: string,
    applyLive: (query: QueryLike, save: () => Promise<void>) => Promise<void>
  ): Promise<ConfigUpdateResult> {
    const { session, db, internalEventBus, logger, queryObject, firstMessageReceived } = this.ctx;
    const refused = this.unenforced(change);
    if (refused) return refused;
    const save = async () => {
      Object.assign(session.config, change);
      await db.updateSession(session.id, { config: session.config });
    };

    try {
      if (!queryObject || !firstMessageReceived) {
        await save();
        return { success: true };
      }

      await applyLive(queryObject, save);

      await internalEventBus.publish('session.updated', {
        sessionId: session.id,
        source,
        session: { config: session.config },
      });

      return { success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(failure, error);
      return { success: false, error: errorMessage };
    }
  }

  async setMaxThinkingTokens(tokens: number | null): Promise<ConfigUpdateResult> {
    return this.updateSetting(
      { maxThinkingTokens: tokens },
      'thinking-tokens',
      'Failed to set max thinking tokens:',
      async (query, save) => {
        if (query.setMaxThinkingTokens) await query.setMaxThinkingTokens(tokens);
        await save();
      }
    );
  }

  async applyThinking(update: {
    maxThinkingTokens?: number;
    effortLevel?: ThinkingEffort;
    disableThinking?: boolean;
  }): Promise<void> {
    const { queryObject } = this.ctx;
    if (!queryObject) return;
    if (update.maxThinkingTokens !== undefined)
      await queryObject.setMaxThinkingTokens?.(update.maxThinkingTokens);
    const flags = {
      ...(update.effortLevel ? { effortLevel: update.effortLevel } : {}),
      ...(update.disableThinking === undefined
        ? {}
        : { env: { [DISABLE_THINKING_ENV]: update.disableThinking ? '1' : '0' } }),
    };
    if (Object.keys(flags).length) await queryObject.applyFlagSettings?.(flags);
  }

  async setPermissionMode(mode: string): Promise<ConfigUpdateResult> {
    return this.updateSetting(
      { permissionMode: mode as Session['config']['permissionMode'] },
      'permission-mode',
      'Failed to set permission mode:',
      async (query, save) => {
        await save();
        if (query.setPermissionMode) await query.setPermissionMode(mode);
      }
    );
  }

  async refreshContextUsage(): Promise<void> {
    const { session, internalEventBus, contextTracker, queryObject, logger } = this.ctx;
    if (!queryObject) return;

    try {
      const fetcher = new ContextFetcher(session.id);
      const { cacheKey, modelInfo } = await resolveSessionContextModelInfo(
        neoCompactionView(this.ctx.db, session)
      );
      const contextInfo = await fetcher.fetch(queryObject, modelInfo, cacheKey);
      if (!contextInfo) return;
      contextTracker.updateWithDetailedBreakdown(contextInfo);
      await internalEventBus.publish('context.updated', {
        sessionId: session.id,
        contextInfo,
      });
    } catch (error) {
      logger.warn('Failed to refresh context usage after tools update:', error);
    }
  }
}
