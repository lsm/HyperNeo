import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createHttpWsServer } from '../../../packages/daemon/src/lib/runtime-server/index.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { DatabaseCredentialStore } from '../../../packages/daemon/src/lib/credentials/credential-store.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) assert(!process.env[key]);
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const evidence: unknown[] = [];
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'synthetic', alg: 'RS256', use: 'sig' };
let authorization: URLSearchParams;
let subject = 'one';
let exchanges = 0;
const fake = await createHttpWsServer({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
  const url = new URL(request.url);
  if (url.pathname === '/certs') return Response.json({ keys: [jwk] });
  if (url.pathname === '/authorize') {
    authorization = url.searchParams;
    const callback = new URL(authorization.get('redirect_uri')!);
    callback.search = new URLSearchParams({ code: 'synthetic-code', state: authorization.get('state')! }).toString();
    return Response.redirect(callback.toString(), 302);
  }
  exchanges++;
  const form = new URLSearchParams(await request.text());
  assert.equal(form.get('client_id'), 'synthetic-client');
  assert.equal(form.get('client_secret'), 'synthetic-client-secret');
  assert.equal(form.get('redirect_uri'), authorization.get('redirect_uri'));
  assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'), authorization.get('code_challenge'));
  const now = Math.floor(Date.now() / 1000);
  const unsigned = [{ alg: 'RS256', kid: 'synthetic' }, { sub: subject, email: `${subject}@example.test`, email_verified: true, nonce: authorization.get('nonce'), iss: 'https://accounts.google.com', aud: 'synthetic-client', exp: now + 300, iat: now }]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  return Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600, scope: 'openid email', token_type: 'Bearer', id_token: `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), pair.privateKey).toString('base64url')}` });
} });
const origin = `http://127.0.0.1:${fake.port}`;
const fetchImpl = ((url: string | URL, init?: RequestInit) => {
  const routes: Record<string, string> = { 'https://oauth2.googleapis.com/token': '/token', 'https://www.googleapis.com/oauth2/v3/certs': '/certs' };
  assert(routes[String(url)], 'external network refused');
  return fetch(`${origin}${routes[String(url)]}`, init);
}) as typeof fetch;
let received: URLSearchParams | undefined;
const phone = await createHttpWsServer({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
  const url = new URL(request.url);
  assert.equal(url.pathname, '/oauth/google/callback');
  received = url.searchParams;
  return new Response('Return to the app.');
} });
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false, googleConnections: { createStore: (db) => new DatabaseCredentialStore(db, 'synthetic-proof-key'), fetchImpl } });
const sockets: WebSocket[] = [];
try {
  for (const port of [app.server.port, fake.port, phone.port]) assert.notEqual(port, 8399);
  await app.jobProcessor.stop();
  const connectAs = async (who: string, credential: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { authorization: `Bearer ${credential}` } } as never);
    sockets.push(ws);
    await new Promise<void>((done, fail) => { ws.onopen = () => done(); ws.onerror = () => fail(new Error('WebSocket unavailable')); });
    return (name: string, input: unknown = {}) => new Promise<any>((done, fail) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => fail(new Error(`${name} timed out`)), 10000);
      ws.addEventListener('message', (event) => {
        const reply = JSON.parse(String(event.data));
        if (reply.id !== id && reply.requestId !== id) return;
        clearTimeout(timer);
        if (name.startsWith('connections.')) evidence.push({ who, name, reply: reply.error ?? reply.data });
        done(reply.error ? { error: reply.error } : reply.data);
      });
      ws.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
    });
  };
  const local = await connectAs('local', String(await readLocalCredential()));
  const pairDevice = async (kind: string, allow: typeof local) => {
    const made = await local('device.pair.create', { kind, name: kind });
    assert(made.ok, JSON.stringify(made));
    if (made.approval === 'pending') assert.equal((await allow('device.pair.approve', { codeId: made.codeId })).ok, true);
    const reply = await fetch(`http://127.0.0.1:${app.server.port}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: made.code, name: kind }) });
    assert.equal(reply.status, 200, 'pairing failed');
    return connectAs(kind, (await reply.json()).credential);
  };
  const onPhone = await pairDevice('human', local);
  await assert.rejects(pairDevice('agent', onPhone), /WebSocket unavailable/);
  const onRelay = await pairDevice('relay', onPhone);
  const start = { clientId: 'synthetic-client', clientSecret: 'synthetic-client-secret', callbackPort: phone.port };
  for (const name of ['connections.google.connect', 'connections.google.complete'])
    assert.match(JSON.stringify((await onRelay(name, start)).error), /not available/);
  const mcp = createOperationMcpHandler(() => app.sessionManager.getOperationRegistry(), () => ({ sessionId: 'synthetic-worker', role: 'neo' }));
  for (const name of ['connections.google.connect', 'connections.google.complete']) {
    const refused = await mcp({ name, input: start });
    assert.equal(JSON.parse(refused.content[0].text).code, 'forbidden');
  }
  const signIn = async (input: unknown) => {
    const login = await onPhone('connections.google.connect', input);
    assert.equal(login.state, 'pending');
    const consent = new URL(login.authorizeUrl);
    assert.equal(consent.searchParams.get('prompt'), 'select_account consent');
    assert.equal(consent.searchParams.get('redirect_uri'), `http://127.0.0.1:${phone.port}/oauth/google/callback`);
    received = undefined;
    assert.equal((await fetch(`${origin}/authorize${consent.search}`)).status, 200);
    const callback = received as unknown as URLSearchParams;
    const complete = (state: string) => onPhone('connections.google.complete', { loginId: login.loginId, code: callback.get('code'), state });
    const before = exchanges;
    assert.equal((await complete('wrong')).reason, 'callback_refused');
    assert.equal(exchanges, before);
    const [done, retried] = await Promise.all([complete(callback.get('state')!), complete(callback.get('state')!)]);
    assert.deepEqual(retried, done);
    assert.equal(done.state, 'complete', JSON.stringify(done));
    assert.deepEqual(await complete(callback.get('state')!), done);
    assert.equal(exchanges, before + 1);
    return done.connectionId as string;
  };
  assert.equal((await onPhone('connections.google.connect', { callbackPort: phone.port })).reason, 'client_not_configured');
  const first = await signIn(start);
  subject = 'two';
  const second = await signIn({ callbackPort: phone.port });
  assert.notEqual(first, second);
  const closed = await onPhone('connections.google.connect', { callbackPort: phone.port });
  assert.equal((await onPhone('connections.google.complete', { loginId: closed.loginId, cancelled: true })).reason, 'cancelled');
  const { connections } = await onPhone('connections.list');
  assert.deepEqual(connections.map((row: any) => row.email).sort(), ['one@example.test', 'two@example.test']);
  assert(connections.every((row: any) => row.health === 'healthy'));
  const neo = JSON.parse((await mcp({ name: 'google.accounts', input: {} })).content[0].text);
  assert.equal(neo.connectLink, 'hyperneo://connect/google');
  assert.equal(neo.connections.length, 2);
  evidence.push({ who: 'neo', name: 'google.accounts', reply: neo });
  for (const connectionId of [first, second])
    assert.deepEqual(await onPhone('connections.google.disconnect', { connectionId }), { ok: true });
  subject = 'one';
  assert.equal(await signIn({ callbackPort: phone.port }), first);
} finally { for (const ws of sockets) ws.close(); phone.stop(true); fake.stop(true); await app.cleanup(); }
const text = JSON.stringify({ evidence, exchanges, resourcesClosed: true }, null, 2);
for (const secret of ['synthetic-access', 'synthetic-refresh', 'synthetic-client-secret']) assert(!text.includes(secret));
writeFileSync(join(run, 'evidence/google-phone-login.json'), text);
console.log('PASS: paired phone signed in two accounts through its own callback and again after disconnecting both; wrong state, relay, agent device and agent session refused; resources closed');
