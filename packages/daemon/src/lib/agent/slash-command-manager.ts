import type { Session } from '@hyperneo/shared';
import type { QueryLike } from './query-like.ts';
import { flattenSDKSlashCommands, type SlashCommand } from '@hyperneo/shared/sdk';
import type { DaemonInternalEventMap, InternalEventBus } from '../internal-event-bus.ts';
import type { Database } from '../../storage/database.ts';
import type { Logger } from '../logger.ts';
import { getBuiltInCommandNames, visibleSlashCommandNames } from '../built-in-commands.ts';

export interface SlashCommandManagerContext {
  readonly session: Session;
  readonly db: Database;
  readonly internalEventBus: InternalEventBus<DaemonInternalEventMap>;
  readonly logger: Logger;

  readonly queryObject: QueryLike | null;
}

export class SlashCommandManager {
  private slashCommands: string[] = [];
  private commandsFetchedFromSDK = false;
  private commandsRestoredFromDb = false;
  private commandsChangedSinceInit = false;

  constructor(private ctx: SlashCommandManagerContext) {
    const stored = ctx.session.availableCommands;
    if (Array.isArray(stored) && stored.length > 0) {
      this.slashCommands = stored;
      this.commandsRestoredFromDb = true;
    }
  }

  async getSlashCommands(): Promise<string[]> {
    const { logger, queryObject } = this.ctx;
    const { toolProfile } = this.ctx.session.config;
    if (toolProfile !== 'desktop') {
      if (this.slashCommands.length === 0) {
        await this.fetchAndCache();
      } else if (!this.commandsFetchedFromSDK && !this.commandsRestoredFromDb && queryObject) {
        this.fetchAndCache().catch((e) => {
          logger.warn('Background refresh of slash commands failed:', e);
        });
      }
    }

    const commands = visibleSlashCommandNames(toolProfile, this.slashCommands);
    if (commands.length > 0) this.slashCommands = commands;
    return commands;
  }

  async updateFromInit(sdkCommands: string[]): Promise<void> {
    if (this.ctx.session.config.toolProfile === 'desktop') return;
    if (this.commandsFetchedFromSDK && !this.commandsChangedSinceInit) return;

    await this.replaceFromSdk(sdkCommands, false);
  }

  async updateFromCommandsChanged(sdkCommands: string[]): Promise<void> {
    if (this.ctx.session.config.toolProfile === 'desktop') return;
    await this.replaceFromSdk(sdkCommands, true);
  }

  private async replaceFromSdk(sdkCommands: string[], changedSinceInit: boolean): Promise<void> {
    this.slashCommands = [...new Set([...sdkCommands, ...getBuiltInCommandNames()])];
    this.commandsFetchedFromSDK = true;
    this.commandsRestoredFromDb = false;
    this.commandsChangedSinceInit = changedSinceInit;
    await this.persistAndPublish();
  }

  private async persistAndPublish(): Promise<void> {
    const { session, db, internalEventBus } = this.ctx;
    session.availableCommands = this.slashCommands;
    await db.updateSession(session.id, { availableCommands: this.slashCommands });

    await internalEventBus.publish('commands.updated', {
      sessionId: session.id,
      commands: this.slashCommands,
    });
  }

  async fetchAndCache(): Promise<void> {
    const { session, logger, queryObject } = this.ctx;
    if (session.config.toolProfile === 'desktop') return;

    if (!queryObject || typeof queryObject.supportedCommands !== 'function') {
      return;
    }

    if (this.commandsFetchedFromSDK) {
      return;
    }

    try {
      const commands = await queryObject.supportedCommands();
      const commandNames = flattenSDKSlashCommands(commands as SlashCommand[]);

      const sdkBuiltInCommands = ['clear', 'help'];
      const kaiBuiltInCommands = getBuiltInCommandNames();
      const allCommands = [
        ...new Set([...commandNames, ...sdkBuiltInCommands, ...kaiBuiltInCommands]),
      ];

      this.slashCommands = allCommands;
      this.commandsFetchedFromSDK = true;

      await this.persistAndPublish();
    } catch (error) {
      logger.warn('Failed to fetch slash commands:', error);
    }
  }
}
