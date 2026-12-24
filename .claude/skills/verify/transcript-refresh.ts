import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createTables, runMigrations } from '../../../packages/daemon/src/storage/schema/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_TEST_USAGE_INGEST = '1';

const dbPath = join(run, 'data/daemon.db');
const queue = 'work.transcripts.refresh';
const interrupted = 'interrupted-transcript-pass';
const legacyQueues = ['work.feed.claude', 'work.feed.codex', 'usage.ingest'];
mkdirSync(dirname(dbPath), { recursive: true });
const before = new Database(dbPath);
try {
  runMigrations(before, () => {});
  createTables(before);
  before.prepare("DELETE FROM migration_markers WHERE key = 'migration_598'").run();
  const seed = before.prepare("INSERT INTO job_queue (id, queue, status, run_at, created_at) VALUES (?, ?, ?, 0, 0)");
  for (const name of legacyQueues) {
    for (const status of ['pending', 'processing', 'completed']) seed.run(`${name}-${status}`, name, status);
  }
  seed.run(interrupted, queue, 'processing');
  before.prepare('UPDATE job_queue SET started_at = ?, heartbeat_at = ? WHERE id = ?')
    .run(Date.now(), Date.now(), interrupted);
} finally {
  before.close();
}

const claudeId = 'claude-fixture';
const codexId = '22222222-2222-4222-8222-222222222222';
const claudeFile = join(run, 'home/.claude/projects/fixture', `${claudeId}.jsonl`);
const codexFile = join(run, 'home/.codex/sessions/fixture', `rollout-${codexId}.jsonl`);
const timestamp = new Date().toISOString();
const cwd = '/projects/fixture';
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
mkdirSync(dirname(claudeFile), { recursive: true });
mkdirSync(dirname(codexFile), { recursive: true });
writeFileSync(codexFile, line({ type: 'session_meta', payload: { id: codexId, cwd } }));
const codexState = new Database(join(run, 'home/.codex/state_5.sqlite'));
codexState.exec(`
  CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
    cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, git_branch TEXT);
  CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
  CREATE TABLE project_roots (project_id TEXT, path TEXT);
`);
codexState.prepare("INSERT INTO threads VALUES (?, 'Fixture', '', '', ?, 'desktop', 0, ?, ?, '')")
  .run(codexId, cwd, Date.parse(timestamp), codexFile);
codexState.close();
function appendTurns(pass: number) {
  appendFileSync(claudeFile, line({
    type: 'assistant', timestamp, cwd, sessionId: claudeId, uuid: `claude-${pass}`,
    message: {
      id: `claude-${pass}`, content: `marigold pass ${pass}`, model: 'claude-opus-5-5',
      usage: { input_tokens: 20, output_tokens: 5 },
    },
  }));
  appendFileSync(codexFile, line({
    type: 'response_item', timestamp: new Date(Date.parse(timestamp) + pass).toISOString(),
    payload: {
      type: 'message', id: `codex-${pass}`, role: 'assistant',
      content: [{ type: 'output_text', text: `marigold pass ${pass}` }],
    },
  }) + line({
    type: 'event_msg', timestamp, payload: {
      type: 'token_count', info: {
        total_token_usage: { total_tokens: 25 * pass },
        last_token_usage: { input_tokens: 20, output_tokens: 5 },
      },
    },
  }));
}
appendTurns(1);

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath }),
    disableWorktrees: true,
  },
  standalone: true,
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
});
const evidence: unknown[] = [];
try {
  hub.registerTransport(transport);
  await transport.initialize();
  for (const name of legacyQueues)
    assert.deepEqual(app.jobQueue.listJobs({ queue: name }).map((job) => job.status), ['completed'], name);
  assert.equal(app.jobQueue.getJob(interrupted)?.status, 'dead', 'abandoned claim retired at startup');
  for (const pass of [1, 2]) {
    const deadline = Date.now() + (pass === 1 ? 15_000 : 75_000);
    while (app.jobQueue.listJobs({ queue, status: 'completed' }).length < pass) {
      const old = legacyQueues.flatMap((name) => app.jobQueue.listJobs({ queue: name, status: 'pending' }));
      assert.deepEqual(old.map(({ queue }) => queue), [], 'no legacy queue may schedule a successor');
      assert.ok(Date.now() < deadline, `transcript refresh pass ${pass} did not complete`);
      await Bun.sleep(250);
    }
    const pending = app.jobQueue.listJobs({ queue, status: 'pending' });
    assert.equal(pending.length, 1, 'one recurring successor');
    const search = app.db.getDatabase().prepare(`
      SELECT session_id FROM message_search_fts
      JOIN message_search_content ON message_search_fts.rowid = message_search_content.id
      WHERE message_search_fts MATCH 'marigold' AND kind IN ('claude', 'codex')
      ORDER BY session_id
    `).all() as { session_id: string }[];
    assert.deepEqual(search.map((result) => result.session_id),
      [...Array(pass).fill(claudeId), ...Array(pass).fill(codexId)].sort());
    const found = await hub.request<{ unreachable: unknown[]; places: { work: { ref: { id: string }; hits?: number }[] }[] }>(
      'operation.invoke',
      { name: 'work.find', input: { text: 'marigold', localOnly: true, includeClosed: true, adapters: ['claude-code', 'codex-desktop'] } }
    );
    const matches = Object.fromEntries(found.places.flatMap(({ work }) =>
      work.filter(({ hits }) => hits).map(({ ref, hits }) => [ref.id, hits])));
    assert.deepEqual(matches, { [claudeId]: pass, [codexId]: pass }, JSON.stringify(found.unreachable));
    const usage = await hub.request<{ rows: { group: string; calls: number }[] }>('operation.invoke', {
      name: 'usage.query',
      input: {
        from: new Date(Date.parse(timestamp) - 1_000).toISOString(),
        to: new Date(Date.parse(timestamp) + 1_000).toISOString(),
        bucket: 'day',
        groupBy: 'source',
      },
    });
    assert.deepEqual(Object.fromEntries(usage.rows.map((row) => [row.group, row.calls])),
      { claude: pass, codex: pass });
    evidence.push({ pass, successor: pending[0].runAt, search, found, usage });
    if (pass === 1) appendTurns(2);
  }
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/transcript-refresh.json'), JSON.stringify(evidence, null, 2));
  console.log('2 completed passes, 4 search hits, 4 usage calls, 1 pending successor');
} finally {
  await transport.close();
  await app.cleanup();
}
