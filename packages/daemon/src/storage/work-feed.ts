import { sep } from 'node:path';
import { type DbGateway, gatewayFor } from './db-gateway/db-gateway.ts';
import type { Database as BunDatabase } from './sqlite-compat.ts';

import {
  deleteWorkFeedBatch,
  readWorkFeedOffsetsOp,
  writeWorkFeedChunk,
  type PruneOffsets,
} from './work-feed-worker.ts';

export type WorkFeedKind = 'codex' | 'claude';

export interface WorkFeedTurn {
  sourceId: string;
  messageId: string;
  sessionId: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
}

export interface WorkFeedOffset {
  offset: number;
  size: number;
  mtime: number;
}

export async function readWorkFeedOffsets(
  db: BunDatabase,
  root?: string
): Promise<Map<string, WorkFeedOffset>> {
  const rows = await gatewayFor(db).run(readWorkFeedOffsetsOp, {
    prefix: root === undefined ? '' : root + sep,
    end: root === undefined ? null : root + String.fromCharCode(sep.charCodeAt(0) + 1),
  });
  return new Map(rows.map(({ path, ...offset }) => [path, Object.freeze(offset)]));
}

export function saveWorkFeedChunk(
  db: BunDatabase,
  kind: WorkFeedKind,
  title: string,
  turns: readonly WorkFeedTurn[],
  path: string,
  offset: WorkFeedOffset
): Promise<void> {
  return gatewayFor(db).run(writeWorkFeedChunk, { kind, title, turns, path, offset });
}

export async function dropWorkFeedPaths(
  db: BunDatabase,
  kind: WorkFeedKind,
  paths: readonly string[],
  sessionIds: readonly string[],
  reread: readonly string[]
): Promise<number> {
  return deleteWorkFeedRows(gatewayFor(db), kind, sessionIds, {
    paths: JSON.stringify(paths),
    reread: reread.length > 0 ? JSON.stringify(reread) : null,
  });
}

export async function purgeWorkFeedSessions(
  db: DbGateway,
  kind: WorkFeedKind,
  sessionIds: readonly string[]
): Promise<void> {
  await deleteWorkFeedRows(db, kind, sessionIds);
}

async function deleteWorkFeedRows(
  db: DbGateway,
  kind: WorkFeedKind,
  sessionIds: readonly string[],
  prune?: PruneOffsets
): Promise<number> {
  if (sessionIds.length === 0) return 0;
  const sessions = JSON.stringify(sessionIds);
  let total = 0;
  for (;;) {
    const { changed, done } = await db.run(deleteWorkFeedBatch, { kind, sessions, prune });
    total += changed;
    if (done) return total;
    if (prune?.reread) prune = { ...prune, reread: null };
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
