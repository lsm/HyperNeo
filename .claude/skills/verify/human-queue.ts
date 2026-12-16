process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
const app = await createDaemonApp({ config, verbose: false });
const receipts: unknown[] = [];
async function rpc(name: string, input: unknown) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const result = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(!result.reply.error, JSON.stringify(result));
  receipts.push({ name, input, reply: result.reply });
  return result.reply.value ?? result.reply;
}
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES ('synthetic-neo', 'synthetic-neo', ?, '2026-11-16T00:00:00Z', '2026-11-16T00:00:00Z', 'active', '{}', '{}')`).run(join(run, 'workspace'));
  new NeoRepository(db).reserveBinding({ sessionId: 'synthetic-neo', projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  const ask = (id: string, createdAt: number) => store.openMatter({ id, sessionId: 'synthetic-neo', projectId: null, originMessageId: null, title: id, request: 'Synthetic request', createdAt });
  const todo = (id: string, askId: string, dependsOn: string[] = [], approvedAt: number | null = 1) => store.addTodo(id, askId, { approvedAt, title: `Title ${id}`, doneWhen: 'Done', instruction: null, check: null, named: null, dependsOn }, 1);
  const card = (id: string, askId: string, todoId: string) => store.askQuestion(id, askId, { text: `Question ${id}?`, kind: 'reply', options: null, multiple: false, noLabel: null, yesLabel: null, todoId }, 2);
  ask('ask-a', 1);
  ask('ask-b', 2);
  todo('asked', 'ask-a');
  todo('first', 'ask-a');
  todo('second', 'ask-a', ['first']);
  todo('aside', 'ask-b');
  todo('unapproved', 'ask-b', [], null);
  card('waiting-card', 'ask-a', 'asked');
  card('held-card', 'ask-b', 'aside');
  ask('ask-c', 3);
  const prUrl = 'https://github.com/example/work/pull/12';
  const prTodo = (id: string, instruction: string | null) => {
    const added = store.addTodo(id, 'ask-c', { approvedAt: 1, title: `Title ${id}`, doneWhen: 'Merged', instruction, check: { pack: 'coding', kind: 'pr_merged', params: { urls: [prUrl] } }, named: null, dependsOn: [] }, 1);
    db.prepare('INSERT INTO pack_coding_todo_prs (todo_id, prs_json, read_at) VALUES (?, ?, 1)').run(id, JSON.stringify([{ url: prUrl, state: 'OPEN', checks: 'failing', review: 'none' }]));
    return added;
  };
  store.updateTodo(prTodo('pr', 'Get the synthetic PR merged.'), { state: 'doing', startedAt: 1 }, 1);
  new NeoTodoSessionRepository(db).create('pr', { verb: 'send', ref: { adapter: 'hyperneo', id: 'synthetic-worker' } } as never);
  prTodo('check-only', null);
  prTodo('own-step', 'Read the synthetic PR yourself.');
  db.prepare("INSERT INTO pack_coding_pr_ledger (repo, number, title, branch, head, state, state_since, read_at) VALUES ('example/work', 12, 'Synthetic PR', 'synthetic', 'abc1234', 'failing', 1, 1)").run();
  const refused = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), 'neo.todo.add', JSON.stringify({ askId: 'ask-c', title: 'No instruction', check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'evidence/none') } }, plan: false, after: [] })], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const refusal = JSON.parse(await new Response(refused.stdout).text());
  receipts.push({ name: 'neo.todo.add', reply: refusal.reply });
  assert.match(JSON.stringify(refusal.reply.error ?? refusal.reply), /work_missing/, 'a todo with no instruction is refused work_missing');
  await rpc('neo.question.hold', { questionId: 'held-card', held: true, requestId: crypto.randomUUID() });
  const { humanQueue } = await rpc('neo.snapshot', {});
  const items = Object.fromEntries(humanQueue.items.map((item: { questionId?: string; todoId?: string }) => [item.questionId ?? item.todoId, item]));
  assert.deepEqual(Object.keys(items).sort(), ['check-only', 'first', 'held-card', 'own-step', 'pr', 'second', 'unapproved', 'waiting-card'], 'covered todos appear only under their cards');
  assert.deepEqual(items['waiting-card'], { step: 'you', askId: 'ask-a', questionId: 'waiting-card', text: 'Question waiting-card?', todos: [{ id: 'asked', title: 'Title asked' }] });
  assert.equal(items['held-card'].step, 'held');
  assert.deepEqual(items.first, { askId: 'ask-a', todoId: 'first', title: 'Title first', owner: 'neo', step: 'working', waitingOn: 'neo' }, "Neo's turn is Working, not Waiting");
  assert.equal(items.second.owner, 'prerequisite', "a todo waiting on an unfinished prerequisite is the prerequisite's step");
  assert.equal(items.second.step, 'waiting');
  assert.equal(items.pr.owner, 'pack', 'a todo whose PR the coding pack still chases is the pack\'s step');
  assert.equal(items.pr.waitingOn, 'pack');
  assert.equal(typeof items.pr.reason, 'string', 'a pack wait carries the pack status line');
  assert.match(items.pr.reason, /#12/);
  assert.deepEqual([items['check-only'].owner, items['check-only'].step, items['check-only'].waitingOn], ['neo', 'working', 'neo'], 'a step with no instruction is Neo\'s turn even while its pack check is unmet');
  assert.deepEqual([items['own-step'].owner, items['own-step'].step, items['own-step'].waitingOn], ['neo', 'working', 'neo'], 'a step with an instruction and no target is Neo\'s own step even while its pack check is unmet');
  assert.equal(items.unapproved.owner, 'neo', 'an unapproved todo is Neo\'s to review');
  assert.equal(items.unapproved.step, 'working');
  assert.deepEqual(humanQueue.counts, { 'ask-a': { you: 1, working: 1, waiting: 1, held: 0 }, 'ask-b': { you: 0, working: 1, waiting: 0, held: 1 }, 'ask-c': { you: 0, working: 2, waiting: 1, held: 0 } });
  const now = Date.now();
  const ref = JSON.stringify({ adapter: 'codex-desktop', id: 'synthetic-worker' });
  db.prepare("UPDATE neo_todos SET state='blocked', blocked_by='waiting', wait_json=? WHERE id='pr'")
    .run(JSON.stringify({ since: now - 2000, reviewAt: now + 600000 }));
  db.prepare("UPDATE neo_todo_sessions SET ref=?, live_status='done', live_since=? WHERE todo_id='pr'").run(ref, now - 3000);
  db.prepare("INSERT INTO work_sessions (adapter,id,name,status,updated_at,last_activity_at) VALUES ('codex-desktop','synthetic-worker','Worker','running',?,?)").run(now, now - 3000);
  async function checkWorker(expected: string) {
    const { humanQueue: queue } = await rpc('neo.snapshot', {});
    const rows = queue.items.filter((row: {todoId?: string}) => row.todoId === 'pr');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].step, expected);
    assert.equal(queue.counts['ask-c'].working, expected === 'working' ? 3 : 2);
    assert.equal(queue.counts['ask-c'].waiting, expected === 'waiting' ? 1 : 0);
    if (expected === 'working') assert.equal(rows[0].owner, 'worker');
  }
  await checkWorker('waiting');
  db.prepare("UPDATE work_sessions SET last_activity_at=? WHERE id='synthetic-worker'").run(now);
  await checkWorker('working');
  db.prepare("UPDATE work_sessions SET status='done' WHERE id='synthetic-worker'").run();
  await checkWorker('waiting');
  card('approval', 'ask-c', 'pr');
  for (const links of [[], ['pr']]) {
    db.prepare("UPDATE neo_questions SET todos=?,todo_id=? WHERE id='approval'")
      .run(JSON.stringify(links), links.length ? null : 'pr');
    for (const held of [false, true]) {
      await rpc('neo.question.hold', { questionId: 'approval', held, requestId: crypto.randomUUID() });
      for (const status of ['running', 'done']) {
        db.prepare("UPDATE work_sessions SET status=? WHERE id='synthetic-worker'").run(status);
        const { humanQueue: queue } = await rpc('neo.snapshot', {});
        assert.equal(queue.items.some((row: {todoId?: string}) => row.todoId === 'pr'), false);
        const approval = queue.items.find((row: {questionId?: string}) => row.questionId === 'approval');
        assert.equal(approval.step, held ? 'held' : 'you');
        assert.deepEqual(approval.todos, [{
          id: 'pr', title: 'Title pr',
          ...(status === 'running' && { owner: 'worker', step: 'working' }),
        }]);
        assert.deepEqual(queue.counts['ask-c'], { you: held ? 0 : 1, working: 2, waiting: 0, held: held ? 1 : 0 });
      }
    }
  }
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ receipts }, null, 2));
  console.log('PASS: the RPC snapshot lists the waiting card, the held card and each uncovered todo in its four-state place (Neo turns, including a step with no instruction or no target despite an unmet pack check, under Working; prerequisite and pack with its status line under Waiting), counted by ask');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ stopped: true }));
}
