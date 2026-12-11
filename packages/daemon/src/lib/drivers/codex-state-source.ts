import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { codexStatePath, findCodexStatePath } from '../../storage/codex-desktop-read.ts';

export function createCodexStateSource(home: string, changed: (path: string | null) => void) {
  const initial = codexStatePath(home);
  let selected = existsSync(initial) ? initial : null;
  let running: Promise<void> | undefined;
  let closed = false;

  const read = async (strict: boolean) => {
    const path = await findCodexStatePath(home, strict);
    const found = await access(path).then(
      () => path,
      () => null
    );
    if (closed || found === selected) return;
    selected = found;
    changed(found);
  };
  const start = (strict: boolean, after?: Promise<void>) => {
    const reading: Promise<void> = (after ? after.catch(() => {}) : Promise.resolve())
      .then(() => read(strict))
      .finally(() => {
        if (running === reading) running = undefined;
      });
    running = reading;
    return reading;
  };

  return {
    path: () => selected,
    check: (): void => {
      if (!running && !closed) start(false).catch(() => {});
    },
    refresh: (): Promise<void> => start(true, running),
    close: (): void => {
      closed = true;
    },
  };
}
