import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ingestUsage, runUsageIngest, usageRoots } from '../../../../src/lib/usage/ingest.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`;

const claudeCall = (messageId: string, minute: number, output: number) =>
  line({
    type: 'assistant',
    timestamp: at(minute),
    sessionId: 's-claude',
    requestId: `req-${messageId}`,
    message: {
      id: messageId,
      model: 'claude-opus-5-5',
      usage: {
        input_tokens: 3,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 2_000,
        output_tokens: output,
      },
    },
  });

const CLAUDE = [
  line({ type: 'user', sessionId: 's-claude', timestamp: at(0) }),
  claudeCall('msg_1', 1, 40),
  claudeCall('msg_1', 1, 40),
  line({
    type: 'system',
    subtype: 'compact_boundary',
    sessionId: 's-claude',
    timestamp: at(2),
    compactMetadata: { trigger: 'auto', preTokens: 150_000 },
  }),
  claudeCall('msg_2', 3, 7),
].join('');

const tokenCount = (minute: number, total: number, input: number, output: number) =>
  line({
    timestamp: at(minute),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { total_tokens: total },
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: input / 2,
          output_tokens: output,
        },
      },
    },
  });

const CODEX = [
  line({ timestamp: at(0), type: 'session_meta', payload: { id: 'rollout-1' } }),
  line({ timestamp: at(0), type: 'turn_context', payload: { model: 'gpt-6.1' } }),
  tokenCount(1, 100, 80, 20),
  tokenCount(2, 250, 120, 30),
  line({ timestamp: at(3), type: 'compacted', payload: {} }),
  tokenCount(4, 40, 30, 10),
  tokenCount(5, 90, 40, 10),
].join('');

const FILES = {
  claude: ['projects/-repo/s-claude.jsonl', CLAUDE],
  codex: ['sessions/2026/12/01/rollout-1.jsonl', CODEX],
} as const;

let home: string;
let db: Database;
const roots = () => ({ claude: [join(home, 'projects')], codex: [join(home, 'sessions')] });

function write(path: string, text: string | Uint8Array, append = false) {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  (append ? appendFileSync : writeFileSync)(file, text);
}

const rows = (target: Database) => ({
  calls: target.prepare('SELECT * FROM usage_calls ORDER BY key').all(),
  compactions: target
    .prepare(
      'SELECT source, session_id, at, trigger, pre_tokens FROM usage_compactions ORDER BY at'
    )
    .all(),
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'usage-ingest-'));
  db = new Database(':memory:');
  runMigrations(db, () => {});
});

afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

describe('usage.ingest', () => {
  test('counts each call once from both stores, and a rerun adds no rows', async () => {
    write(...FILES.claude);
    write(...FILES.codex);

    await ingestUsage(db, roots());
    const first = rows(db);
    await ingestUsage(db, roots());

    expect(first.calls).toHaveLength(6);
    expect(first.calls.map((row) => (row as { session_id: string }).session_id)).toEqual(
      expect.arrayContaining(['s-claude', 'rollout-1'])
    );
    expect(first.compactions).toHaveLength(2);
    expect(rows(db)).toEqual(first);
  });

  test('a transcript rewound below its cursor still counts the calls written after', async () => {
    write(...FILES.claude);
    await ingestUsage(db, roots());
    write(FILES.claude[0], claudeCall('msg_3', 4, 9));
    await ingestUsage(db, roots());
    write(FILES.claude[0], claudeCall('msg_4', 5, 11).repeat(3), true);
    await ingestUsage(db, roots());

    const ids = rows(db).calls.map((row) => (row as { key: string }).key);
    expect(ids).toEqual(
      expect.arrayContaining([expect.stringContaining('msg_3'), expect.stringContaining('msg_4')])
    );
    expect(ids).toHaveLength(4);
  });

  test('a failed pass still schedules the next one', async () => {
    db.exec('DROP TABLE usage_cursors');
    const queue = new JobQueueRepository(db);

    await expect(runUsageIngest(queue, roots(), new AbortController().signal)).rejects.toThrow();

    expect(queue.listJobs({ queue: 'usage.ingest', status: 'pending', limit: 5 })).toHaveLength(1);
  });

  test('a stopped pass leaves the rest for the next pass', async () => {
    write(...FILES.claude);
    write(...FILES.codex);
    const stop = new AbortController();
    stop.abort();

    await ingestUsage(db, roots(), stop.signal);
    const stopped = rows(db);
    await ingestUsage(db, roots());

    expect(stopped.calls).toHaveLength(0);
    expect(rows(db).calls).toHaveLength(6);
  });

  test('restart mid-file, rerun, same rows', async () => {
    write(...FILES.claude);
    write(...FILES.codex);
    await ingestUsage(db, roots());
    const expected = rows(db);

    for (const [path, text] of Object.values(FILES)) {
      const bytes = Buffer.from(text);
      for (let split = 1; split < bytes.length; split += 7) {
        rmSync(home, { recursive: true, force: true });
        db.exec(
          'DELETE FROM usage_calls; DELETE FROM usage_compactions; DELETE FROM usage_cursors'
        );
        const other = Object.values(FILES).find(([otherPath]) => otherPath !== path);
        if (other) write(other[0], other[1]);
        write(path, bytes.subarray(0, split));
        await ingestUsage(db, roots());
        write(path, bytes.subarray(split), true);
        await ingestUsage(db, roots());
        await ingestUsage(db, roots());
        expect({ path, split, ...rows(db) }).toEqual({ path, split, ...expected });
      }
    }
  });

  test('a Codex rollout archived before or after a pass counts each call once', async () => {
    const codexRoots = usageRoots({ CODEX_HOME: join(home, '.codex') }, home);
    write('.codex/archived_sessions/rollout-1.jsonl', CODEX);
    write('.codex/sessions/2026/12/01/rollout-2.jsonl', CODEX.replaceAll('rollout-1', 'rollout-2'));
    await ingestUsage(db, codexRoots);
    rmSync(join(home, '.codex/sessions'), { recursive: true });
    write('.codex/archived_sessions/rollout-2.jsonl', CODEX.replaceAll('rollout-1', 'rollout-2'));
    await ingestUsage(db, codexRoots);

    const sessions = rows(db).calls.map((row) => (row as { session_id: string }).session_id);
    expect(sessions.filter((id) => id === 'rollout-1')).toHaveLength(4);
    expect(sessions.filter((id) => id === 'rollout-2')).toHaveLength(4);
  });
});
