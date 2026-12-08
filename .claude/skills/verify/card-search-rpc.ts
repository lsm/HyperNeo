import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const run = resolve(process.argv.at(-1)!);
const inMemory = process.argv.includes('memory');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['home', 'workspace', 'evidence']) mkdirSync(join(run, name), { recursive: true });
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { JobQueueProcessor } = await import('../../../packages/daemon/src/storage/job-queue-processor.ts');
const { Database: SQLite } = await import('../../../packages/daemon/src/storage/sqlite-compat.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { createLocalSocket } = await import('../../../packages/daemon/src/lib/pairing/local-credential.ts');
const { createOperationRpcHandler } = await import('../../../packages/daemon/src/lib/operations/rpc-adapter.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');
const start = JobQueueProcessor.prototype.start;
const prepare = SQLite.prototype.prepare;
const processors = new Set<InstanceType<typeof JobQueueProcessor>>();
let measuring = false;
let mainCardSqlAttempts = 0;
SQLite.prototype.prepare = function (...args) {
  const statement = Reflect.apply(prepare, this, args);
  if (!/\bneo_card_search(?:_content|_fts)?\b/i.test(args[0])) return statement;
  return new Proxy(statement, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...values: unknown[]) => {
        if (measuring && ['get', 'all', 'iterate', 'run', 'values'].includes(String(key))) {
          mainCardSqlAttempts++;
          if (!inMemory) throw new Error('card search SQL reached the main thread');
        }
        return Reflect.apply(value, target, values);
      };
    },
  });
};
const evidence: Record<string, unknown> = {};
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: InstanceType<typeof WebSocketClientTransport> | undefined;
try {
  JobQueueProcessor.prototype.start = function () {
    processors.add(this);
    return start.call(this);
  };
  app = await createDaemonApp({
    config: {
      ...getConfig({ host: '127.0.0.1', port: 0, dbPath: inMemory ? ':memory:' : join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }),
      disableWorktrees: true,
      disableGoalProcessing: true,
    },
    verbose: false,
  });
  assert.notEqual(app.server.port, 8399);
  await Promise.all([...processors].map((processor) => processor.stop()));
  const db = app.db.getDatabase();
  db.exec(`INSERT INTO neo_matters (id, session_id, title, request, outcome, created_at, updated_at)
    VALUES ('ask-garden', 'neo:proof', 'Release the garden catalog', 'Upload the finished catalog to the shared drive', 'Published', 1, 1)`);
  db.exec(`INSERT INTO neo_matters (id, session_id, title, request, created_at, updated_at)
    VALUES ('ask-seeds', 'neo:proof', 'Order seedlings', 'Order the spring seedlings', 1, 1)`);
  db.exec(`INSERT INTO neo_todos (id, matter_id, position, title, state, report, evidence, next_action, created_at, updated_at, done_when)
    VALUES ('todo-pack', 'ask-garden', 0, 'Pack the catalog', 'doing', 'Upload finished with exit 0', 'logs/upload.txt', 'waiting on review', 1, 2, 'catalog packed')`);
  db.exec(`INSERT INTO neo_questions (id, matter_id, text, kind, answer, created_at)
    VALUES ('q-first', 'ask-seeds', 'Catalog or seedlings first?', 'choice', '"Catalog finale"', 1)`);
  db.exec(`INSERT INTO neo_matters(id,session_id,title,request,created_at,updated_at)
    VALUES ('ask-bracket','neo:proof','[draft] collection','Finish herbarium',1,1)`);
  db.exec(`INSERT INTO neo_matters(id,session_id,title,request,created_at,updated_at)
    VALUES ('old-chinese','neo:proof','历史记录','旧记录里的构建版本已完成',1,1)`);
  db.exec(`INSERT INTO neo_matters(id,session_id,title,request,status,created_at,updated_at)
    VALUES ('finished-proof','neo:proof','Finished work','Reviewed the result','done',1,2)`);
  db.exec(`INSERT INTO neo_todos (id, matter_id, position, title, state, created_at, updated_at, done_when)
    VALUES ('finished-step', 'finished-proof', 0, 'Review result', 'done', 1, 2, 'Result reviewed')`);
  db.exec(`INSERT INTO neo_questions (id, session_id, text, kind, created_at)
    VALUES ('q-standalone', 'neo:proof', 'Catalog 构建', 'reply', 3)`);
  db.exec(`UPDATE neo_questions SET state = 'answered', answer = '"Index-only answer"', answered_at = 4
    WHERE id = 'q-standalone'`);
  evidence.standaloneIndexed = db.prepare(`SELECT matter_id, body FROM neo_card_search_content
    WHERE entity_id = 'q-standalone'`).get();
  assert.deepEqual(evidence.standaloneIndexed, { matter_id: null, body: 'Index-only answer' });
  assert.throws(() => db.exec(`INSERT INTO neo_questions (id, text, kind, created_at)
    VALUES ('q-ownerless', 'Missing owner', 'reply', 3)`), /CHECK constraint/);
  assert.throws(() => db.exec(`INSERT INTO neo_questions (id, matter_id, session_id, text, kind, created_at)
    VALUES ('q-two-owners', 'ask-seeds', 'neo:proof', 'Two owners', 'reply', 3)`), /CHECK constraint/);
  assert.throws(() => db.exec(`INSERT INTO neo_questions (id, session_id, todo_id, text, kind, created_at)
    VALUES ('q-with-todo', 'neo:proof', 'todo-pack', 'Standalone todo', 'reply', 3)`), /CHECK constraint/);
  db.exec(`INSERT INTO message_search_content(kind,source_id,message_id,session_id,message_type,title,body,timestamp)
    VALUES ('message','old-chinese-title','old-chinese-title','synthetic-old','assistant','历史构建版本','Unrelated body',1),
      ('message','old-chinese-body','old-chinese-body','synthetic-old','assistant','Archive','历史构建版本',1)`);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const invoke = (name: string, input: Record<string, unknown>) =>
    hub.request('operation.invoke', { name, input });
  const retired = ['doneTodos', 'history', 'outcome', 'propose', 'read', 'search', 'settle', 'topic'];
  for (const verb of retired) {
    const name = `neo.ask.${verb}`;
    await assert.rejects(invoke(name, {}), { message: new RegExp(`^Unknown operation: ${name}\\b`) });
  }
  evidence.retiredOperations = retired.length;
  const search = (input: Record<string, unknown>) =>
    hub.request<{
      ok: boolean;
      results: Record<string, unknown>[];
      nextCursor: string | null;
    }>('operation.invoke', { name: 'neo.matter.search', input });
  const shortMessages = await hub.request<{ results: { messageId: string }[] }>('message.search', { query: '构建' });
  assert.deepEqual(shortMessages.results.map((hit) => hit.messageId), ['old-chinese-title']);
  evidence.shortMessageTitles = shortMessages;
  measuring = true;
  const page = await search({ query: 'catalog' });
  evidence.firstPage = page;
  assert.equal(page.ok, true);
  assert.ok(page.results.length >= 3, JSON.stringify(page));
  const todo = page.results.find((hit) => hit.todoId === 'todo-pack');
  const question = page.results.find((hit) => hit.questionId === 'q-first');
  assert.ok(todo && todo.field === 'title', JSON.stringify(page.results));
  assert.ok(String(todo.snippet).toLowerCase().includes('catalog'));
  assert.ok(question && question.field === 'title');
  const report = await search({ query: 'upload' });
  evidence.reportPage = report;
  const body = report.results.find((hit) => hit.todoId === 'todo-pack');
  assert.equal(body.field, 'body');
  assert.ok(String(body.snippet).includes('Upload finished'));
  const answer = await search({ query: 'finale' });
  assert.equal(answer.results.length, 1);
  assert.equal(answer.results[0].questionId, 'q-first');
  assert.equal(answer.results[0].field, 'body');
  const paged = await search({ query: 'catalog', limit: 2 });
  assert.equal(paged.results.length, 2);
  assert.equal(typeof paged.nextCursor, 'string');
  const rest = await search({ query: 'catalog', limit: 2, cursor: paged.nextCursor! });
  assert.equal(rest.results.length, 2);
  assert.equal(rest.nextCursor, null);
  assert.deepEqual([...paged.results, ...rest.results], page.results);
  const standalone = await search({ query: 'index-only' });
  assert.deepEqual(standalone.results.map(({ field, score, snippet, ...pointer }) => pointer), [
    { questionId: 'q-standalone' },
  ]);
  assert.equal(standalone.results[0]?.field, 'body');
  const matterShort = await search({ query: '构建', limit: 1 });
  assert.equal(matterShort.results[0]?.questionId, 'q-standalone');
  assert.equal(matterShort.nextCursor, '1');
  const matterShortRest = await search({ query: '构建', limit: 1, cursor: '1' });
  assert.equal(matterShortRest.results[0]?.matterId, 'old-chinese');
  assert.equal(matterShortRest.nextCursor, null);
  evidence.matterSearch = { standalone, matterShort, matterShortRest, count: page.results.length };
  const bracket = await search({ query: 'herbarium' });
  evidence.bracketPage = bracket;
  assert.equal(bracket.results.length, 1);
  assert.equal(bracket.results[0].field, 'meta');
  const bracketTitle = await search({ query: 'draft' });
  evidence.bracketTitlePage = bracketTitle;
  assert.equal(bracketTitle.results.length, 1);
  assert.equal(bracketTitle.results[0].field, 'title');
  assert.equal(typeof bracketTitle.results[0].snippet, 'string');
  const chinese = await search({ query: '构建版' });
  assert.deepEqual(chinese.results.map((hit) => [hit.matterId, hit.field]), [['old-chinese', 'meta']]);
  const short = await search({ query: '构建' });
  assert.deepEqual(short.results.map((hit) => [hit.matterId, hit.field]), [[undefined, 'title'], ['old-chinese', 'meta']]);
  evidence.oldChineseCard = { threeCharacters: chinese, twoCharacters: short, noPriorCardRead: true };
  await assert.rejects(search({ query: 'a bc' }), /query_too_short/);
  const matter = await invoke('neo.matter.read', { matterId: 'ask-garden' });
  assert.equal(matter.entry.matter.id, 'ask-garden');
  assert.equal(matter.entry.todos[0].matterId, 'ask-garden');
  assert.equal('ask' in matter.entry, false);
  assert.equal('askId' in matter.entry.todos[0], false);
  const attachedQuestion = await invoke('neo.matter.read', { questionId: 'q-first' });
  assert.equal(attachedQuestion.entry.questions[0].matterId, 'ask-seeds');
  await assert.rejects(invoke('neo.matter.read', { askId: 'ask-garden' }), /matter/);
  const standaloneQuestion = await invoke('neo.question.get', { questionId: 'q-standalone' });
  assert.equal(standaloneQuestion.ok, true);
  assert.equal(standaloneQuestion.question.state, 'answered');
  evidence.matterRead = { matter, attachedQuestion, standaloneQuestion };
  const relay = createOperationRpcHandler(app.sessionManager.getOperationRegistry(), () => ({
    device: { kind: 'relay', deviceId: 'synthetic-relay' },
  }));
  const relayCall = (name: string, input: Record<string, unknown>) => relay({ name, input }, {
    messageId: 'relay-proof', method: 'operation.invoke', sessionId: 'global', timestamp: 'proof',
  });
  assert.deepEqual(await relayCall('neo.matter.read', { matterId: 'ask-garden' }), matter);
  const historyInput = { before: { updatedAt: 10, id: 'proof-cursor' } };
  const history = await invoke('neo.matter.history', historyInput);
  assert.equal(history.entries[0].matter.id, 'finished-proof');
  const relayHistory = await relayCall('neo.matter.history', historyInput);
  assert.deepEqual(JSON.parse(JSON.stringify(relayHistory)), history);
  await assert.rejects(relayCall('neo.matter.search', { query: 'catalog' }), /not available to a paired relay device/);
  evidence.relay = { admitted: 2, refused: 1 };
  const done = await invoke('neo.matter.doneTodos', { matterId: 'finished-proof' });
  assert.equal(done.doneCount, 1);
  assert.equal(done.todos[0].matterId, 'finished-proof');
  assert.equal(done.todos[0].id, 'finished-step');
  measuring = false;
  const settled = await invoke('neo.matter.settle', {
    matterId: 'ask-bracket', status: 'dropped', outcome: 'Ended the fixture work',
  });
  assert.equal(settled.matter.status, 'dropped');
  const readBack = await invoke('neo.matter.read', { matterId: 'ask-bracket' });
  assert.equal(readBack.entry.matter.outcome, 'Ended the fixture work');
  evidence.completedAndSettled = { done: done.doneCount, settled: readBack.entry.matter.status };
  evidence.backend = inMemory ? 'memory' : 'file';
  if (inMemory) assert(mainCardSqlAttempts > 0);
  else assert.equal(mainCardSqlAttempts, 0);
  evidence.mainCardSqlAttempts = mainCardSqlAttempts;
} finally {
  measuring = false;
  JobQueueProcessor.prototype.start = start;
  await transport?.close();
  await Promise.all([...processors].map((processor) => processor.stop()));
  await app?.cleanup();
  SQLite.prototype.prepare = prepare;
  writeFileSync(
    join(run, 'evidence/card-search-rpc.json'),
    JSON.stringify(evidence, null, 2)
  );
  for (const name of ['data', 'home', 'workspace']) rmSync(join(run, name), { recursive: true, force: true });
  assert.equal(existsSync(join(run, 'evidence/card-search-rpc.json')), true);
}
console.log(`ok card search answers over the operations door (${inMemory ? 'explicit in-memory fallback' : 'no card SQL on main'}), with bracketed fields and an unloaded old Chinese card`);
