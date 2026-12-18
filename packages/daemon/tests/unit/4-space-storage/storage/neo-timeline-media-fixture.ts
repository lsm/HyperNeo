import { Buffer } from 'node:buffer';
import type { NeoConversationAskInput } from '@hyperneo/shared/types/neo-conversation-ask';
import { stagedVideoText } from '../../../../src/lib/neo/staged-video-text.ts';
import type { Database } from '../../../../src/storage/sqlite-compat.ts';
import {
  timelineAsk,
  timelineConversationId,
  timelineId,
  timelineTime,
} from './neo-timeline-projection-fixture.ts';

export const mediaFirst = 64;
export const mediaCount = 6;
export const storedPreview = {
  artifactId: 'preview',
  snapshot: 'a'.repeat(64),
  displayName: 'Stored title',
  state: 'available',
} as const;

export function seedTimelineMedia(db: Database) {
  const foreignId = '20000000-0000-4000-8000-000000000001';
  const photo = Buffer.alloc(24);
  photo.writeUInt32BE(0x89504e47);
  photo.writeUInt32BE(0x0d0a1a0a, 4);
  photo.write('IHDR', 12);
  photo.writeUInt32BE(10, 16);
  photo.writeUInt32BE(20, 20);
  const image = {
    type: 'image' as const,
    source: {
      type: 'base64' as const,
      media_type: 'image/png' as const,
      data: photo.toString('base64'),
    },
  };
  const text = (value: string) => ({ type: 'text' as const, text: value });
  const pathA = 'synthetic/a.mp4';
  const pathB = 'synthetic/b.mp4';
  const video = text(stagedVideoText(pathA, 'video-a'));
  const putAsk = (n: number, fields: Partial<NeoConversationAskInput> = {}) => {
    const ask = { ...timelineAsk(n), ...fields };
    db.run(
      'INSERT INTO neo_conversation_asks (sequence, conversation_id, request_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
      n,
      ask.conversationId,
      ask.requestId,
      JSON.stringify(ask),
      timelineTime(n)
    );
  };
  const artifact = (id: string, request: number, path: string, createdAt: number, title = id) => {
    const kind = id === storedPreview.artifactId ? 'markdown' : 'video';
    db.run(
      'INSERT INTO artifact_files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      'message',
      timelineId(request),
      id,
      'fixture',
      storedPreview.snapshot,
      12,
      JSON.stringify({
        artifact: { daemonId: foreignId, artifactId: id, title, kind, byteLength: 12 },
      }),
      JSON.stringify({ adapter: 'synthetic', id: 'fixture' }),
      path,
      createdAt
    );
  };
  putAsk(1);
  for (let n = 2; n < mediaFirst; n++) putAsk(n, { retryOf: timelineId(n - 1) });
  putAsk(64, {
    retryOf: timelineId(63),
    content: [text(stagedVideoText(pathB)), image, video, text('Kept')],
    previewContext: storedPreview,
  });
  putAsk(65, { retryOf: timelineId(66), content: [video] });
  putAsk(66, { retryOf: timelineId(65), content: [video] });
  putAsk(67, { content: [image], previewContext: { ...storedPreview, snapshot: 'b'.repeat(64) } });
  putAsk(68, { retryOf: timelineId(80), content: [video] });
  putAsk(69, { content: stagedVideoText(pathA) });
  putAsk(80, { conversationId: foreignId });
  db.run(
    'INSERT INTO neo_conversation_ask_images VALUES (?, ?, 0, 32, 48, ?, ?)',
    timelineConversationId,
    timelineId(67),
    'image/png',
    'AAAA'
  );
  artifact('video-a', 1, pathA, 1);
  artifact('video-b', 1, pathB, 2);
  artifact('video-c', 1, 'synthetic/c.mp4', 3);
  artifact('cycle-video', 65, pathA, 1);
  artifact('foreign-video', 80, pathA, 1);
  artifact('legacy-video', 69, pathA, 1);
  artifact('preview', 81, 'synthetic/preview.md', 1, 'Current title');
}
