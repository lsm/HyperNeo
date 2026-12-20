import { stat } from 'node:fs/promises';
import { Logger } from '../logger.ts';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  type ClaudeLiveSession,
  type ClaudeRecordCache,
  loadClaudeDesktopRecords,
  locateClaudeTranscript,
  sendClaudeMessage,
} from './claude-desktop-adapter.ts';
import { isStarterRecord, starterFolder } from './claude-session-starter.ts';
import type { WorkCallContext } from './types.ts';

export const STARTER_KEEPALIVE_AFTER_MS = 25 * 60_000;
export const STARTER_KEEPALIVE_MESSAGE = 'Reply only: ok';
export const STARTER_KEEPALIVE_RETRY_BACKOFF_MS = 2 * 60_000;
export const STARTER_KEEPALIVE_MAX_RETRY_BACKOFF_MS = 15 * 60_000;
export const STARTER_KEEPALIVE_IDLE_STOP_MS = 30 * 60_000;
const CHECK_MS = 60_000;
const log = new Logger('claude-starter-keepalive');

type StarterRecord = ClaudeDesktopRecord & { cliSessionId: string };
export type StarterKeepaliveFacts = {
  now: number;
  live: readonly ClaudeLiveSession[];
  starters: readonly { record: StarterRecord; transcriptWrittenAt: number | null }[];
};

export function idleStarterSession(
  live: readonly ClaudeLiveSession[],
  cliSessionId: string
): ClaudeLiveSession | undefined {
  return live.find(
    (session) =>
      session.sessionId === cliSessionId &&
      session.pid &&
      session.owner === 'desktop' &&
      !session.spare &&
      session.status === 'idle'
  );
}

export function decideStarterKeepalive(facts: StarterKeepaliveFacts): readonly StarterRecord[] {
  return facts.starters.flatMap(({ record, transcriptWrittenAt }) =>
    idleStarterSession(facts.live, record.cliSessionId) &&
    transcriptWrittenAt !== null &&
    facts.now - transcriptWrittenAt >= STARTER_KEEPALIVE_AFTER_MS
      ? [record]
      : []
  );
}

export function starterKeepaliveRetryNotBefore(
  failedSends: number,
  now: number,
  idleUntil: number
): number {
  const backoff = Math.min(
    STARTER_KEEPALIVE_RETRY_BACKOFF_MS * 2 ** (failedSends - 1),
    STARTER_KEEPALIVE_MAX_RETRY_BACKOFF_MS
  );
  return Math.min(now + backoff, idleUntil - CHECK_MS);
}

export function createStarterKeepalive(effects: {
  read: () => Promise<StarterKeepaliveFacts>;
  send: (record: StarterRecord) => Promise<boolean>;
}) {
  let checking: Promise<void> | undefined;
  let closed = false;
  const retries = new Map<string, { failedSends: number; notBefore: number }>();
  const check = () =>
    (checking ??= (async () => {
      const facts = await effects.read();
      const selected = decideStarterKeepalive(facts);
      for (const cliSessionId of retries.keys())
        if (!selected.some((record) => record.cliSessionId === cliSessionId))
          retries.delete(cliSessionId);
      for (const record of selected) {
        if (closed) return;
        const written =
          facts.starters.find((entry) => entry.record.cliSessionId === record.cliSessionId)
            ?.transcriptWrittenAt ?? facts.now;
        const retry = retries.get(record.cliSessionId);
        if (retry && facts.now < retry.notBefore) continue;
        if (await effects.send(record)) retries.delete(record.cliSessionId);
        else {
          const failedSends = (retry?.failedSends ?? 0) + 1;
          retries.set(record.cliSessionId, {
            failedSends,
            notBefore: starterKeepaliveRetryNotBefore(
              failedSends,
              facts.now,
              written + STARTER_KEEPALIVE_IDLE_STOP_MS
            ),
          });
        }
      }
    })()
      .catch((error) => log.warn('starter keep-alive check skipped', { error: String(error) }))
      .finally(() => {
        checking = undefined;
      }));
  const timer = setInterval(() => void check(), CHECK_MS);
  timer.unref?.();
  return {
    check,
    close: async () => {
      closed = true;
      clearInterval(timer);
    },
  };
}

async function readTranscriptMtime(
  deps: ClaudeDesktopAdapterDeps,
  record: StarterRecord
): Promise<number | null> {
  const path = await locateClaudeTranscript(deps.projectsDir, record);
  if (!path) return null;
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

export async function readStarterKeepaliveFacts(
  deps: ClaudeDesktopAdapterDeps,
  cache: ClaudeRecordCache
): Promise<StarterKeepaliveFacts> {
  const folder = starterFolder(deps);
  const starters = (await loadClaudeDesktopRecords(deps, cache)).flatMap((record) =>
    isStarterRecord(record, folder) ? [record] : []
  );
  if (!starters.length) return { now: deps.now(), live: [], starters: [] };
  return {
    now: deps.now(),
    live: await deps.liveSessions(),
    starters: await Promise.all(
      starters.map(async (record) => ({
        record,
        transcriptWrittenAt: await readTranscriptMtime(deps, record),
      }))
    ),
  };
}

export function startStarterKeepalive(deps: ClaudeDesktopAdapterDeps) {
  if (process.env.NODE_ENV === 'test') return async () => {};
  const cache: ClaudeRecordCache = new Map();
  const context: WorkCallContext = {
    from: `session:${deps.machine}-starter-keepalive`,
    caller: { source: 'internal' },
    noReply: true,
  };
  return createStarterKeepalive({
    read: () => readStarterKeepaliveFacts(deps, cache),
    send: async (record) => {
      const live = await deps.liveSessions();
      if (!idleStarterSession(live, record.cliSessionId)) {
        log.info('starter keep-alive skipped: the starter is no longer an idle Desktop session', {
          title: record.title,
        });
        return true;
      }
      const sent = await sendClaudeMessage(record, live, STARTER_KEEPALIVE_MESSAGE, deps, context);
      if (!sent.ok) {
        log.warn('starter keep-alive turn not delivered', {
          title: record.title,
          reason: sent.reason,
          detail: sent.detail,
        });
        return false;
      }
      return true;
    },
  }).close;
}
