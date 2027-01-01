import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { WorkRef } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

const run = process.argv.at(-1)!;
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);

const publication: WorkRef = { adapter: 'claude-desktop', id: 'local_linked_publication' };
const card: WorkRef = { adapter: 'claude-desktop', id: 'local_linked_card' };
const controls = new Map<string, 'off' | 'on'>([publication, card].map((ref) => [ref.id, 'off']));
const requests: string[] = [];
const bridge = 'https://claude.ai/code/session_SyntheticOpen';
const observed: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const base = app.sessionManager.getOperationRegistry();
  const registry = createOperationRegistry(base.entries.map((operation) => {
    if (!['work.status', 'work.remoteControl'].includes(operation.name)) return operation;
    return {
      ...operation,
      execute: async (args, caller) => {
        const { ref } = args as { ref: WorkRef };
        const state = controls.get(ref.id);
        if (state === undefined) return operation.execute(args, caller);
        if (operation.name === 'work.remoteControl') {
          requests.push(ref.id);
          controls.set(ref.id, 'on');
          return { ok: true, value: { delivered: true, state: 'on', url: bridge } };
        }
        return {
          ok: true,
          value: {
            ref,
            title: ref.id,
            place: { machine: 'synthetic', name: 'Synthetic Desktop' },
            lastActivityAt: 1,
            status: 'done',
            remoteControl: state,
            link: `claude://claude.ai/epitaxy/${ref.id}`,
            remoteLink: 'https://claude.ai/code/session_RetainedStale',
          },
        };
      },
    };
  }));
  app.sessionManager.setOperationRegistryProvider(() => registry);
  const caller = { source: 'rpc' as const, principal: 'local' };
  const opened = await invokeOperation(registry, 'neo.open', {}, caller);
  assert(opened.kind === 'completed');
  const sessionId = (opened.value as { sessionId: string }).sessionId;
  assert.match(sessionId, /^neo:/);
  const call = createOperationMcpHandler(() => registry, () => ({ sessionId, role: 'neo' }));
  const invoke = async (name: string, input: unknown) => {
    const reply = await call({ name, input });
    assert(!reply.isError, JSON.stringify(reply));
    return JSON.parse(reply.content[0].text);
  };
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  store.openMatter({
    id: 'source-ask', sessionId, projectId: null, originMessageId: null,
    title: 'Worker question', request: 'Find the linked worker', createdAt: Date.now(),
  });
  const publish = () => invoke('neo.publication.publish', {
    requestId: 'linked-worker', text: 'Follow the worker', session: `${publication.adapter}:${publication.id}`,
  });
  const [published, asked] = await Promise.all([
    publish(),
    invoke('neo.question.ask', {
      askId: 'source-ask', kind: 'choice', options: ['Continue the review'], text: 'What should the worker do?', sourceSession: card,
      retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
    }),
  ]);
  assert(published.accepted && published.created, JSON.stringify(published));
  assert(asked.ok && asked.question.sourceSession.link === null, 'A question must carry the Desktop reference without a URL.');
  assert.equal((await publish()).created, false);
  await Bun.sleep(2_000);
  assert.deepEqual(requests, [], 'Posting a link must not ask for Remote Control.');
  const links = await Promise.all(
    [publication, card].map((session) => invoke('neo.session.link', { session }))
  );
  for (const link of links) {
    assert.equal(link.link, null);
    assert.equal(link.remoteControl, 'off');
  }
  assert.deepEqual(requests, [], 'Reading a link must not ask for Remote Control.');
  const followed = await invoke('neo.session.follow', { session: publication });
  assert.equal(followed.link, bridge);
  assert.equal(followed.remoteControl, 'on');
  assert.deepEqual(requests, [publication.id]);
  assert.equal(controls.get(card.id), 'off', 'Opening one worker must leave the other off.');
  store.questionAnswers.bind(asked.question.id, 'synthetic-todo', {
    ...asked.question.sourceSession, remoteControl: true,
    link: 'https://claude.ai/code/session_RetainedStale',
  });
  const savedCard = await invoke('neo.question.get', { questionId: asked.question.id });
  assert.equal(savedCard.answerDelivery[0].sourceSession.link, null);
  Object.assign(observed, { published, asked, links, followed, savedCard });
  console.log('Writes: 2. Requests after writes and reads: 0. Requests after one follow: 1. Stale answer route URL withheld: 1.');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ observed, requests }, null, 2));
}
