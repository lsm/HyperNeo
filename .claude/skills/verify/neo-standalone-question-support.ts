import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(data));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
let service: NeoService | undefined;
const recover = NeoService.prototype.recover;
NeoService.prototype.recover = async function () {
  service = this;
  return recover.call(this);
};
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
const evidence: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const conversationId = crypto.randomUUID();
  const sessionId = `neo:${conversationId}`;
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic question',
    workspacePath: run,
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0, totalTokens: 0, inputTokens: 0, totalCost: 0, toolCallCount: 0,
    },
  });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  app.db.updateGlobalSettings({ language: 'en' });
  const registry = () => app.sessionManager.getOperationRegistry();
  const neo = createOperationMcpHandler(registry, () => ({ sessionId, role: 'neo' }));
  const call = async (name: string, input: Record<string, unknown>) => {
    const result = await neo({ name, input });
    assert(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  const rpc = async (name: string, input: Record<string, unknown>) => {
    const result = await invokeOperation(registry(), name, input, { source: 'rpc', principal: 'local' });
    assert.equal(result.kind, 'completed');
    return (result as { value: Record<string, unknown> }).value;
  };
  const store = new NeoAskTodoRepository(db);
  const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'notes-reviewed.md') } };
  const notes = join(run, 'notes.md');
  writeFileSync(notes, '# Current notes\n');
  const drafts = join(data, 'handoffs', encodeURIComponent(sessionId), 'drafts');
  mkdirSync(drafts, { recursive: true });
  writeFileSync(join(drafts, 'handoff.md'), '# Saved handoff\n');
  const handoff = await call('handoff.publish', { name: 'handoff.md' });
  assert.equal(handoff.kind, 'published');
  const card = store.askQuestion(crypto.randomUUID(), { sessionId }, {
    kind: 'reply', text: 'Do the supporting notes cover it?', document: notes,
    artifacts: [handoff.publicReference], retireWhen: check,
    options: null, multiple: false, noLabel: null, yesLabel: null,
  }, Date.now());
  db.prepare('UPDATE neo_questions SET input_message_id = ? WHERE id = ?')
    .run(crypto.randomUUID(), card.id);
  const source = { kind: 'question', id: card.id };
  const live = await rpc('file.reference.read', { sourceMessageOrCard: source, reference: notes });
  const saved = await rpc('file.handoff.read', { source, reference: handoff.publicReference });
  evidence.attachments = { live, saved };
  evidence.forgedFile = await rpc('file.reference.read', {
    sourceMessageOrCard: source, reference: join(run, 'unmentioned.md'),
  });
  evidence.forgedHandoff = await rpc('file.handoff.read', {
    source, reference: { ...handoff.publicReference, name: 'other.md' },
  });
  assert(service);
  await service.sweepPacks();
  assert.equal(store.getQuestion(source.id)?.state, 'open');
  writeFileSync(check.params.path, 'The check passed.');
  await service.sweepPacks();
  evidence.retirement = await rpc('neo.question.get', { questionId: source.id });
  evidence.noticeCount = app.db.getJobQueueRepo().listActiveByPayload('neo_notes', {
    'to.sessionId': sessionId, messageUuid: `neo-question-retired:${source.id}`,
  }).length;
  assert.deepEqual({
    live: live.accepted,
    handoff: saved.accepted,
    state: (evidence.retirement as { question: { state: string } }).question.state,
    notices: evidence.noticeCount,
  }, { live: true, handoff: true, state: 'retired', notices: 1 });
  assert.match(Buffer.from(live.data as string, 'base64').toString(), /Current notes/);
  assert.match(Buffer.from(saved.data as string, 'base64').toString(), /Saved handoff/);
  assert.deepEqual(evidence.forgedFile, { accepted: false, reason: 'source_unavailable' });
  assert.deepEqual(evidence.forgedHandoff, { accepted: false, reason: 'forbidden' });
  console.log('PASS: the standalone question opened both files, refused forged references, and retired with one notice.');
} finally {
  NeoService.prototype.recover = recover;
  writeFileSync(join(run, 'evidence/neo-standalone-question-support.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
