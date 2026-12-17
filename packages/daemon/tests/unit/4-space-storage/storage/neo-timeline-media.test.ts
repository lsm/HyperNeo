import { expect, test } from 'bun:test';
import { NeoConversationAskRepository } from '../../../../src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoConversationReader } from '../../../../src/storage/repositories/neo-conversation-reader.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import {
  mediaCount,
  mediaFirst,
  seedTimelineMedia,
  storedPreview,
} from './neo-timeline-media-fixture.ts';
import { timelineConversationId as conversationId } from './neo-timeline-projection-fixture.ts';

test('projects legacy media and authorizes preview snapshots on the selected timeline page', async () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db, () => {});
    createTables(db);
    db.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
    seedTimelineMedia(db);
    const input = { conversationId, limit: mediaCount };
    const local = { source: 'rpc', principal: 'local' } as const;
    const reader = new NeoConversationReader(db);
    const page = await reader.readTimeline(input, local);
    const asks = page.rows.flatMap((row) => (row.kind === 'human' ? [row.ask] : []));
    const legacy = await new NeoConversationAskRepository(db).readPage(
      { conversationId, after: mediaFirst - 1, limit: mediaCount },
      { imageRefs: true, videos: true }
    );
    const media = ({ content, videoAttachments }: (typeof legacy.items)[number]) => ({
      content,
      videoAttachments,
    });
    expect(asks.map(media)).toEqual(legacy.items.map(media));
    expect(asks[0].content).toEqual([
      {
        type: 'image_ref',
        imageId: '64:1',
        mediaType: 'image/png',
        bytes: 24,
        width: 10,
        height: 20,
        thumbnail: null,
      },
      { type: 'text', text: 'Kept' },
    ]);
    expect(asks[0].videoAttachments?.map((ref) => ref.artifactId)).toEqual([
      'video-b',
      'video-a',
      'video-c',
    ]);
    expect(asks[1].videoAttachments).toBeUndefined();
    expect(asks[2].videoAttachments).toBeUndefined();
    expect(asks[3].content).toMatchObject([
      { imageId: '67:0', width: 32, height: 48, thumbnail: { data: 'AAAA' } },
    ]);
    expect(asks[4].videoAttachments).toBeUndefined();
    expect(asks[5].videoAttachments?.map((ref) => ref.artifactId)).toEqual(['legacy-video']);
    expect(asks[0].previewContext).toEqual({ ...storedPreview, displayName: 'Current title' });
    expect(asks[3].previewContext).toEqual({
      ...storedPreview,
      snapshot: 'b'.repeat(64),
      state: 'unavailable',
    });

    const paired = await reader.readTimeline(input, { source: 'rpc', principal: 'paired' });
    const pairedAsks = paired.rows.flatMap((row) => (row.kind === 'human' ? [row.ask] : []));
    expect(pairedAsks.every((ask) => !ask.videoAttachments)).toBe(true);
    expect(pairedAsks[0].previewContext).toEqual({ ...storedPreview, state: 'unavailable' });
  } finally {
    db.close();
  }
});
