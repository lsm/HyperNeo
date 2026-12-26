import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const neo = 'neo:10000000-0000-4000-8000-000000000011';
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;
const replies: string[] = [];
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const call = async (name: string, input: unknown, sessionId = neo) => {
    const handler = createOperationMcpHandler(
      () => app.sessionManager.getOperationRegistry(),
      () => ({ sessionId, role: 'neo' })
    );
    const text = (await handler({ name, input })).content[0].text;
    replies.push(`${name} ${text}`);
    return JSON.parse(text);
  };
  db.prepare(
    "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', '/tmp', '2026-11-17T00:00:00Z', '2026-11-17T00:00:00Z', 'active', '{}', '{}')"
  ).run(neo);
  new NeoRepository(db).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  const proposal = { title: 'Roof', sourcePlan: null, request: 'Synthetic request' };
  await call('neo.matter.propose', {
    ...proposal,
    todos: [{ title: 'x', plan: false, after: [], instruction: 'x', check: { pack: 'core', kind: 'x' } }],
  });
  const opened = await call('neo.matter.propose', proposal);
  const matterId = (await approveStandaloneProposal(new NeoAskTodoRepository(db), opened)).id;
  for (const id of [matterId, 'missing']) {
    await call('neo.matter.topic', { matterId: id, topic: 'Home' });
    await call('neo.matter.doneWhen', { matterId: id, doneWhen: 'The roof is dry.' });
    await call('neo.matter.outcome', { matterId: id, outcome: 'Synthetic' });
  }
  await call('neo.matter.topic', { matterId, topic: 'Home' }, 'unbound');
  await call('neo.topic.merge', { from: 'Home', to: 'House' }, 'unbound');
  await call('neo.topic.merge', { from: 'Home', to: 'House' });
  const todo = await call('neo.todo.add', {
    askId: matterId,
    title: 'Check roof',
    plan: false,
    after: [],
    instruction: 'Look at the roof.',
    named: { workKind: 'general' },
    check: { pack: 'core', kind: 'evidence', params: { url: 'https://example.com/proof' } },
  });
  await call('neo.todo.edit', { todoId: todo.todo?.id ?? 'missing', addUrls: ['https://example.com/a'] });
  await call('neo.matter.settle', { matterId, status: 'done', outcome: 'Synthetic' });
  await call('neo.matter.settle', { matterId: 'missing', status: 'done', outcome: 'Synthetic' });
  for (const [name, input] of [
    ['memory.save', { key: 'k', content: 'Synthetic memory' }],
    ['memory.read', { key: 'k' }],
    ['memory.delete', { key: 'k' }],
    ['memory.read', { key: 'k' }],
  ] as const) {
    await call(name, input);
  }
  await call('memory.save', { key: 'k', content: 'Synthetic memory' }, 'unbound');
} finally {
  await app.cleanup();
}
const ids = new Map<string, string>();
const stable = replies
  .join('\n')
  .replace(/(?<!neo:)[0-9a-f]{8}-[0-9a-f-]{27}/g, (id) => {
    if (!ids.has(id)) ids.set(id, `<id${ids.size + 1}>`);
    return ids.get(id)!;
  })
  .replace(/\b1[78]\d{11}\b/g, '<time>');
writeFileSync(join(run, 'evidence/replies.txt'), `${stable}\n`);
console.log(`PASS: ${replies.length} replies recorded`);
process.exit(0);
