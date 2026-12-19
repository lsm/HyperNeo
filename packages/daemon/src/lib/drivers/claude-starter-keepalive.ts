import { stat } from 'node:fs/promises';
import { Logger } from '../logger.ts';
import {
  type ClaudeDesktopAdapterDeps,
  type ClaudeDesktopRecord,
  type ClaudeLiveSession,
  loadClaudeDesktopRecords,
  locateClaudeTranscript,
  sendClaudeMessage,
} from './claude-desktop-adapter.ts';
import { isStarterRecord, starterFolder } from './claude-session-starter.ts';
import type { WorkCallContext } from './types.ts';

export const STARTER_KEEPALIVE_AFTER_MS = 25 * 60_000;
export const STARTER_KEEPALIVE_MESSAGE = 'Reply only: ok';
const CHECK_MS = 60_000;
const log = new Logger('claude-starter-keepalive');

type StarterRecord = ClaudeDesktopRecord & { cliSessionId: string };
export type StarterKeepaliveFacts = {
  now: number;
  live: readonly ClaudeLiveSession[];
  starters: readonly { record: StarterRecord; transcriptWrittenAt: number | null }[];
};

export function decideStarterKeepalive(facts: StarterKeepaliveFacts): readonly StarterRecord[] {
  const running = (cliSessionId: string) =>
    facts.live.find(
      (session) =>
        session.sessionId === cliSessionId && session.owner === 'desktop' && !session.spare
    );
  return facts.starters.flatMap(({ record, transcriptWrittenAt }) => {
    const session = running(record.cliSessionId);
    return session &&
      session.status !== 'busy' &&
      transcriptWrittenAt !== null &&
      facts.now - transcriptWrittenAt >= STARTER_KEEPALIVE_AFTER_MS
      ? [record]
      : [];
  });
}

export function createStarterKeepalive(effects: {
  read: () => Promise<StarterKeepaliveFacts>;
  send: (record: StarterRecord) => Promise<void>;
}) {
  let checking: Promise<void> | undefined;
  let closed = false;
  const check = () =>
    (checking ??= (async () => {
      for (const record of decideStarterKeepalive(await effects.read())) {
        if (closed) return;
        await effects.send(record);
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

async function readStarterKeepaliveFacts(
  deps: ClaudeDesktopAdapterDeps
): Promise<StarterKeepaliveFacts> {
  const folder = starterFolder(deps);
  const starters = (await loadClaudeDesktopRecords(deps, new Map())).flatMap((record) =>
    isStarterRecord(record, folder) ? [record] : []
  );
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
  const context: WorkCallContext = {
    from: `session:${deps.machine}-starter-keepalive`,
    caller: { source: 'internal' },
    noReply: true,
  };
  return createStarterKeepalive({
    read: () => readStarterKeepaliveFacts(deps),
    send: async (record) => {
      const live = await deps.liveSessions();
      const sent = await sendClaudeMessage(record, live, STARTER_KEEPALIVE_MESSAGE, deps, context);
      if (!sent.ok)
        log.warn('starter keep-alive turn not delivered', {
          title: record.title,
          reason: sent.reason,
          detail: sent.detail,
        });
    },
  }).close;
}
