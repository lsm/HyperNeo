import { stat } from 'node:fs/promises';
import { Logger } from '../logger.ts';
import { claudeBackgroundVerbs, readBackgroundSessions } from './claude-code-background.ts';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  type ClaudeLiveSession,
  type ClaudeRecordCache,
  loadClaudeDesktopRecords,
  claudeTranscriptState,
  locateClaudeTranscript,
} from './claude-desktop-adapter.ts';
import { readTailLines } from './transcript-tail.ts';

export const BACKGROUND_IDLE_STOP_MS = 30 * 60_000;
const CHECK_MS = 60_000;
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const log = new Logger('claude-background-idle-stop');

type BackgroundRunning = {
  sessionId: string;
  transcriptWrittenAt: number | null;
  asksQuestion?: boolean;
};

export type BackgroundIdleFacts = {
  now: number;
  live: readonly ClaudeLiveSession[];
  running: readonly BackgroundRunning[];
};

export function decideBackgroundIdleStop(facts: BackgroundIdleFacts): string[] {
  return facts.running.flatMap(({ sessionId, transcriptWrittenAt, asksQuestion }) => {
    const session = facts.live.find(
      (live) =>
        live.sessionId === sessionId &&
        live.owner === 'cli' &&
        live.status === 'idle' &&
        !live.prompt
    );
    if (!session || transcriptWrittenAt === null || asksQuestion) return [];
    const idleSince = Math.max(transcriptWrittenAt, session.startedAt ?? 0);
    return facts.now - idleSince >= BACKGROUND_IDLE_STOP_MS ? [sessionId] : [];
  });
}

async function readRunning(
  deps: ClaudeDesktopAdapterDeps,
  record: ClaudeDesktopRecord
): Promise<BackgroundRunning> {
  const sessionId = record.cliSessionId ?? '';
  const path = await locateClaudeTranscript(deps.projectsDir, record);
  const read =
    path &&
    (await Promise.all([stat(path), readTailLines(path, TRANSCRIPT_TAIL_BYTES)]).catch(() => null));
  if (!read) return { sessionId, transcriptWrittenAt: null };
  const [{ mtimeMs }, { lines }] = read;
  return {
    sessionId,
    transcriptWrittenAt: mtimeMs,
    ...(claudeTranscriptState(lines).question ? { asksQuestion: true } : {}),
  };
}

async function readBackgroundIdleFacts(
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache
): Promise<BackgroundIdleFacts & { records: ClaudeDesktopRecord[] }> {
  const jobs = await readBackgroundSessions(deps);
  const active = 'value' in jobs ? jobs.value.filter(({ state }) => state !== 'stopped') : [];
  if (!active.length) return { now: deps.now(), live: [], running: [], records: [] };
  const records = await loadClaudeDesktopRecords(deps, cache);
  const desktop = active.flatMap((job) => {
    const record = records.find(({ cliSessionId }) => cliSessionId === job.sessionId);
    return record ? [record] : [];
  });
  return {
    now: deps.now(),
    live: desktop.length ? await deps.liveSessions() : [],
    running: await Promise.all(desktop.map((record) => readRunning(deps, record))),
    records: desktop,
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
        const record = facts.records.find(({ cliSessionId }) => cliSessionId === id);
        if (!record) continue;
        const running = [await readRunning(deps, record)];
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
