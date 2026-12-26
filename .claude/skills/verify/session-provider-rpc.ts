import { writeFileSync } from 'node:fs';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const port = process.env.VERIFY_PORT;
const [, , out, workspace] = process.argv;
if (!port || !out || !workspace || !process.env.HYPERNEO_DATA_DIR)
  throw new Error('usage: VERIFY_PORT= HYPERNEO_DATA_DIR= bun session-provider-rpc.ts <out> <dir>');

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
  headers: { authorization: `Bearer ${await readLocalCredential()}` },
} as unknown as string[]);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

const waiting = new Map<string, (value: unknown) => void>();
ws.onmessage = (event) => {
  const message = JSON.parse(String(event.data));
  waiting.get(message.requestId ?? message.id)?.(
    message.error ? { error: message.error } : message.data
  );
};

let listings = 0;
const modelServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname !== '/v1/models') return new Response(null, { status: 404 });
    listings += 1;
    return Response.json({ data: [{ id: 'mock-model', display_name: 'Mock model' }] });
  },
});
const modelsUrl = `http://127.0.0.1:${modelServer.port}`;

const transcript: string[] = [];
const volatile = /(At|At_ms|timestamp|Ms)$/;
async function call(method: string, data: unknown = {}): Promise<any> {
  const id = crypto.randomUUID();
  const reply = await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 60_000);
    waiting.set(id, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
    ws.send(
      JSON.stringify({
        id,
        type: 'REQ',
        sessionId: 'global',
        method,
        data,
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      })
    );
  });
  const stable = JSON.stringify([method, data, reply], (key, value) =>
    volatile.test(key) ? '<time>' : value
  )
    .replaceAll(workspace, '<workspace>')
    .replaceAll(modelsUrl, '<models>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');
  transcript.push(stable);
  return reply;
}

const params = {
  providerId: 'anthropic',
  displayName: 'Anthropic (dev proxy)',
  kind: 'built_in',
  authType: 'api_key',
  isEnabled: true,
  isDefault: true,
  sortOrder: 0,
};
const credentials = { apiKey: 'sk-devproxy-test-key' };
for (const bad of [
  { providerId: '' },
  { providerId: 'x'.repeat(129) },
  { displayName: 'x'.repeat(257) },
  { kind: 'other' },
  { baseUrl: 'x'.repeat(2049) },
  { configJson: 'x'.repeat(65537) },
])
  await call('providers.create', { params: { ...params, ...bad } });
const made = await call('providers.create', { params, credentials });
const providerRow = made.provider.id;
for (const bad of [{ baseUrl: 'x'.repeat(2049) }, { customEndpointConfigJson: 'x'.repeat(65537) }])
  await call('providers.update', { id: providerRow, params: bad });
await call('providers.update', { id: providerRow, params: { displayName: 'Renamed' } });
await call('providers.update', { id: 'missing', params: {} });
await call('providers.delete', { id: 'missing' });
await call('providers.test', { id: 'missing' });
await call('providers.test', { id: providerRow });
await call('providers.setDefault', { id: providerRow });
await call('providers.listRemoteModels', { id: providerRow, options: { baseUrl: 'ftp://x' } });

await call('auth.status');
await call('auth.login', { providerId: 'missing' });
await call('auth.submitCallback', { providerId: 'missing', callbackInput: 'x' });
await call('auth.logout', { providerId: 'missing' });
await call('auth.refresh', { providerId: 'missing' });
await call('auth.refresh', { providerId: 'glm' });

const endpoint = {
  id: 'local-mock',
  name: 'Local mock',
  type: 'anthropic-messages',
  baseUrl: modelsUrl,
  models: [{ id: 'mock-model' }],
};
const connection = { baseUrl: endpoint.baseUrl, type: endpoint.type };
const tested = await call('customEndpoints.testConnection', connection);
if (tested.success !== true) throw new Error(`connection failed: ${transcript.at(-1)}`);
await call('customEndpoints.listModels', { baseUrl: 'not a url' });
async function expectModels(data: object, fromCache: boolean, requests: number) {
  const before = listings;
  const reply = await call('customEndpoints.listModels', data);
  if (
    reply.fromCache !== fromCache ||
    reply.models?.map((model: { id: string }) => model.id).join() !== 'mock-model' ||
    listings - before !== requests
  )
    throw new Error(`model listing, ${listings - before} requests: ${transcript.at(-1)}`);
}
await expectModels(connection, false, 1);
await expectModels(connection, true, 0);
await expectModels({ ...connection, force: true }, false, 1);
await call('customEndpoints.add', { endpoint });
await call('customEndpoints.add', { endpoint });
await call('customEndpoints.update', { endpoint: { ...endpoint, name: 'Renamed mock' } });
await call('customEndpoints.list');
await call('customEndpoints.remove', { id: endpoint.id });
await call('customEndpoints.remove', { id: endpoint.id });

const request = { workspacePath: workspace, worktreeMode: 'direct', title: 'Journey' };
await call('session.create', request);
const created = await call('session.create', {
  ...request,
  config: { provider: 'anthropic', model: 'claude-sonnet-4-5', thinkingLevel: 'low' },
});
const sessionId = created.sessionId;
if (!sessionId) throw new Error(`no session: ${transcript.at(-1)}`);
for (const method of [
  'session.get',
  'session.model.get',
  'session.thinking.get',
  'session.model.cancelPending',
  'session.cancelRateLimitRetry',
  'session.retryNowAfterRateLimit',
])
  for (const target of [sessionId, 'missing']) await call(method, { sessionId: target });
await call('session.thinking.set', { sessionId, level: 'low' });
await call('session.messages.byStatus', { sessionId, status: 'deferred' });
await call('session.messages.byStatus', { sessionId: 'missing', status: 'deferred' });
for (const method of [
  'session.messages.removePending',
  'session.messages.promotePending',
  'session.messages.retry',
])
  for (const data of [{ sessionId }, { sessionId, messageDbId: 'missing' }])
    await call(method, data);
await call('session.appendVoiceDraft', { sessionId, text: 'spoken', dedupId: 'a' });
await call('session.appendVoiceDraft', { sessionId, text: 'spoken', dedupId: 'a' });
await call('session.appendVoiceDraft', { sessionId: 'missing', text: 'spoken' });
await call('session.clearInputDraftIf', { sessionId, expected: 'spoken' });
await call('session.clearInputDraftIf', { sessionId: 'missing', expected: 'x' });
await call('session.resetQuery', { sessionId, restartQuery: false });
await call('session.resetQuery', { sessionId: 'missing' });
await call('session.archive', { sessionId: 'missing' });
await call('session.archive', { sessionId });
await call('session.delete', { sessionId });

writeFileSync(out, `${transcript.join('\n')}\n`);
console.log(`PASS ${transcript.length} calls`);
ws.close();
await modelServer.stop(true);
