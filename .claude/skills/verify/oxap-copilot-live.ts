import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { checkOxapBinary } from '../../../packages/daemon/src/lib/oxap/oxap-binary.ts';
import { readHubOptions } from '../../../packages/daemon/src/lib/oxap/oxap-settings.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { clearModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';
import { AnthropicToCopilotBridgeProvider } from '../../../packages/daemon/src/lib/providers/anthropic-copilot/provider.ts';
import { COPILOT_ANTHROPIC_MODELS } from '../../../packages/daemon/src/lib/providers/anthropic-copilot/models.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';
import {
  type LiveQueryDeltaEvent,
  MessageHub,
  WebSocketClientTransport,
} from '../../../packages/shared/src/mod.ts';
import { serveLocalRelease } from './oxap-codex-provider.ts';

const [binary, version, sha256, copilot, signedInHome, model, ...rest] = process.argv.slice(2);
const mode = rest.length === 2 ? rest[0] : 'chat';
assert(['chat', 'unavailable'].includes(mode));
const run = resolve(rest.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(isAbsolute(copilot) && isAbsolute(signedInHome));
assert.deepEqual(await checkOxapBinary(binary, { version, sha256 }), { ok: true });
const workspace = join(run, 'workspace');
const copilotHome = join(run, 'copilot-home');
mkdirSync(workspace);
mkdirSync(copilotHome);
mkdirSync(join(run, 'evidence'));
copyFileSync(join(signedInHome, '.copilot/config.json'), join(copilotHome, 'config.json'));
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o700);
serveLocalRelease(binary, version, join(run, 'release'));
const config = getConfig({
  host: '127.0.0.1',
  port: 0,
  dbPath: join(run, 'data/daemon.db'),
  workspaceRoot: workspace,
});
class OfflineCatalog extends AnthropicToCopilotBridgeProvider {
  override async isAvailable() {
    return true;
  }
  override async getModels() {
    return [{ ...COPILOT_ANTHROPIC_MODELS[0], id: model, name: model, alias: `live-${model}` }];
  }
}
const boot = async () => {
  const booted = await createDaemonApp({
    config: { ...config, disableWorktrees: true, disableGoalProcessing: true },
    verbose: false,
  });
  Object.assign(booted.oxapSettings, {
    environment: { ...process.env, HOME: signedInHome, COPILOT_HOME: copilotHome },
  });
  const registry = getProviderRegistry();
  registry.unregister('anthropic-copilot');
  registry.register(new OfflineCatalog());
  clearModelsCache();
  return booted;
};
let app = await boot();
const evidence: Record<string, unknown> = { version, model };
type ChatRow = {
  id: string;
  type: string;
  is_error?: boolean;
  result?: string;
  message?: { content?: { type: string; text?: string }[] };
};

async function connect() {
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: createLocalSocket,
  });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  return { transport, hub };
}

async function ask(hub: MessageHub, sessionId: string, content: string, expect: RegExp) {
  const rows = new Map<string, ChatRow>();
  const subscriptionId = `copilot-live-${crypto.randomUUID()}`;
  hub.onEvent('liveQuery.delta', (event) => {
    const delta = event as LiveQueryDeltaEvent;
    if (delta.subscriptionId !== subscriptionId) return;
    for (const row of [...(delta.added ?? []), ...(delta.updated ?? [])] as ChatRow[])
      rows.set(row.id, row);
  });
  await hub.request('liveQuery.subscribe', {
    queryName: 'messages.bySession',
    params: [sessionId, 50],
    subscriptionId,
  });
  await hub.request('message.send', { sessionId, content });
  const deadline = Date.now() + 90_000;
  for (;;) {
    const text = [...rows.values()]
      .filter((row) => row.type === 'assistant')
      .flatMap((row) => (row.message?.content ?? []).map((block) => block.text ?? ''))
      .join('\n');
    if (expect.test(text)) return text;
    assert(Date.now() < deadline, `No reply matching ${expect}: ${JSON.stringify([...rows.values()])}`);
    await Bun.sleep(100);
  }
}

