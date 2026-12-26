import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageSearchWorkerService } from '../../../packages/daemon/src/lib/message-search-worker-service.ts';
import { loadExtensionSchemas } from '../../../packages/daemon/src/lib/space-module-loader.ts';
import { Database } from '../../../packages/daemon/src/storage/index.ts';
import { createReactiveDatabase } from '../../../packages/daemon/src/storage/reactive-database.ts';
import { DaemonInventoryRepository } from '../../../packages/daemon/src/storage/repositories/daemon-inventory-repository.ts';
import { SessionRepository } from '../../../packages/daemon/src/storage/repositories/session-repository.ts';
import { registerSchemaExtension } from '../../../packages/daemon/src/storage/schema/extensions.ts';
import { readWorkTurnPage } from '../../../packages/daemon/src/storage/work-turn-page.ts';

const mode = process.argv[2];
const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
const path = join(run, 'shared-queries.db');
const limit = 250;
const everyMessage = 'message search, words in every message';

if (mode !== 'read') {
  mkdirSync(join(run, 'evidence'), { recursive: true });
  const evidence: Record<string, unknown> = {};
  for (const [step, space] of [['seed', 'on'], ['on', 'on'], ['off', 'off']]) {
    const child = Bun.spawnSync([process.execPath, import.meta.path, 'read', step!, run], {
      env: { ...process.env, HYPERNEO_SPACE: space! },
    });
    console.log(`== ${step}\n${child.stdout}${child.stderr}`);
    assert.equal(child.exitCode, 0, `${step} failed`);
    if (step !== 'seed') evidence[step!] = JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!);
  }
  writeFileSync(join(run, 'evidence/space-shared-query-cost.json'), JSON.stringify(evidence, null, 2));
  const slow = Object.entries(evidence).flatMap(([step, results]) =>
    (results as { name: string; ms: number }[]).filter(({ name, ms }) => ms > limit && name !== everyMessage).map(({ name, ms }) => `${step} ${name}: ${ms} ms`)
  );
  assert.deepEqual(slow, []);
  console.log(`PASS: every shared query stayed under ${limit} ms (not limited: ${everyMessage})`);
  process.exit(0);
}

for (const schema of await loadExtensionSchemas()) registerSchemaExtension(schema);
const db = new Database(path, { messageSearchIndexFlushIntervalMs: 0 });
await db.initialize(createReactiveDatabase(db));
const raw = db.getDatabase();
const step = process.argv[3];
if (step === 'seed') {
  const now = Date.now();
  const insert = (table: string, columns: string) =>
    raw.prepare(`INSERT INTO ${table} (${columns}) VALUES (${columns.split(',').map(() => '?').join(',')})`);
  raw.exec('PRAGMA foreign_keys=OFF');
  raw.transaction(() => {
    const space = insert('spaces', 'id,slug,workspace_path,name,created_at,updated_at');
    const workspace = insert('space_workspaces', 'id,space_id,path,created_at,updated_at');
    const workflow = insert('space_workflows', 'id,space_id,name,created_at,updated_at');
    const agent = insert('space_long_horizon_agents', 'id,space_id,handle,display_name,session_id,created_at,updated_at');
    const goal = insert('space_goals', 'id,space_id,title,created_at,updated_at');
    const scope = insert('evolution_scopes', 'id,space_id,kind,name,objective,created_at,updated_at');
    for (let i = 0; i < 200; i++) {
      space.run(`space-${i}`, `space-${i}`, `/s/${i}`, `Space ${i}`, now, now + i);
      for (let n = 0; n < 5; n++) workspace.run(`ws-${i}-${n}`, `space-${i}`, `/s/${i}/${n}`, now, now);
      for (let n = 0; n < 10; n++) {
        workflow.run(`wf-${i}-${n}`, `space-${i}`, 'flow', now, now + n);
        agent.run(`agent-${i}-${n}`, `space-${i}`, `a${n}`, 'Agent', `session-${i * 10 + n}`, now, now + n);
        goal.run(`goal-${i}-${n}`, `space-${i}`, 'goal', now, now + n);
        scope.run(`scope-${i}-${n}`, `space-${i}`, 'project', 'scope', 'x', now, now + n);
      }
    }
    const session = insert('sessions', 'id,title,workspace_path,created_at,last_active_at,status,config,metadata,type,session_context');
    const iso = new Date(now).toISOString();
    for (let i = 0; i < 5000; i++)
      session.run(`session-${i}`, 'Synthetic', '/s', iso, iso, i % 5 ? 'active' : 'archived', '{}', '{}', 'worker', i % 2 ? `{"spaceId":"space-${i % 200}"}` : null);
    const task = insert('space_tasks', 'id,space_id,task_number,title,status,created_at,updated_at,completed_at,task_agent_session_id');
    const workflowRun = insert('space_workflow_runs', 'id,space_id,workflow_id,title,created_at,updated_at');
    const node = insert('node_executions', 'id,workflow_run_id,workflow_node_id,agent_name,agent_session_id,created_at,updated_at');
    const statuses = ['open', 'done', 'archived', 'cancelled'];
    for (let i = 0; i < 20_000; i++) {
      task.run(`task-${i}`, `space-${i % 200}`, i, 'Synthetic task', statuses[i % 4]!, now, now + i, i % 4 ? now : null, `session-${i % 5000}`);
      workflowRun.run(`run-${i}`, `space-${i % 200}`, `wf-${i % 200}-0`, 'run', now, now + i);
      node.run(`node-${i}`, `run-${i}`, 'n', 'agent', `session-${i % 5000}`, now, now);
    }
    const message = insert('sdk_messages', 'id,session_id,task_id,message_type,sdk_message,timestamp,send_status');
    const content = insert('message_search_content', 'kind,source_id,message_id,session_id,task_id,message_type,title,body,timestamp');
    for (let i = 0; i < 200_000; i++) {
      const long = i < 5000;
      const id = `m-${i}`, sessionId = `session-${long ? 1 : i % 5000}`, taskId = i % 2 ? `task-${i % 20_000}` : null;
      const text = `${i} synthetic words ${i % 1000 ? '' : 'otter '}${i % 5 ? '' : 'harbor lantern '}${'filler text '.repeat(20)}`;
      message.run(id, sessionId, taskId, i % 2 ? 'assistant' : 'user', JSON.stringify({ type: i % 2 ? 'assistant' : 'user', uuid: id, message: { content: [{ type: 'text', text }] } }), new Date(now - 200_000 + i).toISOString(), 'consumed');
      content.run('message', id, id, sessionId, taskId, i % 2 ? 'assistant' : 'user', 'Synthetic', text, now - 200_000 + i);
    }
  })();
  raw.exec('ANALYZE; PRAGMA wal_checkpoint(TRUNCATE)');
  await db.close();
  process.exit(0);
}

