import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, Hash } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHttpWsServer } from '../../../packages/daemon/src/lib/runtime-server/index.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import NodeWebSocket from 'ws';
import { spyOn } from 'bun:test';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { ARTIFACT_DEFAULT_LIMITS } from '../../../packages/shared/src/types/artifact-file.ts';
import { UPLOADED_VIDEO_MAX_BYTES } from '../../../packages/shared/src/types/video-container.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(process.env[key], undefined);
for (const dir of ['workspace', 'evidence', 'bin']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const quotaHeadroom = 1024 * 1024;
const retained = join(data, 'artifacts/blobs', 'f'.repeat(64));
mkdirSync(join(data, 'artifacts/blobs'), { recursive: true });
writeFileSync(retained, '');
truncateSync(retained, ARTIFACT_DEFAULT_LIMITS.retainedBytes - quotaHeadroom);

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
  'base64'
);
const image = (n: number) => Buffer.concat([png, Buffer.from([n])]);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const upload = (bytes: Buffer) => ({
  type: 'image',
  source: { type: 'upload', media_type: 'image/png', sha256: sha(bytes) },
});
const inline = (bytes: Buffer) => ({
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') },
});
const thumb = (index: number) => ({ index, mediaType: 'image/png', data: png.toString('base64') });
const CAP = 'A message can include at most 6 images.';
const MISSING = 'An attached image is missing or invalid. Upload it again.';
const [a, b, c, d, never] = [1, 2, 3, 4, 9].map(image);

