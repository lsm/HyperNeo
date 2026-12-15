import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
const url = 'https://github.com/synthetic/actors/pull/7';
const head = 'a'.repeat(40);
const calls = join(run, 'calls');
writeFileSync(calls, '');
writeFileSync(
  join(run, 'bin/gh'),
  `#!/bin/sh
[ "$1 $2" = "pr view" ] || exit 1
echo view >> "${calls}"
echo '{"body":"Agent: gpt-6.3-astra (effort: medium) via Codex","headRefOid":"${head}","state":"OPEN"}'
`,
  { mode: 0o755 }
);
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
await app.jobProcessor.stop();
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (socketUrl) => createLocalSocket(socketUrl, join(run, 'data/local-rpc.credential')),
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);
try {
  assert.notEqual(app.server.port, 8399);
  await transport.initialize();
  const db = app.db.getDatabase();
  db.exec(`INSERT INTO neo_matters(id,session_id,title,request,created_at,updated_at) VALUES('ask','synthetic','Test','Test',1,1);
    INSERT INTO neo_todos(id,matter_id,position,title,done_when,state,created_at,updated_at)
    VALUES ('todo','ask',1,'Test','Merged','doing',1,1);
    INSERT INTO pack_coding_todos(todo_id,repo) VALUES('todo','github.com/synthetic/actors');
    INSERT INTO neo_pack_preferences(pack,scope_kind,scope_key,key,value_json,set_by,set_at)
    VALUES('coding','repo','synthetic/actors','reviewBot','"fixture-bot"','human',1);
    WITH RECURSIVE projects(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM projects WHERE i<1000)
    INSERT INTO neo_concerns(id,title,summary,context,revision,created_at,updated_at)
    SELECT 'project-'||i,'Project','','',1,1,1 FROM projects;
    INSERT INTO neo_project_workspaces(alias,project_id) VALUES('repository:github.com/synthetic/actors','project-1');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
    INSERT INTO pack_facts(todo_id,pack,key,value_json) SELECT 'todo','coding','historical:'||i,'{}' FROM n`);
  new NeoTodoSessionRepository(db).bind('todo', { adapter: 'codex-desktop', id: 'author' }, 1);
  db.prepare("UPDATE neo_todos SET check_json=? WHERE id='todo'").run(
    JSON.stringify({ pack: 'coding', kind: 'pr_merged', params: { urls: [url] } })
  );
  new CodingPrLedgerRepository(db).stageFacts.observeHead(url, head, 1);
  let direct = 0;
  let assignmentReads = 0;
  let projectReads = 0;
  let policyReads = 0;
  const prepare = db.prepare;
  db.prepare = new Proxy(prepare, {
    apply(target, receiver, args) {
      if (String(args[0]).includes('SELECT t.state FROM neo_todos t JOIN neo_matters')) direct++;
      if (String(args[0]).includes('SELECT key, value_json FROM pack_facts')) assignmentReads++;
      if (String(args[0]).includes("SELECT scope_key FROM neo_pack_preferences")) policyReads++;
      if (/FROM neo_concerns\s+WHERE id NOT IN|FROM neo_project_workspaces WHERE project_id|WITH RECURSIVE projects AS/.test(String(args[0]))) projectReads++;
      return Reflect.apply(target, receiver, args);
    },
  });
  const assign = (patch = {}) =>
    hub.request<{ ok: boolean; reason?: string; assignment?: { bot: string } }>(
      'operation.invoke',
      {
        name: 'neo.coding.assign',
        input: {
          todoId: 'todo',
          url,
          head,
          stage: 'review',
          acceptanceContract: 'original',
          candidates: [],
          ...patch,
        },
      }
    );
  const timings = [];
  for (const mode of ['first', 'repeat']) {
    const start = performance.now();
    const first = await assign();
    assert.equal(first.assignment?.bot, 'fixture-bot', JSON.stringify(first));
    assert.deepEqual(await assign(), first);
    assert.match((await assign({ acceptanceContract: 'changed' })).reason ?? '', /immutable/);
    assert.match((await assign({ head: 'b'.repeat(40) })).reason ?? '', /current PR head/);
    assert.match((await assign({ todoId: 'missing' })).reason ?? '', /live coding todo/);
    assert.match((await assign({ stage: 'verify' })).reason ?? '', /available independent actor/);
    const candidates = [{ adapter: 'claude-code', model: 'claude-opus-5-5', effort: 'high', place: { machine: 'fixture', name: 'Fixture' } }];
    const missing = await assign({ stage: 'verify', candidates });
    assert.match(missing.reason ?? '', /no known project folder/, JSON.stringify(missing));
    const handoff = { state: 'pending', ref: { adapter: 'codex-desktop', id: 'author' } };
    assert.match((await assign({ handoff })).reason ?? '', /independent reviewer/);
    const elapsedMs = performance.now() - start;
    timings.push({ mode, elapsedMs });
  }
  db.prepare = prepare;
  const views = readFileSync(calls, 'utf8').trim().split('\n').length;
  console.log(JSON.stringify({ direct, assignmentReads, policyReads, projectReads, timings, views }));
  assert.equal(views, 8);
  assert.equal(projectReads, 0);
  assert.equal(assignmentReads, 0);
  assert.equal(policyReads, 0);
  assert.equal(direct, 0);
} finally {
  await transport.close();
  await app.cleanup();
}
