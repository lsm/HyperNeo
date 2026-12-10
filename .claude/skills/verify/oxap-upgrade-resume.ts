import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { checkOxapBinary } from '../../../packages/daemon/src/lib/oxap/oxap-binary.ts';
import { releaseName } from '../../../packages/daemon/src/lib/oxap/oxap-install.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { clearModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';
import { AnthropicToCopilotBridgeProvider } from '../../../packages/daemon/src/lib/providers/anthropic-copilot/provider.ts';
import { COPILOT_ANTHROPIC_MODELS } from '../../../packages/daemon/src/lib/providers/anthropic-copilot/models.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';
import { type LiveQueryDeltaEvent, MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { OXAP_CODEX_MODEL, OXAP_CODEX_THINKING, oxapCodexProvider, publishSyntheticCodexCatalog, serveLocalRelease } from './oxap-codex-provider.ts';

const [phase, binary, sha256, codex, copilot, model, ...rest] = process.argv.slice(2);
const run = resolve(rest.at(-1)!);
assert(phase === 'before' || phase === 'after');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(isAbsolute(codex) && isAbsolute(copilot) && model);
const version = releaseName();
assert.deepEqual(await checkOxapBinary(binary, { version, sha256 }), { ok: true });
const workspace = join(run, 'workspace');
const statePath = join(run, 'sessions.json');
const legacy = join(run, 'home/.oapx');
const current = join(run, 'home/.oxap');
mkdirSync(workspace, { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
const releaseRequests = serveLocalRelease(binary, version, join(run, `release-${phase}`));

class OfflineCatalog extends AnthropicToCopilotBridgeProvider {
  override async isAvailable() {
    return true;
  }
  override async getModels() {
    return [{ ...COPILOT_ANTHROPIC_MODELS[0], id: model, name: model, alias: `live-${model}` }];
  }
}

const config = getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspace });
const app = await createDaemonApp({ config: { ...config, disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
const registry = getProviderRegistry();
registry.unregister('anthropic-copilot');
registry.register(new OfflineCatalog());
clearModelsCache();
const errors: string[] = [];
app.internalEventBus.subscribe('session.errorObserved', ({ details }) => {
  const error = details as { userMessage?: string } | undefined;
  if (error?.userMessage) errors.push(error.userMessage);
}, { subscriberName: 'oxap-upgrade-resume-proof' });
const transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: createLocalSocket });
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);
await transport.initialize();
const evidence: Record<string, unknown> = { phase, version, sha256 };

type Row = { id: string; type: string; errors?: string[]; message?: { content?: { type: string; text?: string }[] } };
const rows = new Map<string, Map<string, Row>>();
hub.onEvent('liveQuery.delta', (event) => {
  const delta = event as LiveQueryDeltaEvent;
  const seen = rows.get(delta.subscriptionId);
  if (!seen) return;
  for (const row of [...(delta.added ?? []), ...(delta.updated ?? [])] as Row[]) seen.set(row.id, row);
});
const watched = new Set<string>();
async function watch(sessionId: string) {
  if (watched.has(sessionId)) return;
  watched.add(sessionId);
  rows.set(sessionId, new Map());
  await hub.request('liveQuery.subscribe', { queryName: 'messages.bySession', params: [sessionId, 100], subscriptionId: sessionId });
}
const replies = (sessionId: string) => [...(rows.get(sessionId)?.values() ?? [])]
  .filter((row) => row.type === 'assistant')
  .flatMap((row) => (row.message?.content ?? []).map((block) => block.text ?? ''))
  .join('\n');
const turnErrors = (sessionId: string) => [
  ...errors,
  ...[...(rows.get(sessionId)?.values() ?? [])].flatMap((row) => row.errors ?? []),
];
async function until(check: () => boolean, label: string, ms = 120_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert(Date.now() < deadline, `Timed out waiting for ${label}`);
    await Bun.sleep(200);
  }
}
async function ask(sessionId: string, content: string, expect: RegExp) {
  await watch(sessionId);
  errors.length = 0;
  await hub.request('message.send', { sessionId, content });
  await until(() => expect.test(replies(sessionId)) || turnErrors(sessionId).length > 0, `reply matching ${expect}`);
  assert.deepEqual(turnErrors(sessionId), []);
  await until(() => app.sessionManager.getSession(sessionId)?.getProcessingState().status === 'idle', 'turn settled');
  return replies(sessionId);
}
const create = async (provider: string, sessionModel: string, thinkingLevel: string) => {
  if (provider === 'anthropic-codex') await publishSyntheticCodexCatalog();
  return (await hub.request<{ sessionId: string }>('session.create', { workspacePath: workspace, title: `${provider} across the oxap upgrade`, config: { provider, model: sessionModel, thinkingLevel } })).sessionId;
};
const native = (sessionId: string) => app.db.getSession(sessionId)?.sdkSessionId;

