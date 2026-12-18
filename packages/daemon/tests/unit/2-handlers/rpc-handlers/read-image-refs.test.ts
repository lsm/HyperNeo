import { describe, expect, test } from 'bun:test';
import { capSdkMessage } from '../../../../src/lib/rpc-handlers/message-output-cap';
import { captureReadImages } from '../../../../src/lib/rpc-handlers/read-image-refs';
import { mapThinMessageRow } from '../../../../src/lib/live-query/queries/messages';

const PNG = (width: number, height: number) => {
  const bytes = Buffer.alloc(32);
  bytes.set([0x89, 0x50, 0x4e, 0x47], 0);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString('base64');
};

const image = (data: string) => ({
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data },
});

const readResult = (extra: Record<string, unknown> = {}) => ({
  type: 'user',
  uuid: 'u1',
  tool_use_result: { type: 'text', file: { content: 'x'.repeat(40_000) } },
  message: {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'call-1',
        content: [{ type: 'text', text: 'ok' }, image(PNG(3, 2)), image(PNG(5, 4))],
      },
      { type: 'tool_result', tool_use_id: 'call-2', content: 'plain text' },
    ],
  },
  ...extra,
});

const refs = [
  {
    id: 'read:call-1:0',
    toolUseId: 'call-1',
    index: 0,
    mediaType: 'image/png',
    bytes: 32,
    width: 3,
    height: 2,
  },
  {
    id: 'read:call-1:1',
    toolUseId: 'call-1',
    index: 1,
    mediaType: 'image/png',
    bytes: 32,
    width: 5,
    height: 4,
  },
];

describe('captureReadImages', () => {
  test('binds each nested image to its tool call and index', () => {
    expect(captureReadImages(readResult()).readImages).toEqual(refs);
  });

  test('reads a structured Read result when the tool block carries no image', () => {
    const message = {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'c', content: '' }] },
      tool_use_result: { type: 'image', file: { base64: PNG(7, 9), type: 'image/png' } },
    };
    expect(captureReadImages(message).readImages).toEqual([
      {
        id: 'read:c:0',
        toolUseId: 'c',
        index: 0,
        mediaType: 'image/png',
        bytes: 32,
        width: 7,
        height: 9,
      },
    ]);
  });

  test('returns the message untouched without images', () => {
    const message = { type: 'user', message: { content: 'hi' } };
    expect(captureReadImages(message)).toBe(message);
  });
});

describe('mapThinMessageRow', () => {
  test('keeps Read image refs when thinning strips tool results', () => {
    const row = mapThinMessageRow({
      id: 'u1',
      sessionId: 's',
      timestamp: 1,
      rowid: 1,
      content: JSON.stringify(readResult()),
    });
    expect(row.readImages).toEqual(refs);
    expect(row.tool_use_result).toBeUndefined();
  });
});

describe('capSdkMessage', () => {
  test('keeps Read image refs when the output cap drops payloads', () => {
    const capped = capSdkMessage('s')(readResult()) as Record<string, unknown>;
    expect(capped.readImages).toEqual(refs);
    expect(capped.output_capped).toBe(true);
  });
});
