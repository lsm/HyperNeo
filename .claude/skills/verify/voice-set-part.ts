import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { LOCAL_RPC_PRINCIPAL } from '../../../packages/daemon/src/lib/operations/caller.ts';
import { ProviderCredentialManager } from '../../../packages/daemon/src/lib/credentials/provider-credential-manager.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o700);
const hostKey = 'synthetic-host-voice-key';
const human = { source: 'rpc' as const, principal: LOCAL_RPC_PRINCIPAL };
const global = { kind: 'global' as const, key: '' };
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
const tick = (ms: number) => new Promise((done) => setTimeout(done, ms));
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await app.settingsManager.updateGlobalSettingsAsync({
    voice: { enabled: true, mode: 'streaming', hasApiKey: true, allowPrivateNetwork: true },
  });
  const credentials = ProviderCredentialManager.create(app.db.getDatabase());
  await credentials.storeApiKey('voice-transcription:api.openai.com', hostKey);
  const registry = app.sessionManager.getOperationRegistry();
  const mcp = createOperationMcpHandler(registry, () => ({ sessionId: 'synthetic-neo', role: 'neo' }));
  const neo = async (name: string, input: object) => {
    const reply = await mcp({ name, input });
    assert.equal(reply.isError, undefined);
    return JSON.parse(reply.content[0].text);
  };
  const humanSet = async (key: string, value: string) => {
    await tick(1100);
    const set = await invokeOperation(registry, 'pack.preferences.set', { pack: 'voice', scope: global, key, value }, human);
    assert.equal(set.kind, 'completed');
  };
  await humanSet('provider', 'openai');
  assert.deepEqual(await neo('voice.applyProviderPreset', {}), { accepted: true, provider: 'openai', changed: true });
  await tick(200);
  const before = app.settingsManager.getGlobalSettings().voice!;
  const published: unknown[] = [];
  app.internalEventBus.subscribe('settings.updated', (event) => published.push(event.settings.voice), {
    subscriberName: 'verify-voice-set-part',
  });
  const unchosen = await neo('voice.setPart', { setting: 'speechVoice' });
  assert.deepEqual(unchosen, { accepted: false, reason: 'value_not_chosen' });
  const neoSet = await mcp({
    name: 'pack.preferences.set',
    input: { pack: 'voice', scope: global, key: 'speechVoice', value: 'onyx' },
  });
  const neoSetRefused = neoSet.isError === true || JSON.parse(neoSet.content[0].text).ok === false;
  assert.equal(neoSetRefused, true);
  await humanSet('speechVoice', 'verse');
  const applied = await neo('voice.setPart', { setting: 'speechVoice' });
  assert.deepEqual(applied, { accepted: true, setting: 'speechVoice', changed: true });
  await tick(200);
  const voice = app.settingsManager.getGlobalSettings().voice!;
  assert.deepEqual(voice, { ...before, speech: { ...before.speech!, voice: 'verse' } });
  assert.equal((await credentials.getCredentials('voice-transcription:api.openai.com'))?.apiKey, hostKey);
  assert.equal(published.length, 1);
  assert.equal(JSON.stringify(published).includes(hostKey), false);
  const repeat = await neo('voice.setPart', { setting: 'speechVoice' });
  assert.deepEqual(repeat, { accepted: true, setting: 'speechVoice', changed: false });
  await tick(200);
  assert.equal(published.length, 1);
  const evidence = { unchosen, neoSetRefused, applied, repeat, voice, published };
  writeFileSync(join(run, 'evidence/voice-set-part.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  await app.cleanup();
}
