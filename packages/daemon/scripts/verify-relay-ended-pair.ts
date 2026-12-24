import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemonApp } from '../src/app.ts';
import { getConfig } from '../src/config.ts';
import { readLocalCredential } from '../src/lib/pairing/local-credential.ts';
import { seedNodeList, useRelayStack } from './relay-v1-stack.ts';
import { connectProofPhone } from './verify-relay-phone.ts';
import { verifyRelayRedemption } from './verify-relay-redemption.ts';

const [entry, directory] = process.argv.slice(2);
const run = resolve(directory);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
const { stack } = useRelayStack(resolve(entry), run);
seedNodeList(stack, data);
const signal = AbortSignal.timeout(170_000);
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
const phones: Awaited<ReturnType<typeof verifyRelayRedemption>>[] = [];
try {
  process.env.HYPERNEO_PAIRING_V2 = 'on';
  process.env.HYPERNEO_RELAY_ORIGIN = stack.core_url;
  const tokenFile = join(run, 'relay-account-token');
  const token = await (await fetch(stack.token_url, { method: 'POST', signal })).text();
  await writeFile(tokenFile, token, { mode: 0o600 });
  process.env.HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE = tokenFile;
  app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db') }),
      disableWorktrees: true,
    },
    standalone: true,
    verbose: false,
  });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const base = `http://127.0.0.1:${app.server.port}`;
  const credential = readLocalCredential(join(data, 'local-rpc.credential'));
  assert(credential);
  const pair = async (path: string, body: object) => {
    const response = await fetch(`${base}/pair2/${path}`, {
      method: 'POST',
      headers: { origin: base, authorization: `Bearer ${credential}` },
      body: JSON.stringify(body),
      signal,
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const db = app.db.getDatabase();
  const count = (table: string) =>
    (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  const link = async () => {
    const ticket = await pair('request?relayOnly=1', {});
    const phone = await verifyRelayRedemption(stack, run, ticket.relay);
    phones.push(phone);
    await phone.paired;
    return { requestId: ticket.requestId as string, phone };
  };
  const revoked = async (phone: (typeof phones)[number]) => {
    while (phone.status().state !== 'offline') {
      await delay(2000, undefined, { signal });
      await phone.renew();
    }
    assert.deepEqual(phone.status(), {
      state: 'offline',
      lastError: 'The Relay endpoint was revoked.',
    });
  };
  const cancelled = await link();
  const denied = await link();
  const ended = Date.now();
  const seconds = () => Math.round((Date.now() - ended) / 1000);
  await pair('cancel', { requestId: cancelled.requestId });
  await pair('deny', { requestId: denied.requestId });
  const tunnel = await connectProofPhone(denied.phone);
  const status = await tunnel.http('GET', `/pair2/status?requestId=${denied.requestId}`);
  assert.equal(status.status, 200);
  assert.equal(status.json().state, 'denied');
  tunnel.close();
  process.stdout.write('The denied phone read its outcome over the relay: denied.\n');
  await revoked(cancelled.phone);
  process.stdout.write(`Cancelled phone revoked by the relay after ${seconds()} s.\n`);
  await revoked(denied.phone);
  process.stdout.write(`Denied phone revoked by the relay after ${seconds()} s.\n`);
  while (count('relay_revocations')) await delay(100, undefined, { signal });
  assert.equal(count('relay_qr_joins'), 0);
  process.stdout.write('Links: 0. Queued revocations: 0.\n');
} finally {
  for (const phone of phones) phone.close();
  await app?.cleanup();
  process.stdout.write('Stopped the isolated daemon\n');
}
process.exit(process.exitCode ?? 0);