const results: { name: string; ms: number; answer: unknown }[] = [];
const timed = async (name: string, read: () => unknown, describe: (value: never) => unknown) => {
  const samples: number[] = [];
  let value: unknown;
  for (let i = 0; i < 5; i++) {
    const began = performance.now();
    const found = await read();
    samples.push(performance.now() - began);
    if (i === 0) value = found;
  }
  results.push({ name, ms: Math.round(Math.max(...samples) * 10) / 10, answer: describe(value as never) });
};
const sessions = new SessionRepository(raw);
const inventory = new DaemonInventoryRepository(raw);
const messages = db.getSDKMessageRepo();
const service = new MessageSearchWorkerService(path);
const total = (found: { results: unknown[] }) => found.results.length;
await timed('message search, rare word', () => messages.searchMessages({ query: 'otter', limit: 50 }), total);
await timed('message search, words in every fifth message', () => messages.searchMessages({ query: 'harbor lantern', limit: 50 }), total);
await timed(everyMessage, () => messages.searchMessages({ query: 'synthetic words', limit: 50 }), total);
await timed('message search in its worker', () => service.search({ query: 'otter', limit: 50 }, 'proof'), total);
await db.searchWorkChatsAsync('warm', 1);
await timed('work search in its worker, rare word', () => db.searchWorkChatsAsync('otter', 20), (found: unknown[]) => found.length);
await timed('work search in its worker, common words', () => db.searchWorkChatsAsync('synthetic words', 20), (found: unknown[]) => found.length);
await timed('turn page of a 5,000-message session', () => readWorkTurnPage(raw, 'session-1', undefined, 20, 0), (page: { turns: unknown[] }) => page.turns.length);
await timed('inventory', () => inventory.read({ limit: 50, includeArchived: false }), (pages: { kind: string; total: number }[]) => pages.map(({ kind, total }) => `${kind} ${total}`).join(', '));
await timed('one session', () => inventory.readSession('session-4998'), (row: { scopeOwned: number }) => row.scopeOwned);
await timed('session status', () => sessions.guardedUpdateSession('session-4995', { status: 'active' }, 'archived'), (outcome) => outcome);
await timed('workspace ownership', () => sessions.isWorkspaceRegisteredToSpace('space-150', '/elsewhere'), (owned) => owned);
await timed('index 50 messages', () => {
  raw.exec("INSERT OR IGNORE INTO message_search_pending SELECT id, 1 FROM sdk_messages WHERE seq > 199900 LIMIT 50");
  return messages.flushMessageSearchIndex(50);
}, (flush: { attempted: number }) => flush.attempted);
for (const { name, ms, answer } of results) console.log(`${String(ms).padStart(8)} ms  ${name}  ${answer}`);
await db.close();
console.log(JSON.stringify(results));
process.exit(0);
