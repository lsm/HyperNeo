import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { answerCodexProbeLocally, OXAP_CODEX_MODEL, OXAP_CODEX_THINKING, seedSyntheticCodexAdmission } from './oxap-codex-provider.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { OxapQueryRuntime } from '../../../packages/daemon/src/lib/agent/query-runner.ts';
import { OxapHubClient } from '../../../packages/daemon/src/lib/oxap/oxap-hub-client.ts';
import { subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import { createOxapQueryHub } from '../../../packages/daemon/src/lib/oxap/oxap-query-hub.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'workspace'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
const script = `
const reply=(id,result)=>process.stdout.write(JSON.stringify({id,ok:true,result})+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',text=>{
  const r=JSON.parse(text);
  if(r.op==='submit')return process.stderr.write('discarded-prefix'+'x'.repeat(100000)+'synthetic panic tail',()=>process.exit(7));
  reply(r.id,null);
});`;
const client = new OxapHubClient({
  command: process.execPath,
  args: ['-e', script],
  cwd: run,
  env: { NODE_ENV: 'test', HOME: join(run, 'home'), TMPDIR: join(run, 'tmp'), HYPERNEO_DATA_DIR: join(run, 'data') },
});
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
const evidence: Record<string, unknown> = { syntheticHub: true };
const diagnosticLogs: string[] = [];
const unsubscribeLogs = subscribeToStructuredLogs((event) => {
  if (event.module === 'hyperneo:daemon:oaphubclient' && event.level === 'error') diagnosticLogs.push(event.message);
});
try {
  await client.connect();
  answerCodexProbeLocally();
  app = await createDaemonApp({
    config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }), disableWorktrees: true, disableGoalProcessing: true },
    verbose: false,
  });
  assert.notEqual(app.server.port, 8399);
  assert.notEqual(app.server.port, 8499);
  const errors: string[] = [];
  app.internalEventBus.subscribe('session.errorObserved', ({ details }) => {
    const error = details as { userMessage?: string } | undefined;
    if (error?.userMessage) errors.push(error.userMessage);
  }, { subscriberName: 'oap-stderr-proof' });
  const rpc = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: createLocalSocket });
  rpc.registerTransport(transport);
  await transport.initialize();
  await rpc.request('providers.create', { params: { providerId: 'anthropic', displayName: 'Synthetic provider', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'sk-devproxy-test-key' } });
  await seedSyntheticCodexAdmission(rpc, app.settingsManager);
  const { sessionId } = await rpc.request<{ sessionId: string }>('session.create', { workspacePath: join(run, 'workspace'), title: 'Synthetic busy recovery', config: { model: OXAP_CODEX_MODEL, provider: 'anthropic-codex', thinkingLevel: OXAP_CODEX_THINKING } });
  const agent = app.sessionManager.getSession(sessionId);
  assert(agent);
  (agent as unknown as { runtimeOptions: { oxap: OxapQueryRuntime } }).runtimeOptions.oxap = { openDirectorySupported: true, hub: createOxapQueryHub(client) };
  await rpc.request('message.send', { sessionId, content: 'Synthetic crash request' });
  const deadline = Date.now() + 10_000;
  while (!errors.some((message) => message.includes('synthetic panic tail')) || agent.queryPromise || agent.messageQueue.isRunning()) {
    assert(Date.now() < deadline, 'missing visible stderr diagnostic');
    await new Promise((done) => setTimeout(done, 25));
  }
  const failure = errors.find((message) => message.includes('synthetic panic tail'))!;
  assert(!failure.includes('discarded-prefix'));
  assert(failure.length < 17000);
  assert.equal(diagnosticLogs.length, 1);
  assert(diagnosticLogs[0].includes('synthetic panic tail'));
  evidence.port = app.server.port;
  evidence.visibleDiagnostic = true;
  evidence.errorCharacters = failure.length;
  evidence.failureLogs = diagnosticLogs.length;
  evidence.discardedOldPrefix = true;
  evidence.pass = true;
} finally {
  await transport?.close();
  await app?.cleanup();
  await client.close();
  unsubscribeLogs();
  evidence.cleaned = true;
  writeFileSync(join(run, 'evidence/oap-hub-stderr.json'), JSON.stringify(evidence, null, 2));
}
