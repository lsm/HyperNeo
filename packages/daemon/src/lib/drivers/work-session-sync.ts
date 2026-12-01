import { existsSync, type FSWatcher, watch } from 'node:fs';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import type { JobQueueProcessor } from '../../storage/job-queue-processor.ts';
import { nativeFeedEnqueueWrites } from '../../storage/repositories/native-feed-enqueue-write.ts';
import {
  type WorkSessionRow,
  workSessionWrites,
} from '../../storage/repositories/work-session-repository.ts';
import { Logger } from '../logger.ts';
import type { WorkAdapter, WorkSessionFact } from './types.ts';

const logger = new Logger('work-session-sync');
const WORK_SESSION_SYNC = 'work.sessions.sync';
const WORK_SESSION_SYNC_INTERVAL_MS = 60_000;
const WORK_SESSION_SYNC_ADAPTER = 'work.sessions.sync.adapter';
const WORK_SESSION_SYNC_DEBOUNCE_MS = 1_000;
const CLAUDE_ADAPTERS = ['claude-code', 'claude-desktop'];

export function workSessionRows(
  adapter: string,
  sessions: readonly WorkSessionFact[]
): WorkSessionRow[] {
  return sessions.map((session) => ({ adapter, ...session }));
}

async function scanAdapters(adapters: readonly WorkAdapter[]): Promise<WorkSessionRow[]> {
  const scans = await Promise.all(
    adapters.flatMap(({ id, sessions }) =>
      sessions
        ? [
            sessions()
              .then((found) => workSessionRows(id, found))
              .catch((error) => {
                logger.warn(`Session scan failed for ${id}`, error);
                return [];
              }),
          ]
        : []
    )
  );
  return scans.flat();
}

export const syncWorkSessions = (superpipe({})('work-session-sync') as PipelineAPI)
  .input(['adapters', 'save'])
  .pipe(scanAdapters, 'adapters', 'rows')
  .pipe(
    (rows: WorkSessionRow[], save: (rows: WorkSessionRow[]) => Promise<number>) => save(rows),
    ['rows', 'save'],
    'changed'
  )
  .endAsync('changed') as (
  adapters: readonly WorkAdapter[],
  save: (rows: WorkSessionRow[]) => Promise<number>
) => Promise<number>;

export function ownedSessionWriter(gateway: DbGateway, adapter: string) {
  return (session: WorkSessionFact): void => {
    void gateway
      .call(workSessionWrites, 'saveSessions', workSessionRows(adapter, [session]), Date.now())
      .catch((error) => logger.warn(`Work session not saved for ${adapter}`, error));
  };
}

export function stopOrphanedSessions(
  gateway: DbGateway,
  adapters: readonly string[],
  startedAt: number
): void {
  void gateway
    .call(workSessionWrites, 'stopOrphans', adapters, startedAt, Date.now())
    .catch((error) => logger.warn('Orphaned work sessions not stopped', error));
}

function scheduleWorkSessionSync(gateway: DbGateway, delayMs: number) {
  return gateway.call(nativeFeedEnqueueWrites, 'enqueueUniquePending', {
    queue: WORK_SESSION_SYNC,
    payload: { scope: 'local' },
    matchPayload: { scope: 'local' },
    activeStatuses: ['pending'],
    runAt: Date.now() + delayMs,
  });
}

function scheduleAdapterSync(gateway: DbGateway, adapter: string) {
  return gateway.call(nativeFeedEnqueueWrites, 'enqueueUniquePending', {
    queue: WORK_SESSION_SYNC_ADAPTER,
    payload: { adapter },
    matchPayload: { adapter },
    activeStatuses: ['pending'],
    runAt: Date.now() + WORK_SESSION_SYNC_DEBOUNCE_MS,
  });
}

export function startWorkSessionSync(
  gateway: DbGateway,
  jobProcessor: Pick<JobQueueProcessor, 'register'>,
  adapters: () => readonly WorkAdapter[]
): (adapter: string) => void {
  const save = (rows: WorkSessionRow[]) =>
    gateway.call(workSessionWrites, 'saveSessions', rows, Date.now());
  jobProcessor.register(WORK_SESSION_SYNC, async () => {
    try {
      return { changed: await syncWorkSessions(adapters(), save) };
    } finally {
      await scheduleWorkSessionSync(gateway, WORK_SESSION_SYNC_INTERVAL_MS);
    }
  });
  jobProcessor.register(WORK_SESSION_SYNC_ADAPTER, async (job) => ({
    changed: await syncWorkSessions(
      adapters().filter(({ id }) => id === job.payload.adapter),
      save
    ),
  }));
  void scheduleWorkSessionSync(gateway, 0).catch((error) =>
    logger.warn('Work session sync not scheduled', error)
  );
  return (adapter) =>
    void scheduleAdapterSync(gateway, adapter).catch((error) =>
      logger.warn(`Work session sync for ${adapter} not scheduled`, error)
    );
}

export function syncClaudeOnChange(
  syncNow: (adapter: string) => void,
  registrationsDir: string,
  mods?: { subscribe(listener: () => void): () => void },
  rearmMs = WORK_SESSION_SYNC_INTERVAL_MS
): () => void {
  const sync = () => CLAUDE_ADAPTERS.forEach(syncNow);
  let watcher: FSWatcher | undefined;
  const arm = () => {
    if (watcher || !existsSync(registrationsDir)) return;
    try {
      watcher = watch(registrationsDir, sync).on('error', (error) => {
        logger.warn('Claude registrations watch stopped', error);
        watcher?.close();
        watcher = undefined;
      });
    } catch (error) {
      logger.warn('Claude registrations watch not started', error);
    }
  };
  arm();
  const rearm = setInterval(arm, rearmMs);
  rearm.unref?.();
  const unsubscribe = mods?.subscribe(sync);
  return () => {
    clearInterval(rearm);
    watcher?.close();
    unsubscribe?.();
  };
}
