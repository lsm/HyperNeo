process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { CodingAssignmentsRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/assignments.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
import type { NeoPack } from '../../../packages/daemon/src/lib/neo/pack-contract.ts';
import { recordWorkTurns } from '../../../packages/daemon/src/storage/repositories/work-turn-repository.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['evidence', 'bin']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), root = ${JSON.stringify(run)};
fs.appendFileSync(root+'/evidence/gh.log', JSON.stringify(args)+'\\n');
if (args[0] === 'pr' && args[1] === 'view') {
  const url = args.find(x => x.startsWith('https://'));
  if (!url || !url.startsWith('https://github.com/synthetic/facts/pull/')) process.exit(2);
  const closed = url.endsWith('/9') || url.endsWith('/11');
  process.stdout.write(JSON.stringify({ url, state: closed ? 'CLOSED' : url.endsWith('/6') ? 'OPEN' : 'MERGED', headRefOid: 'a'.repeat(40),
    mergeCommit: closed ? null : { oid: 'b'.repeat(40) }, reviews: [], statusCheckRollup: [], createdAt: url.endsWith('/102') ? '2026-10-20T00:01:00Z' : '2026-10-20T00:00:00Z', closedAt: '2026-10-21T00:00:00Z', mergedAt: closed ? null : '2026-10-21T00:00:00Z' }));
} else if (args[0] === 'api' && args[1] === 'graphql' && args.includes('o=synthetic') && args.includes('n=facts')) {
  const closed = args.includes('p=219');
  process.stdout.write(JSON.stringify({ data: { repository: { defaultBranchRef: { name: 'dev' }, issueOrPullRequest: {
    __typename: 'Issue', url: 'https://github.com/synthetic/facts/issues/'+(closed ? 219 : 220), state: closed ? 'CLOSED' : 'OPEN',
    stateReason: closed ? 'COMPLETED' : null, closedByPullRequestsReferences: { nodes: [] }, closedAt: closed ? '2026-10-21T00:00:00Z' : null,
  } } } }));
} else if (args[0] === 'api' && args.some(x => x.startsWith('repos/synthetic/facts/commits/') && x.includes('/check-runs?'))) {
  process.stdout.write(JSON.stringify({ check_runs: [] }));
} else if (args[0] === 'api' && args.some(x => x.startsWith('repos/synthetic/facts/commits/') && x.includes('/status?'))) {
  process.stdout.write(JSON.stringify({ statuses: [] }));
} else process.exit(2);
`, { mode: 0o700 });
const root = 'neo:10000000-0000-4000-8000-000000008973';
const cases = [
  { id: 'merged-delivery', kind: 'pr_merged', state: 'doing', marked: true, done: true },
  { id: 'issue-delivery', kind: 'issue_closed', state: 'doing', marked: true, done: true },
  { id: 'merged-human', kind: 'pr_merged', state: 'blocked', blocker: 'needs-human', done: true },
  { id: 'issue-human', kind: 'issue_closed', state: 'blocked', blocker: 'needs-human', done: true },
  { id: 'merged-worker', kind: 'pr_merged', state: 'blocked', blocker: 'worker', done: true },
  { id: 'open-human', kind: 'pr_merged', state: 'blocked', blocker: 'needs-human', done: false },
  { id: 'removed', kind: 'pr_merged', state: 'removed', done: false },
  { id: 'legacy-conflict', kind: 'conflicting', state: 'doing', expected: 'blocked', done: false },
  { id: 'failed-preserved', kind: 'pr_merged', state: 'blocked', blocker: 'failure', done: false },
  { id: 'merged-failed', kind: 'pr_merged', state: 'blocked', blocker: 'failure', done: true },
  { id: 'named-replacement', kind: 'pr_merged', state: 'doing', done: true },
  { id: 'merged-plan', kind: 'pr_merged', state: 'doing', done: true, plan: true, designOnly: true },
  { id: 'build-plan', kind: 'pr_merged', state: 'doing', done: true, plan: true },
  { id: 'legacy-design', kind: 'pr_merged', state: 'doing', done: true, plan: true, legacy: true },
].filter(item => process.argv.includes('plan') ? item.plan :
  !process.argv.includes('named') || ['merged-delivery', 'named-replacement'].includes(item.id));
const evidence: unknown[] = [];
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
const network = globalThis.fetch;
const installedPacks = NeoService.prototype.installedPacks;
const legacyPack: NeoPack = {
  id: 'synthetic-legacy', describe: 'Synthetic conflicting legacy check', instructions: () => null,
  todos: { schema: () => {}, statusLine: () => null,
    check: async () => ({ done: true, failed: 'Observed failure', evidence: 'Conflicting success' }) },
};
NeoService.prototype.installedPacks = function () { return [...installedPacks.call(this), legacyPack]; };
globalThis.fetch = (() => { throw new Error('External HTTP disabled'); }) as typeof fetch;
try {
  app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.jobProcessor.stop();
  await app.spaceRuntimeService.ready();
  const db = app.db.getDatabase(), store = new NeoAskTodoRepository(db);
  db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES (?, 'Synthetic completion facts', ?, '2026-10-26T00:00:00Z', '2026-10-26T00:00:00Z', 'active', '{"queryMode":"manual"}', '{}')`).run(root, run);
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  for (const [index, item] of cases.entries()) {
    store.openMatter({ id: item.id, title: item.id, request: 'Observe completion', sessionId: root, projectId: null, originMessageId: null, createdAt: 1 });
    const url = `https://github.com/synthetic/facts/pull/${item.id === 'named-replacement' ? 11 : index + 1}`;
    const todo = store.addTodo(item.id, item.id, { title: item.id, doneWhen: 'Declared check passes', instruction: null, named: null,
      ...(item.plan ? { plan: true } : {}), ...(item.designOnly ? { deliveryScope: 'design' as const } : {}),
      check: { pack: item.kind === 'conflicting' ? 'synthetic-legacy' : 'coding', kind: item.kind, params: item.kind === 'pr_merged' ? { urls: [url] } : { issue: 'synthetic/facts#219' } } }, 1);
    if (item.legacy) db.prepare('UPDATE neo_todos SET delivery_scope=NULL, produces_follow_up=0 WHERE id=?').run(todo.id);
    db.prepare('UPDATE neo_todos SET state=?, blocked_by=?, blocked_reason=?, next_action=?, report=? WHERE id=?')
      .run(item.state, item.blocker ?? null, item.blocker ? 'Old blocker' : null, item.blocker ? 'Answer' : null, 'Preserve the complete worker report', todo.id);
    if (item.blocker === 'needs-human') store.askQuestion(`question-${item.id}`, item.id, {
      text: 'Old question', kind: 'yesno', options: null, multiple: false, noLabel: 'No', yesLabel: 'Yes', todoId: todo.id,
    }, 2);
    if (item.marked) {
      await new CodingTodoPrRepository(db).write('record', todo.id, [{ url, head: 'a'.repeat(40), state: 'OPEN', checks: 'none', review: 'none' }], Date.now());
      const assignments = new CodingAssignmentsRepository(db);
      const base = { url, head: 'a'.repeat(40), acceptanceContract: 'synthetic-acceptance', newDispatch: true as const, write: { adapter: 'test', id: 'author' } };
      assert(await assignments.recordLater(todo.id, 'review', { ...base, bot: 'review-bot' }));
      assert(await assignments.recordLater(todo.id, 'qa', { ...base, ref: { adapter: 'test', id: 'qa' }, actor: { kind: 'agent', id: 'qa', harness: 'test', model: 'synthetic' } }));
    }
    if (['merged-delivery', 'named-replacement'].includes(item.id)) {
      const ref = { adapter: 'hyperneo', id: 'synthetic-worker' };
      const replacement = item.id === 'named-replacement';
      const other = `https://github.com/synthetic/facts/pull/${replacement ? 102 : 101}`;
      db.prepare(`INSERT INTO work_delivery_inputs
        (id,todo_id,origin_session_id,target,message,accepted_at,deadline_at,outcome)
        VALUES (?, ?,?,'{}','work',1,2,?)`).run(
        `input-${item.id}`, todo.id, root, JSON.stringify({ ref, receipt: { inputId: `receipt-${item.id}` } })
      );
      const created = Date.parse('2026-10-20T00:00:00Z');
      recordWorkTurns.run(db, { ref, turns: [{
        id: `turn-${item.id}`, startedAt: created - 1000, endedAt: created + 120000,
        ended: 'success', inputs: [`receipt-${item.id}`], urls: [url, other],
        finalUrls: replacement ? [url, other] : [url], complete: true, cursor: '{}',
      }] }, undefined as never);
    }
  }
  ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
    headers: { authorization: `Bearer ${await readLocalCredential()}` },
  } as unknown as string[]);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('WebSocket open failed')); });
  const rpc = (name: string, input: unknown) => new Promise<Record<string, unknown>>((done, fail) => {
    const id = crypto.randomUUID(), timeout = setTimeout(() => fail(new Error(name+' timeout')), 15000);
    ws!.onmessage = event => { const reply = JSON.parse(String(event.data)); if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timeout); evidence.push({ name, input, reply }); reply.error ? fail(new Error(JSON.stringify(reply.error))) : done(reply.data.value ?? reply.data); };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const refresh = async () => {
    const job = app!.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
    await app!.jobProcessor.tick();
    const deadline = Date.now() + 20000;
    while (app!.jobQueue.getJob(job.id)?.status !== 'completed') {
      const current = app!.jobQueue.getJob(job.id)!;
      assert(!['failed', 'dead'].includes(current.status), JSON.stringify(current));
      assert(Date.now() < deadline, 'Driver refresh completed');
      await new Promise(done => setTimeout(done, 10));
    }
  };
  await refresh();
  const observed = cases.map(item => ({ id: item.id, todo: store.getTodo(item.id), question: store.getQuestion(`question-${item.id}`) }));
  evidence.push({ observed });
  for (const item of cases) {
    const response = await rpc('neo.matter.read', { matterId: item.id });
    const entry = response.entry as { todos: { id: string; state: string; plan?: true; evidence: string | null }[] };
    const todo = entry.todos.find(todo => todo.id === item.id);
    assert.equal(todo?.state, item.expected ?? (item.done ? 'done' : item.state), item.id);
    if (item.plan) {
      assert.equal(todo?.plan, true);
      assert.match(todo?.evidence ?? '', /^#\d+ merged$/);
      if (!item.designOnly) {
        assert.equal(store.getTodo(item.id)?.deliveryScope, 'implementation');
        const refused = await rpc('neo.matter.settle', { matterId: item.id, status: 'done', outcome: 'Design merged' });
        assert.equal(refused.ok, false, JSON.stringify(refused));
        assert.match(String(refused.reason), /^successor_missing/);
        if (item.legacy) {
          const scope = () => store.getTodo(item.id)?.deliveryScope;
          const settle = () => rpc('neo.matter.settle', { matterId: item.id, status: 'done', outcome: 'Design merged' });
          const ask = async () => {
            const asked = await rpc('neo.question.ask', { askId: item.id, todoId: item.id, kind: 'choice', designScope: true, options: ['Yes'], text: 'Approve?' });
            assert.equal(asked.ok, true, JSON.stringify(asked));
            return asked.question as { id: string; cause?: string; text: string; options: string[] };
          };
          const neoOnly = await rpc('neo.todo.edit', { todoId: item.id, deliveryScope: 'design' });
          assert.match(String(neoOnly.reason), /^design_scope_human/, JSON.stringify(neoOnly));
          assert.equal(scope(), 'implementation');
          const mixed = await rpc('neo.question.ask', { askId: item.id, todoId: item.id, kind: 'choice', designScope: true, options: ['Yes'], text: 'Approve?', replaces: 'question-other' });
          assert.match(String(mixed.reason), /^design_scope_kind/, JSON.stringify(mixed));
          const card = await ask();
          assert.equal(card.cause, 'plan-design-scope');
          assert.match(card.text, /^Stop plan "legacy-design" at its design\? Its implementation will no longer be required/);
          assert.deepEqual(card.options, ['Stop at the design']);
          const retired = await rpc('neo.question.retire', { questionId: card.id, reason: 'Neo decides' });
          assert.match(String(retired.reason), /^human_decision_required/, JSON.stringify(retired));
          const pressed = await rpc('neo.question.answer', { questionId: card.id, answer: 'Stop at the design' });
          assert.equal(pressed.ok, true, JSON.stringify(pressed));
          assert.equal(scope(), 'design');
          const tightened = await rpc('neo.todo.edit', { todoId: item.id, deliveryScope: 'implementation' });
          assert.equal(tightened.ok, true, JSON.stringify(tightened));
          assert.match(String((await settle()).reason), /^successor_missing/);
          const replayed = await rpc('neo.todo.edit', { todoId: item.id, deliveryScope: 'design' });
          assert.match(String(replayed.reason), /^design_scope_human/, JSON.stringify(replayed));
          const again = await rpc('neo.question.answer', { questionId: card.id, answer: 'Stop at the design' }).catch((error: Error) => ({ ok: false, reason: error.message }));
          assert.equal(again.ok, false, JSON.stringify(again));
          assert.equal(scope(), 'implementation');
          const fresh = await ask();
          assert.equal((await rpc('neo.question.answer', { questionId: fresh.id, answer: 'Stop at the design' })).ok, true);
          assert.equal(scope(), 'design');
          const settledLegacy = await settle();
          assert.equal(settledLegacy.ok, true, JSON.stringify(settledLegacy));
          continue;
        }
        const slice = store.addTodo(`${item.id}-slice`, item.id, { title: 'Build the next slice', doneWhen: 'Built', instruction: null, named: null, check: null, dependsOn: [item.id] }, 2);
        const waiting = await rpc('neo.matter.settle', { matterId: item.id, status: 'done', outcome: 'Design merged' });
        assert.match(String(waiting.reason), /^todos_unfinished: Build the next slice/, JSON.stringify(waiting));
        store.updateTodo(slice, { state: 'done' }, 3);
      }
      const settled = await rpc('neo.matter.settle', { matterId: item.id, status: 'done', outcome: 'Design merged' });
      assert.equal(settled.ok, true, JSON.stringify(settled));
    }
  }
  for (const item of cases) {
    const todo = store.getTodo(item.id)!;
    assert.equal(todo.state, item.expected ?? (item.done ? 'done' : item.state), item.id);
    if (item.expected === 'blocked') assert.equal(todo.blockedReason, 'Observed failure');
    assert.equal(todo.report, 'Preserve the complete worker report');
    if (item.done) assert.equal(todo.blockedBy, null, item.id);
    if (item.blocker === 'needs-human') {
      const question = store.getQuestion(`question-${item.id}`)!;
      assert.equal(question.state, item.done ? 'retired' : 'open', item.id);
      assert.equal(question.answer, null, item.id);
    }
  }
  await refresh();
  assert.deepEqual(cases.filter(item => item.done && !item.legacy).map(item => store.getTodo(item.id)), observed.filter(item => { const entry = cases.find(entry => entry.id === item.id)!; return entry.done && !entry.legacy; }).map(item => item.todo));
  console.log(process.argv.includes('plan')
    ? 'PASS: merged design-only plan settled; merged implementation plan finished its design step, refused settle with successor_missing, waited on the successor step and settled once it finished; an upgraded unscoped design plan refused settle and the Neo-only design edit; the daemon-worded card replaced the Neo-written text, Neo could not retire it, the human press set design scope, a later downgrade after tightening needed a fresh press, then the ask settled; exit_code=0'
    : process.argv.includes('named')
    ? `PASS: named_pr_todos=${cases.length} incidental_unknown_prs=1 owned_replacements=1 public_rpc_done=${cases.length} repeat_refresh_stable=1 exit_code=0`
    : 'PASS: scheduled refresh and real RPC show passed checks as done despite old gates, while a legacy done+failed result remains failed.');
} catch (error) { evidence.push({ error: String(error) }); throw error; }
finally { ws?.close(); await app?.cleanup(); NeoService.prototype.installedPacks = installedPacks; globalThis.fetch = network; writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2)); }
