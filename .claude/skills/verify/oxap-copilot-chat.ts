import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

const [binary, version, sha256, runArgument] = process.argv.slice(2);
const run = resolve(runArgument);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.deepEqual(await checkOxapBinary(binary, { version, sha256 }), { ok: true });
const workspaces = [join(run, 'workspace-a'), join(run, 'workspace-b')];
for (const workspace of workspaces) mkdirSync(workspace);
const copilotHome = join(run, 'copilot-home');
const peer = join(run, 'copilot');
mkdirSync(join(run, 'evidence'));
copyFileSync('.claude/skills/verify/oxap-copilot-acp-peer.py', peer);
chmodSync(peer, 0o700);
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o700);
const releaseRequests = serveLocalRelease(binary, version, join(run, 'release'));
const config = getConfig({
  host: '127.0.0.1',
  port: 0,
  dbPath: join(run, 'data/daemon.db'),
  workspaceRoot: workspaces[0],
});
const boot = async () => {
  const booted = await createDaemonApp({
    config: { ...config, disableWorktrees: true, disableGoalProcessing: true },
    verbose: false,
  });
  Object.assign(booted.oxapSettings, {
    environment: { ...process.env, COPILOT_HOME: copilotHome },
  });
  const registry = getProviderRegistry();
  registry.unregister('anthropic-copilot');
  registry.register(new OfflineCopilot());
  clearModelsCache();
  return booted;
};
let signedIn = false;
const lateModel = 'synthetic-late-model';
let withLateModel = false;
class OfflineCopilot extends AnthropicToCopilotBridgeProvider {
  override async isAvailable() {
    return signedIn;
  }
  override async getModels() {
    if (!signedIn) return [];
    return withLateModel
      ? [...COPILOT_ANTHROPIC_MODELS, { ...COPILOT_ANTHROPIC_MODELS[0], id: lateModel, alias: 'synthetic-late' }]
      : COPILOT_ANTHROPIC_MODELS;
  }
}
let app = await boot();
const evidence: Record<string, unknown> = { version, sha256 };

