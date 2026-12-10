import { jobEnqueueWrites } from '../../storage/repositories/job-enqueue-writes.ts';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import type { JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import {
  readUsageCursors,
  type UsageChunk,
  type UsageCursor,
  writeUsageChunk,
} from '../../storage/repositories/usage-ledger-worker.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { Logger } from '../logger.ts';
import { callKey, type UsageEvent, type UsageSourceId } from './calls.ts';
import { type CodexParseState, parseClaudeUsage, parseCodexUsage } from './parse.ts';

export const USAGE_INGEST = 'usage.ingest';
export type UsageRoots = Record<UsageSourceId, string[]>;

const CHUNK_BYTES = 4 * 1024 * 1024;
const log = new Logger('usage-ingest');

export function usageRoots(env = process.env, home = homedir()): UsageRoots {
  const codex = env.CODEX_HOME || join(home, '.codex');
  return {
    claude: [join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects')],
    codex: [join(codex, 'sessions'), join(codex, 'archived_sessions')],
  };
}

export function parseUsageLines(
  source: UsageSourceId,
  text: string,
  state: CodexParseState
): { events: UsageEvent[]; state: CodexParseState } {
  const events: UsageEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (source === 'claude') {
      const event = parseClaudeUsage(line);
      if (event) events.push(event);
      continue;
    }
    const parsed = parseCodexUsage(line, state);
    state = parsed.state;
    if (parsed.event) events.push(parsed.event);
  }
  return { events, state };
}

export function keyUsageEvents(
  source: UsageSourceId,
  events: UsageEvent[]
): Pick<UsageChunk, 'calls' | 'compactions'> {
  return {
    calls: events.flatMap((e) =>
      e.kind === 'call' ? [{ ...e.call, key: callKey(source, e.call) }] : []
    ),
    compactions: events.flatMap((e) => (e.kind === 'compaction' ? [e.compaction] : [])),
  };
}

async function ingestFile(
  db: Database,
  source: UsageSourceId,
  path: string,
  cursor: UsageCursor,
  signal: AbortSignal
): Promise<number> {
  const save = (chunk: Omit<UsageChunk, 'source' | 'path'>) =>
    gatewayFor(db).run(writeUsageChunk, { source, path, ...chunk });
  const { size } = await stat(path);
  let { offset, state } = cursor;
  if (size < offset) {
    offset = 0;
    state = {};
    await save({ offset, state, calls: [], compactions: [] });
  }
  if (size === offset) return 0;
  let calls = 0;
  let want = CHUNK_BYTES;
  const handle = await open(path, 'r');
  try {
    while (offset < size && !signal.aborted) {
      const buffer = Buffer.alloc(Math.min(want, size - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
      if (end === 0) {
        if (bytesRead < buffer.length || offset + bytesRead >= size) break;
        want *= 2;
        continue;
      }
      const parsed = parseUsageLines(source, buffer.toString('utf8', 0, end), state);
      const keyed = keyUsageEvents(source, parsed.events);
      offset += end;
      state = parsed.state;
      want = CHUNK_BYTES;
      await save({ offset, state, ...keyed });
      calls += keyed.calls.length;
    }
  } finally {
    await handle.close();
  }
  return calls;
}

export async function ingestUsage(
  db: Database,
  roots: UsageRoots,
  signal: AbortSignal = new AbortController().signal
): Promise<Record<UsageSourceId, number>> {
  const read = { claude: 0, codex: 0 };
  for (const source of Object.keys(roots) as UsageSourceId[]) {
    const cursors = await gatewayFor(db).run(readUsageCursors, { source });
    const paths: string[] = [];
    for (const root of roots[source]) {
      const entries = await readdir(root, { recursive: true }).catch(() => [] as string[]);
      paths.push(
        ...entries.filter((name) => name.endsWith('.jsonl')).map((name) => join(root, name))
      );
    }
    for (const path of paths.sort()) {
      if (signal.aborted) break;
      try {
        read[source] += await ingestFile(
          db,
          source,
          path,
          cursors.get(path) ?? { offset: 0, state: {} },
          signal
        );
      } catch (error) {
        log.warn(`usage not read from ${path}:`, error);
      }
    }
  }
  return read;
}

export async function scheduleUsageIngest(queue: JobQueueRepository, runAt = Date.now() + 60_000) {
  await gatewayFor(queue.db).call(jobEnqueueWrites, 'enqueueUniquePending', {
    queue: USAGE_INGEST,
    payload: {},
    matchPayload: {},
    activeStatuses: ['pending'],
    runAt,
  });
}

export const runUsageIngest = (superpipe({})('usage-ingest') as PipelineAPI)
  .input(['queue', 'roots', 'signal'])
  .pipe(
    async (queue: JobQueueRepository, roots: UsageRoots, signal: AbortSignal) => {
      try {
        return await ingestUsage(queue.db, roots, signal);
      } finally {
        await scheduleUsageIngest(queue);
      }
    },
    ['queue', 'roots', 'signal'],
    'result'
  )
  .endAsync('result') as (
  queue: JobQueueRepository,
  roots: UsageRoots,
  signal: AbortSignal
) => Promise<Record<UsageSourceId, number>>;
