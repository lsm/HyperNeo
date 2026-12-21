import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { jobEnqueueWrites } from '../../storage/repositories/job-enqueue-writes.ts';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import {
  type StartedWork,
  workStartedSessionReads,
} from '../../storage/repositories/work-started-sessions-worker.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import type { JobHandler } from '../../storage/job-queue-processor.ts';
import { Logger } from '../logger.ts';
import {
  CLAUDE_DESKTOP_SESSIONS,
  ownClaudeSessions,
} from '../rpc-handlers/family-operations/drivers.ts';
import { ingestUsage, usageRoots } from '../usage/ingest.ts';
import { claudeProjectsRoot, runClaudeFeed } from './claude-feed.ts';
import { codexSessionsRoot, ownCodexSessions, runCodexFeed } from './codex-feed.ts';

export const WORK_TRANSCRIPT_REFRESH = 'work.transcripts.refresh';

const log = new Logger('transcript-refresh');

export function scheduleTranscriptRefresh(queue: JobQueueRepository, startup = false) {
  const writer = gatewayFor(queue.db);
  const now = Date.now();
  if (startup)
    return writer.call(jobEnqueueWrites, 'enqueueSingletonOnStartup', WORK_TRANSCRIPT_REFRESH, now);
  return writer.call(jobEnqueueWrites, 'enqueueUniquePending', {
    queue: WORK_TRANSCRIPT_REFRESH,
    payload: {},
    matchPayload: {},
    activeStatuses: ['pending'],
    runAt: now + 60_000,
  });
}

async function refreshStage<T>(name: string, signal: AbortSignal, run: () => Promise<T>) {
  if (signal.aborted) return;
  try {
    return await run();
  } catch (error) {
    log.warn(`${name} refresh failed:`, error);
  }
}

const refreshTranscripts = (superpipe({})('work-transcript-refresh') as PipelineAPI)
  .input(['db', 'ownOnly', 'signal'])
  .pipe(
    (db: Database, ownOnly: boolean, signal: AbortSignal) =>
      refreshStage('feed scope', signal, async () => ({
        started: ownOnly ? await gatewayFor(db).call(workStartedSessionReads, 'startedWork') : null,
      })),
    ['db', 'ownOnly', 'signal'],
    'scope'
  )
  .pipe(
    (db: Database, scope: { started: StartedWork[] | null } | undefined, signal: AbortSignal) =>
      refreshStage('Claude feed', signal, async () => {
        if (!scope) return;
        const { started } = scope;
        const own = started && (await ownClaudeSessions(started, CLAUDE_DESKTOP_SESSIONS));
        return runClaudeFeed(db, claudeProjectsRoot(), Date.now(), own);
      }),
    ['db', 'scope', 'signal'],
    'claude'
  )
  .pipe(
    (db: Database, scope: { started: StartedWork[] | null } | undefined, signal: AbortSignal) =>
      refreshStage('Codex feed', signal, async () => {
        if (!scope) return;
        const { started } = scope;
        return runCodexFeed(
          db,
          codexSessionsRoot(),
          Date.now(),
          started && ownCodexSessions(started)
        );
      }),
    ['db', 'scope', 'signal'],
    'codex'
  )
  .pipe(
    (db: Database, signal: AbortSignal) =>
      refreshStage('usage', signal, () => ingestUsage(db, usageRoots(), signal)),
    ['db', 'signal'],
    'usage'
  )
  .pipe(
    (claude: unknown, codex: unknown, usage: unknown) => ({ claude, codex, usage }),
    ['claude', 'codex', 'usage'],
    'result'
  )
  .endAsync('result') as (
  db: Database,
  ownOnly: boolean,
  signal: AbortSignal
) => Promise<Record<string, unknown>>;

export function createTranscriptRefreshHandler(
  queue: JobQueueRepository,
  ownOnly: () => boolean,
  stop: AbortSignal
): JobHandler {
  return async (_job, context) => {
    const signal = context ? AbortSignal.any([stop, context.signal]) : stop;
    try {
      return await refreshTranscripts(queue.db, ownOnly(), signal);
    } finally {
      await scheduleTranscriptRefresh(queue);
    }
  };
}
