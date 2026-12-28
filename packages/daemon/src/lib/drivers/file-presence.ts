import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';

export function fileExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  );
}

export function createFilePresence(paths: readonly string[]) {
  const present = new Set(paths.filter((path) => existsSync(path)));
  let running: Promise<void> | undefined;
  let next: Promise<void> | undefined;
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
  const check = (): Promise<void> => (running ??= read());
  return {
    has: (path: string) => present.has(path),
    check,
    refresh: (): Promise<void> =>
      (next ??= Promise.resolve(running).then(() => {
        next = undefined;
        return check();
      })),
  };
}
