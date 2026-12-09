import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const clients: Client[] = [];
const counts = { allowedCalls: 0, deniedCalls: 0, deniedGrants: 0, httpRefusals: 0, auditRows: 0 };
try {
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  const manager = app.sessionManager;
  const root = await manager.createSession({ sessionId: `neo:${crypto.randomUUID()}`, title: 'Neo' });
  const ordinary = await manager.createSession({ title: 'Ordinary chat' });
  const db = app.db.getDatabase();
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const nightlyId = `neo:nightly:${crypto.randomUUID()}`;
  const unrelatedId = `neo:nightly:${crypto.randomUUID()}`;
  const rootData = app.db.getSession(root);
  assert(rootData);
  await app.db.createSession({ ...rootData, id: nightlyId, parentSessionId: root });
  await app.db.createSession({ ...rootData, id: unrelatedId, parentSessionId: ordinary });

  const rootGrant = await manager.grantOperationMcp(root);
  const endpoint = new URL(rootGrant.endpoint);
  assert.equal(endpoint.hostname, '127.0.0.1');
  const connect = async (bearer: string) => {
    const client = new Client({ name: 'nightly-operations-proof', version: '1' });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    });
    await client.connect(transport);
    assert(transport.sessionId);
    return { client, id: transport.sessionId };
  };
  const call = async (client: Client, name: string, input: object) => {
    const result = await client.callTool({ name: 'invoke', arguments: { name, input } });
    assert(Array.isArray(result.content) && result.content[0]?.type === 'text');
    return JSON.parse(result.content[0].text);
  };
  const refused = async (bearer: string, mcpId: string) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'mcp-session-id': mcpId,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    assert.equal(response.status, 401);
    counts.httpRefusals++;
  };
  for (const id of [root, ordinary, unrelatedId]) {
    await assert.rejects(() => manager.grantNightlyOperationMcp(id), /nightly/i);
    counts.deniedGrants++;
  }
  const grant = await manager.grantNightlyOperationMcp(nightlyId);
  assert.equal(grant.endpoint, rootGrant.endpoint);
  assert.notEqual(grant.bearer, rootGrant.bearer);
  await assert.rejects(() => manager.grantNightlyOperationMcp(nightlyId), /already/i);
  counts.deniedGrants++;
  const neo = await connect(rootGrant.bearer);
  const review = await connect(grant.bearer);
  const rootTools = (await neo.client.listTools()).tools;
  assert(rootTools.some(({ name }) => name === 'neo_publish'));
  assert.deepEqual(
    (await review.client.listTools()).tools,
    rootTools.filter(({ name }) => name !== 'neo_publish' && name !== 'neo_speech')
  );
  assert.deepEqual(await call(review.client, 'memory.save', { key: 'nightly-proof', content: 'Review notes.' }), {
    ok: true, key: 'nightly-proof',
  });
  assert.equal((await call(neo.client, 'memory.read', { key: 'nightly-proof' })).memory.createdBySession, root);
  counts.allowedCalls += 2;
  const publication = await call(review.client, 'neo.publication.publish', {
    requestId: 'nightly-proof', text: 'No chat publishing', session: null,
  });
  assert.equal(publication.accepted, false);
  assert.match(publication.reason, /^avatar_required\b/);
  counts.deniedCalls++;
  assert.equal(db.query<{ count: number }, [string, string]>(
    'SELECT count(*) AS count FROM operation_refusals WHERE operation = ? AND session_id = ?'
  ).get('neo.publication.publish', nightlyId)?.count, 1);
  counts.auditRows++;

  await refused(grant.bearer, neo.id);
  await refused(rootGrant.bearer, review.id);
  await grant.revoke();
  await refused(grant.bearer, review.id);
  const replacement = await manager.grantNightlyOperationMcp(nightlyId);
  assert.notEqual(replacement.bearer, grant.bearer);
  await grant.revoke();
  const later = await connect(replacement.bearer);
  assert.equal((await call(later.client, 'memory.read', { key: 'nightly-proof' })).ok, true);
  counts.allowedCalls++;
  await app.db.updateSession(nightlyId, { status: 'ended' });
  await refused(replacement.bearer, later.id);
  await replacement.revoke();
  await assert.rejects(() => manager.grantNightlyOperationMcp(nightlyId), /nightly/i);
  counts.deniedGrants++;
  console.log(`PASS ${JSON.stringify(counts)}`);
} finally {
  await Promise.all(clients.map((client) => client.close()));
  try {
    await app.cleanup();
  } finally {
    writeFileSync(join(run, 'evidence/nightly-operations-grant.json'), JSON.stringify(counts, null, 2));
  }
}
