import { describe, expect, spyOn, test } from 'bun:test';
import { unified } from 'unified';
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
  origin: 'sent',
});

describe('mediaPresent', () => {
  test('reads Markdown only in fields that name an image or video', () => {
    const parse = spyOn(Object.getPrototypeOf(unified), 'parse');
    try {
      const plain = { report: 'See /x/notes.md and [log](/x/run.log)', title: 'and/or' };
      expect(mediaPresent({ fields: plain, media: [] })).toEqual({ display: {}, media: [] });
      expect(parse).toHaveBeenCalledTimes(0);
      const mixed = { ...plain, evidence: '[shot](/x/A.PNG) `/x/b.mp4`' };
      expect(mediaPresent({ fields: mixed, media: [] }).media.map((m) => m.id)).toEqual([
        'ref:/x/A.PNG',
        'ref:/x/b.mp4',
      ]);
      expect(new Set(parse.mock.calls.map(([text]) => text))).toEqual(new Set([mixed.evidence]));
    } finally {
      parse.mockRestore();
    }
  });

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

  test('collects Markdown images, links and HTML images, replacing the whole markup', () => {
    const out = mediaPresent({
      fields: {
        text: 'A ![before](/x/a.png) B [photo](/x/b.png) C <img alt="" src="/x/c.png"> D',
      },
      media: [],
    });
    expect(out.media.map((m) => [m.id, m.caption])).toEqual([
      ['ref:/x/a.png', 'before'],
      ['ref:/x/b.png', 'photo'],
      ['ref:/x/c.png', null],
    ]);
    expect(out.display.text).toBe('A before B photo C Image 3 D');
  });

  test('external images become unavailable link tiles', () => {
    const out = mediaPresent({ fields: { text: '![e](https://e.test/a.png)' }, media: [] });
    expect(out.media[0]).toMatchObject({
      source: 'https://e.test/a.png',
      availability: 'unavailable',
      reason: 'external_link',
    });
  });

  test('ignores media inside fenced code', () => {
    const text = 'x\n```\n![a](/x/a.png) /x/b.png\n```\ny /x/c.png';
    expect(mediaPresent({ fields: { text }, media: [] }).media.map((m) => m.id)).toEqual([
      'ref:/x/c.png',
    ]);
  });

  test('orders sent slots, then text, then saved attachments', () => {
    const out = mediaPresent({
      fields: { text: '/x/t.png' },
      media: [{ ...sent('0'), origin: 'attachment' }, sent('1')],
    });
    expect(out.media.map((m) => m.id)).toEqual(['slot:1', 'ref:/x/t.png', 'saved:0']);
    expect('origin' in out.media[0]).toBe(false);
  });

  test('ignores markup in indented fences and indented code blocks', () => {
    const cases = [
      'x\n  ```\n  ![a](/x/a.png)\n  ```\ny',
      'x\n\n    ![a](/x/a.png)\n\ny',
      'stray [ here\n```\n](/x/a.png)\n```',
    ];
    for (const text of cases) {
      const out = mediaPresent({ fields: { text }, media: [] });
      expect(out.media).toEqual([]);
      expect(out.display).toEqual({});
    }
  });
});
