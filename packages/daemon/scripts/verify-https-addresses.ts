import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { createDaemonApp } from '../src/app.ts';
import { readLocalCredential } from '../src/lib/pairing/local-credential.ts';
import type { connectProofPhone } from './verify-relay-phone.ts';

export async function verifyHttpsAddresses({
  app,
  run,
  owner,
  credential,
}: {
  app: Awaited<ReturnType<typeof createDaemonApp>>;
  run: string;
  owner: Awaited<ReturnType<typeof connectProofPhone>>;
  credential: string;
}) {
  const front = spawn(process.execPath, [
    '.claude/skills/verify/tls-front.ts',
    '0',
    String(app.server.port),
    run,
  ]);
  const stopped = once(front, 'close');
  const signal = AbortSignal.timeout(15_000);
  const input = { name: 'device.connection.httpsAddresses', input: {} };
  try {
    const ready = await Promise.race([once(front.stdout, 'data', { signal }), stopped]);
    const origin = /https:\/\/127\.0\.0\.1:\d+/.exec(String(ready[0]))?.[0];
    assert(origin, 'HTTPS fixture must bind');
    const ca = await readFile(join(run, 'front.crt'));
    const secureRpc = async (token: string) => {
      const socket = new WebSocket(origin.replace('https:', 'wss:') + '/ws', {
        ca,
        headers: { authorization: `Bearer ${token}` },
      });
      try {
        await once(socket, 'open', { signal });
        const id = crypto.randomUUID();
        let next = once(socket, 'message', { signal });
        socket.send(
          JSON.stringify({
            id,
            type: 'REQ',
            sessionId: 'global',
            method: 'operation.invoke',
            data: input,
            timestamp: new Date().toISOString(),
          })
        );
        for (;;) {
          const [message] = await next;
          const reply = JSON.parse(String(message));
          if (reply.requestId === id) {
            assert.equal(reply.error, undefined, JSON.stringify(reply.error));
            return reply.data;
          }
          next = once(socket, 'message', { signal });
        }
      } finally {
        socket.close();
      }
    };
    process.env.HYPERNEO_PUBLIC_URL = `${origin}/a/path?query=yes#fragment`;
    const configured = { ok: true, addresses: [origin] };
    assert.deepEqual(await owner.rpc('operation.invoke', input), configured);
    assert.deepEqual(await secureRpc(credential), configured);
    delete process.env.HYPERNEO_PUBLIC_URL;
    const empty = { ok: true, addresses: [] };
    assert.deepEqual(await owner.rpc('operation.invoke', input), empty);
    assert.deepEqual(await secureRpc(credential), empty);
    const local = readLocalCredential(join(run, 'data', 'local-rpc.credential'));
    assert(local);
    assert.equal((await secureRpc(local)).ok, false);
    const anonymous = await fetch(`${origin}/ws`, { tls: { ca }, signal });
    assert.equal(anonymous.status, 401);
    process.stdout.write(
      'Address RPC replies: 4 (Relay and HTTPS, with and without a configured origin). HTTPS refusals: 2 (anonymous and local CLI).\n'
    );
  } finally {
    delete process.env.HYPERNEO_PUBLIC_URL;
    front.kill();
    await stopped;
  }
}
