import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
process.env.HYPERNEO_TEST_USAGE_INGEST = '1';
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const evidence = join(run, 'evidence');
mkdirSync(evidence, { recursive: true });

const at = (m: number) => `2026-12-01T10:${String(m).padStart(2, '0')}:00.000Z`;
const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const write = (path: string, text: string) => {
  mkdirSync(join(run, 'home', path, '..'), { recursive: true });
  writeFileSync(join(run, 'home', path), text);
};
// One Claude call per transcript; output tokens are distinct powers of two so each label's sum names its sessions.
const claude = (sessionId: string, m: number, output: number) =>
  write(
    `.claude/projects/-fixture/${sessionId}.jsonl`,
    line({
      type: 'assistant',
      timestamp: at(m),
      sessionId,
      requestId: `r-${sessionId}`,
      message: {
        id: `msg-${sessionId}`,
        model: 'claude-opus-5-5',
        usage: { input_tokens: 3, cache_read_input_tokens: 90, output_tokens: output },
      },
    })
  );
claude('s-hyperneo', 1, 1);
claude('s-desktop', 2, 2);
claude('s-code', 3, 4);
claude('s-neo', 4, 8);
claude('s-mine', 5, 16);
write(
  '.codex/sessions/2026/12/01/rollout-codex.jsonl',
  [
    line({ timestamp: at(0), type: 'session_meta', payload: { id: 'rollout-codex' } }),
    line({ timestamp: at(0), type: 'turn_context', payload: { model: 'gpt-6.1' } }),
    line({
      timestamp: at(6),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { total_tokens: 100 },
          last_token_usage: { input_tokens: 60, cached_input_tokens: 10, output_tokens: 32 },
        },
      },
    }),
  ].join('')
);
// Claude Desktop's own record: its ref id is local_proof, its transcript id is s-desktop.
write(
  'Library/Application Support/Claude/claude-code-sessions/acct/scope/local_proof.json',
  JSON.stringify({ sessionId: 'local_proof', cliSessionId: 's-desktop', cwd: '/fixture' })
);

const config = {
  ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  disableWorktrees: true,
};
const since = Date.now();
const app = await createDaemonApp({ config, standalone: true, verbose: false });
let socket: WebSocket | undefined;
try {
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const done = () =>
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM job_queue WHERE queue = 'usage.ingest' AND status = 'completed' AND completed_at >= ?"
      )
      .get(since) as { n: number };
  for (let i = 0; i < 180 && done().n === 0; i++) await Bun.sleep(500);
  assert.ok(done().n > 0, 'usage.ingest did not complete');

  const session = db.prepare(
    `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata, sdk_session_id)
     VALUES (?, ?, '2026-12-01', '2026-12-01', 'active', '{}', '{}', ?)`
  );
  session.run('hn-proof', 'hn-proof', 's-hyperneo');
  session.run('neo:proof', 'neo:proof', 's-neo');
  const started = db.prepare(
    'INSERT INTO work_started_sessions (adapter, id, started_at, todo_id) VALUES (?, ?, 0, ?)'
  );
  started.run('hyperneo', 'hn-proof', 'todo-hyperneo');
  started.run('claude-desktop', 'local_proof', 'todo-desktop');
  started.run('claude-code', 's-code', null);
  started.run('codex-desktop', 'rollout-codex', 'todo-codex');

  socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((ok, fail) => {
    socket!.onopen = () => ok();
    socket!.onerror = () => fail(new Error('RPC connection failed'));
  });
  const invoke = <T>(name: string, input: unknown): Promise<T> =>
    new Promise<T>((ok, fail) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => fail(new Error(`${name} timed out`)), 15_000);
      const onMessage = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.requestId !== id && reply.id !== id) return;
        clearTimeout(timer);
        socket!.removeEventListener('message', onMessage);
        if (reply.error) fail(new Error(JSON.stringify(reply.error)));
        else ok(reply.data as T);
      };
      socket!.addEventListener('message', onMessage);
      socket!.send(
        JSON.stringify({
          id,
          type: 'REQ',
          sessionId: 'global',
          method: 'operation.invoke',
          data: { name, input },
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        })
      );
    });
  type Result = { rows: { group: string; calls: number; output: number; bucket: string }[]; unavailable: string[] };
  const range = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
  const query = (bucket: string, groupBy: string) =>
    invoke<Result>('usage.query', { ...range, bucket, groupBy });
  const byAttribution = await query('day', 'attribution');
  const bySource = await query('hour', 'source');
  const byModel = await query('week', 'model');
  const listed = await invoke<{ ok: true; value: { id: string }[] }>('work.adapters', {});
  const adapters = listed.value.map((adapter) => adapter.id);
  writeFileSync(
    join(evidence, 'usage-query.json'),
    JSON.stringify({ adapters, byAttribution, bySource, byModel }, null, 2)
  );

  const labels = Object.fromEntries(byAttribution.rows.map((row) => [row.group, row.output]));
  const codex = adapters.includes('codex-desktop') ? { 'todo:todo-codex': 32 } : {};
  const desktop = adapters.includes('claude-desktop') ? { 'todo:todo-desktop': 2 } : {};
  const human = 16 + (codex['todo:todo-codex'] ? 0 : 32) + (desktop['todo:todo-desktop'] ? 0 : 2);
  assert.deepEqual(labels, {
    'todo:todo-hyperneo': 1,
    'worker:claude-code': 4,
    neo: 8,
    human,
    ...codex,
    ...desktop,
  });
  const total = (result: Result) => result.rows.reduce((sum, row) => sum + row.output, 0);
  assert.equal(total(byAttribution), 63, 'every call counted once');
  assert.equal(total(bySource), 63, 'hourly per-source view adds up to the same total');
  assert.equal(total(byModel), 63, 'weekly per-model view adds up to the same total');
  for (const id of ['hyperneo', 'claude-code', 'claude-desktop', 'codex-desktop'])
    assert.ok(!byAttribution.unavailable.includes(id), `${id} declares a usage source`);
  assert.deepEqual(
    byAttribution.unavailable,
    adapters.filter((id) => !['hyperneo', 'claude-code', 'claude-desktop', 'codex-desktop'].includes(id))
  );
  console.log(
    `PASS: 6 calls, total output 63 in day/attribution, hour/source and week/model; labels ${JSON.stringify(labels)}; adapters ${adapters.join(',')}; unavailable ${byAttribution.unavailable.join(',') || '(none)'}`
  );
} finally {
  socket?.close();
  await app.cleanup();
}
