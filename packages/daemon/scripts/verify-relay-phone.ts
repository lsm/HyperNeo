import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { createDaemonApp } from '../src/app.ts';
import { pairConfirmCode } from '../src/lib/pairing/pair-confirm-code.ts';
import type { RelayQrFields } from '../src/lib/relay/relay-enrollment.ts';
import {
  decideTunnelHeader,
  encodeTunnelMessage,
  TunnelReader,
} from '../src/lib/relay/tunnel-frames.ts';
import { MAX_IMAGE_BYTES } from '../src/lib/rpc-handlers/attachment-upload-route.ts';
import type { RelayStack } from './relay-v1-stack.ts';
import { createProofPhone, verifyRelayRedemption } from './verify-relay-redemption.ts';
import { verifyRelayReply } from './verify-relay-reply.ts';

type Ticket = { requestId: string; ticket: string; relay: RelayQrFields };
type App = Awaited<ReturnType<typeof createDaemonApp>>;
type Grant = { deviceId: string; credential: string };
type Code = { code: string; codeId: string; relay: RelayQrFields };
type Phone = Awaited<ReturnType<typeof verifyRelayRedemption>>;
type Auth = { ok?: boolean; refused?: boolean };
type HttpReply = { id: string; status: number; contentType?: string; body?: string };
type Frame = { type: 1 | 2 | 3 | 4; body: string };

export async function connectProofPhone(phone: Phone) {
  const tunnel = await phone.openTunnel();
  let authenticated = false;
  const inbox: Frame[] = [];
  const reader = new TunnelReader(
    (type, size) =>
      decideTunnelHeader(
        authenticated ? 'authenticated' : 'unauthenticated',
        'toPhone',
        type,
        size
      ),
    () => true,
    (type, body) => {
      inbox.push({ type, body });
    }
  );
  const take = async (match: (frame: Frame) => boolean) => {
    for (;;) {
      const frame = inbox.shift();
      if (!frame) await reader.read(await tunnel.read());
      else if (match(frame)) return JSON.parse(frame.body);
    }
  };
  const pack = (type: Frame['type'], body: unknown) =>
    encodeTunnelMessage(type, JSON.stringify(body));
  return {
    async auth(credential: string, expected: Auth = { ok: true }) {
      tunnel.send(pack(2, credential));
      assert.deepEqual(await take(({ type }) => type === 2), expected);
      authenticated = expected.ok === true;
    },
    async http(method: string, path: string, body?: object | Buffer, contentType?: string) {
      const id = crypto.randomUUID();
      const bytes = Buffer.isBuffer(body) ? body : body && Buffer.from(JSON.stringify(body));
      tunnel.send(
        pack(Buffer.isBuffer(body) ? 4 : 1, {
          id,
          method,
          path,
          body: bytes?.toString('base64'),
          contentType,
        })
      );
      const reply = (await take(
        ({ type, body }) => (type === 1 || type === 4) && JSON.parse(body).id === id
      )) as HttpReply;
      const payload = Buffer.from(reply.body ?? '', 'base64');
      return { ...reply, payload, json: () => JSON.parse(payload.toString()) };
    },
    async rpc(method: string, data: object) {
      const id = crypto.randomUUID();
      tunnel.send(
        pack(3, {
          id,
          method,
          data,
          type: 'REQ',
          sessionId: 'global',
          timestamp: new Date().toISOString(),
        })
      );
      const reply = await take(({ type, body }) => type === 3 && JSON.parse(body).requestId === id);
      assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      return reply.data;
    },
    refuse(method: string, path: string) {
      tunnel.send(pack(1, { id: 'refused', method, path }));
      return tunnel.waitForClose();
    },
    ...tunnel,
  };
}

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const phoneKey = () => {
  const key = generateKeyPairSync('ed25519');
  const publicKey = key.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64url');
  return {
    publicKey,
    complete: (requestId: string, nonce: string) => ({
      requestId,
      phoneKey: publicKey,
      signature: sign(null, Buffer.from(`${requestId}:${nonce}`), key.privateKey).toString(
        'base64url'
      ),
    }),
  };
};

function maxPhoto() {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
    'base64'
  );
  const chunk = Buffer.alloc(MAX_IMAGE_BYTES - png.length, 65);
  chunk.writeUInt32BE(chunk.length - 12, 0);
  chunk.write('tEXtComment\0', 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

async function createProofSession(app: App, run: string) {
  const sessionId = crypto.randomUUID();
  const workspacePath = join(run, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const at = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Relay photo proof',
    workspacePath,
    createdAt: at,
    lastActiveAt: at,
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
  } as never);
  return sessionId;
}

