import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { answerCodexProbeLocally, OXAP_CODEX_MODEL, OXAP_CODEX_THINKING, seedSyntheticCodexAdmission } from './oxap-codex-provider.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'workspace'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
try {
  answerCodexProbeLocally();
  app = await createDaemonApp({ config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }), disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: createLocalSocket });
  hub.registerTransport(transport);
  await transport.initialize();
  await seedSyntheticCodexAdmission(hub, app.settingsManager);
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'workspace'), title: 'Synthetic Codex', config: { model: OXAP_CODEX_MODEL, provider: 'anthropic-codex', thinkingLevel: OXAP_CODEX_THINKING } });
  const before = app.db.getSession(sessionId)!.config;
  assert.equal(before.harness, 'oxap-codex');
  const target = { provider: 'anthropic', model: 'haiku', thinkingLevel: 'think16k' };
  const caught = (request: Promise<unknown>) => request.catch((error: Error) => ({ thrown: error.message }));
  const replies = {
    sessionUpdate: await caught(hub.request('session.update', { sessionId, config: target })),
    modelSwitch: await caught(hub.request('session.model.switch', { sessionId, model: target.model, provider: target.provider })),
    runtimeSettings: await caught(hub.request('operation.invoke', { name: 'session.runtimeSettings.update', input: { sessionId, ...target } })),
  };
  const after = app.db.getSession(sessionId)!.config;
  const evidence = { replies, model: after.model, provider: after.provider, thinkingLevel: after.thinkingLevel };
  writeFileSync(join(run, 'evidence/result.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  for (const reply of Object.values(replies)) assert.match(JSON.stringify(reply), /OXAP Codex chat cannot change its provider/);
  assert.deepEqual([after.model, after.provider, after.thinkingLevel], [before.model, before.provider, before.thinkingLevel]);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await transport?.close();
  await app?.cleanup();
  process.exit(process.exitCode ?? 0);
}
