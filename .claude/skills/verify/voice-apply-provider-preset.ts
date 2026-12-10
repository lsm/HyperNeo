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
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const before = {
    enabled: true,
    mode: 'streaming' as const,
    endpoint: 'https://whisper.example/v1/audio/transcriptions',
    model: 'whisper-1',
    hasApiKey: true,
    apiKeyEndpoint: 'https://whisper.example/v1/audio/transcriptions',
    allowPrivateNetwork: true,
  };
  await app.settingsManager.updateGlobalSettingsAsync({ voice: before });
  const credentials = ProviderCredentialManager.create(app.db.getDatabase());
  await credentials.storeApiKey('voice-transcription:api.openai.com', hostKey);
  const published: unknown[] = [];
  app.internalEventBus.subscribe('settings.updated', (event) => published.push(event.settings.voice), {
    subscriberName: 'verify-voice-preset',
  });
  const registry = app.sessionManager.getOperationRegistry();
  const mcp = createOperationMcpHandler(registry, () => ({ sessionId: 'synthetic-neo', role: 'neo' }));
  const apply = async () => {
    const reply = await mcp({ name: 'voice.applyProviderPreset', input: {} });
    assert.equal(reply.isError, undefined);
    return JSON.parse(reply.content[0].text);
  };
  const unchosen = await apply();
  assert.deepEqual(unchosen, { accepted: false, reason: 'provider_not_chosen' });
  await new Promise((done) => setTimeout(done, 1100));
  const chosen = await invokeOperation(
    registry,
    'pack.preferences.set',
    { pack: 'voice', scope: { kind: 'global', key: '' }, key: 'provider', value: 'openai' },
    human
  );
  assert.equal(chosen.kind, 'completed');
  const neoSet = await mcp({
    name: 'pack.preferences.set',
    input: { pack: 'voice', scope: { kind: 'global', key: '' }, key: 'provider', value: 'deepgram' },
  });
  const applied = await apply();
  assert.deepEqual(applied, { accepted: true, provider: 'openai', changed: true });
  await new Promise((done) => setTimeout(done, 200));
  const voice = app.settingsManager.getGlobalSettings().voice!;
  assert.deepEqual(
    { recorded: voice.recorded?.provider, live: voice.live?.provider, speech: voice.speech?.provider },
    { recorded: 'openai', live: 'openai-realtime', speech: 'openai' }
  );
  const { endpoint: _endpoint, model: _model, ...kept } = before;
  for (const key of Object.keys(kept) as (keyof typeof kept)[]) assert.deepEqual(voice[key], kept[key]);
  assert.deepEqual(
    [voice.endpoint, voice.model, voice.streamEndpoint, voice.streamProtocol],
    [voice.recorded?.endpoint, voice.recorded?.model, voice.live?.endpoint, voice.live?.provider]
  );
  assert.equal((await credentials.getCredentials('voice-transcription:api.openai.com'))?.apiKey, hostKey);
  assert.equal(published.length, 1);
  assert.equal(JSON.stringify(published).includes(hostKey), false);
  const repeat = await apply();
  assert.deepEqual(repeat, { accepted: true, provider: 'openai', changed: false });
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(published.length, 1);
  const evidence = {
    unchosen,
    neoSetRefused: neoSet.isError === true || JSON.parse(neoSet.content[0].text).ok === false,
    applied,
    repeat,
    voice,
    published,
  };
  assert.equal(evidence.neoSetRefused, true);
  writeFileSync(join(run, 'evidence/voice-apply-provider-preset.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  await app.cleanup();
}