type ChatRow = {
  id: string;
  uuid?: string;
  type: string;
  is_error?: boolean;
  deliveryStatus?: string;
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

async function watch(hub: MessageHub, sessionId: string) {
  const rows = new Map<string, ChatRow>();
  const subscriptionId = `copilot-${sessionId}`;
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
  return rows;
}

const replies = (rows: Map<string, ChatRow>) =>
  [...rows.values()]
    .filter((row) => row.type === 'assistant')
    .flatMap((row) => (row.message?.content ?? []).map((block) => block.text ?? ''));

async function send(hub: MessageHub, rows: Map<string, ChatRow>, sessionId: string, count: number) {
  await hub.request('message.send', { sessionId, content: `Copilot proof turn ${count}` });
  const deadline = Date.now() + 20_000;
  type Reply = { model: string; session: string; prompts: number };
  let reply: Reply | undefined;
  while (!reply) {
    assert(Date.now() < deadline, `Turn ${count} did not reply: ${JSON.stringify([...rows.values()])}`);
    await Bun.sleep(25);
    reply = replies(rows)
      .filter((text) => text.startsWith('{'))
      .map((text) => JSON.parse(text) as Reply)
      .find((entry) => entry.prompts === count);
  }
  return reply;
}

let connection = await connect();
try {
  const { hub } = connection;
  await hub.request('providers.create', {
    params: {
      providerId: 'anthropic-copilot',
      displayName: 'Synthetic Copilot',
      kind: 'built_in',
      authType: 'oauth',
      isEnabled: true,
      isDefault: true,
      sortOrder: 0,
    },
  });
  const missing = join(run, 'missing-copilot');
  assert.deepEqual(
    await hub.request('operation.invoke', {
      name: 'oxap.settings.save',
      input: { providerId: 'anthropic-copilot', harness: 'oxap-copilot', settings: { executable: process.execPath } },
    }),
    { accepted: false, reason: `"${process.execPath}" did not respond as the Copilot CLI. Enter the path to copilot.` }
  );
  assert.deepEqual(
    await hub.request('operation.invoke', {
      name: 'oxap.settings.save',
      input: { providerId: 'anthropic-copilot', harness: 'oxap-copilot', settings: { executable: missing } },
    }),
    { accepted: false, reason: `Copilot CLI path "${missing}" must point to an executable file.` }
  );
  assert.deepEqual(
    await hub.request('operation.invoke', {
      name: 'oxap.settings.save',
      input: { providerId: 'anthropic-copilot', harness: 'oxap-copilot', settings: { executable: peer } },
    }),
    { accepted: true }
  );
  assert.deepEqual(releaseRequests, ['SHA256SUMS.txt', `${version}.tar.gz`]);
  const unsignedHub = await app.oxapEngine.getHub(() => readHubOptions(app.oxapSettings));
  const servedAdapters = () =>
    Object.keys(
      (JSON.parse(readFileSync(join(run, 'data/oap/oap-serve.json'), 'utf8')) as {
        agent: { adapters: Record<string, unknown> };
      }).agent.adapters
    ).filter((name) => name.startsWith('anthropic-copilot:'));
  assert.deepEqual(servedAdapters(), [], 'The hub started before Copilot had a catalog');
  signedIn = true;
  clearModelsCache();
  const { models } = await hub.request<{ models: { id: string; provider: string }[] }>('models.list', {
    useCache: true,
  });
  const catalog = models.filter((model) => model.provider === 'anthropic-copilot').map((model) => model.id);
  evidence.catalog = catalog;
  assert(catalog.length >= 2, 'The Copilot catalog needs two models');
  const signedHub = await app.oxapEngine.getHub(() => readHubOptions(app.oxapSettings));
  assert.notEqual(signedHub, unsignedHub, 'The first Copilot models must restart the empty hub');
  assert.equal(servedAdapters().length, catalog.length);
  evidence.restartedForFirstModels = true;
  const chosen = catalog.slice(0, 2);

  const chats = [];
  for (const [index, model] of chosen.entries()) {
    const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
      workspacePath: workspaces[index],
      title: `Synthetic Copilot ${model}`,
      config: { provider: 'anthropic-copilot', model, thinkingLevel: 'off' },
    });
    const rows = await watch(hub, sessionId);
    chats.push({ sessionId, model, rows, workspace: workspaces[index] });
  }
  for (const chat of chats) {
    const reply = await send(hub, chat.rows, chat.sessionId, 1);
    assert.equal(reply.model, chat.model);
    assert.equal(app.db.getSession(chat.sessionId)?.config.harness, 'oxap-copilot');
    assert.equal(app.db.getSession(chat.sessionId)?.sdkSessionId, reply.session);
    Object.assign(chat, { native: reply.session });
  }
  const document = JSON.parse(readFileSync(join(run, 'data/oap/oap-serve.json'), 'utf8')) as {
    agent: { adapters: Record<string, { args?: string[]; any_directory?: boolean; environment?: string[] }> };
  };
  const expanded = Object.entries(document.agent.adapters).filter(([name]) => name.startsWith('anthropic-copilot:'));
  evidence.adapters = expanded.map(([name, entry]) => ({ name, args: entry.args }));
  assert.equal(expanded.length, catalog.length);
  for (const [, entry] of expanded) {
    assert.equal(entry.any_directory, true);
    assert.deepEqual(entry.environment, ['HOME', 'PATH', 'COPILOT_HOME']);
  }
  const launches = readFileSync(join(copilotHome, 'argv.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { argv: string[]; cwd: string });
  evidence.launches = launches;
  for (const chat of chats)
    assert(
      launches.some(
        ({ argv, cwd }) => argv.join(' ') === `--acp --model=${chat.model}` && cwd === chat.workspace
      ),
      `No launch for ${chat.model} in its workspace`
    );

  const create = (model: string, workspace = workspaces[0]) =>
    hub.request<{ sessionId: string }>('session.create', {
      workspacePath: workspace,
      title: `Synthetic Copilot ${model}`,
      config: { provider: 'anthropic-copilot', model, thinkingLevel: 'off' },
    });
  const alias = COPILOT_ANTHROPIC_MODELS.find(({ id }) => id === chosen[1])?.alias;
  assert(alias);
  const aliased = await create(alias);
  evidence.aliasStoredAs = app.db.getSession(aliased.sessionId)?.config.model;
  assert.equal(evidence.aliasStoredAs, chosen[1], 'An alias must be stored as the exact catalog id');
  await assert.rejects(create('not-a-copilot-model'), /Copilot has no model "not-a-copilot-model"/);
  evidence.unknownModelRefused = true;

  const hubBefore = await app.oxapEngine.getHub(() => readHubOptions(app.oxapSettings));
  withLateModel = true;
  clearModelsCache();
  await hub.request('models.list', { useCache: true });
  const unloaded = `The running OXAP hub has not loaded Copilot model "${lateModel}"`;
  await assert.rejects(create(lateModel), new RegExp(unloaded));
  evidence.lateModelCreationRefused = true;
  const lateChat = aliased.sessionId;
  await hub.request('session.update', { sessionId: lateChat, config: { model: lateModel } });
  assert.equal(app.db.getSession(lateChat)?.config.model, lateModel);
  const errors: string[] = [];
  app.internalEventBus.subscribe('session.errorObserved', ({ sessionId, details }) => {
    const message = (details as { userMessage?: string } | undefined)?.userMessage;
    if (sessionId === lateChat && message) errors.push(message);
  }, { subscriberName: 'oxap-copilot-late-model-proof' });
  await hub.request('message.send', { sessionId: lateChat, content: 'Copilot late model turn' });
  const lateDeadline = Date.now() + 20_000;
  while (!errors.some((message) => message.includes(unloaded))) {
    assert(Date.now() < lateDeadline, `The late model open was not refused: ${JSON.stringify(errors)}`);
    await Bun.sleep(25);
  }
  evidence.lateModelOpenRefusal = errors.find((message) => message.includes(unloaded));
  assert.equal(await app.oxapEngine.getHub(() => readHubOptions(app.oxapSettings)), hubBefore);
  assert(!readFileSync(join(copilotHome, 'argv.jsonl'), 'utf8').includes(lateModel));
  evidence.hubKeptForLateModel = true;

  const [first] = chats;
  const switching = await hub.request<{ success: boolean; error?: string }>('session.model.switch', {
    sessionId: first.sessionId,
    provider: 'anthropic-copilot',
    model: chosen[1],
  });
  evidence.lockedSwitch = switching;
  assert.equal(switching.success, false);
  assert.equal(switching.error, 'This Copilot thread has a fixed model. Start a new chat to use another model.');

  const status = (await (
    await app.oxapEngine.getHub(() => readHubOptions(app.oxapSettings))
  ).request('work.status', { session_id: first.sessionId })) as { link?: string };
  evidence.link = status.link;
  assert.equal(status.link, `acp://sessions/${encodeURIComponent((first as { native?: string }).native!)}`);

  await connection.transport.close();
  await app.cleanup();
  app = await boot();
  connection = await connect();
  const rows = await watch(connection.hub, first.sessionId);
  const second = await send(connection.hub, rows, first.sessionId, 2);
  evidence.afterRestart = second;
  assert.equal(second.model, first.model);
  assert.equal(second.session, (first as { native?: string }).native);
  assert.equal(second.prompts, 2);
  assert.equal(app.db.getSession(first.sessionId)?.sdkSessionId, second.session);
  const early = await connection.hub.request<{ sessionId: string }>('session.create', {
    workspacePath: workspaces[1],
    title: 'Synthetic Copilot before the catalog reloads',
    config: { provider: 'anthropic-copilot', model: chosen[1], thinkingLevel: 'off' },
  });
  const earlyReply = await send(connection.hub, await watch(connection.hub, early.sessionId), early.sessionId, 1);
  assert.equal(earlyReply.model, chosen[1]);
  evidence.createdBeforeCatalogReload = earlyReply;
  const lateRows = await watch(connection.hub, lateChat);
  const late = await send(connection.hub, lateRows, lateChat, 1);
  evidence.lateModelAfterRestart = late;
  assert.equal(late.model, lateModel);
  Object.assign(evidence, {
    chats: chats.map(({ sessionId, model }) => ({ sessionId, model })),
    pass: true,
  });
  console.log(JSON.stringify(evidence));
} finally {
  await connection.transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/copilot-chat.json'), JSON.stringify(evidence, null, 2));
}
