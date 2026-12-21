import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { createDaemonApp } from '../src/app.ts';
import type { RelayQrFields } from '../src/lib/relay/relay-enrollment.ts';
import { encodeTunnelMessage, TunnelReader } from '../src/lib/relay/tunnel-frames.ts';
import { checkActivation, verifyRelayRedemption } from './verify-relay-redemption.ts';

type Ticket = { ticket: string; relay: RelayQrFields };
type App = Awaited<ReturnType<typeof createDaemonApp>>;

export async function verifyRelayPhone(
  origin: string,
  ticket: Ticket,
  _request: () => Promise<Response>,
  _door: (name: string, input: object) => Promise<unknown>,
  _app: App,
  _run: string
) {
  const phone = await verifyRelayRedemption(origin, ticket.relay);
  try {
    await checkActivation(phone);
    const tunnel = await phone.openTunnel();
    try {
      const key = generateKeyPairSync('ed25519');
      const phoneKey = key.publicKey
        .export({ format: 'der', type: 'spki' })
        .subarray(-32)
        .toString('base64url');
      const reader = new TunnelReader(
        () => ({ value: 1 }),
        () => true,
        (_type, body) => {
          reply = JSON.parse(body);
        }
      );
      let reply;
      tunnel.send(
        encodeTunnelMessage(
          1,
          JSON.stringify({
            id: 'bind',
            method: 'POST',
            path: '/pair2/bind',
            body: Buffer.from(JSON.stringify({ ticket: ticket.ticket, phoneKey })).toString(
              'base64'
            ),
          })
        )
      );
      while (!reply) await reader.read(await tunnel.read());
      assert.equal((reply as { status: number }).status, 200);
      process.stdout.write('Bound a phone ticket over the daemon relay tunnel.\n');
    } finally {
      tunnel.close();
    }
  } finally {
    phone.close();
  }
}