type Link = Awaited<ReturnType<typeof connectProofPhone>>;
async function verifyMedia(
  app: App,
  run: string,
  link: Link,
  reopen: () => Promise<Link>,
  credential: string
) {
  const sessionId = await createProofSession(app, run);
  const photo = maxPhoto();
  const sha = hash(photo);
  const staged = await link.http('PUT', `/api/attachments/${sha}`, photo, 'image/png');
  assert.equal(staged.status, 204);
  const sent = await link.rpc('message.send', {
    sessionId,
    content: 'Photo from the relay phone',
    images: [{ type: 'image', source: { type: 'upload', media_type: 'image/png', sha256: sha } }],
  });
  assert((await app.jobProcessor.tick()) > 0);
  await app.jobProcessor.stop();
  const downloaded = await link.http(
    'GET',
    `/api/sessions/${sessionId}/messages/${sent.messageId}/images/0`
  );
  assert.equal(downloaded.status, 200, downloaded.payload.toString());
  assert.equal(downloaded.contentType, 'image/png');
  assert.equal(hash(downloaded.payload), sha);

  const readMessage = crypto.randomUUID();
  const toolId = 'toolu_relay_read';
  await app.db.saveSDKMessage(sessionId, {
    type: 'user',
    uuid: readMessage,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolId,
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: photo.toString('base64') },
            },
          ],
        },
      ],
    },
  } as SDKMessage);
  const readPath = `/api/sessions/${sessionId}/messages/${readMessage}/read-images/${toolId}`;
  const readImage = await link.http('GET', `${readPath}/0`);
  assert.equal(readImage.status, 200);
  assert.equal(readImage.contentType, 'image/png');
  assert.equal(hash(readImage.payload), sha);
  assert.equal((await link.http('GET', `${readPath}/1`)).status, 404);

  for (const [type, brand] of [
    ['video/mp4', 'isom'],
    ['video/quicktime', 'qt  '],
  ]) {
    const video = Buffer.alloc(8 * 1024 * 1024);
    video.writeUInt32BE(16);
    video.write('ftyp', 4);
    video.write(brand, 8);
    const videoSha = hash(video);
    const upload = await link.http('PUT', `/api/attachments/${videoSha}`, video, type);
    assert.equal(upload.status, 204, upload.payload.toString());
    assert.equal(hash(await readFile(join(run, 'data', 'staged-attachments', videoSha))), videoSha);
  }
  const overLimit = await reopen();
  await overLimit.auth(credential);
  const oversized = Buffer.alloc(8 * 1024 * 1024 + 1);
  oversized.writeUInt32BE(16);
  oversized.write('ftypisom', 4);
  const oversizedSha = hash(oversized);
  overLimit.send(
    encodeTunnelMessage(
      4,
      JSON.stringify({
        id: 'oversized-video',
        method: 'PUT',
        path: `/api/attachments/${oversizedSha}`,
        contentType: 'video/mp4',
        body: oversized.toString('base64'),
      })
    )
  );
  await overLimit.waitForClose();
  await assert.rejects(readFile(join(run, 'data', 'staged-attachments', oversizedSha)), {
    code: 'ENOENT',
  });
  process.stdout.write(
    'Relay media: 1 Read image, 1 missing Read image, 2 staged videos and 1 oversized refusal.\n'
  );
}

