import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { OperationCaller } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoConversationReader } from '../../../packages/daemon/src/storage/repositories/neo-conversation-reader.ts';
import { neoTimelinePageReads } from '../../../packages/daemon/src/storage/repositories/neo-timeline-page.ts';
import type { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import {
  mediaCount,
  mediaFirst,
  seedTimelineMedia,
  storedPreview,
} from '../../../packages/daemon/tests/unit/4-space-storage/storage/neo-timeline-media-fixture.ts';
import { timelineConversationId as conversationId } from '../../../packages/daemon/tests/unit/4-space-storage/storage/neo-timeline-projection-fixture.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const registry = app.sessionManager.getOperationRegistry();
  assert(registry.get('neo.conversation.read'));
  assert.equal(registry.get('neo.conversation.timeline.read'), undefined);
  const db = app.db.getDatabase();
  const reader = new NeoConversationReader(db);
  db.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
  seedTimelineMedia(db);
  const input = { conversationId, limit: mediaCount };
  const local = { source: 'rpc', principal: 'local' } as const;
  const plan: string[] = [];
  let statements = 0;
  const traced = new neoTimelinePageReads.Repository({
    prepare(sql: string) {
      return { all(...args: (string | number | null)[]) {
        statements++;
        plan.push(...(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
          .map(({ detail }) => detail));
        return db.prepare(sql).all(...args);
      } };
    },
  } as unknown as Database);
  const staged = traced.page(input, true);
  assert.equal(statements, 1);
  assert(plan.some((detail) => /SEARCH parent USING INDEX .*\(conversation_id=\? AND request_id=\?\)/.test(detail)), plan.join('\n'));
  assert(plan.some((detail) => /SEARCH f USING INDEX .*\(context_kind=\? AND context_id=\?\)/.test(detail)), plan.join('\n'));
  assert(plan.some((detail) => /SEARCH i USING INDEX .*\(conversation_id=\? AND request_id=\?\)/.test(detail)), plan.join('\n'));
  const legacy = await new NeoConversationAskRepository(db).readPage(
    { conversationId, after: mediaFirst - 1, limit: mediaCount },
    { imageRefs: true, videos: true }
  );
  const stagedAsks = staged.rows.flatMap((row) => row.kind === 'human' ? [row.ask] : []);
  const media = ({ content, videoAttachments }: (typeof legacy.items)[number]) =>
    ({ content, videoAttachments });
  assert.deepEqual(stagedAsks.map(media), legacy.items.map(media));
  assert.equal(stagedAsks[0].content[0].type, 'image_ref');
  assert.deepEqual(stagedAsks[0].videoAttachments?.map((ref) => ref.artifactId), ['video-b', 'video-a', 'video-c']);
  assert.equal(stagedAsks[1].videoAttachments, undefined);
  assert.equal(stagedAsks[2].videoAttachments, undefined);
  assert.equal(stagedAsks[4].videoAttachments, undefined);
  assert.equal(stagedAsks[5].videoAttachments?.[0].artifactId, 'legacy-video');

  const prepare = db.prepare.bind(db);
  const metadataReadTimes: number[] = [];
  db.prepare = (...args: Parameters<Database['prepare']>) => {
    if (args[0] === 'SELECT * FROM artifact_files WHERE artifact_id = ?')
      metadataReadTimes.push(performance.now());
    return prepare(...args);
  };
  const measure = async (caller: OperationCaller = local) => {
    metadataReadTimes.length = 0;
    const page = await reader.readTimeline(input, caller);
    assert.equal(metadataReadTimes.length, 2);
    return { page, previewMs: performance.now() - metadataReadTimes[0] };
  };
  const warmups = 20;
  const samples = 200;
  const previewMs: number[] = [];
  try {
    const { page } = await measure();
    const asks = page.rows.flatMap((row) => row.kind === 'human' ? [row.ask] : []);
    assert.deepEqual(asks.map(media), stagedAsks.map(media));
    assert.deepEqual(asks[0].previewContext, { ...storedPreview, displayName: 'Current title' });
    assert.deepEqual(asks[3].previewContext, { ...storedPreview, snapshot: 'b'.repeat(64), state: 'unavailable' });
    const paired = await measure({ source: 'rpc', principal: 'paired' });
    const pairedAsks = paired.page.rows.flatMap((row) => row.kind === 'human' ? [row.ask] : []);
    assert(pairedAsks.every((ask) => !ask.videoAttachments));
    assert.deepEqual(pairedAsks[0].previewContext, { ...storedPreview, state: 'unavailable' });
    for (let n = 0; n < warmups; n++) await measure();
    for (let n = 0; n < samples; n++) previewMs.push((await measure()).previewMs);
  } finally {
    db.prepare = prepare;
  }
  const previewP95Ms = previewMs.sort((a, b) => a - b)[Math.ceil(samples * 0.95) - 1];
  mkdirSync(join(run, 'evidence'));
  writeFileSync(join(run, 'evidence/neo-timeline-media.json'), JSON.stringify({
    statements, plan, previewReadsPerPage: 2, warmups, samples, previewP95Ms,
  }, null, 2));
  console.log(`Verified ${mediaCount} synthetic media rows, one history statement and two authorized preview metadata reads per page.`);
  console.log(`Preview p95: ${previewP95Ms.toFixed(3)} ms across ${samples} measured pages after ${warmups} warm-ups.`);
} finally {
  await app.cleanup();
}
console.log('Proof exit: 0');
