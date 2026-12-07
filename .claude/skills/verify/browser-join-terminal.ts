import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { joinCompleteMessage, secretHash } from '../../../packages/daemon/src/lib/pairing/browser-join.ts';
import { browserJoinWrites } from '../../../packages/daemon/src/storage/repositories/browser-join-write.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { pairingRequestWrites } from '../../../packages/daemon/src/storage/repositories/pairing-request-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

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
    const request = async (browser: string, address: string, at = Date.now()) => {
      const made = await app.db.gateway.call(browserJoinWrites, 'create', key, address, browser, at);
      assert(made.ok);
      return made;
    };
    const complete = (made: Awaited<ReturnType<typeof request>>) => {
      const secret = randomBytes(32).toString('base64url');
      const message = joinCompleteMessage(made.requestId, made.bindNonce, secretHash(secret));
      const signature = sign(null, Buffer.from(message), privateKey).toString('base64url');
      return app.db.gateway.call(browserJoinWrites, 'complete', made.requestId, secret, signature, Date.now());
    };

    const firefox = await request('Firefox on Linux', '192.0.2.10', now - 1_000);
    const safari = await request('Safari on macOS', '192.0.2.11', now);
    const expired = await request('Expired browser', '192.0.2.12', now - 91_000);
    const phone = await app.db.gateway.call(pairingRequestWrites, 'createRequest', Date.now());
    const bound = await app.db.gateway.call(pairingRequestWrites, 'bindTicket', phone.ticket, key, 'Phone fixture', Date.now());
    assert(bound.ok);
    const cancelled = await cli('', 'approve');
    evidence.cancelledExit = cancelled.exit;
    assert.equal(cancelled.exit, 1);
    assert.match(cancelled.out, /1\. Firefox on Linux.*192\.0\.2\.10.*s left/);
    assert.match(cancelled.out, /2\. Safari on macOS.*192\.0\.2\.11.*s left/);
    assert(!cancelled.out.includes('Expired browser'));
    for (const made of [firefox, safari, expired]) {
      assert(!cancelled.out.includes(made.matchCode));
      assert(!cancelled.out.includes(made.bindNonce));
    }
    assert(!cancelled.out.includes('Phone fixture'));
    assert.deepEqual(await complete(safari), { ok: false, reason: 'not_approved' });

    const letters = safari.matchCode.toLowerCase();
    const approved = await cli(`2\n${letters.slice(0, 2)}-${letters.slice(2)}\n`, 'approve');
    evidence.approvedExit = approved.exit;
    assert.equal(approved.exit, 0);
    assert.match(approved.out, /Browser join approved/);
    assert.deepEqual(await complete(firefox), { ok: false, reason: 'not_approved' });
    const joined = await complete(safari);
    assert(joined.ok, 'the selected browser can finish joining');
    const socket = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
      headers: { Authorization: `Bearer ${joined.credential}` },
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
    assert.deepEqual(await complete(firefox), { ok: false, reason: 'not_approved' });
    assert.match(malformed.error, /No approval was submitted/);

    const wrong = firefox.matchCode === 'BBBB' ? 'CCCC' : 'BBBB';
    const denied = await cli(`${wrong}\n`, 'approve');
    evidence.deniedExit = denied.exit;
    assert.equal(denied.exit, 1);
    assert.match(denied.error, /did not match.*denied/);
    assert.deepEqual(await complete(firefox), { ok: false, reason: 'denied' });

    const empty = await cli('', 'approve');
    evidence.emptyExit = empty.exit;
    assert.equal(empty.exit, 0);
    assert.match(empty.out, /No pending browser join requests/);

    const disabled = await request('Blocked browser', '192.0.2.13');
    await devices.setTerminalApprovalAsync(false, 'fixture', Date.now());
    const refused = await cli(`${disabled.matchCode}\n`, 'approve');
    evidence.disabledExit = refused.exit;
    assert.equal(refused.exit, 1);
    assert.match(refused.error, /Terminal approval is off/);
    assert.deepEqual(await complete(disabled), { ok: false, reason: 'not_approved' });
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
