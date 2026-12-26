import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'), { recursive: true });
const evidence: unknown[] = [];
const sender = 'neo:10000000-0000-4000-8000-000000000007';
const pull = 'https://github.com/synthetic/proof/pull/7';
const network = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP is disabled'); }) as typeof fetch;
try {
  const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  const port = app.server.port;
  try {
    assert.notEqual(port, 8399);
    await app.jobProcessor.stop();
    const db = app.db.getDatabase();
    db.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic matter proof', '/tmp', '2026-11-12T00:00:00Z', '2026-11-12T00:00:00Z', 'active', '{}', '{}')").run(sender);
    new NeoRepository(db).reserveBinding({ sessionId: sender, kind: 'neo', projectId: null });
    const handler = createOperationMcpHandler(() => app.sessionManager.getOperationRegistry(), () => ({ sessionId: sender, role: 'neo' }));
    const invoke = async (step: string, name: string, input: unknown) => {
      const reply = await handler({ name, input });
      const result = JSON.parse(reply.content[0].text);
      evidence.push({ step, name, input, result });
      console.log(`${step}: ${result.ok ? `ok id=${result.proposal?.questionId ?? result.matter?.id}` : `refused ${result.reason}`}`);
      return result;
    };
    const open = () => db.prepare("SELECT id FROM neo_matters WHERE status = 'open' ORDER BY created_at").all().map((row) => (row as { id: string }).id);

    const large = process.argv.includes('large');
    let outside = 0, inside = 0;
    const prepare = db.prepare;
    if (large) {
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
        INSERT INTO neo_matters (id, session_id, title, request, status, outcome, created_at, updated_at)
        SELECT 'closed-'||i, '${sender}', 'Closed '||i, 'Synthetic request', 'done', 'Finished', i, i FROM n`);
      db.prepare = function (sql, options) {
        if (sql.includes('origin_message_id IS ?2') && sql.includes('title = ?3')) {
          if (db.inTransaction) inside++;
          else outside++;
        }
        return prepare.call(this, sql, options);
      };
    }
    const started = performance.now();
    const first = await invoke('first ask for the pull request', 'neo.matter.propose', { title: 'Review the fix', sourcePlan: null, goal: false, request: `Review ${pull} and merge it` });
    const elapsed = performance.now() - started;

    assert.equal(first.ok, true, JSON.stringify(first));
    if (large) {
      console.log(JSON.stringify({ outside, inside, elapsed }));
      assert.equal(inside, 1, 'Keep the transaction check before creating the proposal');
      assert.equal(outside, 0, 'No synchronous proposal lookup before the transaction');
    }
    if (large) {
      const start = performance.now();
      const blocked = await invoke('try adding work before approval', 'neo.matter.propose', {
        title: 'Review the fix', sourcePlan: null, goal: false, request: 'Review the change',
        todos: [{
          title: 'Check the result', instruction: 'Check the evidence.', plan: false, after: [],
          named: { workKind: 'general' }, estimate: { steps: 1, by: 'neo' },
          check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'pending') } },
        }],
      });
      db.prepare = prepare;
      console.log(JSON.stringify({ todoCheckMs: performance.now() - start, outside, inside }));
      assert.equal(blocked.ok, false);
      assert.match(blocked.reason, /^proposal_todos:/);
      assert.equal(outside, 0, 'Proposal eligibility must not query the main thread');
      assert.equal(inside, 1, 'Refusing todos must not enter another write transaction');
      assert.deepEqual(open(), []);
    }
    const second = await invoke('second ask for the same pull request', 'neo.matter.propose', { title: 'Deploy the fix', sourcePlan: null, goal: false, request: 'Deploy synthetic/proof#7 once it is merged' });
    assert.equal(second.ok, false);
    assert(second.reason.startsWith('ask_open:'), second.reason);
    assert(second.reason.includes(`(${first.proposal.questionId})`), second.reason);
    assert.deepEqual(open(), []);
    const retry = await invoke('retry with the first title', 'neo.matter.propose', { title: 'Review the fix', sourcePlan: null, goal: false, request: `Review ${pull} and merge it` });
    assert.equal(retry.proposal.questionId, first.proposal.questionId);
    const other = await invoke('ask for another pull request', 'neo.matter.propose', { title: 'Review the next', sourcePlan: null, goal: false, request: 'Review synthetic/proof#8' });
    assert.equal(other.ok, true, JSON.stringify(other));
    const plain = await invoke('ask that names no pull request', 'neo.matter.propose', { title: 'Tidy the notes', sourcePlan: null, goal: false, request: 'No reference here' });
    assert.equal(plain.ok, true, JSON.stringify(plain));
    assert.deepEqual(open(), []);
    const store = new NeoAskTodoRepository(db);
    const matter = await approveStandaloneProposal(store, first);
    assert.deepEqual(open(), [matter.id]);
    if (process.argv.includes('family-order')) {
      const add = (id: string, askId: string) => store.addTodo(id, askId, {
        title: id, doneWhen: 'Recorded', check: null, named: null, instruction: null,
      }, 4);
      add('parent-step', matter.id);
      for (const [id, createdAt] of [['a', 3], ['z', 2], ['b', 2]] as const) {
        const child = store.openMatter({ ...matter, id, parentId: matter.id, title: id, createdAt });
        add(id, id);
        store.settleMatter(child, 'done', 'Recorded', 5);
      }
      const retry = await invoke('retry with child matters', 'neo.matter.propose', {
        title: matter.title, request: matter.request, sourcePlan: null, goal: false,
      });
      assert.equal(retry.matter.id, matter.id);
      assert.deepEqual(retry.todos.map((todo: { id: string }) => todo.id), ['parent-step', 'z', 'b', 'a']);
    }
    if (process.argv.includes('outcome')) {
      db.prepare(`INSERT INTO neo_matters (id,session_id,title,request,status,created_at,updated_at)
        VALUES ('discussion',?,'Decision','Discuss','open',1,1),('history',?,'History','Archive','done',1,1)`).run(sender,sender);
      store.focusMatter('discussion', {adapter:'hyperneo', id:'discussion', name:'Discussion', label:'Discussion', provider:'Anthropic', link:'/session/discussion'}, 2);
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
        INSERT INTO neo_todos(id,matter_id,position,title,done_when,state,created_at,updated_at)
        SELECT 'task-'||i, CASE WHEN i<=2 THEN 'discussion' ELSE 'history' END,20001-i,'Task','Done','done',1,1 FROM n`);
      let mainSql = 0;
      db.prepare = function (sql, options) {
        if (sql.includes('focused_session_json AS focusedSessionJson') ||
          sql.includes('matter_id AS askId, position') || sql.includes('UPDATE neo_matters SET outcome')) mainSql++;
        return prepare.call(this, sql, options);
      };
      const start = performance.now();
      const result = await invoke('record focused decision', 'neo.matter.outcome', { matterId: 'discussion', outcome: 'Keep both tasks' });
      db.prepare = prepare;
      console.log(JSON.stringify({ mainSql, outcomeMs: performance.now() - start }));
      assert.equal(result.matter.outcome, 'Keep both tasks');
      assert.equal(store.getMatter('discussion')?.outcome, 'Keep both tasks');
      assert.deepEqual(result.todos.map((todo: {id: string}) => todo.id), ['task-2','task-1']);
      assert.equal(mainSql, 0);
      const gateway = app.db.gateway, send = gateway.call.bind(gateway);
      gateway.call = (async (...args) => {
        if (args[1] === 'commitFocusedOutcome') {
          db.exec("UPDATE neo_matters SET status='done', outcome='Settled' WHERE id='discussion'");
        }
        return send(...args);
      }) as typeof gateway.call;
      const raced = await invoke('settle before writing the outcome', 'neo.matter.outcome', {
        matterId: 'discussion', outcome: 'Late change',
      });
      gateway.call = send;
      assert.equal(raced.ok, false);
      assert.match(raced.reason, /^ask_settled:/);
      assert.equal(store.getMatter('discussion')?.outcome, 'Settled');
    }
    if (large) {
      db.prepare(`INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
        VALUES ('existing', ?, 1, 'Existing work', 'Done', 'done', 1, 1)`).run(matter.id);
      let mainTodoReads = 0, mainTopicWrites = 0, mainMergeReads = 0;
      db.prepare = function (sql, options) {
        if (sql.includes('SELECT DISTINCT topic FROM neo_matters')) mainMergeReads++;
        if (sql.includes('UPDATE neo_matters SET topic')) mainTopicWrites++;
        if (sql.includes('matter_id AS askId, position') && sql.includes('WHERE matter_id')) mainTodoReads++;
        return prepare.call(this, sql, options);
      };
      const start = performance.now();
      const approved = await invoke('retry after approval', 'neo.matter.propose', {
        title: matter.title, request: matter.request, sourcePlan: null, goal: false,
      });
      console.log(JSON.stringify({ receiptMs: performance.now() - start, mainTodoReads }));
      assert.equal(approved.matter.id, matter.id);
      assert.deepEqual(approved.todos.map((todo: { id: string }) => todo.id), ['existing']);
      assert.equal(mainTodoReads, 0, 'Read the approved proposal receipt in the worker');
      const planning = performance.now();
      const invalid = await invoke('add work with a missing dependency', 'neo.matter.propose', {
        title: matter.title, request: matter.request, sourcePlan: null, goal: false,
        todos: [{
          title: 'Follow up', instruction: 'Check the evidence.', plan: false, after: ['missing'],
          named: { workKind: 'general' }, estimate: { steps: 1, by: 'neo' },
          check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'pending') } },
        }],
      });
      console.log(JSON.stringify({ planningMs: performance.now() - planning, mainTodoReads }));
      assert.equal(invalid.ok, false);
      assert.match(invalid.reason, /^dependency_not_found:/);
      assert.equal(mainTodoReads, 0, 'Check proposal dependencies off the main thread');
      const recheck = performance.now();
      const repeated = await invoke('repeat an existing todo', 'neo.matter.propose', {
        title: matter.title, request: matter.request, sourcePlan: null, goal: false,
        todos: [{
          title: 'Existing work', instruction: 'Check the evidence.', plan: false, after: [],
          named: { workKind: 'general' }, estimate: { steps: 1, by: 'neo' },
          check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'pending') } },
        }],
      });
      console.log(JSON.stringify({ recheckMs: performance.now() - recheck, mainTodoReads }));
      assert.equal(repeated.ok, true, JSON.stringify(repeated));
      assert.deepEqual(repeated.todos.map((todo: { id: string }) => todo.id), ['existing']);
      assert.equal(mainTodoReads, 0, 'Recheck recorded work in the worker');
      db.exec(`UPDATE neo_matters SET topic = CASE created_at % 4
        WHEN 0 THEN 'Books' WHEN 1 THEN 'B OOKS' WHEN 2 THEN 'Trips' END WHERE id LIKE 'closed-%'`);
      const mergeStart = performance.now();
      const merged = await invoke('merge topic variants', 'neo.topic.merge', { from: 'Books', to: 'Reading' });
      console.log(JSON.stringify({ mergeMs: performance.now() - mergeStart, mainMergeReads, mainTopicWrites, merged }));
      assert.equal(merged.merged, 10000);
      assert.deepEqual(db.prepare(`SELECT topic, count(*) AS n FROM neo_matters
        WHERE id LIKE 'closed-%' GROUP BY topic ORDER BY topic`).all(), [
        { topic: null, n: 5000 }, { topic: 'Reading', n: 10000 }, { topic: 'Trips', n: 5000 },
      ]);
      const repeat = await invoke('repeat merge', 'neo.topic.merge', { from: 'Books', to: 'Reading' });
      assert.equal(repeat.merged, 0);
      assert.equal(mainMergeReads + mainTopicWrites, 0, 'Merge topics in the worker');
      const topicStart = performance.now();
      const edited = await invoke('change topic', 'neo.matter.topic', { matterId: matter.id, topic: 'Review' });
      db.prepare = prepare;
      console.log(JSON.stringify({ topicMs: performance.now() - topicStart, mainTodoReads, mainTopicWrites }));
      assert.equal(edited.matter.topic, 'Review');
      assert.deepEqual(edited.todos.map((todo: { id: string }) => todo.id), ['existing']);
      assert.deepEqual(store.listTodos(matter.id).map(todo => todo.id), ['existing']);
      assert.equal(mainTodoReads, 0, 'Load the topic receipt in the worker');
      db.prepare("INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at) VALUES ('race', ?, 'Race', 'Change topic', 'open', 1, 1)").run(sender);
      const gateway = app.db.gateway, send = gateway.call.bind(gateway);
      let settled = false;
      gateway.call = (async (...args) => {
        const result = await send(...args);
        if (!settled && args[1] === 'getMatter' && args[2] === 'race') {
          settled = true;
          db.prepare("UPDATE neo_matters SET status = 'done' WHERE id = 'race'").run();
        }
        return result;
      }) as typeof gateway.call;
      const raceStart = performance.now();
      const raced = await invoke('edit during settlement', 'neo.matter.topic', { matterId: 'race', topic: 'Review' });
      gateway.call = send;
      console.log(JSON.stringify({ raceMs: performance.now() - raceStart, ok: raced.ok }));
      assert.equal(store.getMatter('race')?.status, 'done');
      assert.equal(store.getMatter('race')?.topic, null);
      assert.equal(raced.ok, false);
      assert.equal(raced.reason, 'ask_settled: this ask is done.');
      assert.equal(mainTopicWrites, 0, 'Edit the topic in the worker');
      gateway.call = (async (...args) => {
        if (args[1] === 'commitMatterEdit') {
          db.prepare("UPDATE neo_matters SET session_id = 'other' WHERE id = ?").run(matter.id);
        }
        return send(...args);
      }) as typeof gateway.call;
      const moved = await invoke('change owner before the topic write', 'neo.matter.topic', { matterId: matter.id, topic: 'Late' });
      gateway.call = send;
      assert.equal(moved.ok, false);
      assert.match(moved.reason, /^ask_changed:/);
      assert.equal(store.getMatter(matter.id)?.topic, 'Review');
      db.prepare('UPDATE neo_matters SET session_id = ? WHERE id = ?').run(sender, matter.id);
    }
    const settled = await invoke('settle the first ask', 'neo.matter.settle', { matterId: matter.id, status: 'dropped', outcome: 'Synthetic: not needed' });
    assert.equal(settled.ok, true, JSON.stringify(settled));
    const again = await invoke('ask for the pull request after the first is settled', 'neo.matter.propose', { title: 'Deploy the fix', sourcePlan: null, goal: false, request: 'Deploy synthetic/proof#7 once it is merged' });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.notEqual(again.proposal.questionId, first.proposal.questionId);

    const project = new NeoRepository(db).saveProject({ id: 'synthetic-proof', title: 'Synthetic proof', summary: '', context: '' }, 0);
    assert(project);
    db.prepare('INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, ?)').run('repo:synthetic/proof', project.id);
    let projectReads = 0;
    if (process.argv.includes('project-reads')) {
      db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
        INSERT INTO neo_matters (id, session_id, project_id, title, request, status, outcome, created_at, updated_at)
        SELECT 'prior-'||i, ?, ?, 'Prior '||i, 'Review synthetic/proof#'||(i+100),
          CASE WHEN i<=300 THEN 'open' ELSE 'done' END, CASE WHEN i>300 THEN 'Finished' END, i, i FROM n`).run(sender, project.id);
      db.prepare = function (sql, options) {
        if (sql.includes('SELECT DISTINCT lower(CASE WHEN alias')) projectReads++;
        return prepare.call(this, sql, options);
      };
    }
    const fullStart = performance.now();
    const full = await invoke('project ask for the full form', 'neo.matter.propose', { projectId: project.id, title: 'Review nine', sourcePlan: null, goal: false, request: 'Review https://github.com/synthetic/proof/pull/9' });
    db.prepare = prepare;
    console.log(JSON.stringify({ projectReads, fullMs: performance.now() - fullStart }));
    assert.equal(projectReads, 0, 'Fully qualified references do not need project repositories');
    assert.equal(full.ok, true, JSON.stringify(full));
    for (const request of ['Merge PR #9 once green', 'Deploy proof#9', 'Deploy Proof#9', 'Merge #009', 'Deploy proof#009'])
      assert.match((await invoke(`project ask for "${request}"`, 'neo.matter.propose', { projectId: project.id, title: `Short ${request}`, sourcePlan: null, goal: false, request })).reason, new RegExp(`^ask_open: .*\\(${full.proposal.questionId}\\) is already open for synthetic/proof#9`));
    const unbound = await invoke('ask with no project for "#9"', 'neo.matter.propose', { title: 'Loose nine', sourcePlan: null, goal: false, request: 'Merge #9' });
    assert.equal(unbound.ok, true, JSON.stringify(unbound));
    const next = await invoke('project ask for "#10"', 'neo.matter.propose', { projectId: project.id, title: 'Ten', sourcePlan: null, goal: false, request: 'Merge #10' });
    assert.equal(next.ok, true, JSON.stringify(next));
    if (process.argv.includes('project-reads')) {
      db.exec("UPDATE neo_matters SET request = replace(request, 'synthetic/proof#', '#') WHERE status = 'open' AND id LIKE 'prior-%'");
      const other = new NeoRepository(db).saveProject({ id: 'outside', title: 'Other project', summary: '', context: '' }, 0);
      assert(other);
      db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
        INSERT INTO neo_project_workspaces (alias, project_id) SELECT 'repo:outside/repo'||i, ? FROM n`).run(other.id);
      projectReads = 0;
      db.prepare = function (sql, options) {
        if (sql.includes('SELECT DISTINCT lower(CASE WHEN alias')) projectReads++;
        return prepare.call(this, sql, options);
      };
      const shortStart = performance.now();
      const duplicate = await invoke('match shorthand across open matters', 'neo.matter.propose', {
        projectId: project.id, title: 'Look at the first change', sourcePlan: null, goal: false, request: 'Review #101',
      });
      db.prepare = prepare;
      console.log(JSON.stringify({ projectReads, shortMs: performance.now() - shortStart }));
      assert.match(duplicate.reason, /ask_open: .*prior-1.*synthetic\/proof#101/);
      assert.equal(projectReads, 1);
      db.prepare('INSERT INTO neo_project_workspaces (alias, project_id) VALUES (?, ?)').run('repo:synthetic/other', project.id);
      const ambiguous = await invoke('retry after binding another repository', 'neo.matter.propose', {
        projectId: project.id, title: 'Look at the first change', sourcePlan: null, goal: false, request: 'Review #101',
      });
      assert.equal(ambiguous.ok, true, JSON.stringify(ambiguous));
    }
  } finally {
    await app.cleanup();
    await assert.rejects(network(`http://127.0.0.1:${port}`));
    console.log(`Closed daemon port ${port}`);
  }
  console.log('PASS: the real daemon refuses a second open proposal for the same pull request with the first card’s id, also when it is written proof#N, #N, PR #N or with leading zeros in a project bound to that repository, and opens it once the first is settled.');
} finally { globalThis.fetch = network; writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2)); }
