import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runClaudeFeed } from '../../../../src/lib/drivers/claude-feed.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { sessionNativeIdReads } from '../../../../src/storage/repositories/session-native-ids-worker.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { attachNativeFeedWriter } from '../../../helpers/native-feed-enqueue-writer';

let dir: string;
let db: Database;
let reader: Database;
let gateway: DbGateway;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-native-ids-'));
  const path = join(dir, 'synthetic.db');
  db = new Database(path);
  db.exec('PRAGMA journal_mode=WAL');
  runMigrations(db, () => {});
  createTables(db);
  reader = new Database(path);
  gateway = new DbGateway(path, reader);
  bindGateway(db, gateway);
  const insert = db.prepare(`INSERT INTO sessions
    (id, title, workspace_path, created_at, last_active_at, status, config, metadata, sdk_session_id, acp_session_id)
    VALUES (?, '', '/work', '2026-01-01', '2026-01-01', 'active', ?, '{}', ?, ?)`);
  insert.run('claude', '{}', 'sdk-own', null);
  insert.run('acp', '{"provider":"acp"}', null, 'acp-own');
  insert.run('other', '{"provider":"anthropic"}', null, 'acp-other');
  insert.run('broken', 'not json', null, 'acp-broken');
  insert.run('none', '{}', null, null);
});

afterEach(async () => {
  await gateway.close();
  reader.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function transcripts(...ids: string[]) {
  const root = join(dir, 'projects');
  mkdirSync(join(root, '-work'), { recursive: true });
  for (const id of ids) {
    const turn = {
      type: 'user',
      uuid: `turn-${id}`,
      timestamp: new Date().toISOString(),
      cwd: '/work',
      message: { content: `said in ${id}` },
    };
    writeFileSync(join(root, '-work', `${id}.jsonl`), `${JSON.stringify(turn)}\n`);
  }
  return root;
}

const queue = () => attachNativeFeedWriter({ enqueueUniquePending: () => {} }) as never;
const indexed = () =>
  db.prepare("SELECT session_id AS id FROM message_search_content WHERE kind = 'claude'").all();

describe('runClaudeFeed', () => {
  test('skips own sessions without listing them on the calling connection', async () => {
    const root = transcripts('sdk-own', 'cli');
    const prepare = spyOn(db, 'prepare');
    await runClaudeFeed(queue(), db, root, Date.now());
    const listed = prepare.mock.calls.filter(([sql]) => String(sql).includes('sdk_session_id'));
    prepare.mockRestore();
    expect(listed).toEqual([]);
    expect(indexed()).toEqual([{ id: 'cli' }]);
  });

  test('stops instead of indexing own sessions when they cannot be listed', async () => {
    const root = transcripts('sdk-own', 'cli');
    db.exec('ALTER TABLE sessions RENAME COLUMN sdk_session_id TO moved_session_id');
    await expect(runClaudeFeed(queue(), db, root, Date.now())).rejects.toThrow('sdk_session_id');
    expect(indexed()).toEqual([]);
  });
});

describe('the native session id lists', () => {
  test('lists Claude ids, and ACP ids only for sessions run by the ACP provider', async () => {
    expect(await gateway.call(sessionNativeIdReads, 'claude')).toEqual(new Set(['sdk-own']));
    expect(await gateway.call(sessionNativeIdReads, 'acp')).toEqual(new Set(['acp-own']));
  });

  test.each(['claude', 'acp'] as const)(
    'lists %s ids from an index instead of reading every session',
    (method) => {
      const statements: string[] = [];
      sessionNativeIdReads.run(
        { prepare: (sql: string) => (statements.push(sql), db.prepare(sql)) } as never,
        { method, args: [] },
        undefined as never
      );
      expect(statements).toHaveLength(1);
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all() as { detail: string }[];
      expect(plan.map((row) => row.detail)).toEqual([
        expect.stringMatching(/^SEARCH sessions USING (COVERING )?INDEX idx_sessions_/),
      ]);
    }
  );
});
