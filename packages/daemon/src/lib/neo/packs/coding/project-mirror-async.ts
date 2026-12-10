import { ownedNeoProjectGroups } from '../../owned-project-groups.ts';
import { runtimeWorkerUrl } from '../../../runtime-worker-url.ts';
import { getConfig } from '../../../../config.ts';
import {
  forwardSQLiteWorkerLog,
  type SQLiteWorkerLog,
} from '../../../../storage/sqlite-worker-observability.ts';
import { resolve } from 'node:path';
import type { Database } from '../../../../storage/database.ts';
import type { PlaceGroup } from '../../../drivers/types.ts';
import { runLagPhase } from '../../../event-loop-activity.ts';
import { mirrorNeoWorkspaceProjects } from './project-mirror.ts';

const IDLE_MS = 60_000;
const pending = new Map<string, { run: Promise<boolean>; stop: AbortController }>();
type MirrorThread = {
  worker: Worker & { ref?(): void; unref?(): void };
  idle?: ReturnType<typeof setTimeout>;
  abort?: (error: Error) => void;
};
const running = new Map<string, MirrorThread>();

function endThread(path: string): void {
  const active = running.get(path);
  if (!active) return;
  running.delete(path);
  clearTimeout(active.idle);
  active.worker.terminate();
  active.abort?.(new Error('Project mirror stopped'));
}

export function stopProjectMirror(dbPath: string): void {
  const path = resolve(dbPath);
  pending.get(path)?.stop.abort(new Error('Project mirror stopped'));
  pending.delete(path);
  endThread(path);
}

const createWorker = () =>
  new Worker(
    runtimeWorkerUrl(
      './project-mirror-worker.ts',
      './daemon/src/lib/neo/packs/coding/project-mirror-worker.ts',
      import.meta.url
    ).toString(),
    { type: 'module' }
  );

export function mirrorNeoWorkspaceProjectsAsync(
  db: Pick<Database, 'getDbPath' | 'getDatabase'>,
  groups: readonly PlaceGroup[],
  spawn: () => Worker = createWorker
): Promise<boolean> {
  if (db.getDbPath() === ':memory:')
    return Promise.resolve(
      mirrorNeoWorkspaceProjects(db.getDatabase(), ownedNeoProjectGroups(db.getDatabase(), groups))
    );
  const path = resolve(db.getDbPath());
  const queued = pending.get(path);
  const stop = queued?.stop ?? new AbortController();
  const run = (queued?.run ?? Promise.resolve())
    .catch(() => {})
    .then(
      () =>
        new Promise<boolean>((done, fail) => {
          if (stop.signal.aborted) return fail(stop.signal.reason);
          let timer: ReturnType<typeof setTimeout> | undefined;
          let settled = false;
          const finish = (changed: boolean, error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const active = running.get(path);
            if (error) endThread(path);
            else if (active) {
              active.abort = undefined;
              active.idle = setTimeout(() => endThread(path), IDLE_MS);
              active.idle.unref?.();
              active.worker.unref?.();
            }
            if (error) fail(error);
            else done(changed);
          };
          try {
            const active: MirrorThread = running.get(path) ?? {
              worker: runLagPhase('neo:project_mirror:worker_start', spawn),
            };
            running.set(path, active);
            clearTimeout(active.idle);
            active.abort = (error) => finish(false, error);
            const { worker } = active;
            worker.ref?.();
            worker.onmessage = (
              event: MessageEvent<{ changed: boolean } | { error: string } | SQLiteWorkerLog>
            ) => {
              if ('log' in event.data) {
                forwardSQLiteWorkerLog(event.data, 'project-mirror');
                return;
              }
              if ('error' in event.data) finish(false, new Error(event.data.error));
              else finish(event.data.changed);
            };
            worker.onerror = (event) => {
              finish(false, new Error(event.message));
              if (running.get(path) === active) endThread(path);
            };
            timer = setTimeout(
              () => finish(false, new Error('Project mirror worker timed out')),
              30_000
            );
            worker.postMessage({
              dbPath: path,
              groups,
              requestId: crypto.randomUUID(),
              queryObservability: getConfig().sqlQueryObservability,
            });
          } catch (error) {
            finish(false, error instanceof Error ? error : new Error(String(error)));
          }
        })
    );
  pending.set(path, { run, stop });
  const clear = () => {
    if (pending.get(path)?.run === run) pending.delete(path);
  };
  void run.then(clear, clear);
  return run;
}
