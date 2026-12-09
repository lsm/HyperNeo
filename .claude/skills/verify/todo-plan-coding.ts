import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));

const evidence = join(run, 'evidence');
const folder = join(run, 'project');
mkdirSync(evidence);
mkdirSync(folder);
const url = (number: number) => `https://github.com/synthetic/design/pull/${number}`;
const head = 'a'.repeat(40);
const design = [{ path: 'docs/design/cache/expiry.md' }];
const view = (number: number, state: 'OPEN' | 'MERGED') =>
  writeFileSync(join(run, `pr-${number}.json`), JSON.stringify({
    url: url(number), state, headRefOid: head, reviews: [], files: design, changedFiles: 1,
  }));
view(1, 'OPEN');
view(2, 'MERGED');
view(3, 'OPEN');
view(4, 'MERGED');

writeFileSync(join(run, 'bin', 'gh'), `#!/bin/bash
printf '%s\\n' "$*" >> "${evidence}/gh.log"
case "$1 $2" in
  'pr view') cat "${run}/pr-\${3##*/}.json" ;;
  'api --hostname')
    case "$*" in
      */check-runs*) echo '{"check_runs":[]}' ;;
      */status*) echo '{"statuses":[]}' ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: folder }),
    disableWorktrees: true,
  },
  verbose: false,
});
const observed: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const registry = app.sessionManager.getOperationRegistry();
  const owner = 'neo:00000000-0000-4000-8000-000000000542';
  const actor = { source: 'internal' as const, role: 'neo' as const, sessionId: owner };
  const timestamp = new Date().toISOString();
  db.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(owner, 'Synthetic Neo', 'general', folder, timestamp, timestamp, 'active', '{}', '{}');
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });

  const finish = async (todoId: string) => {
    const result = await invokeOperation(registry, 'neo.todo.done', { todoId, reason: 'Work finished' }, actor);
    assert.equal(result.kind, 'completed', JSON.stringify(result));
    return result.value as { ok: boolean; reason?: string };
  };
  const complete = async (number: number, plan: boolean) => {
    const askId = `ask-${number}`;
    store.openMatter({
      id: askId, projectId: null, sessionId: owner, originMessageId: null,
      title: 'Synthetic work', request: 'Record the PR', createdAt: 1,
    });
    const todo = store.addTodo(`todo-${number}`, askId, {
      title: 'PR work', instruction: 'Implement the change', doneWhen: 'PR merged', named: null,
      check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url(number)] } },
      ...(plan ? { plan: true } : {}),
    }, 1);
    const reply = await finish(todo.id);
    observed[number] = reply;
    return reply;
  };

  const open = await complete(1, false);
  assert.equal(open.ok, false, JSON.stringify(open));
  assert.match(open.reason ?? '', /^check_unmet:/);
  store.openMatter({
    id: 'ask-2', projectId: null, sessionId: owner, originMessageId: null,
    title: 'Synthetic work', request: 'Record the PR', createdAt: 1,
  });
  store.addTodo('todo-2', 'ask-2', {
    title: 'PR work', instruction: 'Implement the change', doneWhen: 'PR merged', named: null,
    check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url(2)] } },
  }, 1);
  const met = await invokeOperation(registry, 'neo.todo.edit', { todoId: 'todo-2', done: 'met', evidence: 'PR merged' }, actor);
  assert.equal(met.kind, 'completed', JSON.stringify(met));
  observed[2] = met.value;
  assert.equal((met.value as { ok: boolean }).ok, true, JSON.stringify(met.value));
  assert.equal(store.getTodo('todo-2')?.state, 'done');
  const verified = await complete(4, false);
  assert.equal(verified.ok, true, JSON.stringify(verified));
  const declared = await complete(3, true);
  assert.equal(declared.ok, false, JSON.stringify(declared));
  assert.match(declared.reason ?? '', /^plan_steps_missing:/);
  const calls = readFileSync(join(evidence, 'gh.log'), 'utf8').split('\n').filter(Boolean);
  observed.ghCalls = calls.length;
  assert.ok(calls.some((call) => call.startsWith('pr view') && call.includes('/pull/2')));
  assert.equal(calls.filter((call) => call.includes('graphql')).length, 0);
  assert.equal(calls.filter((call) => /changedFiles|,files/.test(call)).length, 0);
  console.log('PASS: open design PR refused, merged plan:false design PRs finish; a declared plan still needs steps; no PR file reads');
} finally {
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
  await app.cleanup();
}