const conversationId = '10000000-0000-4000-8000-0000000000a7';
const root = `neo:${conversationId}`;
const chat = 'attachment-send-chat';
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db'), workspaceRoot: join(run, 'workspace') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const receipt: Record<string, unknown> = { head: process.argv[2] };
let preview: Awaited<ReturnType<typeof createHttpWsServer>> | undefined;
let transport: InstanceType<typeof WebSocketClientTransport> | undefined;
try {
  await app.jobProcessor.stop();
  assert(![8399, 8499].includes(app.server.port));
  const base = `http://127.0.0.1:${app.server.port}`;
  const now = new Date().toISOString();
  const metadata = { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 };
  for (const [id, title] of [[root, 'Neo'], [chat, 'Work chat']])
    await app.db.createSession({ id, title, workspacePath: join(run, 'workspace'), createdAt: now, lastActiveAt: now, status: 'active', config: { queryMode: 'manual' }, metadata } as never);
  const db = app.db.getDatabase();
  await waitForSdkBodyCopy(db);
  new NeoRepository(db).reserveBinding({ sessionId: root, projectId: null, kind: 'neo' });
  const ledger = new NeoConversationAskRepository(db);

  const pairing = new DevicePairingRepository(db);
  const { code } = pairing.createCode('human', 'Synthetic phone', true, Date.now());
  const paired = await fetch(`${base}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: 'Synthetic phone' }),
  });
  assert.equal(paired.status, 200);
  const { credential } = (await paired.json()) as { credential: string };
  const stage = async (bytes: Buffer) => {
    const response = await fetch(`${base}/api/attachments/${sha(bytes)}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'image/png' },
      body: bytes,
    });
    assert.equal(response.status, 204);
  };
  for (const bytes of [a, b, c, d]) await stage(bytes);

  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => new NodeWebSocket(url, { headers: { authorization: `Bearer ${credential}` } }) as unknown as WebSocket,
  });
  hub.registerTransport(transport);
  await transport.initialize();
  type Receipt = { ok: boolean; created?: boolean; reason?: string };
  const neo = (content: unknown, requestId = crypto.randomUUID(), thumbnails?: unknown[], replyTo?: { kind: 'message'; id: string }) =>
    hub
      .request<Receipt>('operation.invoke', { name: 'neo.message.send', input: { sessionId: root, requestId, content, ...(thumbnails ? { thumbnails } : {}), ...(replyTo ? { replyTo } : {}) } })
      .then((result) => ({ ...result, requestId }));
  const order = (value: unknown, images: Buffer[]) => {
    const text = JSON.stringify(value);
    const at = images.map((bytes) => text.indexOf(bytes.toString('base64')));
    assert(at.every((position, index) => position >= 0 && (index === 0 || position > at[index - 1])), 'images keep their order');
    assert(!text.includes('"upload"'), 'no upload reference is persisted');
  };
  const asks = () => (ledger.list(conversationId, 0, 1000) ?? []).length;

  const photos = await neo([upload(a), upload(b)], undefined, [thumb(0), thumb(1)]);
  assert(photos.ok, photos.reason);
  const photoAsk = ledger.find(conversationId, photos.requestId);
  order(photoAsk?.content, [a, b]);
  const thumbs = ledger.images(conversationId, [photos.requestId]).map((row) => [row.index, !!row.thumbnail, row.width]);
  assert.deepEqual(thumbs.sort(), [[0, true, 1], [1, true, 1]]);
  receipt.neoPhotoOnly = { ok: true, thumbnails: thumbs };

  const mixed = await neo([{ type: 'text', text: 'look' }, upload(b), inline(c), upload(a)], undefined, [thumb(2)]);
  assert(mixed.ok, mixed.reason);
  const mixedAsk = ledger.find(conversationId, mixed.requestId);
  order(mixedAsk?.content, [b, c, a]);
  assert.deepEqual(ledger.images(conversationId, [mixed.requestId]).filter((row) => row.thumbnail).map((row) => row.index), [2]);
  receipt.neoOrderAndThumbnail = true;

  let before = asks();
  const missing = await neo([upload(never)]);
  assert.deepEqual([missing.ok, missing.reason, asks()], [false, MISSING, before]);
  receipt.neoMissingRefused = missing.reason;

  const plain = await neo([{ type: 'text', text: 'inline' }, inline(d)]);
  assert(plain.ok, plain.reason);
  order(ledger.find(conversationId, plain.requestId)?.content, [d]);
  receipt.neoInlineAccepted = true;

  const replayId = crypto.randomUUID();
  const first = await neo([{ type: 'text', text: 'replay' }, upload(c)], replayId);
  assert(first.ok && first.created, first.reason);
  rmSync(join(data, 'staged-attachments', sha(c)));
  const replay = await neo([{ type: 'text', text: 'replay' }, upload(c)], replayId);
  assert.deepEqual([replay.ok, replay.created], [true, false]);
  const fresh = await neo([upload(c)]);
  assert.deepEqual([fresh.ok, fresh.reason], [false, MISSING]);
  await stage(c);
  receipt.neoReplayAfterStagingGone = { ok: replay.ok, created: replay.created, freshSendRefused: fresh.reason };

  const six = await neo([inline(a), upload(b), upload(b), inline(c), upload(d), upload(a)]);
  assert(six.ok, six.reason);
  before = asks();
  const seven = await neo([inline(a), upload(b), upload(b), inline(c), upload(d), upload(a), upload(a)]);
  const sevenUnread = await neo(Array.from({ length: 7 }, () => upload(never)));
  assert.deepEqual([seven.ok, seven.reason, sevenUnread.reason, asks()], [false, CAP, CAP, before]);
  receipt.neoCap = { sixAccepted: true, seventhRefused: seven.reason, unreadSevenRefused: sevenUnread.reason };

  const queued = db.prepare("SELECT payload FROM job_queue WHERE payload LIKE ? ORDER BY rowid");
  const chatRows = () => queued.all(`%${chat}%`) as { payload: string }[];
  const chatImages = (messageId: string) => {
    const rows = chatRows().filter((row) => row.payload.includes(messageId));
    assert.equal(rows.length, 1);
    return rows[0].payload;
  };
  const send = (images: unknown[], content = '') =>
    hub.request<{ messageId: string }>('message.send', { sessionId: chat, content, images }).then(
      (result) => ({ ok: true as const, messageId: result.messageId }),
      (error: Error) => ({ ok: false as const, reason: error.message })
    );
  const legacyCount = () => chatRows().length;

  const legacyPhotos = await send([upload(a), upload(b)]);
  assert(legacyPhotos.ok, 'reason' in legacyPhotos ? legacyPhotos.reason : '');
  order(chatImages(legacyPhotos.messageId), [a, b]);
  receipt.chatPhotoOnly = true;

  before = legacyCount();
  const legacyMissing = await send([inline(a), upload(never)], 'missing');
  assert.deepEqual([legacyMissing.ok, 'reason' in legacyMissing && legacyMissing.reason, legacyCount()], [false, MISSING, before]);
  receipt.chatMissingRefused = MISSING;

  const legacySix = await send([inline(a), upload(b), upload(b), inline(c), upload(d), upload(a)], 'six');
  assert(legacySix.ok);
  order(chatImages(legacySix.messageId), [a, b, c, d]);
  before = legacyCount();
  const legacySeven = await send([inline(a), upload(b), upload(b), inline(c), upload(d), upload(a), upload(a)], 'seven');
  const legacyUnread = await send(Array.from({ length: 7 }, () => upload(never)), 'unread');
  assert.deepEqual(
    [legacySeven.ok, 'reason' in legacySeven && legacySeven.reason, 'reason' in legacyUnread && legacyUnread.reason, legacyCount()],
    [false, CAP, CAP, before]
  );
  const sevenInline = await send([a, b, c, d, a, b, c].map(inline), 'seven inline');
  assert(sevenInline.ok);
  order(chatImages(sevenInline.messageId), [a, b, c, d]);
  receipt.chatCap = { sixAccepted: true, seventhRefused: CAP, unreadSevenRefused: CAP, sevenInlineAccepted: true };

  const web = process.argv.includes('--web');
  const moviePath = join(run, 'synthetic-video.mp4');
  if (web)
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=128x96:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', moviePath,
    ]);
  const video = web ? readFileSync(moviePath) : Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
  const file = { type: 'file', source: { type: 'upload', media_type: 'video/mp4', sha256: sha(video), name: 'clip.mp4' } };
  const missingVideo = await neo([file]);
  assert.deepEqual([missingVideo.ok, missingVideo.reason], [false, 'An attached video is missing or invalid. Upload it again.']);
  const stageVideo = (bytes: Buffer) => fetch(`${base}/api/attachments/${sha(bytes)}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'video/mp4' },
    body: bytes,
  });
  assert.equal((await stageVideo(video)).status, 204);
  const tooMany = await neo(Array.from({ length: 7 }, () => file));
  assert.deepEqual([tooMany.ok, tooMany.reason], [false, 'A message can include at most 6 videos.']);
  const overQuota = Buffer.alloc(quotaHeadroom + 1);
  video.copy(overQuota);
  assert.equal((await stageVideo(overQuota)).status, 204);
  const quota = await neo([{ ...file, source: { ...file.source, sha256: sha(overQuota) } }]);
  assert.deepEqual([quota.ok, quota.reason], [false, 'Artifact storage is full. Free space before sending the video.']);
  const oversizedHash = 'e'.repeat(64);
  const oversizedStaged = join(data, 'staged-attachments', oversizedHash);
  writeFileSync(oversizedStaged, video.subarray(0, 1024));
  truncateSync(oversizedStaged, UPLOADED_VIDEO_MAX_BYTES + 1);
  const oversized = await neo([{ ...file, source: { ...file.source, sha256: oversizedHash } }]);
  assert.deepEqual([oversized.ok, oversized.reason], [false, 'An attached video exceeds the 100 MiB limit.']);
  receipt.videoRefusals = [missingVideo.reason, oversized.reason, quota.reason];
  const retainedNames = () => readdirSync(join(data, 'artifacts/blobs')).sort();
  const workspaceNames = () => readdirSync(join(run, 'workspace')).sort();
  const beforeRejected = [retainedNames(), workspaceNames()];
  const mixedRejected = await neo([file, { ...file, source: { ...file.source, sha256: 'd'.repeat(64) } }]);
  assert.equal(mixedRejected.ok, false);
  assert.deepEqual([retainedNames(), workspaceNames()], beforeRejected, 'missing second video retained no files');

  const conflictId = crypto.randomUUID();
  assert((await neo('Original message', conflictId)).ok);
  const conflict = await neo([file], conflictId);
  assert.deepEqual([conflict.ok, conflict.reason], [false, 'This request id already belongs to a different ask.']);
  assert.deepEqual([retainedNames(), workspaceNames()], beforeRejected, 'conflicting send retained no files');
  receipt.rejectedVideoSendsRetainedNoFiles = 2;

  const [videoAsk, concurrentRejection] = await Promise.all([
    neo([file, upload(a)]),
    neo([file, { ...file, source: { ...file.source, sha256: 'd'.repeat(64) } }]),
  ]);
  assert(videoAsk.ok, videoAsk.reason);
  assert.equal(concurrentRejection.ok, false);
  assert.equal(workspaceNames().length, beforeRejected[1].length + 1);
  const beforeDedupRejection = [retainedNames(), workspaceNames()];
  assert.equal((await neo([file, { ...file, source: { ...file.source, sha256: 'd'.repeat(64) } }])).ok, false);
  assert.deepEqual([retainedNames(), workspaceNames()], beforeDedupRejection, 'rejected reuse kept the accepted blob');
  const artifacts = await hub.request<{ accepted: boolean; artifacts: { artifactId: string; kind: string; title: string }[] }>('operation.invoke', {
    name: 'artifact.file.list',
    input: { context: { kind: 'message', id: videoAsk.requestId } },
  });
  assert(artifacts.accepted);
  assert.equal(artifacts.artifacts.length, 1);
  const [artifact] = artifacts.artifacts;
  assert.deepEqual([artifact.kind, artifact.title], ['video', 'clip.mp4']);
  const snapshot = await hub.request<{ accepted: boolean; data: string }>('operation.invoke', {
    name: 'artifact.file.read', input: { artifactId: artifact.artifactId },
  });
  assert(snapshot.accepted);
  assert.deepEqual(Buffer.from(snapshot.data, 'base64'), video);
  const meta = await hub.request<{ accepted: boolean; metadata: { sourcePath: string } }>('operation.invoke', {
    name: 'artifact.file.get', input: { artifactId: artifact.artifactId },
  });
  assert(meta.accepted);
  assert.deepEqual(readFileSync(join(run, 'workspace', meta.metadata.sourcePath)), video);
  const prompt = app.db.getSDKMessageRepo().getStoredPromptsByUuid(root, videoAsk.requestId)[0];
  assert(JSON.stringify(prompt).includes(`Attached video: ${meta.metadata.sourcePath}`));
  const beforeSharedCopy = workspaceNames();
  const videoOnly = await neo(Array.from({ length: 6 }, () => file));
  assert(videoOnly.ok, videoOnly.reason);
  assert.deepEqual(workspaceNames(), beforeSharedCopy, 'repeated video uploads share the workspace copy');
  let orderedId = crypto.randomUUID();
  const pair = [file, { ...file, source: { ...file.source, name: 'another clip.mp4' } }];
  const artifactKey = (index: number, block: typeof file) =>
    sha(Buffer.from(JSON.stringify([orderedId, index, block.source])));
  for (let attempt = 0; attempt < 32 && artifactKey(0, pair[0]) < artifactKey(1, pair[1]); attempt++)
    orderedId = crypto.randomUUID();
  assert(artifactKey(0, pair[0]) > artifactKey(1, pair[1]));
  const caption = 'Compare the movement in these clips.';
  const withWords = await neo([...pair, { type: 'text', text: caption }], orderedId);
  assert(withWords.ok, withWords.reason);
  const reply = await neo('Here is what I saw.', undefined, undefined, { kind: 'message', id: withWords.requestId });
  const replyToVideoOnly = await neo('Please review this.', undefined, undefined, { kind: 'message', id: videoOnly.requestId });
  assert(reply.ok && replyToVideoOnly.ok);
  const page = await hub.request<{ ok: boolean; items: { requestId: string; sequence: number; content: { type: string; imageId?: string }[]; replyTo?: { excerpt?: string }; videoAttachments?: { artifactId: string; displayName: string }[] }[] }>('operation.invoke', {
    name: 'neo.conversation.asks.read', input: { conversationId, after: 0, limit: 50, imageRefs: true },
  });
  assert(page.ok);
  assert.equal(page.items.find((ask) => ask.requestId === reply.requestId)?.replyTo?.excerpt, caption);
  assert.equal(page.items.find((ask) => ask.requestId === replyToVideoOnly.requestId)?.replyTo?.excerpt, '(attachment)');
  assert.deepEqual(
    page.items.find((ask) => ask.requestId === withWords.requestId)?.videoAttachments?.map((video) => video.displayName),
    pair.map((block) => block.source.name)
  );
  const plainReply = page.items.find((ask) => ask.requestId === reply.requestId);
  assert(plainReply);
  const prepared = spyOn(db, 'prepare');
  try {
    const plainPage = await hub.request<{ ok: boolean; items: typeof page.items }>('operation.invoke', {
      name: 'neo.conversation.asks.read', input: { conversationId, after: plainReply.sequence - 1, limit: 1, imageRefs: true },
    });
    assert(plainPage.ok);
    assert.equal(plainPage.items[0]?.requestId, plainReply.requestId);
    assert(!prepared.mock.calls.some(([sql]) => typeof sql === 'string' && sql.includes('artifact_files')));
  } finally {
    prepared.mockRestore();
  }
  receipt.videoQuoteAndOrder = true;
  const mixedVideo = page.items.find((ask) => ask.requestId === videoAsk.requestId);
  assert.equal(mixedVideo?.videoAttachments?.[0]?.artifactId, artifact.artifactId);
  assert.deepEqual(mixedVideo?.content.map(({ type, imageId }) => [type, imageId]), [['image_ref', `${mixedVideo?.sequence}:1`]]);
  const onlyVideo = page.items.find((ask) => ask.requestId === videoOnly.requestId);
  assert.equal(onlyVideo?.videoAttachments?.length, 6);
  assert.deepEqual(onlyVideo?.content, []);
  const renamedReplay = await neo([{ ...file, source: { ...file.source, name: 'renamed.mp4' } }, upload(a)], videoAsk.requestId);
  assert.deepEqual([renamedReplay.ok, renamedReplay.reason], [false, 'This request id already belongs to a different ask.']);
  receipt.videoConversationProjection = { mixedPhotoIndex: 1, videoOnly: true, workspacePathHidden: true };
  rmSync(join(data, 'staged-attachments', sha(video)));
  const retry = await neo([file, upload(a)], videoAsk.requestId);
  assert.deepEqual([retry.ok, retry.created], [true, false]);
  receipt.videoSnapshotAndReplay = true;
  const failDelivery = (requestId: string) => {
    assert.equal(db.prepare("UPDATE sdk_messages SET send_status = 'failed' WHERE session_id = ? AND sdk_uuid = ?").run(root, requestId).changes, 1);
    assert.equal(db.prepare("UPDATE neo_front_inputs SET failure_reason = ? WHERE conversation_id = ? AND message_id = ?").run('Synthetic delivery failure', conversationId, requestId).changes, 1);
  };
  const retryDelivery = (requestId: string) => {
    failDelivery(requestId);
    return hub.request<{ accepted: boolean; requestId: string }>('operation.invoke', {
      name: 'neo.message.retry', input: { conversationId, requestId },
    });
  };
  const firstRetry = await retryDelivery(videoOnly.requestId);
  assert(firstRetry.accepted);
  const firstRetrySequence = ledger.find(conversationId, firstRetry.requestId)?.sequence;
  assert(firstRetrySequence);
  const secondRetry = await retryDelivery(firstRetry.requestId);
  assert(secondRetry.accepted);
  failDelivery(secondRetry.requestId);
  const retryPage = await hub.request<{ ok: boolean; items: typeof page.items }>('operation.invoke', {
    name: 'neo.conversation.asks.read', input: { conversationId, after: firstRetrySequence, limit: 1, imageRefs: true },
  });
  assert(retryPage.ok);
  assert.equal(retryPage.items[0]?.requestId, secondRetry.requestId);
  assert.deepEqual(retryPage.items[0]?.videoAttachments, onlyVideo.videoAttachments);
  assert.deepEqual(retryPage.items[0]?.content, []);
  receipt.videoRecovery = { attachmentCap: 6, sharedWorkspaceCopy: true, retryDepth: 2 };
  const remaining = overQuota.subarray(0, quotaHeadroom - video.length);
  assert.equal((await stageVideo(remaining)).status, 204);
  const filled = await neo([{ ...file, source: { ...file.source, sha256: sha(remaining) } }]);
  assert(filled.ok, filled.reason);
  receipt.rejectedVideoSendsReleasedQuota = true;
  const filledArtifacts = await hub.request<{ accepted: boolean; artifacts: { artifactId: string }[] }>('operation.invoke', {
    name: 'artifact.file.list', input: { context: { kind: 'message', id: filled.requestId } },
  });
  assert(filledArtifacts.accepted && filledArtifacts.artifacts.length === 1);
  const { artifactId } = filledArtifacts.artifacts[0];
  const chunkBytes = ARTIFACT_DEFAULT_LIMITS.readBytes;
  const readChunk = (offset: number) => hub.request<{ accepted: boolean; data?: string; reason?: string }>('operation.invoke', {
    name: 'artifact.file.read', input: { artifactId, offset, maxBytes: chunkBytes },
  });
  const blob = join(data, 'artifacts/blobs', sha(remaining));
  const originalTime = new Date('2020-01-01T00:00:00Z');
  utimesSync(blob, originalTime, originalTime);
  const originalStamp = statSync(blob, { bigint: true });
  const updates = spyOn(Hash.prototype, 'update');
  const snapshotHashBytes = () => updates.mock.calls.reduce((sum, [bytes]) =>
    sum + (bytes instanceof Uint8Array && bytes.length >= 1024 ? bytes.length : 0), 0);
  try {
    const first = await readChunk(0);
    assert(first.accepted && first.data);
    assert.deepEqual(Buffer.from(first.data, 'base64'), remaining.subarray(0, chunkBytes));
    const firstHashed = snapshotHashBytes();
    assert.equal(firstHashed, remaining.length);
    updates.mockClear();
    const second = await readChunk(chunkBytes + 7);
    assert(second.accepted && second.data);
    assert.deepEqual(Buffer.from(second.data, 'base64'), remaining.subarray(chunkBytes + 7, 2 * chunkBytes + 7));
    const secondHashed = snapshotHashBytes();
    assert.equal(secondHashed, 0, 'continuation must not hash the snapshot again');

    chmodSync(blob, 0o600);
    const fd = openSync(blob, 'r+');
    try {
      writeSync(fd, Buffer.of(1), 0, 1, remaining.length - 1);
    } finally {
      closeSync(fd);
    }
    utimesSync(blob, originalTime, originalTime);
    chmodSync(blob, 0o444);
    assert.equal(statSync(blob, { bigint: true }).mtimeNs, originalStamp.mtimeNs);
    updates.mockClear();
    assert.deepEqual(await readChunk(0), { accepted: false, reason: 'unavailable' });
    const changedHashed = snapshotHashBytes();
    assert.equal(changedHashed, remaining.length);
    receipt.videoChunkVerification = { firstHashed, secondHashed, changedHashed, untouchedRangeCorruptionRefused: true };
  } finally {
    updates.mockRestore();
  }
  if (web) {
    const dist = resolve('packages/web/dist');
    preview = await createHttpWsServer({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req, upgrade, client) {
        const refused = await app.guardRequest(req);
        if (refused) return refused;
        const { pathname } = new URL(req.url);
        if (pathname === '/pair' && req.method === 'POST') return app.handlePair(req);
        if (pathname === '/ws') {
          const device = await app.authenticateUpgrade(req, client?.remoteAddress ?? null);
          if (!device) return new Response('Pairing required', { status: 401 });
          return upgrade(req, { connectionSessionId: 'global', device }) ?? new Response(null, { status: 204 });
        }
        const full = resolve(dist, pathname === '/neo' ? 'neo/index.html' : decodeURIComponent(pathname).slice(1));
        if (!full.startsWith(`${dist}/`)) return new Response(null, { status: 404 });
        const staticFile = Bun.file(full);
        return await staticFile.exists() ? new Response(staticFile) : new Response(null, { status: 404 });
      },
      websocket: createWebSocketHandlers(app.transport, app.sessionManager),
    });
    const { code: browserCode } = pairing.createCode('human', 'Synthetic playback browser', true, Date.now());
    const browser = Bun.spawn(['node',
      new URL('./attachment-send-web.mjs', import.meta.url).pathname,
      String(preview.port), secondRetry.requestId, run, reply.requestId, caption,
    ], { env: { ...process.env, PAIR_CODE: browserCode }, stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await browser.exited, 0);
    receipt.webPlayback = true;
  }
  receipt.passed = true;
  console.log('PASS upload image blocks resolve in Neo and work-chat sends');
} finally {
  await transport?.close();
  await preview?.stop(true);
  await app.cleanup();
  writeFileSync(join(run, 'evidence/attachment-send.json'), JSON.stringify(receipt, null, 2));
}
