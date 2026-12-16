import { createNeoOperations, createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { openDaemonCard } from '../../../packages/daemon/src/lib/neo/daemon-card-write.ts';
import { codingSystemCards } from '../../../packages/daemon/src/lib/neo/packs/coding/system-cards.ts';
import { homeRepositoryCard } from '../../../packages/daemon/src/lib/neo/packs/coding/home/github-card.ts';
import { createNeoHomeGithubOperation } from '../../../packages/daemon/src/lib/neo/packs/coding/home/github.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO neo_matters(id, session_id, title, request, status, created_at, updated_at)
    SELECT 'ask-'||i, 'synthetic', 'Prior', 'Synthetic', 'done', i, i FROM n;
    UPDATE neo_matters SET status='open' WHERE id='ask-20000';
    INSERT INTO neo_home_github(id,state) VALUES(1,'local')`);
  const todos = new NeoAskTodoRepository(db);
  const registry = createOperationRegistry([
    createNeoHomeGithubOperation({
      db: app.db,
      repo: new NeoRepository(db),
      todos,
      defaultSessionId: () => 'synthetic',
    }),
  ]);
  const propose = async (input: { askId: string } | { questionId: string }) => {
    const reply = await invokeOperation(registry, 'neo.home.github', input, {
      source: 'rpc', principal: 'local',
    });
    assert.equal(reply.kind, 'completed');
    return reply.value as { ok: boolean; status?: string; reason?: string };
  };
  const repository = 'example/neo-home';
  const card = homeRepositoryCard(repository);
  const questionId = crypto.randomUUID();
  openDaemonCard(todos, questionId, 'ask-20000', card, Date.now(), [{ systemCards: codingSystemCards }]);
  const bind = db.prepare("UPDATE neo_home_github SET question_id=?,repository=?,question_text=?,state='proposed' WHERE id=1");
  const prepare = db.prepare;
  let direct = 0;
  db.prepare = (...args: Parameters<typeof prepare>) => {
    if (/FROM neo_home_github|FROM neo_(matters|questions) WHERE id = \?/.test(args[0]) && ++direct === 1)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
    return Reflect.apply(prepare, db, args);
  };
  const started = performance.now();
  try {
    assert.match((await propose({ askId: 'ask-19999' })).reason ?? '', /^open_root_ask_required:/);
    assert.equal((await propose({ askId: 'ask-20000' })).status, 'local');
    bind.run(questionId, repository, card.text);
    assert.match((await propose({ questionId })).reason ?? '', /^confirmation_required:/);
    assert.equal((await propose({ askId: 'ask-20000' })).status, 'proposed');
  } finally {
    db.prepare = prepare;
  }
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/reads.json'), JSON.stringify({ direct, ms: performance.now() - started }));
  assert.equal(direct, 0);
  await app.db.updateGlobalSettings({ neo: { packs: ['coding'] } });
  const neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  try {
    const operations = createOperationRegistry(createNeoOperations(neo));
    let policyReads = 0;
    db.prepare = (...args: Parameters<typeof prepare>) => {
      if (/FROM neo_(home_github|rule_proposals)/.test(args[0]) && ++policyReads === 1)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
      return Reflect.apply(prepare, db, args);
    };
    const start = performance.now();
    const result = await invokeOperation(operations, 'neo.question.retire', {
      questionId, reason: 'Synthetic withdrawal',
    }, { source: 'mcp', role: 'neo', sessionId: 'synthetic' });
    const ms = performance.now() - start;
    assert.equal(result.kind, 'completed');
    assert.match(result.value.reason, /^human_decision_required:/);
    assert.equal(todos.getQuestion(questionId)?.state, 'open');
    writeFileSync(join(run, 'evidence/policy.json'), JSON.stringify({ policyReads, ms }));
    assert.equal(policyReads, 0);
    db.prepare = prepare;
    const ordinary = todos.askQuestion(crypto.randomUUID(), 'ask-20000', {
      text: 'Synthetic follow-up', kind: 'reply', options: null, multiple: false, noLabel: null, yesLabel: null,
    }, Date.now());
    const allowed = await invokeOperation(operations, 'neo.question.retire', {
      questionId: ordinary.id, reason: 'No longer needed',
    }, { source: 'mcp', role: 'neo', sessionId: 'synthetic' });
    assert.equal(allowed.kind, 'completed');
    assert.equal(allowed.value.ok, true);
    assert.equal(todos.getQuestion(ordinary.id)?.state, 'retired');
  } finally {
    db.prepare = prepare;
    await neo.dispose();
  }
} finally {
  await app.cleanup();
}