let connection = await connect();
try {
  const { hub } = connection;
  await hub.request('providers.create', {
    params: {
      providerId: 'anthropic-copilot',
      displayName: 'Copilot',
      kind: 'built_in',
      authType: 'oauth',
      isEnabled: true,
      isDefault: true,
      sortOrder: 0,
    },
  });
  assert.deepEqual(
    await hub.request('operation.invoke', {
      name: 'oxap.settings.save',
      input: { providerId: 'anthropic-copilot', harness: 'oxap-copilot', settings: { executable: copilot } },
    }),
    { accepted: true }
  );
  await hub.request('models.list', { useCache: true });
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath: workspace,
    title: 'Live Copilot through OXAP',
    config: { provider: 'anthropic-copilot', model, thinkingLevel: 'off' },
  });
  if (mode === 'unavailable') {
    const errors: string[] = [];
    app.internalEventBus.subscribe('session.errorObserved', ({ sessionId: id, details }) => {
      const message = (details as { userMessage?: string } | undefined)?.userMessage;
      if (id === sessionId && message) errors.push(message);
    }, { subscriberName: 'oxap-copilot-unavailable-proof' });
    const rows = new Map<string, ChatRow>();
    hub.onEvent('liveQuery.delta', (event) => {
      const delta = event as LiveQueryDeltaEvent;
      if (delta.subscriptionId !== 'copilot-unavailable') return;
      for (const row of [...(delta.added ?? []), ...(delta.updated ?? [])] as ChatRow[])
        rows.set(row.id, row);
    });
    await hub.request('liveQuery.subscribe', {
      queryName: 'messages.bySession',
      params: [sessionId, 50],
      subscriptionId: 'copilot-unavailable',
    });
    await hub.request('message.send', { sessionId, content: 'Reply with exactly: READY' });
    const expected = `Copilot cannot use model "${model}" on this account. Choose another model.`;
    const deadline = Date.now() + 90_000;
    while (!errors.includes(expected) && Date.now() < deadline) await Bun.sleep(100);
    const assistantText = [...rows.values()]
      .filter((row) => row.type === 'assistant')
      .flatMap((row) => (row.message?.content ?? []).map((block) => block.text ?? ''));
    Object.assign(evidence, { errors, assistantText, rows: [...rows.values()].map(({ type, is_error, result }) => ({ type, is_error, result })) });
    assert(errors.includes(expected), `The turn did not fail with "${expected}"`);
    assert(!assistantText.some((text) => text.includes('Execution failed')), 'The CLI error must not show as an answer');
    evidence.pass = true;
    console.log(JSON.stringify(evidence));
    process.exitCode = 0;
  } else {
  evidence.firstReply = await ask(
    hub,
    sessionId,
    'Remember the word PERIWINKLE for later. Reply with exactly: READY',
    /READY/
  );
  const native = app.db.getSession(sessionId)?.sdkSessionId;
  assert(native, 'The daemon must save the native Copilot session id');
  const status = (await (
    await app.oxapEngine.getHub(() => readHubOptions(app.oxapSettings))
  ).request('work.status', { session_id: sessionId })) as { link?: string; directory?: string };
  Object.assign(evidence, { native, link: status.link, directory: status.directory });
  assert(status.link?.startsWith('acp://sessions/'));
  assert.equal(status.directory, workspace);

  await connection.transport.close();
  await app.cleanup();
  app = await boot();
  connection = await connect();
  evidence.followUp = await ask(
    connection.hub,
    sessionId,
    'What word did I ask you to remember? Reply with just that word.',
    /PERIWINKLE/i
  );
  assert.equal(app.db.getSession(sessionId)?.sdkSessionId, native, 'Reopen must keep the same native session');
  evidence.sameNativeAfterRestart = true;
  evidence.pass = true;
  console.log(JSON.stringify(evidence));
  }
} finally {
  await connection.transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/copilot-live.json'), JSON.stringify(evidence, null, 2));
  for (const [from, to] of [[join(run, 'data/oap'), 'oap'], [join(copilotHome, 'logs'), 'copilot-logs']])
    if (existsSync(from)) cpSync(from, join(run, 'evidence', to), { recursive: true });
}
