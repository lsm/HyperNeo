import { stat } from 'node:fs/promises';
import { Logger } from '../logger.ts';
import { claudeBackgroundVerbs, readBackgroundSessions } from './claude-code-background.ts';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  type ClaudeLiveSession,
  type ClaudeRecordCache,
  loadClaudeDesktopRecords,
  locateClaudeTranscript,
} from './claude-desktop-adapter.ts';

export const BACKGROUND_IDLE_STOP_MS = 30 * 60_000;
const CHECK_MS = 60_000;
const log = new Logger('claude-background-idle-stop');

export type BackgroundIdleFacts = {
  now: number;
  live: readonly ClaudeLiveSession[];
  running: readonly { sessionId: string; transcriptWrittenAt: number | null }[];
};

export function decideBackgroundIdleStop(facts: BackgroundIdleFacts): string[] {
  return facts.running.flatMap(({ sessionId, transcriptWrittenAt }) => {
    const session = facts.live.find(
      (live) =>
        live.sessionId === sessionId &&
        live.owner === 'cli' &&
        live.status === 'idle' &&
        !live.prompt
    );
    if (!session || transcriptWrittenAt === null) return [];
    const idleSince = Math.max(transcriptWrittenAt, session.startedAt ?? 0);
    return facts.now - idleSince >= BACKGROUND_IDLE_STOP_MS ? [sessionId] : [];
  });
}

async function writtenAt(deps: ClaudeDesktopAdapterDeps, record: ClaudeDesktopRecord) {
  const path = await locateClaudeTranscript(deps.projectsDir, record);
  return path
    ? stat(path).then(
        ({ mtimeMs }) => mtimeMs,
        () => null
      )
    : null;
}

async function readBackgroundIdleFacts(
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache
): Promise<BackgroundIdleFacts> {
  const jobs = await readBackgroundSessions(deps);
  const active = 'value' in jobs ? jobs.value.filter(({ state }) => state !== 'stopped') : [];
  if (!active.length) return { now: deps.now(), live: [], running: [] };
  const records = await loadClaudeDesktopRecords(deps, cache);
  const desktop = active.flatMap((job) => {
    const record = records.find(({ cliSessionId }) => cliSessionId === job.sessionId);
    return record ? [record] : [];
  });
  return {
    now: deps.now(),
    live: desktop.length ? await deps.liveSessions() : [],
    running: await Promise.all(
      desktop.map(async (record) => ({
        sessionId: record.cliSessionId ?? '',
        transcriptWrittenAt: await writtenAt(deps, record),
      }))
    ),
  };
}

export function startBackgroundIdleStop(deps: ClaudeDesktopAdapterDeps) {
  if (process.env.NODE_ENV === 'test') return async () => {};
  const cache: ClaudeRecordCache = new Map();
  const verbs = claudeBackgroundVerbs(deps);
  let checking: Promise<void> | undefined;
  const check = () =>
    (checking ??= (async () => {
      const facts = await readBackgroundIdleFacts(deps, cache);
      for (const id of decideBackgroundIdleStop(facts)) {
        const running = facts.running.filter(({ sessionId }) => sessionId === id);
        const live = await deps.liveSessions();
        if (!decideBackgroundIdleStop({ now: deps.now(), live, running }).length) continue;
        const stopped = await verbs.stop({ adapter: 'claude-code', id });
        if (!stopped.ok)
          log.warn('idle background session not stopped', { id, detail: stopped.detail });
      }
    })()
      .catch((error) => log.warn('background idle check skipped', { error: String(error) }))
      .finally(() => {
        checking = undefined;
      }));
  const timer = setInterval(() => void check(), CHECK_MS);
  timer.unref?.();
  return async () => clearInterval(timer);
}
