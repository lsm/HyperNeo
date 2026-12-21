import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_TEST_USAGE_INGEST = '1';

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
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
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
const queue = 'work.transcripts.refresh';
const legacyQueues = ['work.feed.claude', 'work.feed.codex', 'usage.ingest'];
const evidence: unknown[] = [];
try {
  hub.registerTransport(transport);
  await transport.initialize();
  for (const pass of [1, 2]) {
    const deadline = Date.now() + 75_000;
    while (app.jobQueue.listJobs({ queue, status: 'completed' }).length < pass) {
      const old = legacyQueues.flatMap((name) => app.jobQueue.listJobs({ queue: name, status: 'pending' }));
      assert.deepEqual(old.map(({ queue }) => queue), [], 'no legacy queue may schedule a successor');
      assert.ok(Date.now() < deadline, `transcript refresh pass ${pass} did not complete`);
      await Bun.sleep(250);
    }
    const pending = app.jobQueue.listJobs({ queue, status: 'pending' });
    assert.equal(pending.length, 1, 'one recurring successor');
    const search = await hub.request<{ results: { sessionId: string }[] }>('message.search', { query: 'marigold' });
    assert.deepEqual(search.results.map((result) => result.sessionId).sort(),
      [...Array(pass).fill(claudeId), ...Array(pass).fill(codexId)].sort());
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
    evidence.push({ pass, successor: pending[0].runAt, search, usage });
    if (pass === 1) appendTurns(2);
  }
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/transcript-refresh.json'), JSON.stringify(evidence, null, 2));
  console.log('2 completed passes, 4 search hits, 4 usage calls, 1 pending successor');
} finally {
  await transport.close();
  await app.cleanup();
}
