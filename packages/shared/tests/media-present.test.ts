import { describe, expect, test } from 'bun:test';
import { mediaPresent, type MediaMeta } from '../src/types/media-present.ts';

const sent = (slot: string, caption: string | null = null): MediaMeta => ({
  slot,
  kind: 'image',
  caption,
  source: `sent ${slot}`,
  byteLength: 10,
  width: 2,
  height: 3,
  thumbnail: null,
  refusal: null,
});

describe('mediaPresent', () => {
  test('no media means an empty list and unchanged display', () => {
    expect(mediaPresent({ fields: { text: 'plain words' }, media: [] })).toEqual({
      display: {},
      media: [],
    });
  });

  test('orders sent slots before text mentions and keeps repeated uploads', () => {
    const out = mediaPresent({
      fields: { text: 'See /tmp/a.png and /tmp/b.mp4' },
      media: [sent('0'), sent('1')],
    });
    expect(out.media.map((m) => [m.id, m.kind, m.availability])).toEqual([
      ['slot:0', 'image', 'unchecked'],
      ['slot:1', 'image', 'unchecked'],
      ['ref:/tmp/a.png', 'image', 'unchecked'],
      ['ref:/tmp/b.mp4', 'video', 'unchecked'],
    ]);
  });

  test('collapses repeated mentions and keeps same filename in different folders apart', () => {
    const out = mediaPresent({
      fields: { a: '/x/a.png then /x/a.png', b: '/y/a.png' },
      media: [],
    });
    expect(out.media.map((m) => m.id)).toEqual(['ref:/x/a.png', 'ref:/y/a.png']);
  });

  test('stable ids survive an unrelated edit before the mention', () => {
    const first = mediaPresent({ fields: { text: 'x /x/a.png' }, media: [] });
    const second = mediaPresent({ fields: { text: 'longer prefix text /x/a.png' }, media: [] });
    expect(second.media[0].id).toBe(first.media[0].id);
  });

  test('refusals become unavailable with a reason', () => {
    const out = mediaPresent({ fields: {}, media: [{ ...sent('0'), refusal: 'too_large' }] });
    expect(out.media[0]).toMatchObject({ availability: 'unavailable', reason: 'too_large' });
  });

  test('replaces inline paths with a label or caption and removes standalone ones', () => {
    const out = mediaPresent({
      fields: { text: 'Look at /x/a.png now\n\n/x/b.png\n\nDone' },
      media: [],
    });
    expect(out.display.text).toBe('Look at Image 1 now\n\nDone');
  });

  test('leaves fields without media out of display', () => {
    const out = mediaPresent({ fields: { text: '/x/a.png', other: 'hi' }, media: [] });
    expect(Object.keys(out.display)).toEqual(['text']);
    expect(out.display.text).toBe('');
  });
});
