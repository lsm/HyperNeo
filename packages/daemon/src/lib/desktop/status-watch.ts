import { watch, type FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { recordDesktopMarks } from '../../storage/repositories/activity-marks-worker.ts';
import type { ReactiveDatabase, TableChangeEvent } from '../../storage/reactive-database.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { getDataDir } from '../data-dir.ts';
import { Logger } from '../logger.ts';
import {
  createDesktopStatusOperation,
  DesktopStatusResult,
  type DesktopStatusOptions,
} from './status-operation.ts';

type DesktopStatus = z.infer<typeof DesktopStatusResult>;

const logger = new Logger('desktop-status-watch');
const TODO_TABLES = ['neo_todos', 'neo_matters', 'neo_todo_sessions'];
type Seen = { state: string; todo: string | null };
type View = Record<string, Seen>;
type Options = DesktopStatusOptions & {
  activeMs?: number;
  idleMs?: number;
  onNeoChanged?: (listener: () => void) => () => void;
};

export function desktopMarks(previous: View | null, next: View): string[] {
  if (!previous) return Object.keys(next);
  const off: Seen = { state: 'off', todo: null };
  return [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter((worker) => {
    const before = previous[worker] ?? off;
    const after = next[worker] ?? off;
    return before.state !== after.state || before.todo !== after.todo;
  });
}

const runDesktopStatusWatch = (superpipe({})('desktop.status.watch') as PipelineAPI)
  .input(['previous', 'read', 'db', 'at'])
  .pipe((read: () => Promise<DesktopStatus>) => read(), 'read', 'status')
  .pipe(
    (status: DesktopStatus) =>
      Object.fromEntries(
        status.workers.map(({ worker, state, todo }) => [worker, { state, todo }])
      ),
    'status',
    'view'
  )
  .pipe(desktopMarks, ['previous', 'view'], 'workers')
  .pipe(recordDesktopMarks, ['db', 'workers', 'at'], 'marked')
  .pipe((view: View) => view, 'view', 'result')
  .endAsync('result') as (
  previous: View | null,
  read: () => Promise<DesktopStatus>,
  db: Database,
  at: number
) => Promise<View>;

export function startDesktopStatusWatch(
  changes: Pick<ReactiveDatabase, 'on' | 'off'>,
  db: Database,
  options: Options = {}
): () => Promise<void> {
  const { activeMs = 5_000, idleMs = 30_000 } = options;
  const workersDir = join(options.dataDir ?? getDataDir(), 'desktop/workers');
  const status = createDesktopStatusOperation(db, options);
  const watchers = new Map<string, { ino: number; watcher: FSWatcher }>();
  let view: View | null = null;
  let running: Promise<void> | undefined;
  let pending = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const rearm = async (directories: string[]) => {
    const wanted = new Map<string, number>();
    await Promise.all(
      directories.map((path) =>
        stat(path).then(
          ({ ino }) => wanted.set(path, ino),
          () => undefined
        )
      )
    );
    for (const [path, entry] of watchers) {
      if (wanted.get(path) === entry.ino) continue;
      entry.watcher.close();
      watchers.delete(path);
    }
    let added = false;
    for (const [path, ino] of wanted) {
      if (watchers.has(path)) continue;
      try {
        const entry = { ino, watcher: watch(path, () => run()) };
        entry.watcher.on('error', () => {
          entry.watcher.close();
          if (watchers.get(path) === entry) watchers.delete(path);
        });
        watchers.set(path, entry);
        added = true;
      } catch {
        continue;
      }
    }
    return added;
  };
  const run = () => {
    pending = true;
    if (running || closed) return;
    clearTimeout(timer);
    running = (async () => {
      while (pending && !closed) {
        pending = false;
        view = await runDesktopStatusWatch(
          view,
          async () => DesktopStatusResult.parse(await status.execute({}, { source: 'internal' })),
          db,
          Date.now()
        );
        if (closed) break;
        const directories = Object.keys(view).map((worker) => join(workersDir, worker));
        if (await rearm([workersDir, ...directories])) pending = true;
      }
    })()
      .catch((error) => logger.warn('Desktop status watch failed', error))
      .finally(() => {
        running = undefined;
        if (closed) return;
        if (pending) return run();
        const active = !view || Object.values(view).some((seen) => seen.state !== 'off');
        timer = setTimeout(run, active ? activeMs : idleMs);
      });
  };
  const onChange = (...args: unknown[]) => {
    if ((args[0] as TableChangeEvent).tables.some((table) => TODO_TABLES.includes(table))) run();
  };
  changes.on('change', onChange);
  const offNeoChanged = options.onNeoChanged?.(run);
  run();
  return async () => {
    closed = true;
    clearTimeout(timer);
    changes.off('change', onChange);
    offNeoChanged?.();
    await running;
    for (const { watcher } of watchers.values()) watcher.close();
    watchers.clear();
  };
}
