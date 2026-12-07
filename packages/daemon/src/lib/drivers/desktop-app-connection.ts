import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { sleep } from '../utils/sleep.ts';
import { findExecutable } from './find-executable.ts';

const run = promisify(execFile);

export function desktopAppLauncher() {
  if (process.platform !== 'darwin') return undefined;
  if (process.env.NODE_ENV !== 'test') return '/usr/bin/open';
  const fixture = findExecutable('open');
  if (fixture && realpathSync(fixture) !== '/usr/bin/open') return fixture;
}

export function createDesktopAppConnection<Endpoint>(
  readEndpoint: () => Endpoint | null,
  bundleId: string,
  launcher?: string
) {
  let pending: Promise<Endpoint | null> | undefined;
  async function launch(command: string) {
    await run(command, ['-g', '-b', bundleId], { timeout: 5_000 });
    const deadline = performance.now() + 15_000;
    do {
      const endpoint = readEndpoint();
      if (endpoint) return endpoint;
      await sleep(250);
    } while (performance.now() < deadline);
    return null;
  }
  return async () => {
    const endpoint = readEndpoint();
    if (endpoint || !launcher) return endpoint;
    pending ??= launch(launcher)
      .catch(() => null)
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}
