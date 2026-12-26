import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });

const blocked: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === '127.0.0.1') return realFetch(input, init);
  blocked.push(url.host + url.pathname);
  return Response.json({});
}) as typeof fetch;

const app = await createDaemonApp({
  config: getConfig({
    port: 0,
    host: '127.0.0.1',
    dbPath: join(run, 'data/daemon.db'),
    workspaceRoot: run,
  }),
  disableWorktrees: true,
  disableGoalProcessing: true,
  verbose: false,
});
let ws: WebSocket | undefined;
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
    headers: { authorization: `Bearer ${await readLocalCredential()}` },
  } as unknown as string[]);
  await new Promise((done, fail) => {
    ws!.onopen = done;
    ws!.onerror = fail;
  });
  const call = (method: string, data: unknown) =>
    new Promise<Record<string, unknown>>((done, fail) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 60_000);
      const listen = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if ((reply.requestId ?? reply.id) !== id) return;
        clearTimeout(timer);
        ws!.removeEventListener('message', listen);
        if (reply.error) fail(new Error(JSON.stringify(reply.error)));
        else done(reply.data);
      };
      ws!.addEventListener('message', listen);
      const timestamp = new Date().toISOString();
      ws!.send(
        JSON.stringify({ id, type: 'REQ', sessionId: 'global', method, data, timestamp, version: '1.0.0' })
      );
    });
  await call('providers.create', {
    params: {
      providerId: 'anthropic-codex',
      displayName: 'Codex (synthetic)',
      kind: 'built_in',
      authType: 'api_key',
      isEnabled: true,
      isDefault: true,
      sortOrder: 0,
    },
    credentials: { apiKey: 'synthetic-not-a-key' },
  });
  const listed = (await call('models.list', { forceRefresh: true })) as {
    models: { provider: string }[];
  };
  const models = listed.models.filter((model) => model.provider === 'anthropic-codex');
  assert.equal(models.length, 11);
  writeFileSync(join(run, 'evidence/codex-models.json'), JSON.stringify(models, null, 2));
  writeFileSync(join(run, 'evidence/blocked-requests.json'), JSON.stringify(blocked, null, 2));
  console.log(`codex models listed: ${models.length}`);
} finally {
  ws?.close();
  await app.cleanup();
}
process.exit(0);
