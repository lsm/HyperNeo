import type { UsageCall, UsageCompaction, UsageSourceId } from '../../lib/usage/calls.ts';
import type { CodexParseState } from '../../lib/usage/parse.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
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
