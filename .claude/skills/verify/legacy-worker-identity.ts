import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const projects = join(run, 'home/.claude/projects/-fixture');
const desktop = join(run, 'home/Library/Application Support/Claude/claude-code-sessions/fixture/account');
for (const dir of [projects, desktop, join(run, 'home/.claude/sessions'), join(run, 'evidence')]) mkdirSync(dir, { recursive: true });
const fixture = readFileSync(new URL('../../../packages/daemon/tests/unit/1-core/drivers/fixtures/claude-observed-identity.jsonl', import.meta.url), 'utf8');
const user = JSON.stringify({ type: 'user', cwd: '/fixture', message: { content: 'fixture' } }) + '\n';
const workers = [
  { id: 'local_observed', cli: '00000000-0000-4000-8000-000000000011', transcript: user + fixture },
  { id: 'local_partial', cli: '00000000-0000-4000-8000-000000000012', transcript: user + fixture },
  { id: 'local_unknown', cli: '00000000-0000-4000-8000-000000000013', transcript: user },
];
for (const [index, worker] of workers.entries()) {
  writeFileSync(join(projects, `${worker.cli}.jsonl`), worker.transcript);
  writeFileSync(join(run, `home/.claude/sessions/${42001 + index}.json`), JSON.stringify({ sessionId: worker.cli, pid: 42001 + index, procStart: 1, entrypoint: 'claude-desktop', version: 'fixture' }));
  writeFileSync(join(desktop, `${worker.id}.json`), JSON.stringify({ sessionId: worker.id, cliSessionId: worker.cli, cwd: '/fixture', title: worker.id }));
}
writeFileSync(join(run, 'bin/claude'), '#!/bin/sh\n[ "$1" = agents ] && [ "$2" = --json ] || exit 2\nprintf \'%s\\n\' \'' + JSON.stringify(workers.map((worker, index) => ({ sessionId: worker.cli, pid: 42001 + index, name: 'fixture', status: 'idle' }))) + '\'\n', { mode: 0o700 });
for (const name of ['gh', 'open', 'ps', 'osascript']) writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const evidence: unknown[] = [];
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const sender = 'neo:20000000-0000-4000-8000-000000000012';
  db.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES (?, 'Synthetic Neo', ?, '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z', 'active', 'worker', '{}', '{}')").run(sender, join(run, 'home'));
  new NeoRepository(db).reserveBinding({ sessionId: sender, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(db);
  todos.openMatter({ id: 'synthetic-ask', sessionId: sender, projectId: null, originMessageId: 'neo-track:synthetic-ask', title: 'Synthetic ask', sourcePlan: null, request: 'Track work', createdAt: 1 });
  const started = db.prepare('INSERT INTO work_started_sessions (adapter, id, started_at, provider, model, effort) VALUES (?, ?, 1, ?, ?, ?)');
  started.run('claude-desktop', 'local_observed', null, null, null);
  started.run('claude-desktop', 'local_partial', 'anthropic', 'claude-opus-5-5', null);
  started.run('claude-desktop', 'local_unknown', null, null, null);
  const handler = createOperationMcpHandler(() => app.sessionManager.getOperationRegistry(), () => ({ sessionId: sender, role: 'neo' }));
  const call = async (name: string, input: object) => {
    const reply = await handler({ name, input: withTodoOperationWork(name, input) });
    evidence.push({ name, input, reply });
    assert.notEqual(reply.isError, true, JSON.stringify(reply));
    return JSON.parse(reply.content[0].text);
  };
  const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'missing-proof') } };
  const todo = (await call('neo.todo.add', { askId: 'synthetic-ask', title: 'Unfinished gate', plan: false, after: [], check })).todo.id as string;
  const send = (id: string, effort = 'medium') =>
    call('work.send', { todoId: todo, ref: { adapter: 'claude-desktop', id }, message: 'Synthetic new work', provider: 'anthropic', model: 'claude-opus-5-5', effort });

  const observed = await call('work.status', { ref: { adapter: 'claude-desktop', id: 'local_observed' } });
  assert.deepEqual([observed.value?.model, observed.value?.effort], ['claude-opus-5-5', 'medium'], JSON.stringify(observed));
  const accepted = await send('local_observed');
  assert.notEqual(accepted.reason, 'identity_required', JSON.stringify(accepted));
  const mismatch = await send('local_observed', 'high');
  assert.deepEqual([mismatch.ok, mismatch.reason, mismatch.notSent], [false, 'identity_required', true]);
  assert.match(mismatch.detail, /does not run provider anthropic, model claude-opus-5-5, effort high/);
  const partial = await send('local_partial');
  assert.deepEqual([partial.ok, partial.reason, partial.notSent], [false, 'identity_required', true]);
  assert.match(partial.detail, /incomplete recorded identity for claude-desktop:local_partial \(missing: effort\)/);
  const unknown = await send('local_unknown');
  assert.deepEqual([unknown.ok, unknown.reason, unknown.notSent], [false, 'identity_required', true]);
  assert.equal(unknown.detail, 'identity_required: no recorded identity for claude-desktop:local_unknown; start a fresh worker');
  const rows = db.prepare("SELECT id, provider, model, effort FROM work_started_sessions WHERE adapter = 'claude-desktop' ORDER BY id").all();
  assert.deepEqual(rows, [
    { id: 'local_observed', provider: null, model: null, effort: null },
    { id: 'local_partial', provider: 'anthropic', model: 'claude-opus-5-5', effort: null },
    { id: 'local_unknown', provider: null, model: null, effort: null },
  ], 'The observed identity must not be written back');
  evidence.push({ acceptedOutcome: accepted, rows });
  console.log(`PASS: a pre-identity Claude Desktop worker passes the identity gate on its observed model and effort (outcome ${JSON.stringify({ ok: accepted.ok, reason: accepted.reason })}); a mismatch, a partial record and an unknown identity are refused unsent; started rows are unchanged.`);
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
