import assert from 'node:assert/strict';
import { createDecipheriv, createPublicKey, diffieHellman, hkdfSync } from 'node:crypto';
import { join } from 'node:path';
import type { createDaemonApp } from '../src/app.ts';
import { invokeOperation } from '../src/lib/operations/invoke.ts';
import { createOperationMcpHandler } from '../src/lib/operations/mcp-adapter.ts';
import type { RelayQrFields } from '../src/lib/relay/relay-enrollment.ts';
import { NeoRepository } from '../src/storage/repositories/neo-repository.ts';
import type { createProofPhone } from './verify-relay-redemption.ts';

export type Wake = { pair: string; token: string; sealed: string; expiration: number };

export async function verifyRelayReply({
  app,
  run,
  qr,
  identity,
  token,
  wake,
}: {
  app: Awaited<ReturnType<typeof createDaemonApp>>;
  run: string;
  qr: RelayQrFields;
  identity: ReturnType<typeof createProofPhone>;
  token: string;
  wake: Promise<Wake>;
}) {
  const conversationId = crypto.randomUUID();
  const sessionId = `neo:${conversationId}`;
  const requestId = crypto.randomUUID();
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Relay push proof',
    workspacePath: join(run, 'workspace'),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  new NeoRepository(app.db.getDatabase()).reserveBinding({
    sessionId,
    kind: 'neo',
    projectId: null,
  });
  const registry = () => app.sessionManager.getOperationRegistry();
  const sent = await invokeOperation(
    registry(),
    'neo.message.send',
    {
      sessionId,
      requestId,
      content: 'Please confirm that the reply arrives.',
    },
    { source: 'rpc', principal: 'local' }
  );
  assert.equal(sent.kind, 'completed');
  assert((sent.value as { ok: boolean }).ok, JSON.stringify(sent));
  const stored = app.db
    .getDatabase()
    .prepare('SELECT id FROM sdk_messages WHERE session_id=? AND sdk_uuid=?')
    .all(sessionId, requestId) as { id: string }[];
  assert.equal(stored.length, 1);
  await app.db.writeSDKMessage(
    'updateMessageStatus',
    stored.map((row) => row.id),
    'consumed'
  );

  const mcp = createOperationMcpHandler(registry, () => ({ sessionId, role: 'neo' }));
  const reply = await mcp({
    name: 'neo.publication.publish',
    input: { requestId: 'relay-proof-reply', text: 'The reply is ready.', replyTo: [requestId] },
  });
  assert(!reply.isError, JSON.stringify(reply));
  assert.equal(JSON.parse(reply.content[0].text).accepted, true, reply.content[0].text);

  const notification = await Promise.race([
    wake,
    new Promise<never>((_, reject) =>
      AbortSignal.timeout(5000).addEventListener('abort', () =>
        reject(new Error('Offline reply did not request an APNs wake'))
      )
    ),
  ]);
  const pair = Buffer.concat([Buffer.from(qr.credential_id + qr.e_id, 'hex'), identity.local]);
  assert.equal(notification.token, token);
  assert.equal(notification.pair, pair.toString('base64'));
  assert(notification.expiration > Date.now() / 1000);
  const sealed = Buffer.from(notification.sealed, 'base64');
  const publicKey = createPublicKey({
    key: Buffer.from('302a300506032b656e032100' + qr.e_encryption_key, 'hex'),
    type: 'spki',
    format: 'der',
  });
  const shared = diffieHellman({ privateKey: identity.encryption.privateKey, publicKey });
  const key = Buffer.from(
    hkdfSync('sha256', shared, pair, Buffer.from('hyperneo/relay-v0/notification\0'), 32)
  );
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  decipher.setAAD(pair);
  decipher.setAuthTag(sealed.subarray(-16));
  const clear = Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
  assert.deepEqual(JSON.parse(clear.toString()), { kind: 'neo.reply', conversationId });
  console.log('Reply publications: 1. Offline APNs wake requests: 1. Authenticated notices: 1.');
}
