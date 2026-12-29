import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';

const DIR_PATTERN = /^hyperneo-settings-(\d+)-/;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function createSettingsDir(root: string): Promise<string> {
  const entries = await readdir(root).catch(() => []);
  for (const entry of entries) {
    const pid = Number(DIR_PATTERN.exec(entry)?.[1]);
    if (!pid || pid === process.pid || processAlive(pid)) continue;
    await rm(join(root, entry), { recursive: true, force: true });
  }
  const dir = join(root, `hyperneo-settings-${process.pid}-${randomUUID()}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function buildFlagSettings(
  options: Pick<Options, 'settings' | 'sandbox'>
): Record<string, unknown> | null {
  const { settings, sandbox } = options;
  if (!settings || typeof settings !== 'object' || !settings.env) return null;
  if (!sandbox) return { ...settings };
  return {
    ...settings,
    sandbox:
      sandbox.enabled === true && sandbox.failIfUnavailable === undefined
        ? { ...sandbox, failIfUnavailable: true }
        : sandbox,
  };
}

export function createFlagSettingsFileWriter(root: string = join(tmpdir(), 'hyperneo-settings')) {
  let dir: Promise<string> | undefined;
  return async (
    options: Options,
    sessionId: string
  ): Promise<(() => Promise<void>) | undefined> => {
    const content = buildFlagSettings(options);
    if (!content) return undefined;
    dir ??= createSettingsDir(root).catch((error) => {
      dir = undefined;
      throw error;
    });
    const path = join(await dir, `${sessionId.replace(/[^\w-]/g, '_')}-${randomUUID()}.json`);
    const remove = () => rm(path, { force: true });
    try {
      await writeFile(path, JSON.stringify(content), { mode: 0o600 });
    } catch (error) {
      await remove().catch(() => {});
      throw error;
    }
    options.settings = path;
    delete options.sandbox;
    return remove;
  };
}
