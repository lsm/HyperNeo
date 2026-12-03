import { frontSessionId } from '../../lib/neo/front-mode.ts';
import type { UsageCall, UsageCompaction, UsageSourceId } from '../../lib/usage/calls.ts';
import type { CodexParseState } from '../../lib/usage/parse.ts';
import { defineDbOp, defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

export interface UsageCursor {
  offset: number;
  state: CodexParseState;
}

export interface UsageChunk extends UsageCursor {
  source: UsageSourceId;
  path: string;
  calls: (UsageCall & { key: string })[];
  compactions: UsageCompaction[];
}

export const readUsageCursors = defineDbOp({
  name: 'usage.cursors.read',
  mode: 'read',
  run: (db: Database, { source }: { source: UsageSourceId }) => {
    const rows = db
      .prepare('SELECT path, offset, state FROM usage_cursors WHERE source = ?')
      .all(source) as { path: string; offset: number; state: string }[];
    return new Map<string, UsageCursor>(
      rows.map((row) => [row.path, { offset: row.offset, state: JSON.parse(row.state) }])
    );
  },
});

export const writeUsageChunk = defineDbOp({
  name: 'usage.chunk.write',
  mode: 'write',
  run: (db: Database, chunk: UsageChunk) => {
    const call = db.prepare(`INSERT OR IGNORE INTO usage_calls (key, source, session_id, at, model,
      uncached_input, cache_write, cache_read, output, reasoning, context_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const c of chunk.calls)
      call.run(
        c.key,
        chunk.source,
        c.sessionId,
        c.at,
        c.model,
        c.uncachedInput,
        c.cacheWrite,
        c.cacheRead,
        c.output,
        c.reasoning,
        c.contextTokens
      );
    const compaction = db.prepare(`INSERT OR IGNORE INTO usage_compactions
      (source, session_id, at, trigger, pre_tokens) VALUES (?, ?, ?, ?, ?)`);
    for (const c of chunk.compactions)
      compaction.run(chunk.source, c.sessionId, c.at, c.trigger, c.preTokens);
    db.prepare(`INSERT INTO usage_cursors (source, path, offset, state) VALUES (?, ?, ?, ?)
      ON CONFLICT (source, path) DO UPDATE SET offset = excluded.offset, state = excluded.state`).run(
      chunk.source,
      chunk.path,
      chunk.offset,
      JSON.stringify(chunk.state)
    );
  },
});

function parseMetadata(text: string) {
  try {
    return JSON.parse(text) as { pastSdkSessionIds?: string[] };
  } catch {
    return undefined;
  }
}

type UsageCallRow = Omit<UsageCall, 'ref'> & { source: UsageSourceId };

class UsageLedgerReads {
  constructor(private readonly db: Database) {}

  sdkSessionIds(ids: readonly string[]): Map<string, string[]> {
    const rows = this.db
      .prepare(
        `SELECT id, sdk_session_id AS sdkSessionId, metadata FROM sessions
         WHERE id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(ids)) as { id: string; sdkSessionId: string | null; metadata: string }[];
    return new Map(
      rows.map((row) => {
        const past = parseMetadata(row.metadata)?.pastSdkSessionIds ?? [];
        const all = [row.sdkSessionId, ...past].filter((id): id is string => !!id);
        return [row.id, [...new Set(all)]];
      })
    );
  }

  neoSdkSessionIds(): string[] {
    const neo = this.db.prepare("SELECT id FROM sessions WHERE id LIKE 'neo:%'").all() as {
      id: string;
    }[];
    const ids = neo.flatMap((row) => [row.id, frontSessionId(row.id.slice(4))]);
    return [...this.sdkSessionIds(ids).values()].flat();
  }

  range(from: string, to: string) {
    const all = <T>(sql: string, ...args: string[]) => this.db.prepare(sql).all(...args) as T[];
    return {
      calls: all<UsageCallRow>(
        `SELECT source, session_id AS sessionId, at, model, uncached_input AS uncachedInput,
           cache_write AS cacheWrite, cache_read AS cacheRead, output, reasoning,
           context_tokens AS contextTokens
         FROM usage_calls WHERE at >= ? AND at < ?`,
        from,
        to
      ),
      compactions: all<UsageCompaction & { source: UsageSourceId }>(
        `SELECT source, session_id AS sessionId, at, trigger, pre_tokens AS preTokens
         FROM usage_compactions WHERE at >= ? AND at < ?`,
        from,
        to
      ),
      work: all<{ adapter: string; id: string; todoId: string | null; since: number | null }>(
        `SELECT adapter, id, todo_id AS todoId, started_at AS since FROM work_started_sessions
         UNION SELECT json_extract(ref, '$.adapter'), json_extract(ref, '$.id'), todo_id, started_at
           FROM neo_todo_sessions WHERE ref IS NOT NULL`
      ),
      neo: this.neoSdkSessionIds(),
    };
  }
}

export type UsageRange = ReturnType<UsageLedgerReads['range']>;

export const usageLedgerReads = defineRepositoryOp('usage.ledgerReads', 'read', UsageLedgerReads, [
  'range',
  'sdkSessionIds',
]);
