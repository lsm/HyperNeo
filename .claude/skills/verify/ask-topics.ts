import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoAskEntry, NeoTodoEntry } from '../../../packages/shared/src/types/neo-ask.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'), { recursive: true });
const evidence: unknown[] = [];
const sender = 'neo:10000000-0000-4000-8000-000000000003';
const ids: Record<string, string> = {};
const discussionOutcome = 'Synthetic discussion decision';
const network = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP is disabled'); }) as typeof fetch;
try {
  for (const phase of ['initial', 'restart']) {
    const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
    const transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws` });
    const hub = new MessageHub({ defaultSessionId: 'global' });
    hub.registerTransport(transport);
    try {
      await app.jobProcessor.stop();
      assert.notEqual(app.server.port, 8399);
      evidence.push({ phase, port: app.server.port });
      await transport.connect();
      const rpc = <T>(name: string, input: unknown) => hub.request<T>('operation.invoke', { name, input });
      const db = app.db.getDatabase();
      const registry = () => app.sessionManager.getOperationRegistry();
      const handler = createOperationMcpHandler(registry, () => ({ sessionId: sender, role: 'neo' }));
      const call = async (name: string, input: unknown) => {
        const reply = await handler({ name, input });
        const result = JSON.parse(reply.content[0].text);
        evidence.push({ phase, name, input, isError: reply.isError ?? false, result });
        return result;
      };
      const rpcTopics = async () => {
        const view = await rpc<{ todoAsks: NeoAskEntry[] }>('neo.snapshot', {});
        const topics = Object.fromEntries(view.todoAsks.map((entry) => [entry.ask.id, entry.ask.topic]));
        evidence.push({ phase, name: 'rpc neo.snapshot', topics });
        return topics;
      };
      if (phase === 'initial') {
        const columns = db.prepare("SELECT name FROM pragma_table_info('neo_matters') WHERE name = 'topic'").all();
        assert.equal(columns.length, 1);
        db.prepare("INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic Neo', '/tmp', '2026-11-07T00:00:00Z', '2026-11-07T00:00:00Z', 'active', '{\"queryMode\":\"manual\"}', '{}')").run(sender);
        new NeoRepository(db).reserveBinding({ sessionId: sender, kind: 'neo', projectId: null });
        const approve = (receipt: Parameters<typeof approveStandaloneProposal>[1]) =>
          approveStandaloneProposal(new NeoAskTodoRepository(db), receipt,
            (questionId) => rpc<{ ok: boolean }>('neo.question.answer', { questionId, answer: 'yes' }));
        const labelled = await approve(await call('neo.matter.propose', { title: 'Synthetic screen time', sourcePlan: null, goal: false, request: 'Synthetic request', topic: ' 家长控制 ' }));
        const draft = { title: 'Synthetic inbox', sourcePlan: null, goal: false, request: 'Synthetic request' };
        const plain = await approve(await call('neo.matter.propose', draft));
        assert.equal(labelled.topic, '家长控制');
        assert.equal(plain.topic, null);
        const repeated = await call('neo.matter.propose', draft);
        assert.equal(repeated.matter.id, plain.id);
        assert.equal(repeated.matter.topic, plain.topic);
        new NeoAskTodoRepository(db).focusMatter(plain.id, {
          adapter: 'hyperneo',
          id: 'synthetic-discussion',
          name: 'Discussion',
          label: 'Discussion',
          provider: 'Anthropic',
          link: '/session/synthetic-discussion',
        }, Date.now());
        const discussion = await call('neo.matter.outcome', { matterId: plain.id, outcome: discussionOutcome });
        assert.equal(discussion.matter.outcome, discussionOutcome);
        assert.equal(discussion.matter.status, 'open');
        const tooLong = await handler({ name: 'neo.matter.propose', input: { title: 'Synthetic long', sourcePlan: null, goal: false, request: 'Synthetic request', topic: 'Thirteen char' } });
        evidence.push({ phase, name: 'neo.matter.propose', refused: tooLong.content[0].text });
        assert.equal(tooLong.isError, true);
        const wide = await handler({ name: 'neo.matter.propose', input: { title: 'Synthetic wide topic', sourcePlan: null, goal: false, request: 'Synthetic request', topic: '甲乙丙丁戊己A' } });
        evidence.push({ phase, name: 'neo.matter.propose', wide: wide.content[0].text });
        assert.equal(wide.isError, true, 'reject a 13-cell pick even when it fits in 12 code units');
        assert.equal(db.prepare("SELECT id FROM neo_matters WHERE title = 'Synthetic wide topic'").get(), null);
        const addFromHuman = async (topic: string) => {
          const input = crypto.randomUUID();
          const reply = await invokeOperation(registry(), 'neo.message.send', {
            sessionId: sender, requestId: input, content: 'Synthetic direct request',
          }, { source: 'rpc', principal: 'local' });
          assert.equal(reply.kind, 'completed');
          const message = db.prepare('SELECT id FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ?').get(sender, input) as { id: string };
          await app.db.writeSDKMessage('updateMessageStatus', [message.id], 'consumed');
          return handler({ name: 'neo.todo.add', input: withTodoOperationWork('neo.todo.add', {
            input, topic, plan: false, sourcePlan: null, goal: false, after: [], title: 'Synthetic direct todo', instruction: 'Read the synthetic evidence.',
            check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'finished.md') } },
          }) });
        };
        for (const topic of ['HyperNeo', 'neo-ios', '支付', 'Twelve cells', '甲乙丙丁戊👨‍👩‍👧‍👦']) {
          const offered = await call('neo.matter.propose', { title: `Synthetic ${topic}`, sourcePlan: null, goal: false, request: 'Synthetic request', topic });
          assert.equal((await approve(offered)).topic, topic);
          assert.equal((await call('neo.matter.topic', { matterId: plain.id, topic })).matter.topic, topic);
          const added = await addFromHuman(topic);
          assert(!added.isError, added.content[0].text);
          const { todo } = JSON.parse(added.content[0].text);
          assert.deepEqual(db.prepare('SELECT topic FROM neo_matters WHERE id = ?').get(todo.askId), { topic });
          evidence.push({ name: 'neo.todo.add', topic, askId: todo.askId });
          ids.finished = todo.askId;
          ids.todo = todo.id;
        }
        db.prepare("UPDATE neo_todos SET state = 'done' WHERE id = ?").run(ids.todo);
        const before = db.prepare('SELECT id, topic FROM neo_matters ORDER BY id').all();
        const refusedEdit = await handler({ name: 'neo.matter.topic', input: { matterId: plain.id, topic: '甲乙丙丁戊己A' } });
        const refusedAdd = await addFromHuman('甲乙丙丁戊己A');
        assert.equal(refusedEdit.isError, true);
        assert.equal(refusedAdd.isError, true);
        assert.deepEqual(db.prepare('SELECT id, topic FROM neo_matters ORDER BY id').all(), before);
        assert.equal((await call('neo.matter.topic', { matterId: plain.id, topic: '邮件' })).matter.topic, '邮件');
        assert.equal((await call('neo.matter.doneWhen', { matterId: plain.id, doneWhen: ' 100 users ' })).matter.doneWhen, '100 users');
        await call('neo.matter.settle', { matterId: labelled.id, status: 'dropped', outcome: 'Synthetic drop' });
        const settled = await call('neo.matter.topic', { matterId: labelled.id, topic: 'OAP' });
        assert.deepEqual(settled, { ok: false, reason: 'ask_settled: this ask is dropped.' });
        ids.labelled = labelled.id;
        ids.plain = plain.id;
      }
      const topics = await rpcTopics();
      assert.equal(topics[ids.labelled], '家长控制');
      assert.equal(topics[ids.plain], '邮件');

      type MatterTodo = Omit<NeoTodoEntry, 'askId'> & { matterId: string };
      type MatterEntry = Omit<NeoAskEntry, 'ask' | 'todos'> & { matter: NeoAskEntry['ask']; todos: MatterTodo[] };
      const matterDiscussion = await rpc<{ ok: true; entry: MatterEntry }>('neo.matter.read', { matterId: ids.plain });
      assert.equal(matterDiscussion.entry.matter.outcome, discussionOutcome);
      assert.equal(matterDiscussion.entry.matter.doneWhen, '100 users');
      const current = await rpc<{ ok: true; entry: MatterEntry }>('neo.matter.read', { todoId: ids.todo });
      assert.equal(current.entry.matter.id, ids.finished);
      assert.equal(current.entry.matter.topic, '甲乙丙丁戊👨‍👩‍👧‍👦');
      assert.equal(current.entry.todos[0].matterId, ids.finished);
      const matterPage = await rpc('neo.matter.doneTodos', { matterId: ids.finished });
      assert.deepEqual(matterPage, { ok: true, todos: current.entry.todos, doneCount: 1, nextOffset: null });
      const before = { updatedAt: Date.now() + 1000, id: 'cursor' };
      const matterHistory = await rpc<{ ok: true; entries: MatterEntry[]; nextCursor: unknown }>('neo.matter.history', { before });
      assert.equal(matterHistory.ok, true);
      const matterDrop = matterHistory.entries.find(({ matter }) => matter.id === ids.labelled);
      assert.equal(matterDrop?.matter.topic, '家长控制');
      evidence.push({ phase, matterDiscussion, current, matterPage, matterDrop });
    } finally {
      await transport.close();
      await app.cleanup();
    }
  }
  console.log(`PASS: proposal reuse, focused outcome, topic writes and validation, and both RPC read shapes across restart. Evidence: ${run}/evidence/ask-topics.json`);
} finally { globalThis.fetch = network; writeFileSync(join(run, 'evidence/ask-topics.json'), JSON.stringify(evidence, null, 2)); }
