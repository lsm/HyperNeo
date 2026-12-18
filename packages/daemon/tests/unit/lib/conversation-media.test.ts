import { describe, expect, test } from 'bun:test';
import type { NeoConversationAskPageItem } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import {
  presentAskMedia,
  presentPublicationMedia,
  presentStagedVideoMedia,
} from '../../../src/lib/neo/conversation-media.ts';
import { stagedVideoText } from '../../../src/lib/neo/staged-video-text.ts';

const ref = (imageId: string) => ({
  type: 'image_ref' as const,
  imageId,
  mediaType: 'image/png',
  bytes: 10,
  width: 4,
  height: 3,
  thumbnail: null,
});

const ask = (content: NeoConversationAskPageItem['content'], videos = false) =>
  ({
    conversationId: 'c',
    requestId: 'r',
    sequence: 7,
    createdAt: '',
    content,
    ...(videos && {
      videoAttachments: [
        { artifactId: 'v1', snapshot: 's', displayName: 'clip.mov', state: 'available' },
      ],
    }),
  }) as unknown as NeoConversationAskPageItem;

describe('presentAskMedia', () => {
  test('lists photo refs in block order then staged videos, with text paths replaced', () => {
    const out = presentAskMedia(
      ask([{ type: 'text', text: 'see /tmp/a.png now' }, ref('7:1'), ref('7:2')], true)
    );
    expect(out.media?.map((m) => [m.id, m.kind])).toEqual([
      ['slot:7:1', 'image'],
      ['slot:7:2', 'image'],
      ['slot:video:v1', 'video'],
      ['ref:/tmp/a.png', 'image'],
    ]);
    expect(out.display).toEqual({ 'content.0': 'see Image 3 now' });
    expect(out.media?.[0]).toMatchObject({ width: 4, height: 3, byteLength: 10 });
  });

  test('projects an empty list for plain text', () => {
    const out = presentAskMedia(ask([{ type: 'text', text: 'hello' }]));
    expect(out.media).toEqual([]);
    expect(out.display).toEqual({});
  });
});

describe('presentPublicationMedia', () => {
  test('projects each revision from its own text without current attachments', () => {
    const pub = {
      fullText: 'now /tmp/b.png',
      artifacts: [{ daemonId: 'd', artifactId: 'a1', title: 'shot', kind: 'image', byteLength: 5 }],
      revisions: [{ revisionId: 'r1', fullText: 'old /tmp/c.png', createdAt: '' }],
    } as unknown as NeoPublication;
    const out = presentPublicationMedia(pub);
    expect(out.media?.map((m) => m.id)).toEqual(['ref:/tmp/b.png', 'saved:a1']);
    expect(out.revisions?.[0].media?.map((m) => m.id)).toEqual(['ref:/tmp/c.png']);
    expect(out.revisions?.[0].display).toEqual({ fullText: 'old Image 1' });
  });
});

describe('presentStagedVideoMedia', () => {
  test('keeps a staged video between two photos in send order', () => {
    const fact = {
      artifactId: 'v1',
      sourcePath: '/tmp/clip.mov',
      snapshot: 's',
      displayName: 'clip.mov',
    };
    const out = presentStagedVideoMedia(
      ask([
        ref('7:0'),
        { type: 'text', text: stagedVideoText(fact.sourcePath, fact.artifactId) },
        ref('7:2'),
      ]),
      [fact]
    );
    expect(out.media?.map((m) => m.id)).toEqual(['slot:7:0', 'slot:video:v1', 'slot:7:2']);
    expect(out.content).toHaveLength(2);
    expect(out.media?.filter((m) => m.kind === 'image').map((m) => m.source)).toEqual([
      'Photo 1',
      'Photo 2',
    ]);
  });
});

describe('review regressions', () => {
  test('lists base64 photos when image refs were not requested', () => {
    const out = presentAskMedia(
      ask([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      ] as never)
    );
    expect(out.media?.map((m) => [m.id, m.kind, m.byteLength])).toEqual([['slot:7:0', 'image', 6]]);
  });

  test('puts shortText media before fullText media', () => {
    const out = presentPublicationMedia({
      shortText: 'a /tmp/short.png',
      fullText: 'b /tmp/full.png',
    } as unknown as NeoPublication);
    expect(out.media?.map((m) => m.id)).toEqual(['ref:/tmp/short.png', 'ref:/tmp/full.png']);
  });
});

describe('second review regressions', () => {
  test('keeps original block indexes for photos after a video marker is removed', () => {
    const fact = {
      artifactId: 'v1',
      sourcePath: '/tmp/clip.mov',
      snapshot: 's',
      displayName: 'clip.mov',
    };
    const out = presentStagedVideoMedia(
      ask([
        { type: 'text', text: stagedVideoText(fact.sourcePath, fact.artifactId) },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      ] as never),
      [fact]
    );
    expect(out.media?.map((m) => m.id)).toEqual(['slot:video:v1', 'slot:7:1']);
  });

  test('projects unmatched text in the staged marker format', () => {
    const out = presentAskMedia(
      ask([{ type: 'text', text: 'Attached video: /tmp/photo.png\nAttachment ID: v1' }])
    );
    expect(out.media?.map((m) => m.id)).toEqual(['ref:/tmp/photo.png']);
  });
});

describe('cited preview snapshots', () => {
  test('lists a cited image after sent photos and keeps an unavailable one refused', () => {
    const cited = (name: string, state: 'available' | 'unavailable') =>
      ({
        ...ask([ref('7:0')]),
        previewContext: { artifactId: 'a1', snapshot: 's', displayName: name, state },
      }) as unknown as NeoConversationAskPageItem;
    const ok = presentAskMedia(cited('shot.png', 'available'));
    expect(ok.media?.map((m) => [m.id, m.kind, m.availability])).toEqual([
      ['slot:7:0', 'image', 'unchecked'],
      ['saved:preview:a1', 'image', 'unchecked'],
    ]);
    const gone = presentAskMedia(cited('clip.mov', 'unavailable'));
    expect(gone.media?.[1]).toMatchObject({ kind: 'video', availability: 'unavailable' });
    expect(presentAskMedia(cited('notes.md', 'available')).media).toHaveLength(1);
  });
});
