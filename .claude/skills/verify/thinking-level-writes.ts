import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  createSocket: (url) => createLocalSocket(url),
});
hub.registerTransport(transport);

try {
  await app.jobProcessor.stop();
  await transport.connect();
  const model = { provider: 'anthropic', model: 'sonnet' };
  const save = (updates: Record<string, unknown>) => hub.request('settings.global.update', { updates });
  await save({
    thinkingLevel: ' THINK32K ',
    fallbackModels: [{ ...model, thinkingLevel: 'extra  high' }, model],
    desktopControlModels: [{ ...model, thinkingLevel: 'think16k' }],
  });
  const readSettings = async () => {
    const snapshot = await hub.request<{
      settings: { settings: import('@hyperneo/shared').GlobalSettings };
    }>('state.global.snapshot', {});
    const { thinkingLevel, fallbackModels, desktopControlModels } = snapshot.settings.settings;
    return { thinkingLevel, fallbackModels, desktopControlModels };
  };
  const settings = await readSettings();
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(settings, null, 2));
  assert.deepEqual(settings, {
    thinkingLevel: 'xhigh',
    fallbackModels: [{ ...model, thinkingLevel: 'xhigh' }, model],
    desktopControlModels: [{ ...model, thinkingLevel: 'medium' }],
  });
  await assert.rejects(save({ thinkingLevel: 'off', fallbackModels: [{ ...model, thinkingLevel: 'auto' }] }), /unsupported_thinking/);
  const after = await readSettings();
  assert.equal(after.thinkingLevel, 'xhigh');
  assert.deepEqual(after, settings);
  console.log('PASS settings saved three canonical values, preserved inheritance, and refused an invalid patch atomically');
} finally {
  transport.disconnect?.();
  await app.cleanup?.();
}
