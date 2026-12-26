import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspace = join(run, 'workspace');
const registrations = join(run, 'home/.claude/sessions');
for (const dir of [workspace, registrations, join(run, 'evidence')])
  mkdirSync(dir, { recursive: true });
const session = 'ea644d62-5fc4-4cd2-a449-601ab634fd49';
const transcripts = join(run, 'home/.claude/projects', workspace.replace(/[/.]/g, '-'));
writeFileSync(
  join(registrations, `${process.pid}.json`),
  JSON.stringify({ pid: process.pid, sessionId: session, procStart: 1, entrypoint: 'cli', version: '2.1.330' })
);
writeFileSync(
  join(run, 'bin/claude'),
  `#!/usr/bin/env bun
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const started = ${JSON.stringify(join(run, 'started'))};
if (args[0] === '--version') console.log('2.1.330 (Claude Code)');
else if (args[0] === '--bg') {
  mkdirSync(${JSON.stringify(transcripts)}, { recursive: true });
  const timestamp = new Date().toISOString();
  writeFileSync(${JSON.stringify(join(transcripts, `${session}.jsonl`))}, [
    { type: 'user', uuid: 'first', timestamp, cwd: process.cwd(), message: { content: args.at(-1) } },
    { type: 'assistant', uuid: 'reply', timestamp, cwd: process.cwd(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Synthetic final reply.' }] } },
  ].map((row) => JSON.stringify(row) + '\\n').join(''));
  writeFileSync(started, '');
  console.log('backgrounded · ea644d62 · task');
} else if (args[0] === 'agents') {
  console.log(JSON.stringify(existsSync(started)
    ? [{ id: 'ea644d62', kind: 'background', sessionId: '${session}', pid: ${process.pid}, status: 'idle', name: 'task', state: 'done' }]
    : []));
} else process.exit(1);
`,
  { mode: 0o700 }
);
for (const name of ['gh', 'open'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const root = `neo:${crypto.randomUUID()}`;
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
const mcp = createOperationMcpHandler(
  () => app.sessionManager.getOperationRegistry(),
  () => ({ role: 'neo', sessionId: root })
);
const evidence: Record<string, unknown> = {};
let ws: WebSocket | undefined;
try {
  await app.db.createSession({ id: root, title: 'Synthetic worker response', workspacePath: workspace, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { authorization: `Bearer ${await readLocalCredential()}` } } as unknown as string[]);
  await new Promise((resolve, reject) => { ws!.onopen = resolve; ws!.onerror = reject; });
  const input = crypto.randomUUID();
  await new Promise<void>((resolve, reject) => {
    ws!.onmessage = (event) => { const m = JSON.parse(String(event.data)); if (m.requestId === input) m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(); };
    ws!.send(JSON.stringify({ id: input, type: 'REQ', method: 'operation.invoke', data: { name: 'neo.message.send', input: { sessionId: root, requestId: input, content: `Look into it in ${workspace}` } }, sessionId: 'global', timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const db = app.db.getDatabase();
  const rows = db.prepare('SELECT id FROM sdk_messages WHERE session_id=? AND sdk_uuid=?').all(root, input) as { id: string }[];
  await app.db.writeSDKMessage('updateMessageStatus', rows.map((row) => row.id), 'consumed');
  const reply = await mcp({ name: 'neo.todo.add', input: withTodoOperationWork('neo.todo.add', {
    input, sourcePlan: null, goal: false, plan: false, after: [], title: 'Look into it', instruction: 'Look into it and answer.',
    check: { pack: 'core', kind: 'worker_response', params: {} },
    target: { verb: 'start', adapter: 'claude-code', provider: 'anthropic', model: 'claude-sonnet-5-6', effort: 'medium', place: { machine: hostname(), folder: workspace, name: 'workspace' } },
  }) });
  const text = (reply.content[0] as { text: string }).text;
  assert(!reply.isError, text);
  evidence.added = JSON.parse(text);
  const id = (evidence.added as { todo: { id: string } }).todo.id;
  const read = () =>
    db.prepare('SELECT t.state, t.remaining_json, s.sent_receipt, s.live_status FROM neo_todos t JOIN neo_todo_sessions s ON s.todo_id=t.id WHERE t.id=?').get(id) as { state: string; remaining_json: string | null } | null;
  for (let poll = 0; poll < 90 && !read()?.remaining_json; poll++) await Bun.sleep(1000);
  const after = read();
  evidence.after = after;
  assert.equal(
    after?.remaining_json && JSON.parse(after.remaining_json).asked?.doer,
    `claude-code:${session}`,
    JSON.stringify(evidence)
  );
  console.log('PASS: the daemon accepted the reply of a claude --bg worker and asked it what remains');
} finally {
  ws?.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/claude-code-worker-response.json'), JSON.stringify(evidence, null, 2));
}
