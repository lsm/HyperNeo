import {
  globalSettingsWrites,
  type GlobalSettingsCommit,
  type GlobalSettingsRollback,
} from '../storage/repositories/global-settings-writes.ts';
import { readFile, mkdir, stat, open, rename, unlink, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import type { GlobalSettings, VoiceSettings } from '@hyperneo/shared';

import type { Database } from '../storage/database.ts';
import { Logger } from './logger.ts';
import { queueSettingsWrite, resolveSettingsTarget } from './settings-target.ts';
import { runLagPhase } from './event-loop-activity.ts';

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};

export class SettingsManager {
  private logger = new Logger('SettingsManager');

  constructor(
    private db: Database,
    private workspacePath?: string
  ) {}

  getGlobalSettings(): GlobalSettings {
    return this.db.getGlobalSettings();
  }

  updateGlobalSettings(updates: Partial<GlobalSettings>): GlobalSettings {
    return this.db.updateGlobalSettings(updates);
  }

  saveGlobalSettings(settings: GlobalSettings): void {
    this.db.saveGlobalSettings(settings);
  }

  updateGlobalSettingsAsync(
    updates: Partial<GlobalSettings>,
    voiceBaseline?: VoiceSettings | null
  ): Promise<GlobalSettingsCommit> {
    return this.db.gateway.call(globalSettingsWrites, 'apply', updates, voiceBaseline);
  }

  async rollbackGlobalSettingsAsync(rollback: GlobalSettingsRollback): Promise<void> {
    await this.db.gateway.call(globalSettingsWrites, 'rollback', rollback);
  }

  async prepareSDKOptions(): Promise<void> {
    await runLagPhase('sdk:settings_prepare', async () => {
      if (!this.workspacePath) return;
      const workspace = (await realpath(this.workspacePath).catch(missing)) ?? this.workspacePath;
      const directory = join(workspace, '.claude');
      const candidate = join(directory, 'settings.local.json');
      const path = (await stat(directory).catch(missing))
        ? await resolveSettingsTarget(candidate)
        : candidate;
      await queueSettingsWrite(path, () =>
        this.writeFileOnlySettings(path, this.getGlobalSettings())
      );
    });
  }

  private async readUserAttribution(): Promise<{ commit?: string; pr?: string } | undefined> {
    const baseDir = process.env.TEST_USER_SETTINGS_DIR || join(homedir(), '.claude');
    const userSettingsPath = join(baseDir, 'settings.json');

    try {
      const content = await readFile(userSettingsPath, 'utf-8');
      const userSettings = JSON.parse(content) as Record<string, unknown>;
      return userSettings.attribution as { commit?: string; pr?: string } | undefined;
    } catch {
      return undefined;
    }
  }

  private async readLocalSettings(path: string): Promise<Record<string, unknown>> {
    let content: string;
    try {
      content = await readFile(path, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(content);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      return parsed as Record<string, unknown>;
    } catch {
      const message = `Invalid SDK settings JSON; left untouched: ${path}`;
      this.logger.error(message);
      throw new Error(message);
    }
  }

  private async writeFileOnlySettings(path: string, settings: GlobalSettings): Promise<void> {
    let localSettings = await this.readLocalSettings(path);
    let userAttribution: { commit?: string; pr?: string } | undefined;
    if (settings.attribution === undefined && localSettings.attribution === undefined) {
      userAttribution = await this.readUserAttribution();
      localSettings = await this.readLocalSettings(path);
    }

    if (settings.askPermissions !== undefined) {
      localSettings.permissions = {
        ...(localSettings.permissions as Record<string, unknown>),
        ask: settings.askPermissions,
      };
    }

    if (
      settings.excludedCommands !== undefined ||
      settings.allowUnsandboxedCommands !== undefined
    ) {
      localSettings.sandbox = {
        ...(localSettings.sandbox as Record<string, unknown>),
      };
      if (settings.excludedCommands !== undefined) {
        (localSettings.sandbox as Record<string, unknown>).excludedCommands =
          settings.excludedCommands;
      }
      if (settings.allowUnsandboxedCommands !== undefined) {
        (localSettings.sandbox as Record<string, unknown>).allowUnsandboxedCommands =
          settings.allowUnsandboxedCommands;
      }
    }

    if (settings.outputStyle !== undefined) {
      localSettings.outputStyle = settings.outputStyle;
    }

    if (settings.attribution !== undefined) {
      localSettings.attribution = settings.attribution;
    } else if (localSettings.attribution === undefined && userAttribution !== undefined) {
      localSettings.attribution = userAttribution;
    }

    const existing = await stat(path).catch(missing);
    if (!existing && Object.keys(localSettings).length === 0) return;
    if (!existing) await mkdir(dirname(path), { recursive: true });
    const temporary = join(dirname(path), `.settings-${randomUUID()}.tmp`);
    const file = await open(temporary, 'wx', existing?.mode);
    try {
      await file.writeFile(JSON.stringify(localSettings, null, 2));
      if (existing) await file.chmod(existing.mode);
      await file.close();
      await rename(temporary, path);
    } catch (error) {
      await file.close().catch(() => {});
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }
}
