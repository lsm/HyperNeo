import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { applyWorkerCardAction } from '../../../packages/daemon/src/lib/neo/worker-card-action.ts';
import { neoCardActionWrites } from '../../../packages/daemon/src/storage/repositories/neo-card-action-worker.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

const run = resolve(process.argv.at(-1)!);
const dbPath = join(run, 'data/daemon.db');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(dbPath));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const askId = 'fixture-approval-outcomes';
const action = {
  kind: 'send' as const,
  app: 'com.example.fixture',
  summary: 'Send the prepared message',
  call: { tool: 'press_key', args: { key: 'Return', element_token: 'fixture-target' } },
};
const config = getConfig({ port: 0, host: '127.0.0.1', dbPath });
const boot = async () => {
  const daemon = await createDaemonApp({ config, verbose: false });
  await daemon.spaceRuntimeService.ready();
  await daemon.jobProcessor.stop();
  return daemon;
};
let app = await boot();
async function rpc(name: string, input: unknown) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const { reply } = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(reply.ok, JSON.stringify(reply));
  return reply;
}

try {
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const sessionId = 'fixture-neo';
  await app.db.createSession({
    id: sessionId, title: sessionId, workspacePath: run,
    createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(),
    status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  store.openMatter({ id: askId, sessionId, projectId: null, originMessageId: null, title: 'Fixture', request: 'Review an action', createdAt: 1 });
  const open = (id: string) => store.askQuestion(id, askId, {
      action, kind: 'choice', text: action.summary, options: ['Approve', "Don't approve"],
      multiple: false, noLabel: null, yesLabel: null,
  }, 2);
  for (const id of ['interrupted', 'recorded', 'legacy', 'uncertain', 'unverifiable', 'missing', 'lost-reply', 'refused', 'host-refusal']) {
    open(id);
    db.prepare(`UPDATE neo_questions SET state = 'answered', answered_by = 'button',
      answer = '["Approve"]', answered_at = 3, actions_applied_at = ?, action_json = ? WHERE id = ?`)
      .run(id === 'legacy' ? 4 : null, JSON.stringify(action), id);
  }
  const openApproval = open(crypto.randomUUID());
  const openDecline = open(crypto.randomUUID());
  await rpc('neo.question.answer', { questionId: openApproval.id, answer: ['Approve'] });
  await rpc('neo.question.answer', { questionId: openDecline.id, answer: ["Don't approve"] });
  const readCards = async () => {
    const read = await rpc('neo.matter.read', { matterId: askId });
    return Object.fromEntries(read.entry.questions.map(({ id, action }: {
      id: string; action?: { outcome?: unknown };
    }) => [id, action]));
  };
  const before = await readCards();
  assert.deepEqual(before[openApproval.id], { ...action, outcome: { refused: 'desktop_action_unavailable' } });
  assert.deepEqual(before[openDecline.id], action);

  const calls: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const replies = {
    recorded: 'confirmed',
    uncertain: 'suspected_noop',
    unverifiable: 'unverifiable',
    refused: 'refused',
  } as Record<string, string>;
  const apply = (question: ReturnType<typeof store.getQuestion>) => applyWorkerCardAction(question!, app.db.gateway, (card) => ({
    async perform() {
      calls.push(card.id);
      if (card.id === 'recorded') {
        started.resolve();
        await release.promise;
      }
      if (card.id === 'lost-reply') throw new Error('Synthetic lost reply');
      return {
        call_id: card.id, bundle_id: action.app, class: 'input',
        decision: card.id === 'host-refusal' ? 'refused' : 'allowed',
        reason: card.id === 'host-refusal' ? 'wrong_app' : null,
        dispatched: card.id !== 'host-refusal',
        content: [{ type: 'text', text: 'Confirmed' }],
        structuredContent: { effect: replies[card.id] },
      };
    },
  }));
  const recorded = store.getQuestion('recorded')!;
  const first = apply(recorded);
  try {
    await Promise.race([started.promise, first.then(() => assert.fail('The approved effect was skipped'))]);
    assert.equal((await readCards()).recorded.outcome, 'pending');
    await apply(recorded);
    assert.deepEqual(calls, ['recorded']);
  } finally {
    release.resolve();
    await first;
  }
  for (const id of ['uncertain', 'unverifiable', 'missing', 'refused', 'host-refusal', 'lost-reply', 'legacy', openApproval.id, openDecline.id])
    await apply(store.getQuestion(id)!);
  assert.deepEqual(calls, ['recorded', 'uncertain', 'unverifiable', 'missing', 'refused', 'host-refusal', 'lost-reply']);
  assert(await app.db.gateway.call(neoCardActionWrites, 'claimCardAction', 'interrupted', 4, 'pending'));

  await app.cleanup();
  app = await boot();
  const restarted = new NeoAskTodoRepository(app.db.getDatabase());
  const callsBeforeRestart = [...calls];
  for (const id of ['interrupted', 'recorded', 'legacy', openApproval.id])
    await apply(restarted.getQuestion(id));
  assert.deepEqual(calls, callsBeforeRestart);
  const observed = await readCards();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ before, calls, observed }, null, 2));
  assert.deepEqual(observed.interrupted, { ...action, outcome: { unknown: 'Daemon restarted before recording the outcome.' } });
  assert.deepEqual(observed.recorded, { ...action, outcome: { done: 'Confirmed' } });
  assert.deepEqual(observed.legacy, action);
  assert.deepEqual(observed[openApproval.id], before[openApproval.id]);
  assert.deepEqual(observed[openDecline.id], before[openDecline.id]);
  assert.deepEqual(observed.uncertain.outcome, { unknown: 'suspected_noop' });
  assert.deepEqual(observed.unverifiable.outcome, { unknown: 'unverifiable' });
  assert.deepEqual(observed.missing.outcome, { unknown: 'Desktop host did not confirm the action.' });
  assert.deepEqual(observed.refused.outcome, { not_done: 'Desktop host refused the action.' });
  assert.deepEqual(observed['host-refusal'].outcome, { not_done: 'wrong_app' });
  assert.deepEqual(observed['lost-reply'].outcome, { unknown: 'Desktop host did not return a usable reply.' });
  console.log('PASS: one effect for overlapping claims, seven synthetic results, one recovered claim, one spent legacy card and one declined card');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ stopped: true }));
}
