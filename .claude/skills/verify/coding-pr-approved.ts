import { neoOperationDoor } from './neo-operation-door.ts';
import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
const url = 'https://github.com/synthetic/project/pull/78', headA = 'a'.repeat(40), headB = 'b'.repeat(40), headC = 'c'.repeat(40);
const factsPath = join(run, 'facts.json'), callsPath = join(run, 'evidence/requests.jsonl');
let facts = { head: headA, approvedHead: headB, bot: 'review-bot[bot]', verdict: 'APPROVED', ci: 'pending', fail: '', flip: '', tail: '', actorType: 'Bot' };
const setFacts = (patch: Partial<typeof facts>) => { facts = { ...facts, ...patch }; writeFileSync(factsPath, JSON.stringify(facts)); };
setFacts({});
writeFileSync(join(run, 'bin/gh'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), path = ${JSON.stringify(factsPath)};
const facts = JSON.parse(fs.readFileSync(path, 'utf8'));
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + String.fromCharCode(10));
const kind = args.includes('view') ? 'view' : args.includes('checks') ? 'checks' : args.some(x => x.endsWith('/reviews')) ? 'reviews' : 'unknown';
if (kind === 'unknown' || facts.fail === kind) { console.error('Synthetic read refused'); process.exit(1); }
let data;
if (kind === 'view') data = { headRefOid: facts.head, state: 'OPEN' };
else if (kind === 'reviews') data = [[{ state: facts.verdict, commit_id: facts.approvedHead, html_url: ${JSON.stringify(url + '#review')}, user: { login: facts.bot, type: facts.actorType } }]];
else data = [{ bucket: facts.ci, name: 'Required', link: ${JSON.stringify(url + '/checks')} }];
if (kind === 'reviews' && facts.tail) data[0].push({ ...data[0][0], state: facts.tail });
if (kind !== 'view' && facts.flip) { facts.head = facts.flip; facts.flip = ''; fs.writeFileSync(path, JSON.stringify(facts)); }
console.log(JSON.stringify(data));
if (kind === 'checks' && facts.ci !== 'pass') process.exit(facts.ci === 'pending' ? 8 : 1);
`, { mode: 0o700 });
const nativeFetch = globalThis.fetch;
globalThis.fetch = ((input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  assert(['127.0.0.1', 'localhost'].includes(url.hostname), `external HTTP refused: ${url.hostname}`);
  return nativeFetch(input, init);
}) as typeof fetch;
let service: NeoService | undefined;
const recover = NeoService.prototype.recover;
NeoService.prototype.recover = async function () { service = this; return recover.call(this); };
const owner = 'neo:10000000-0000-4000-8000-000000009455';
const receipts: unknown[] = [];
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, ws: WebSocket | undefined;
type Receipt = { ok?: boolean; reason?: string; question?: NeoQuestion; todo?: NeoTodo; entry?: { state: string; todos: NeoTodo[]; questions: NeoQuestion[] } };
async function rpc(name: string, input: unknown): Promise<Receipt> {
  if (name === 'neo.todo.add') {
    const result = await neoOperationDoor(app!, owner)(name, withTodoOperationWork(name, input));
    receipts.push({ name, input, result });
    return result;
  }
  assert(ws);
  const id = crypto.randomUUID();
  const result = await new Promise<Receipt>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`${name} timed out`)), 15000);
    ws!.onmessage = event => { const message = JSON.parse(String(event.data)); if (message.id !== id && message.requestId !== id) return; clearTimeout(timer); if (message.error) fail(new Error(JSON.stringify(message.error))); else done(message.data.value ?? message.data); };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input: withTodoOperationWork(name, input) }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  receipts.push({ name, input, result });
  return result;
}
const check = { pack: 'coding', kind: 'pr_approved', params: { url } };
try {
  app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.jobProcessor.stop(); await app.spaceRuntimeService.ready(); assert(service);
  app.db.updateGlobalSettings({ neo: { packs: ['life-admin'] } });
  await app.db.createSession({ id: owner, title: 'Synthetic approval check', workspacePath: run, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const db = app.db.getDatabase(); new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(db);
  for (const id of ['todo', 'question', 'new-head', 'ci', 'human', 'failure']) store.openMatter({ id, sessionId: owner, projectId: null, originMessageId: `neo-track:${id}`, title: id, sourcePlan: null, request: 'Observe approval facts', createdAt: Date.now() });
  ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('WebSocket open failed')); });
  const preference = async (key: string, value: unknown) => { const result = await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/project' }, key, value }); assert.equal(result.ok, true); };
  await preference('mergePolicy', 'review_bot'); await preference('reviewBot', 'review-bot');
  const added = await rpc('neo.todo.add', { plan: false, after: [], askId: 'todo', title: 'Approval arrives', instruction: 'Observe the synthetic PR approval.', check });
  assert(added.ok && added.todo, JSON.stringify(added));
  assert.deepEqual(added.todo.check, check);
  const ask = async (askId: string) => { const result = await rpc('neo.question.ask', { askId, kind: 'choice', options: ['Confirm the review requirement'], text: 'Can you confirm the review requirement?', retireWhen: check }); assert(result.ok && result.question, JSON.stringify(result)); assert.equal(result.question.todoId, undefined); return result.question; };
  const waiting = store.addTodo('waiting', 'question', { title: 'Continue after facts change', check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-yet.txt') } }, doneWhen: 'Observed', instruction: null, named: null }, Date.now());
  const card = await ask('question');
  assert.deepEqual(card.todos, [waiting.id]);
  const readTodo = (todoId: string) => rpc('neo.todo.read', { todoId });
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO neo_pack_preferences(pack, scope_kind, scope_key, key, value_json, set_by, set_at)
    SELECT 'coding', 'repo', 'synthetic/repo-'||i, 'mergePolicy', '"ci_only"', 'human', i FROM n`);
  const prepare = db.prepare;
  let direct = 0;
  const times: number[] = [];
  const sweep = async () => {
    db.prepare = new Proxy(prepare, {
      apply(target, receiver, args) {
        if (String(args[0]).includes('SELECT scope_key FROM neo_pack_preferences')) direct++;
        return Reflect.apply(target, receiver, args);
      },
    });
    const start = performance.now();
    try {
      await service!.todoRunner.checkNow([added.todo!.id], (message, error) => { throw new Error(`${message}: ${error}`); });
    } finally {
      db.prepare = prepare;
      times.push(performance.now() - start);
    }
    await service!.sweepPacks();
  };
  await sweep();
  assert.notEqual(store.getTodo(added.todo.id)?.state, 'done'); assert.equal(store.getQuestion(card.id)?.state, 'open');
  setFacts({ approvedHead: headA, bot: 'another-bot' }); await sweep();
  assert.notEqual(store.getTodo(added.todo.id)?.state, 'done'); assert.equal(store.getQuestion(card.id)?.state, 'open');
  const before = await rpc('neo.matter.read', { matterId: 'question' }); assert.equal(before.entry?.state, 'waiting');
  db.prepare("UPDATE neo_pack_preferences SET value_json = ? WHERE pack = 'coding' AND scope_key = 'synthetic/project' AND key = 'reviewBot'").run(JSON.stringify('review-bot[bot]'));
  setFacts({ bot: 'review-bot', actorType: 'User', tail: 'COMMENTED' }); await sweep();
  const humanCollisionTodo = await readTodo(added.todo.id);
  const humanCollisionCard = await rpc('neo.question.get', { questionId: card.id });
  const humanCollisionWaiting = await rpc('neo.matter.read', { matterId: 'question' });
  receipts.push({ humanCollisionTodo, humanCollisionCard, humanCollisionWaiting });
  assert.notEqual(humanCollisionTodo.todo?.state, 'done');
  assert.equal(humanCollisionCard.question?.state, 'open');
  assert.equal(humanCollisionWaiting.entry?.state, 'waiting');
  assert.equal((await readTodo(waiting.id)).todo?.blockedBy, 'waiting');
  await preference('reviewBot', 'review-bot');
  setFacts({ bot: 'review-bot[bot]', actorType: 'Bot', fail: 'checks', tail: 'COMMENTED' }); await sweep();
  const todoDone = await readTodo(added.todo.id);
  const retired = await rpc('neo.question.get', { questionId: card.id });
  receipts.push({ trailingReview: 'COMMENTED', todoDone, retired });
  assert.equal(todoDone.todo?.state, 'done'); assert.equal(retired.question?.state, 'retired'); assert(retired.question?.retiredReason?.includes(headA)); assert.equal(retired.question?.answer, null);
  const after = await rpc('neo.matter.read', { matterId: 'question' }); assert.equal(after.entry?.state, 'todo'); assert.equal((await readTodo(waiting.id)).todo?.blockedBy, null);
  const newer = await ask('new-head'); setFacts({ head: headB, fail: '' }); await service.sweepPacks();
  assert.equal((await rpc('neo.question.get', { questionId: newer.id })).question?.state, 'open');
  setFacts({ approvedHead: headB, tail: 'PENDING' }); await service.sweepPacks();
  const newHeadPassed = await rpc('neo.question.get', { questionId: newer.id }); assert.equal(newHeadPassed.question?.state, 'retired'); assert(newHeadPassed.question?.retiredReason?.includes(headB));
  await preference('mergePolicy', 'ci_only'); const ci = await ask('ci');
  setFacts({ ci: 'pending' }); await service.sweepPacks(); assert.equal((await rpc('neo.question.get', { questionId: ci.id })).question?.state, 'open');
  setFacts({ ci: 'fail' }); await service.sweepPacks(); assert.equal((await rpc('neo.question.get', { questionId: ci.id })).question?.state, 'open');
  setFacts({ ci: 'pass', fail: 'reviews' }); await service.sweepPacks();
  const ciPassed = await rpc('neo.question.get', { questionId: ci.id }); assert.equal(ciPassed.question?.state, 'retired'); assert(ciPassed.question?.retiredReason?.includes('ci_only'));
  await preference('mergePolicy', 'human'); const human = await ask('human');
  setFacts({ fail: '' }); await service.sweepPacks(); await service.sweepPacks();
  const humanOpen = await rpc('neo.question.get', { questionId: human.id }); assert.equal(humanOpen.question?.state, 'open');
  await preference('mergePolicy', 'review_bot'); const failure = await ask('failure');
  setFacts({ fail: 'reviews' }); await service.sweepPacks(); assert.equal((await rpc('neo.question.get', { questionId: failure.id })).question?.state, 'open');
  setFacts({ fail: '', flip: headC }); await service.sweepPacks();
  assert.equal((await rpc('neo.question.get', { questionId: failure.id })).question?.state, 'open');
  facts = JSON.parse(readFileSync(factsPath, 'utf8')); setFacts({ approvedHead: headC }); await service.sweepPacks();
  const recovered = await rpc('neo.question.get', { questionId: failure.id }); assert.equal(recovered.question?.state, 'retired'); assert(recovered.question?.retiredReason?.includes(headC));
  receipts.push({ before, after, todoDone, retired, newHeadPassed, ciPassed, humanOpen, recovered, isolatedPort: app.server.port });
  console.log(JSON.stringify({direct, times}));
  assert.equal(direct, 0);
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ passed: true, receipts, limits: 'Actual isolated daemon, pack check/runner, question sweep, saved preferences and WebSocket operation receipts; gh metadata is synthetic. No live GitHub, provider, browser or live database.' }, null, 2));
  console.log('PASS: saved-policy approval completes a todo and retires its unlinked card with exact-head evidence; wrong bots, stale/new heads, pending/failed CI, human policy and failed reads stay unmet.');
} finally {
  ws?.close(); await app?.cleanup(); NeoService.prototype.recover = recover; globalThis.fetch = nativeFetch;
  writeFileSync(join(run, 'evidence/receipts.json'), JSON.stringify(receipts, null, 2));
}
