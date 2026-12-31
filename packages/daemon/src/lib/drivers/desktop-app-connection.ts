import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { sleep } from '../utils/sleep.ts';
import { findExecutableAtStartup } from './find-executable.ts';

const run = promisify(execFile);
const FAILED_START_RETRY_MS = 5_000;

export function desktopAppLauncher(appPath: string) {
  if (process.platform !== 'darwin') return undefined;
  const inHome = existsSync(join(homedir(), 'Applications', basename(appPath)));
  if (process.env.NODE_ENV !== 'test')
    return inHome || existsSync(appPath) ? '/usr/bin/open' : undefined;
  if (!inHome) return undefined;
  const fixture = findExecutableAtStartup('open');
  if (fixture && realpathSync(fixture) !== '/usr/bin/open') return fixture;
}

export function createDesktopAvailability(probe: () => Promise<boolean>) {
  let available = false;
  let pending: Promise<void> | undefined;
  return {
    read: () => available,
    refresh: () =>
      (pending ??= probe()
        .then((result) => {
          available = result;
        })
        .finally(() => {
          pending = undefined;
        })),
  };
}

export function createDesktopAppConnection<Endpoint>(
  readEndpoint: () => Promise<Endpoint | null>,
  bundleId: string,
  launcher?: string
) {
  let pending: Promise<Endpoint | null> | undefined;
  let retryAt = 0;
  async function launch(command: string) {
    await run(command, ['-g', '-b', bundleId], { timeout: 5_000 });
    const deadline = performance.now() + 15_000;
    do {
      const endpoint = await readEndpoint();
      if (endpoint) return endpoint;
      await sleep(250);
    } while (performance.now() < deadline);
    return null;
  }
  return async () => {
    const endpoint = await readEndpoint();
    if (endpoint) {
      retryAt = 0;
      return endpoint;
    }
    if (!launcher || performance.now() < retryAt) return null;
    pending ??= launch(launcher)
      .catch(() => null)
      .then((ready) => {
        retryAt = ready ? 0 : performance.now() + FAILED_START_RETRY_MS;
        return ready;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}
