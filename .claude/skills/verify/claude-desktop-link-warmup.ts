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
const controls = new Map([publication, card].map((ref) => [ref.id, false]));
const entered = new Map([publication, card].map((ref) => [ref.id, Promise.withResolvers<void>()]));
const release = Promise.withResolvers<void>();
const confirmed = Promise.withResolvers<void>();
const operations: { name: string; id: string; on: boolean }[] = [];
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
        const on = controls.get(ref.id);
        if (on === undefined) return operation.execute(args, caller);
        operations.push({ name: operation.name, id: ref.id, on });
        if (operation.name === 'work.remoteControl') {
          entered.get(ref.id)!.resolve();
          await release.promise;
          if (ref.id === card.id)
            return { ok: false, reason: 'not_delivered', detail: 'Desktop refused the request.' };
          controls.set(ref.id, true);
          return { ok: true, value: { delivered: true } };
        }
        if (ref.id === publication.id && on) confirmed.resolve();
        return {
          ok: true,
          value: {
            ref,
            title: ref.id,
            place: { machine: 'synthetic', name: 'Synthetic Desktop' },
            lastActivityAt: 1,
            status: 'done',
            remoteControl: on,
            link: `claude://claude.ai/epitaxy/${ref.id}`,
            ...(on ? { remoteLink: 'https://claude.ai/code/session_SyntheticWarmup' } : {}),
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
  new NeoAskTodoRepository(app.db.getDatabase()).openMatter({
    id: 'source-ask', sessionId, projectId: null, originMessageId: null,
    title: 'Worker question', request: 'Find the linked worker', createdAt: Date.now(),
  });
  const deadline = AbortSignal.timeout(8_000);
  const bounded = <T>(promise: Promise<T>) => Promise.race([
    promise,
    new Promise<never>((_, reject) => deadline.addEventListener('abort', () => reject(deadline.reason), { once: true })),
  ]);
  const publish = () => invoke('neo.publication.publish', {
    requestId: 'warmup', text: 'Follow the worker', session: `${publication.adapter}:${publication.id}`,
  });
  const [published, asked] = await bounded(Promise.all([
    publish(),
    invoke('neo.question.ask', {
      askId: 'source-ask', kind: 'reply', text: 'What should the worker do?', sourceSession: card,
      retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
    }),
  ]));
  assert(published.accepted && published.created, JSON.stringify(published));
  assert(asked.ok && asked.question.sourceSession.link, JSON.stringify(asked));
  await bounded(Promise.all([...entered.values()].map(({ promise }) => promise)));
  assert.equal(controls.get(publication.id), false, 'Both writes completed while activation was held');
  assert.equal((await publish()).created, false);
  release.resolve();
  await bounded(confirmed.promise);
  const link = await invoke('neo.session.link', { session: publication });
  assert.equal(link.link, 'https://claude.ai/code/session_SyntheticWarmup');
  assert.equal(link.remoteControl, true);
  const refused = await invoke('neo.session.link', { session: card });
  assert.equal(refused.remoteControl, false, JSON.stringify(refused));
  const requests = operations.filter(({ name }) => name === 'work.remoteControl');
  assert.deepEqual(requests.map(({ id }) => id).sort(), [publication.id, card.id].sort());
  assert(operations.some(({ name, id, on }) => name === 'work.status' && id === publication.id && on));
  Object.assign(observed, { published, asked, link, refused });
  console.log('Writes completed before activation: 2. Activation requests: 2. Confirmed HTTPS links: 1. Failed activation reported off: 1.');
} finally {
  release.resolve();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ observed, operations }, null, 2));
}
