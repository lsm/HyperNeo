import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';

export function createFilePresence(paths: readonly string[]) {
  const present = new Set(paths.filter((path) => existsSync(path)));
  let running: Promise<void> | undefined;
  const read = async (): Promise<void> => {
    await Promise.all(
      paths.map((path) =>
        access(path).then(
          () => present.add(path),
          () => present.delete(path)
        )
      )
    );
    running = undefined;
  };
  return {
    has: (path: string) => present.has(path),
    check: (): Promise<void> => (running ??= read()),
  };
}