export async function verifyRelayPhone({
  stack,
  ticket,
  loopbackQr,
  addressQr,
  door,
  app,
  run,
  base,
  suspendRevocation,
  push,
  media,
  httpsAddresses,
}: {
  stack: RelayStack;
  ticket: Ticket;
  loopbackQr: () => Promise<Response>;
  addressQr: () => Promise<Response>;
  door: (name: string, input: object) => Promise<{ value: { ok: boolean } }>;
  app: App;
  run: string;
  base: string;
  suspendRevocation: () => void;
  push?: boolean;
  media?: boolean;
  httpsAddresses?: boolean;
}) {
  const owned: (() => void)[] = [];
  async function phone(qr: RelayQrFields) {
    const identity = createProofPhone();
    const peer = await verifyRelayRedemption(stack, run, qr, identity);
    owned.push(peer.close);
    await peer.paired;
    const reopen = async () => {
      const link = await connectProofPhone(peer);
      owned.push(link.close);
      return link;
    };
    return { identity, peer, link: await reopen(), reopen };
  }
  const issue = async () => {
    const response = await loopbackQr();
    assert.equal(response.status, 200);
    return (await response.json()) as Ticket;
  };
  const bind = async (
    link: Awaited<ReturnType<typeof connectProofPhone>>,
    invitation: Ticket,
    name: string
  ) => {
    const key = phoneKey();
    const bound = await link.http('POST', '/pair2/bind', {
      ticket: invitation.ticket,
      phoneKey: key.publicKey,
      name,
    });
    assert.equal(bound.status, 200, bound.payload.toString());
    const { requestId, bindNonce } = bound.json();
    assert.equal(requestId, invitation.requestId);
    return key.complete(requestId, bindNonce);
  };
  const grant = async (
    link: Awaited<ReturnType<typeof connectProofPhone>>,
    claim: ReturnType<ReturnType<typeof phoneKey>['complete']>
  ) => {
    const response = await link.http('POST', '/pair2/complete', claim);
    assert.equal(response.status, 200, response.payload.toString());
    return response.json() as Grant;
  };
  try {
    const owner = await phone(ticket.relay);
    const ownerClaim = await bind(owner.link, ticket, 'Relay owner');
    const ownerGrant = await grant(owner.link, ownerClaim);
    await owner.link.auth(ownerGrant.credential);
    if (httpsAddresses) {
      const { verifyHttpsAddresses } = await import('./verify-https-addresses.ts');
      await verifyHttpsAddresses({
        app,
        run,
        owner: owner.link,
        credential: ownerGrant.credential,
      });
      const unpaired = await owner.reopen();
      await unpaired.auth('unpaired', { refused: true });
      process.stdout.write('Unpaired Relay authentication refusals: 1.\n');
      return;
    }
    if (media) return await verifyMedia(app, run, owner.link, owner.reopen, ownerGrant.credential);
    if (push) {
      const registered = await owner.link.rpc('operation.invoke', {
        name: 'client.register',
        input: {
          clientId: 'ios-proof',
          kind: 'neo-ios-push',
          data: { relayCredentialId: ticket.relay.credential_id },
        },
      });
      assert.equal(registered.ok, true);
      await verifyRelayReply({ app, run, qr: ticket.relay, ...owner });
      return;
    }

    for (let index = 0; index < 19; index++) {
      const pending = (await (await addressQr()).json()) as Ticket;
      assert.equal(pending.relay, undefined);
      const result = await fetch(base + '/pair2/bind', {
        method: 'POST',
        body: JSON.stringify({
          ticket: pending.ticket,
          phoneKey: 'A'.repeat(80),
          name: '\u0001'.repeat(80),
        }),
      });
      assert.equal(result.status, 200);
    }
    const second = await issue();
    const claimant = await phone(second.relay);
    const claim = await bind(claimant.link, second, '\u0001'.repeat(80));
    const pendingIds = async () => {
      const ids: string[] = [];
      let after = '';
      let pages = 0;
      do {
        const response = await owner.link.http('GET', `/pair2/pending${after}`);
        assert.equal(response.status, 200);
        const { requests, nextAfter } = response.json();
        assert(requests.length > 0);
        ids.push(...requests.map(({ requestId }: { requestId: string }) => requestId));
        after = nextAfter ? `?after=${encodeURIComponent(nextAfter)}` : '';
        assert(++pages <= 20);
      } while (after);
      return { ids, pages };
    };
    const { ids, pages } = await pendingIds();
    assert.equal(new Set(ids).size, 20);
    assert.equal(ids.at(-1), claim.requestId);
    const approve = await owner.link.http('POST', '/pair2/approve', { requestId: claim.requestId });
    assert.equal(approve.status, 200);
    assert.deepEqual((await pendingIds()).ids, ids.slice(0, -1));
    const otherStatus = await claimant.link.http('GET', `/pair2/status?requestId=${ids[0]}`);
    assert.equal(otherStatus.status, 404);
    const status = await claimant.link.http('GET', `/pair2/status?requestId=${claim.requestId}`);
    assert.equal(status.json().state, 'approved');
    const device = await grant(claimant.link, claim);
    await claimant.link.auth(ownerGrant.credential, { refused: true });
    await claimant.link.waitForClose();
    const link = await claimant.reopen();
    await link.auth(device.credential);

    const sessionId = await createProofSession(app, run);
    const text = await link.rpc('message.send', {
      sessionId,
      content: 'Hello from the relay phone',
    });
    assert(text.messageId);
    assert((await app.jobProcessor.tick()) > 0);
    await app.jobProcessor.stop();
    const terminal = await door('device.pair.create', {
      kind: 'human',
      confirm: 'two-way',
      qr: 'relay-only',
    });
    assert(terminal.value.ok);
    const code = terminal.value as unknown as Code;
    const terminalPhone = await phone(code.relay);
    const requestId = crypto.randomUUID();
    const codeClaim = { code: code.code, requestId, name: 'Terminal relay phone' };
    assert.equal((await terminalPhone.link.http('POST', '/pair', codeClaim)).status, 403);
    const allow = await door('device.pair.approve', {
      codeId: code.codeId,
      confirmCode: pairConfirmCode(hash(code.code), hash(requestId)),
    });
    assert(allow.value.ok);
    const acceptedCode = await terminalPhone.link.http('POST', '/pair', codeClaim);
    assert.equal(acceptedCode.status, 200);
    await terminalPhone.link.auth(acceptedCode.json().credential);
    await terminalPhone.link.refuse('GET', '/hello');

    suspendRevocation();
    assert((await door('device.revoke', { deviceId: device.deviceId })).value.ok);
    assert.equal(
      await Promise.race([
        link.rpc('system.health', {}).then(
          () => 'answered',
          () => 'closed'
        ),
        new Promise((resolve) => setTimeout(resolve, 3000, 'closed')),
      ]),
      'closed'
    );
    assert.notEqual(claimant.peer.status().state, 'offline');
    assert.equal((await owner.link.rpc('system.health', {})).status, 'ok');
    process.stdout.write(
      `Relay grants: 3. Paged approvals: ${pages} pages, 20 requests. Chat messages: 1. Wrong-device credential and disallowed path refused. Revocation closed the phone tunnel before the relay acknowledged it.\n`
    );
  } finally {
    for (const close of owned.reverse()) close();
  }
}
