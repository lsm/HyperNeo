process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'evidence', 'bin'])
  mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { NeoService } = await import('../../../packages/daemon/src/lib/neo/service.ts');
const { NeoAskTodoRepository } = await import(
  '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts'
);
const DELIVERY_MS = 12_000;
let deliveredAt = 0;
const deliver = NeoService.prototype.deliverQuestionAnswers;
NeoService.prototype.deliverQuestionAnswers = async function (questionId) {
  if (questionId) await Bun.sleep(DELIVERY_MS);
  await deliver.call(this, questionId);
  if (questionId) deliveredAt = performance.now();
};
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const rpc = async (name: string, input: unknown) => {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)],
    { env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe' }
  );
  const { reply } = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(!reply.error, JSON.stringify(reply));
  return reply.value ?? reply;
};
try {
  assert.notEqual(app.server.port, 8399);
  const { sessionId } = await rpc('neo.open', {});
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  store.openMatter({
    id: 'synthetic-ask',
    sessionId,
    projectId: null,
    originMessageId: null,
    title: 'Synthetic plan',
    request: 'Build',
    createdAt: Date.now(),
  });
  store.askQuestion(
    'synthetic-card',
    'synthetic-ask',
    { text: 'Ship it?', kind: 'reply', options: null, multiple: false, noLabel: null, yesLabel: null },
    Date.now()
  );
  const started = performance.now();
  const receipt = await rpc('neo.question.answer', { questionId: 'synthetic-card', answer: 'Yes' });
  const replyMs = Math.round(performance.now() - started);
  const saved = (await rpc('neo.question.get', { questionId: 'synthetic-card' })).question;
  const deliveredBeforeReply = deliveredAt > 0;
  const deadline = Date.now() + 20_000;
  while (!deliveredAt && Date.now() < deadline) await Bun.sleep(50);
  const evidence = {
    replyMs,
    accepted: receipt.accepted ?? false,
    answer: saved.answer,
    deliveredBeforeReply,
    deliveredAfterMs: Math.round(deliveredAt - started),
  };
  console.log(JSON.stringify(evidence));
  writeFileSync(join(run, 'evidence/card-answer-reply.json'), JSON.stringify(evidence, null, 2));
  assert.equal(receipt.ok, true);
  assert.equal(saved.answer, 'Yes');
  assert.ok(deliveredAt > 0, 'The delivery never finished');
  assert.ok(replyMs < 10_000, `The reply took ${replyMs} ms`);
} finally {
  await app.cleanup();
}
process.exit(0);
