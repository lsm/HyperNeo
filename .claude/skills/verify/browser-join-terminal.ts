import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { secretHash } from '../../../packages/daemon/src/lib/pairing/browser-join.ts';
import { browserJoinWrites } from '../../../packages/daemon/src/storage/repositories/browser-join-write.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { pairingRequestWrites } from '../../../packages/daemon/src/storage/repositories/pairing-request-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { joinCompleteMessage } from '../../../packages/shared/src/browser-join-proof.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const evidenceDir = join(run, 'evidence');
await mkdir(evidenceDir);
await writeFile(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const dbPath = join(run, 'data/daemon.db');
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath, workspaceRoot: run }),
    disableWorktrees: true,
  },
  verbose: false,
});
const evidence: Record<string, unknown> = { passed: false, port: app.server.port };
const base = `http://127.0.0.1:${app.server.port}`;
const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
const cli = async (input: string, ...args: string[]) => {
  const child = Bun.spawn([process.execPath, 'packages/cli/main.ts', 'devices', ...args], {
    stdin: new TextEncoder().encode(input),
    stdout: 'pipe',
    stderr: 'pipe',
    signal: AbortSignal.timeout(15_000),
  });
  const [out, error, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, error, exit };
};

try {
  await app.jobProcessor.stop();
  assert(app.server.port > 0 && app.server.port !== 8399);
  const fixture = new Database(dbPath);
  try {
    const devices = new DevicePairingRepository(fixture);
    const now = Date.now();
    const first = devices.createCode('human', 'Owner fixture', true, now);
    assert(devices.redeem(first.code, 'Owner fixture', now));

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const key = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }))
      .subarray(-32)
      .toString('base64url');
    type Join = { requestId: string; bindNonce: string; matchCode: string };
    const request = async (browser: string) => {
      const response = await post('/join/request', { browserKey: key, browser });
      assert.equal(response.status, 200);
      return (await response.json()) as Join;
    };
    const complete = (made: Join) => {
      const secret = randomBytes(32).toString('base64url');
      const message = joinCompleteMessage(made.requestId, made.bindNonce, secretHash(secret));
      const signature = sign(null, Buffer.from(message), privateKey).toString('base64url');
      return post('/join/complete', { requestId: made.requestId, secret, signature });
    };
    const refusedCompletion = async (made: Join, error: string) => {
      const response = await complete(made);
      assert.equal(response.status, 403);
      assert.equal(response.headers.has('set-cookie'), false);
      assert.deepEqual(await response.json(), { error });
    };

    const firefox = await request('Firefox on Linux');
    const safari = await request('Safari on macOS');
    const expired = await app.db.gateway.call(browserJoinWrites, 'create', key, '192.0.2.12', 'Expired browser', now - 91_000);
    assert(expired.ok);
    const phone = await app.db.gateway.call(pairingRequestWrites, 'createRequest', Date.now());
    const bound = await app.db.gateway.call(pairingRequestWrites, 'bindTicket', phone.ticket, key, 'Phone fixture', Date.now());
    assert(bound.ok);
    const cancelled = await cli('', 'approve');
    evidence.cancelledExit = cancelled.exit;
    assert.equal(cancelled.exit, 1);
    assert.match(cancelled.out, /^[12]\. Firefox on Linux from 127\.0\.0\.1 .*s left/m);
    const selection = /^([12])\. Safari on macOS from 127\.0\.0\.1 .*s left/m.exec(cancelled.out)?.[1];
    assert(selection);
    assert(!cancelled.out.includes('Expired browser'));
    for (const made of [firefox, safari, expired]) {
      assert(!cancelled.out.includes(made.matchCode));
      assert(!cancelled.out.includes(made.bindNonce));
    }
    assert(!cancelled.out.includes('Phone fixture'));
    await refusedCompletion(safari, 'not_approved');

    const letters = safari.matchCode.toLowerCase();
    const approved = await cli(`${selection}\n${letters.slice(0, 2)}-${letters.slice(2)}\n`, 'approve');
    evidence.approvedExit = approved.exit;
    assert.equal(approved.exit, 0);
    assert.match(approved.out, /Browser join approved/);
    await refusedCompletion(firefox, 'not_approved');
    const joined = await complete(safari);
    assert.equal(joined.status, 200);
    const cookie = joined.headers.get('set-cookie');
    assert(cookie?.includes('HttpOnly'), 'join completion must set an HttpOnly cookie');
    evidence.joinCookieSet = true;
    const socket = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
      headers: { Origin: base, Cookie: cookie.split(';')[0] },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('joined device WebSocket timed out')), 5000);
        socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('joined device WebSocket refused')); }, { once: true });
      });
    } finally {
      socket.close();
    }
    evidence.joinedWebSocket = true;

    const malformed = await cli('invalid input\n', 'approve');
    evidence.malformedExit = malformed.exit;
    assert.equal(malformed.exit, 1);
    await refusedCompletion(firefox, 'not_approved');
    assert.match(malformed.error, /No approval was submitted/);

    const wrong = firefox.matchCode === 'BBBB' ? 'CCCC' : 'BBBB';
    const denied = await cli(`${wrong}\n`, 'approve');
    evidence.deniedExit = denied.exit;
    assert.equal(denied.exit, 1);
    assert.match(denied.error, /did not match.*denied/);
    await refusedCompletion(firefox, 'denied');

    const empty = await cli('', 'approve');
    evidence.emptyExit = empty.exit;
    assert.equal(empty.exit, 0);
    assert.match(empty.out, /No pending browser join requests/);

    const disabled = await request('Blocked browser');
    await devices.setTerminalApprovalAsync(false, 'fixture', Date.now());
    const refused = await cli(`${disabled.matchCode}\n`, 'approve');
    evidence.disabledExit = refused.exit;
    assert.equal(refused.exit, 1);
    assert.match(refused.error, /Terminal approval is off/);
    await refusedCompletion(disabled, 'not_approved');
    evidence.passed = true;
  } finally {
    fixture.close();
  }
} finally {
  await app.cleanup();
  evidence.daemonStopped = true;
  await writeFile(join(evidenceDir, 'browser-join-terminal.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
