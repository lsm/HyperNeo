import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { desktopConsent, type DesktopTodoRow } from '../../../packages/daemon/src/lib/desktop/opt-in.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

const run = resolve(process.argv.at(-1)!);
const before = process.argv.includes('--before');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'])
  assert(!process.env[key]);
for (const dir of ['bin', 'evidence', 'workspace']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });

const root = `neo:${crypto.randomUUID()}`;
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
const mcp = createOperationMcpHandler(
  () => app.sessionManager.getOperationRegistry(),
  () => ({ role: 'neo', sessionId: root })
);
const neo = async (name: string, input: Record<string, unknown>) => {
  const reply = await mcp({ name, input: withTodoOperationWork(name, input) });
  const text = (reply.content[0] as { text: string }).text;
  return (reply.isError ? { ok: false, reason: text } : JSON.parse(text)) as {
    ok: boolean; reason?: string; todo?: { askId: string }; question?: { id: string };
  };
};
const evidence: Record<string, unknown> = { before };
let ws: WebSocket | undefined;
try {
  await app.jobProcessor.stop();
  await app.db.createSession({ id: root, title: 'Synthetic direct desktop', workspacePath: join(run, 'workspace'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { authorization: `Bearer ${await readLocalCredential()}` } } as unknown as string[]);
  await new Promise((resolve, reject) => { ws!.onopen = resolve; ws!.onerror = reject; });
  const human = async (content: string) => {
    const id = crypto.randomUUID();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Human message RPC timed out')), 10000);
      ws!.onmessage = (event) => {
        const message = JSON.parse(String(event.data));
        if (message.requestId !== id) return;
        clearTimeout(timer);
        message.error ? reject(new Error(JSON.stringify(message.error))) : resolve();
      };
      ws!.send(JSON.stringify({ id, type: 'REQ', method: 'operation.invoke', data: { name: 'neo.message.send', input: { sessionId: root, requestId: id, content } }, sessionId: 'global', timestamp: new Date().toISOString(), version: '1.0.0' }));
    });
    const rows = app.db.getDatabase().prepare('SELECT id FROM sdk_messages WHERE session_id=? AND sdk_uuid=?').all(root, id) as { id: string }[];
    assert.equal(rows.length, 1);
    await app.db.writeSDKMessage('updateMessageStatus', rows.map((row) => row.id), 'consumed');
    return id;
  };
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'finished.md') } };
  const base = { plan: false, after: [], title: 'Open the invoice', instruction: 'Open the invoice', check, desktopApps: ['com.apple.Safari'] };

  const input = await human('Use Safari to find the March invoice');
  const direct = await neo('neo.todo.add', { ...base, input, sourcePlan: null, goal: false });
  evidence.direct = direct;
  if (before) {
    assert.equal(direct.ok, false);
    assert.match(direct.reason ?? '', /desktop_app_not_approved/);
    console.log('PASS before: a direct message is refused with desktop_app_not_approved');
  } else {
    assert(direct.ok && direct.todo, JSON.stringify(direct));
    const matterId = direct.todo.askId;
    const row = db.prepare(`SELECT t.named, t.desktop_apps AS apps, a.desktop_apps AS askApps FROM neo_todos t JOIN neo_matters a ON a.id = t.matter_id WHERE t.matter_id = ?`).get(matterId) as DesktopTodoRow;
    evidence.row = row;
    assert.deepEqual(JSON.parse(row.apps!), [{ bundleId: 'com.apple.Safari', name: 'Safari', seen: 'all' }]);
    assert.equal(row.askApps, null);
    assert.equal(desktopConsent({ ...row, worker: 'w', id: 't', title: 't', active: 1 }), null);

    const noInput = await neo('neo.todo.add', { ...base, askId: matterId, title: 'Open the next invoice' });
    evidence.noInput = noInput;
    assert.equal(noInput.ok, false, JSON.stringify(noInput));
    assert.equal(store.listTodos(matterId).length, 1);

    const request = await human('There are two invoices on the card');
    const asked = await neo('neo.question.ask', { kind: 'choice', options: ['Use the first invoice'], input: request, sourcePlan: null, goal: false, text: 'Which invoice?', retireWhen: check });
    assert(asked.ok && asked.question, JSON.stringify(asked));
    const reply = crypto.randomUUID();
    await new Promise<void>((resolve, reject) => {
      ws!.onmessage = (event) => { const m = JSON.parse(String(event.data)); if (m.requestId === reply) m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(); };
      ws!.send(JSON.stringify({ id: reply, type: 'REQ', method: 'operation.invoke', data: { name: 'neo.message.send', input: { sessionId: root, requestId: reply, content: 'The second one, in Safari', replyTo: { kind: 'question', id: asked.question!.id } } }, sessionId: 'global', timestamp: new Date().toISOString(), version: '1.0.0' }));
    });
    const rows = db.prepare('SELECT id FROM sdk_messages WHERE session_id=? AND sdk_uuid=?').all(root, reply) as { id: string }[];
    await app.db.writeSDKMessage('updateMessageStatus', rows.map((r) => r.id), 'consumed');
    const cardReply = await neo('neo.todo.add', { ...base, input: reply, sourcePlan: null, goal: false, title: 'Open the second invoice' });
    evidence.cardReply = cardReply;
    assert.equal(cardReply.ok, false, JSON.stringify(cardReply));
    assert.match(cardReply.reason ?? '', /^card_reply:/);
    assert.equal(store.listTodos(matterId).length, 1);
    console.log('PASS direct message adds the Safari todo, the matter lists no apps, the consent check passes; no-input and card-reply adds are refused');
  }
} finally {
  ws?.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/desktop-direct-instruction.json'), JSON.stringify(evidence, null, 2));
}
