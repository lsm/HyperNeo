import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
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
const cases = ['race', 'typed', 'quiet', 'unreadable', 'retry', 'long-quiet', 'long-typed', 'long-malformed'] as const;
const entries = cases.map((title) => ({ id: crypto.randomUUID(), title, cwd: home, permissionMode: 'auto', pid: 0, status: 'idle' }));
writeFileSync(join(evidence, 'native-sessions.json'), JSON.stringify(entries));
const finishedAt = Date.now() - 20 * 60_000;
const input = (at: number, kind: string) => ({
  type: 'user', uuid: crypto.randomUUID(), timestamp: new Date(at).toISOString(),
  turnOrigin: kind, origin: { kind }, message: { content: `Synthetic ${kind} input` },
});
const padding = (type: string, count: number, afterFinish = 180_000) => (
  JSON.stringify({ type, timestamp: new Date(finishedAt + afterFinish).toISOString(), fixture: 'x'.repeat(64 * 1024) }) + '\n'
).repeat(count);
const claudePadding = padding('assistant', 36);
const raceId = entries[0].id;
writeFileSync(join(evidence, 'fault'), `type-on-helper-start:${raceId}`);
for (const entry of entries) {
  writeFileSync(join(scope, `local_${entry.id}.json`), JSON.stringify({
    sessionId: `local_${entry.id}`, cliSessionId: entry.id, title: entry.title,
    cwd: home, lastActivityAt: finishedAt, permissionMode: 'auto',
  }));
  if (entry.title === 'unreadable') continue;
  const longTyped = entry.title === 'long-typed';
  const lines = [input(finishedAt - 60_000, 'human'), input(longTyped ? finishedAt : finishedAt + 60_000, 'peer')];
  if (entry.title === 'typed' || entry.title === 'retry' || longTyped)
    lines.push(input(longTyped ? finishedAt : finishedAt + 120_000, 'human'));
  const prefix = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
  const malformed = entry.title === 'long-malformed' ? '{broken transcript entry}\n' : '';
  const tail = longTyped ? padding('assistant', 36, 0) : entry.title.startsWith('long-') ? claudePadding : '';
  writeFileSync(join(transcripts, `${entry.id}.jsonl`), prefix + malformed + tail);
}

