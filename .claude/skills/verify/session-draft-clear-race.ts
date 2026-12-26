import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { Session } from '../../../packages/shared/src/mod.ts';
import { DRAFT_CHAR_LIMIT } from '../../../packages/shared/src/utils.ts';

const run = resolve(process.argv.at(-1)!);
const webDist = process.argv.length === 4 ? resolve(process.argv[2]) : null;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspacePath = join(run, 'workspace');
mkdirSync(workspacePath);
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { createLocalSocket } =
  await import('../../../packages/daemon/src/lib/pairing/local-credential.ts');
const { createWebSocketHandlers } =
  await import('../../../packages/daemon/src/routes/setup-websocket.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');

const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: workspacePath,
    }),
    disableWorktrees: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const transports: InstanceType<typeof WebSocketClientTransport>[] = [];
async function connect() {
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
  });
  transports.push(transport);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');
  return hub;
}

try {
  await app.jobProcessor.stop();
  const clearer = await connect();
  const editor = await connect();
  const { sessionId } = await editor.request<{ sessionId: string }>('session.create', {
    workspacePath,
    config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' },
  });
  const type = (inputDraft: string) =>
    editor.request('session.update', { sessionId, metadata: { inputDraft } });
  const dictate = (text: string) => editor.request('session.appendVoiceDraft', { sessionId, text });
  const clear = (expected: string) =>
    clearer.request<{ cleared: boolean }>('session.clearInputDraftIf', { sessionId, expected });
  const send = (content: string) =>
    clearer.request<{ messageId: string }>('message.send', { sessionId, content });
  const read = async () => {
    const { session } = await editor.request<{ session: Session }>('session.get', { sessionId });
    return {
      visible: session.metadata.inputDraft ?? null,
      pending: session.metadata.inputDraftVoicePending ?? null,
    };
  };

  async function race<T>(request: () => Promise<T>, edit: () => Promise<unknown>) {
    const runWrite = app.db.gateway.run.bind(app.db.gateway);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    app.db.gateway.run = async (op, args) => {
      const write = args as { method?: string; args?: [string, Partial<Session>?] };
      const metadata = write.args?.[1]?.metadata;
      if (
        op.name === 'sessions.write' &&
        (write.method === 'casSessionInputDraft' ||
          (write.method === 'guardedUpdateSession' &&
            (metadata?.inputDraft === null || metadata?.inputDraftVoicePending === null)))
      ) {
        app.db.gateway.run = runWrite;
        entered.resolve();
        await resume.promise;
      }
      return runWrite(op, args);
    };
    const operation = request();
    try {
      await Promise.race([
        entered.promise,
        operation.then(() => {
          throw new Error('Clear did not reach the write boundary');
        }),
      ]);
      await edit();
    } finally {
      app.db.gateway.run = runWrite;
      resume.resolve();
    }
    return { ...(await operation), ...(await read()) };
  }

  await type('First draft');
  const typedRace = await race(() => clear('First draft'), () => type('New draft'));
  await type('Typed');
  await dictate('first dictation');
  const voiceRace = await race(
    () => clear('Typed first dictation'),
    () => dictate('second dictation')
  );
  await editor.request('session.update', {
    sessionId,
    metadata: { inputDraft: 'Typed', inputDraftVoicePending: 'first dictation second dictation' },
  });
  const directClear = { ...(await clear('Typed')), ...(await read()) };
  const composedClear = { ...(await clear('first dictation second dictation')), ...(await read()) };

  await type('Before send');
  const { messageId: racedMessage, ...sentRace } = await race(
    () => send('Before send'),
    () => type('After send')
  );
  assert(racedMessage);
  await type('Keep this');
  await dictate('discard this');
  const { messageId: voiceMessage } = await send('Keep this discard this plus extra');
  assert(voiceMessage);
  const sentVoice = await read();

  const legacyDraft = 'x'.repeat(DRAFT_CHAR_LIMIT + 1);
  await type(legacyDraft);
  assert.equal((await read()).visible, legacyDraft);
  const legacyClear = { ...(await clear(legacyDraft)), ...(await read()) };

  let composerRace: Awaited<ReturnType<typeof read>> | undefined;
  if (webDist) {
    const front = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request, server) {
        const refused = await app.guardRequest(request);
        if (refused) return refused;
        const { pathname } = new URL(request.url);
        if (pathname === '/pair' && request.method === 'POST') return app.handlePair(request);
        if (pathname === '/ws') {
          if (
            server.upgrade(request, {
              data: {
                connectionSessionId: 'global',
                device: await app.authenticateUpgrade(request, '127.0.0.1'),
              },
            })
          ) return;
          return new Response('WebSocket upgrade failed', { status: 400 });
        }
        const file = Bun.file(
          join(webDist, pathname.startsWith('/session/') ? 'index.html' : pathname)
        );
        return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
      },
      websocket: createWebSocketHandlers(app.transport, app.sessionManager),
    });
    let closeBrowser: (() => Promise<void>) | undefined;
    try {
      const { chromium } = createRequire(import.meta.url)('playwright');
      const browser = await chromium.launch({
        headless: true,
        executablePath: process.env.VERIFY_BROWSER || undefined,
      });
      closeBrowser = () => browser.close();
      const base = `http://127.0.0.1:${front.port}`;
      const pairing = await clearer.request<{ ok: boolean; code: string }>('operation.invoke', {
        name: 'device.pair.create',
        input: { kind: 'human', name: 'Synthetic draft composer' },
      });
      assert.equal(pairing.ok, true);
      const context = await browser.newContext();
      const paired = await context.request.post(`${base}/pair`, {
        headers: { origin: base },
        data: { code: pairing.code, name: 'Synthetic draft composer' },
      });
      assert.equal(paired.status(), 200);
      await type('Draft in composer');
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      const socket = page.waitForEvent('websocket');
      await page.goto(`${base}/session/${sessionId}`);
      const composer = page.locator('textarea').last();
      await page.waitForFunction(() =>
        [...document.querySelectorAll('textarea')].some(({ value }) => value === 'Draft in composer')
      );
      const clearReply = (await socket).waitForEvent('framereceived', {
        predicate: ({ payload }: { payload: string | Buffer }) =>
          String(payload).includes('"cleared":false'),
      });
      composerRace = await race(async () => {
        await composer.fill('');
        await clearReply;
        await page.evaluate(
          () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
        );
      }, () => type('Draft from another client'));
    } finally {
      front.stop(true);
      await closeBrowser?.();
    }
  }

  await type('Archived draft');
  const archive = await editor.request<{ success: boolean }>('session.archive', { sessionId });
  assert.equal(archive.success, true);
  const archivedClear = { ...(await clear('Archived draft')), ...(await read()) };

  const receipts = {
    typedRace,
    voiceRace,
    directClear,
    composedClear,
    sentRace,
    sentVoice,
    legacyClear,
    archivedClear,
    composerRace,
  };
  writeFileSync(join(run, 'evidence/draft-clears.json'), JSON.stringify(receipts, null, 2));
  assert.deepEqual(receipts, {
    typedRace: { cleared: false, visible: 'New draft', pending: null },
    voiceRace: {
      cleared: false,
      visible: 'Typed first dictation second dictation',
      pending: 'first dictation second dictation',
    },
    directClear: {
      cleared: true,
      visible: 'first dictation second dictation',
      pending: 'first dictation second dictation',
    },
    composedClear: { cleared: true, visible: null, pending: null },
    sentRace: { visible: 'After send', pending: null },
    sentVoice: { visible: 'Keep this', pending: null },
    legacyClear: { cleared: true, visible: null, pending: null },
    archivedClear: { cleared: true, visible: null, pending: null },
    composerRace: webDist ? { visible: 'Draft from another client', pending: null } : undefined,
  });
  if (webDist) console.log('PASS: regular composer preserved the newer draft after a rejected clear');
  console.log('PASS: 3 newer drafts preserved and 5 matching clears applied');
} finally {
  await Promise.all(transports.map((transport) => transport.close()));
  await app.cleanup();
}