try {
  if (phase === 'before') {
    await hub.request('providers.create', { params: oxapCodexProvider.params });
    await hub.request('providers.create', { params: { providerId: 'anthropic-copilot', displayName: 'Copilot', kind: 'built_in', authType: 'oauth', isEnabled: true, isDefault: true, sortOrder: 0 } });
    for (const [providerId, harness, executable] of [['anthropic-codex', 'oxap-codex', codex], ['anthropic-copilot', 'oxap-copilot', copilot]]) {
      assert.deepEqual(await hub.request('operation.invoke', { name: 'oxap.settings.save', input: { providerId, harness, settings: { executable } } }), { accepted: true });
    }
    await hub.request('models.list', { useCache: true });
    const codexId = await create('anthropic-codex', OXAP_CODEX_MODEL, OXAP_CODEX_THINKING);
    const copilotId = await create('anthropic-copilot', model, 'off');
    evidence.codexFirst = await ask(codexId, 'Remember the marker AMBER-HERON-41. Reply exactly READY. Use no tools.', /READY/);
    evidence.copilotFirst = await ask(copilotId, 'Remember the word PERIWINKLE for later. Reply exactly READY. Use no tools.', /READY/);
    const sessions = { codex: { id: codexId, native: native(codexId) }, copilot: { id: copilotId, native: native(copilotId) } };
    assert(sessions.codex.native && sessions.copilot.native, 'Both sessions need a native id');
    writeFileSync(statePath, JSON.stringify(sessions));
    Object.assign(evidence, { sessions, installed: app.settingsManager.getGlobalSettings().oxapHub?.version, pass: true });
  } else {
    const sessions = JSON.parse(readFileSync(statePath, 'utf8')) as Record<'codex' | 'copilot', { id: string; native: string }>;
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'marker'), 'legacy');
    await watch(sessions.codex.id);
    errors.length = 0;
    await hub.request('message.send', { sessionId: sessions.codex.id, content: 'Repeat the exact marker I asked you to remember, then append RESUMED. Use no tools.' });
    await until(() => turnErrors(sessions.codex.id).some((error) => error.includes('holds state from before 0.2')), 'legacy-state refusal');
    evidence.legacyRefusal = turnErrors(sessions.codex.id).find((error) => error.includes('holds state from before 0.2'));
    assert(String(evidence.legacyRefusal).includes(`move it to ${current}`));
    await until(() => app.sessionManager.getSession(sessions.codex.id)?.getProcessingState().status === 'idle', 'refused turn settled');
    assert.deepEqual(readdirSync(legacy), ['marker']);
    assert.equal(readFileSync(join(legacy, 'marker'), 'utf8'), 'legacy');
    assert.equal(existsSync(current), false);
    evidence.legacyUntouched = true;
    renameSync(legacy, current);
    evidence.codexResumed = await ask(sessions.codex.id, 'Repeat the exact marker I asked you to remember, then append RESUMED. Use no tools.', /AMBER-HERON-41[\s\S]*RESUMED/);
    assert.equal(native(sessions.codex.id), sessions.codex.native);
    evidence.copilotResumed = await ask(sessions.copilot.id, 'What word did I ask you to remember? Reply with just that word.', /PERIWINKLE/i);
    assert.equal(native(sessions.copilot.id), sessions.copilot.native);
    const codexId = await create('anthropic-codex', OXAP_CODEX_MODEL, OXAP_CODEX_THINKING);
    evidence.codexNew = await ask(codexId, 'Reply exactly NEW-CODEX-OK. Use no tools.', /NEW-CODEX-OK/);
    const copilotId = await create('anthropic-copilot', model, 'off');
    evidence.copilotNew = await ask(copilotId, 'Reply exactly NEW-COPILOT-OK. Use no tools.', /NEW-COPILOT-OK/);
    Object.assign(evidence, { sessions, installed: app.settingsManager.getGlobalSettings().oxapHub?.version, releaseRequests, pass: true });
  }
  console.log(JSON.stringify(evidence));
} finally {
  writeFileSync(join(run, `evidence/upgrade-${phase}.json`), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
}
