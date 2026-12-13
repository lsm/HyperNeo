import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { clearModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';
import { OllamaProvider } from '../../../packages/daemon/src/lib/providers/ollama-provider.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
mkdirSync(data, { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
const source = process.argv[2];
assert(source === 'env' || source === 'file');
const paths: string[] = [];
const upstream = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    paths.push(path);
    return Response.json({ models: [{ name: 'qwen:' + path.split('/')[1] }] });
  },
});
const provider = new OllamaProvider({ kind: 'local' });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
try {
  assert.notEqual(upstream.port, 8399);
  const url = upstream.url.origin;
  writeFileSync(join(data, 'config.json'), JSON.stringify({ providers: { ollamaBaseUrl: url + '/file' } }));
  if (source === 'env') process.env.OLLAMA_BASE_URL = url + '/env';
  const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db'), workspaceRoot: run });
  app = await createDaemonApp({ config: { ...config, disableWorktrees: true }, verbose: false });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  getProviderRegistry().clear();
  getProviderRegistry().register(provider);
  clearModelsCache();
  const socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  ws = socket;
  const id = crypto.randomUUID();
  const reply = await new Promise<{ data: { models: { id: string; available: boolean }[] } }>((done, fail) => {
    const timer = setTimeout(() => fail(new Error('models.list timed out')), 40000);
    socket.onerror = () => fail(new Error('WebSocket failed'));
    socket.onopen = () => socket.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'models.list', data: { forceRefresh: true }, timestamp: new Date().toISOString(), version: '1.0.0' }));
    socket.onmessage = event => {
      const response = JSON.parse(String(event.data));
      if ((response.requestId ?? response.id) !== id) return;
      clearTimeout(timer);
      done(response);
    };
  });
  writeFileSync(join(run, 'evidence/models.json'), JSON.stringify({ paths, reply }));
  assert(paths.includes(`/${source}/api/tags`));
  assert(reply.data.models.some(model => model.available && model.id === 'qwen:' + source));
} finally {
  ws?.close();
  await provider.shutdown();
  upstream.stop(true);
  await app?.cleanup();
}
