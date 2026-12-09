import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import type { Result, WorkDetail } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv.at(-1)!);
const home = join(run, 'home');
const evidence = join(run, 'evidence');
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
mkdirSync(evidence);
const fixture = new URL('../../../packages/daemon/tests/fixtures/claude-b1-cli.ts', import.meta.url).href;
for (const [name, setup] of [['claude', ''], ['script', "process.argv.push('--synthetic-desktop-import');"]]) {
  writeFileSync(join(run, 'bin', name), `#!/usr/bin/env bun\n${setup}\nawait import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
}
for (const name of ['gh', 'ps', 'open']) {
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
}

const scope = join(home, 'Library/Application Support/Claude/claude-code-sessions/synthetic/account');
const transcripts = join(home, '.claude/projects', home.replace(/[/.]/g, '-'));
mkdirSync(scope, { recursive: true });
mkdirSync(transcripts, { recursive: true });
const cases = ['race', 'typed', 'quiet', 'unreadable', 'retry'] as const;
const entries = cases.map((title) => ({ id: crypto.randomUUID(), title, cwd: home, permissionMode: 'auto', pid: 0, status: 'idle' }));
writeFileSync(join(evidence, 'native-sessions.json'), JSON.stringify(entries));
const finishedAt = Date.now() - 20 * 60_000;
const input = (at: number, kind: string) => ({
  type: 'user', uuid: crypto.randomUUID(), timestamp: new Date(at).toISOString(),
  turnOrigin: kind, origin: { kind }, message: { content: `Synthetic ${kind} input` },
});
const raceId = entries[0].id;
writeFileSync(join(evidence, 'fault'), `type-on-helper-start:${raceId}`);
for (const entry of entries) {
  writeFileSync(join(scope, `local_${entry.id}.json`), JSON.stringify({
    sessionId: `local_${entry.id}`, cliSessionId: entry.id, title: entry.title,
    cwd: home, lastActivityAt: finishedAt, permissionMode: 'auto',
  }));
  if (entry.title === 'unreadable') continue;
  const lines = [input(finishedAt - 60_000, 'human'), input(finishedAt + 60_000, 'peer')];
  if (entry.title === 'typed' || entry.title === 'retry') lines.push(input(finishedAt + 120_000, 'human'));
  writeFileSync(join(transcripts, `${entry.id}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}

const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db'), workspaceRoot: home }), disableWorktrees: true, disableGoalProcessing: true },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const ws = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(data, 'local-rpc.credential')),
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(ws);
const observed: Record<string, unknown> = {};
const ref = (id: string) => ({ adapter: 'claude-desktop', id: `local_${id}` });
const rpc = <T>(name: string, input: unknown) =>
  hub.request<T>('operation.invoke', { name, input });
const status = async (id: string) => {
  const result = await rpc<Result<WorkDetail>>('work.status', { ref: ref(id), since: finishedAt });
  assert(result.ok, JSON.stringify(result));
  return result.value;
};
try {
  await app.spaceRuntimeService.ready();
  await ws.connect();
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const ask = todos.openMatter({ id: 'archive-proof', sessionId: `neo:${crypto.randomUUID()}`, projectId: null,
    originMessageId: null, title: 'Archive proof', request: 'Archive proof', createdAt: finishedAt - 120_000 });
  for (const entry of entries) {
    const work = ref(entry.id);
    const todo = todos.addTodo(`todo-${entry.title}`, ask.id, { title: entry.title, doneWhen: 'Done',
      instruction: null, named: null, check: null }, finishedAt - 120_000);
    sessions.create(todo.id, { verb: 'start', adapter: work.adapter });
    sessions.recordRef(todo.id, work);
    recordWorkerStarted(raw, work, { startedBy: ask.sessionId, todoId: todo.id, machine: 'fixture', harness: work.adapter });
    todos.updateTodo(todo, { state: 'done', finishedAt }, finishedAt);
    if (entry.title === 'retry') {
      sessions.recordReleasePending(todo.id, { code: 'archive_not_delivered', reason: 'Synthetic refusal',
        since: finishedAt + 1, at: finishedAt + 1, notified: false });
    }
  }
  observed.before = (await status(entries[1].id)).recentInputs?.map(({ human }) => human);
  const refresh = raw.prepare("UPDATE job_queue SET run_at = ? WHERE queue = 'neo.work.driver.refresh' AND status = 'pending' RETURNING id").get(Date.now()) as { id: string } | null;
  assert(refresh);
  const state = () => (raw.prepare('SELECT status FROM job_queue WHERE id = ?').get(refresh.id) as { status: string }).status;
  const deadline = Date.now() + 90_000;
  while (state() !== 'completed' && Date.now() < deadline) await Bun.sleep(200);
  assert.equal(state(), 'completed');
  const archived = (await Promise.all(entries.map(({ id }) => status(id)))).map((value) => !!value.archived);
  observed.archived = Object.fromEntries(cases.map((key, index) => [key, archived[index]]));
  const nativeEvents = readFileSync(join(evidence, 'native-events.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line) as { kind: string; target?: string });
  observed.typedDuringHelperStart = nativeEvents.filter(({ kind, target }) => kind === 'typed-during-helper-start' && target === raceId).length;
  observed.automaticHelperArchiveRequests = nativeEvents.filter(({ kind }) => kind === 'archive').length;
  const manual = await rpc<Result<{ archived: boolean }>>('neo.session.archive', { ref: ref(entries[1].id) });
  observed.manualArchive = manual.ok && !!(await status(entries[1].id)).archived;
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, {
    before: [false, true], archived: { race: false, typed: false, quiet: true, unreadable: false, retry: false },
    typedDuringHelperStart: 1, automaticHelperArchiveRequests: 1, manualArchive: true,
  });
} finally {
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
  await ws.close();
  await app.cleanup();
}
