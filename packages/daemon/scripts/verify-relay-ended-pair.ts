import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemonApp } from '../src/app.ts';
import { getConfig } from '../src/config.ts';
import { readLocalCredential } from '../src/lib/pairing/local-credential.ts';
import { seedNodeList, useRelayStack } from './relay-v1-stack.ts';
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
  for (const end of ['cancel', 'deny']) {
    const ticket = await pair('request?relayOnly=1', {});
    const phone = await verifyRelayRedemption(stack, run, ticket.relay);
    phones.push(phone);
    await phone.paired;
    await pair(end, { requestId: ticket.requestId });
  }
  const ended = Date.now();
  assert.equal(count('relay_qr_joins'), 2);
  for (const phone of phones) {
    await phone.renew();
    assert.notEqual(phone.status().state, 'offline', 'the phone can still read the outcome');
  }
  process.stdout.write('Links 2 s after cancel and deny: 2. Phones still admitted: 2.\n');
  for (const phone of phones) {
    while (phone.status().state !== 'offline') {
      await delay(2000, undefined, { signal });
      await phone.renew();
    }
    assert.deepEqual(phone.status(), {
      state: 'offline',
      lastError: 'The Relay endpoint was revoked.',
    });
  }
  while (count('relay_revocations')) await delay(100, undefined, { signal });
  assert.equal(count('relay_qr_joins'), 0);
  const seconds = Math.round((Date.now() - ended) / 1000);
  process.stdout.write(
    `Revoked by the relay: 2 of 2 after ${seconds} s. Links: 0. Queued revocations: 0.\n`
  );
} finally {
  for (const phone of phones) phone.close();
  await app?.cleanup();
  process.stdout.write('Stopped the isolated daemon\n');
}
process.exit(process.exitCode ?? 0);