const codexHome = join(home, '.codex');
mkdirSync(codexHome);
const rollout = join(codexHome, 'synthetic.jsonl');
const codexState = new Database(join(codexHome, 'state_5.sqlite'));
codexState.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT);
CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);`);
codexState.prepare("INSERT INTO threads VALUES ('synthetic', 'Synthetic', '', '', ?, 'desktop', 0, ?, ?, 'never')")
  .run(home, finishedAt, rollout);
codexState.close();
const codexLine = (text: string, kind?: string) => JSON.stringify({
  type: 'response_item', timestamp: new Date(finishedAt + 60_000).toISOString(),
  payload: { type: 'message', role: 'user', id: crypto.randomUUID(), content: [{ type: 'input_text', text }],
    ...(kind ? { internal_chat_message_metadata_passthrough: { content_item_metadata: [{ provenance: { type: kind } }] } } : {}) },
});
const codexDaemonLines = [
  JSON.stringify({ type: 'session_meta', timestamp: new Date(finishedAt - 60_000).toISOString() }),
  codexLine('Synthetic hook context', 'harness'),
  codexLine('Neo routed this to you: do it here.'),
  codexLine('Synthetic peer message\n[HyperNeo agent input]', 'user'),
];
const writeRollout = (lines: string[]) => writeFileSync(rollout, lines.join('\n') + '\n' + padding('event_msg', 68));
writeRollout(codexDaemonLines);

const sweep = NeoService.prototype.refreshDriverWork;
NeoService.prototype.refreshDriverWork = async function (this: NeoService) {
  const swept = await sweep.call(this);
  await this.todoRunner.workerReleases();
  return swept;
};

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
const readStatus = async (work: { adapter: string; id: string }) => {
  const result = await rpc<Result<WorkDetail>>('work.status', { ref: work, since: finishedAt });
  assert(result.ok, JSON.stringify(result));
  return result.value;
};
const status = (id: string) => readStatus(ref(id));
try {
  await app.spaceRuntimeService.ready();
  await ws.connect();
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const ask = todos.openMatter({ id: 'archive-proof', sessionId: `neo:${crypto.randomUUID()}`, projectId: null,
    originMessageId: null, title: 'Archive proof', request: 'Archive proof', createdAt: finishedAt - 120_000 });
  const statusFailure = { id: crypto.randomUUID(), title: 'status-failed' };
  for (const entry of [...entries, statusFailure]) {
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
  const codex = { adapter: 'codex-desktop', id: 'synthetic' };
  const codexQuiet = await readStatus(codex);
  writeRollout([...codexDaemonLines, codexLine('<example>Typed XML</example>', 'user')]);
  const codexTyped = await readStatus(codex);
  observed.codex = [codexQuiet.humanInputSince, codexTyped.humanInputSince];

  const hyperneo = { adapter: 'hyperneo', id: crypto.randomUUID() };
  const now = new Date().toISOString();
  await app.db.createSession({
    id: hyperneo.id, title: 'Synthetic HyperNeo worker', workspacePath: home, createdAt: now,
    lastActiveAt: now, status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const save = (inputKind: 'human' | 'task') => app.db.saveSDKMessage(hyperneo.id, {
    uuid: crypto.randomUUID(), type: 'user', inputKind, parent_tool_use_id: null,
    message: { role: 'user', content: `Synthetic ${inputKind} message` },
  } as SDKMessage);
  assert(await save('task'));
  const hyperneoQuiet = await readStatus(hyperneo);
  assert(await save('human'));
  const hyperneoTyped = await readStatus(hyperneo);
  observed.hyperneo = [hyperneoQuiet.humanInputSince, hyperneoTyped.humanInputSince];

  observed.before = (await status(entries[1].id)).recentInputs?.map(({ human }) => human);
  const refresh = async () => {
    const job = app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
    const deadline = Date.now() + 90_000;
    while (app.jobQueue.getJob(job.id)?.status !== 'completed' && Date.now() < deadline) await Bun.sleep(200);
    assert.equal(app.jobQueue.getJob(job.id)?.status, 'completed');
  };
  await refresh();
  const failure = raw.prepare("SELECT value_json AS value FROM pack_facts WHERE todo_id = 'todo-status-failed' AND pack = 'core' AND key = 'release_pending'").get() as { value: string };
  const pending = JSON.parse(failure.value) as { code: string; reason: string };
  observed.statusFailure = { code: pending.code, reason: pending.reason.replaceAll(ref(statusFailure.id).id, '<fixture>') };
  const states = await Promise.all(entries.map(({ id }) => status(id)));
  const archived = states.map((value) => !!value.archived);
  observed.longTranscriptInput = Object.fromEntries(cases.flatMap((key, index) =>
    key.startsWith('long-') ? [[key, states[index].humanInputSince ?? null]] : []
  ));
  observed.archived = Object.fromEntries(cases.map((key, index) => [key, archived[index]]));
  const nativeEvents = readFileSync(join(evidence, 'native-events.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line) as { kind: string; target?: string });
  observed.typedDuringHelperStart = nativeEvents.filter(({ kind, target }) => kind === 'typed-during-helper-start' && target === raceId).length;
  observed.automaticHelperArchiveRequests = nativeEvents.filter(({ kind }) => kind === 'archive').length;
  const unreadable = entries.find(({ title }) => title === 'unreadable')!;
  writeFileSync(join(transcripts, `${unreadable.id}.jsonl`), JSON.stringify(input(finishedAt + 60_000, 'peer')) + '\n');
  await refresh();
  observed.archivedAfterTranscriptRecovery = !!(await status(unreadable.id)).archived;
  const manual = await rpc<Result<{ archived: boolean }>>('neo.session.archive', { ref: ref(entries[1].id) });
  observed.manualArchive = manual.ok && !!(await status(entries[1].id)).archived;
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, {
    codex: [false, true], hyperneo: [false, true], before: [false, true],
    statusFailure: { code: 'input_unverified', reason: 'No Claude Code Desktop session <fixture>.' },
    archived: { race: false, typed: false, quiet: true, unreadable: false, retry: false, 'long-quiet': true, 'long-typed': false, 'long-malformed': false },
    longTranscriptInput: { 'long-quiet': false, 'long-typed': true, 'long-malformed': null },
    typedDuringHelperStart: 1, automaticHelperArchiveRequests: 2, archivedAfterTranscriptRecovery: true, manualArchive: true,
  });
} finally {
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
  await ws.close();
  await app.cleanup();
}
