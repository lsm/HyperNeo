import { describe, expect, it } from 'vitest';
import { admitTunnelRequest } from '../../../../src/lib/relay/relay-routes.ts';
import {
  decideTunnelHeader,
  encodeTunnelMessage,
  TunnelReader,
} from '../../../../src/lib/relay/tunnel-frames.ts';

describe('decideTunnelHeader', () => {
  it.each([
    ['unauthenticated', 'toDaemon', 1, 16 * 1024],
    ['authenticated', 'toPhone', 1, 16 * 1024],
    ['unauthenticated', 'toDaemon', 2, 4 * 1024],
    ['unauthenticated', 'toPhone', 2, 64],
    ['authenticated', 'toDaemon', 3, 32 * 1024 * 1024],
    ['authenticated', 'toPhone', 3, 40 * 1024 * 1024],
    ['authenticated', 'toDaemon', 4, 11_188_908],
    ['authenticated', 'toPhone', 4, 5 * 1024 * 1024 + 4096],
  ] as const)('admits %s %s type %i up to %i bytes', (phase, direction, type, cap) => {
    expect(decideTunnelHeader(phase, direction, type, 0)).toHaveProperty('value');
    expect(decideTunnelHeader(phase, direction, type, cap)).toHaveProperty('value');
    expect(decideTunnelHeader(phase, direction, type, cap + 1)).toHaveProperty('reason');
  });

  it.each([0, 3, 4, 255])('refuses type %i before auth', (type) => {
    expect(decideTunnelHeader('unauthenticated', 'toDaemon', type, 0)).toHaveProperty('reason');
  });

  it('refuses repeated auth', () => {
    expect(decideTunnelHeader('authenticated', 'toDaemon', 2, 4)).toHaveProperty('reason');
  });
});

describe('TunnelReader', () => {
  it.each([65514, 65515])(
    'dispatches a split auth then a %i-byte hub message in order',
    async (length) => {
      const first = encodeTunnelMessage(2, '"credential"');
      const second = encodeTunnelMessage(3, 'x'.repeat(length));
      const messages: Array<[number, string]> = [];
      let phase: 'unauthenticated' | 'authenticated' = 'unauthenticated';
      const reader = new TunnelReader(
        (type, size) => decideTunnelHeader(phase, 'toDaemon', type, size),
        () => true,
        async (type, body) => {
          await Promise.resolve();
          messages.push([type, body]);
          phase = 'authenticated';
        }
      );

      await reader.read(first.subarray(0, 3));
      await reader.read(first.subarray(3, 8));
      expect(messages).toEqual([]);
      await reader.read(Buffer.concat([first.subarray(8), second.subarray(0, 65507)]));
      expect(messages).toEqual([[2, '"credential"']]);
      await reader.read(second.subarray(65507));
      expect(messages).toEqual([
        [2, '"credential"'],
        [3, 'x'.repeat(length)],
      ]);
    }
  );

  it('refuses an oversized header before accepting any body', async () => {
    const reader = new TunnelReader(
      (type, size) => decideTunnelHeader('unauthenticated', 'toDaemon', type, size),
      () => {
        throw new Error('body admitted');
      },
      () => {
        throw new Error('body dispatched');
      }
    );
    await expect(reader.read(Uint8Array.of(2, 0, 0, 16, 1))).rejects.toThrow('length');
  });
});

it('uses UTF-8 byte length and reports partial messages', async () => {
  const frame = encodeTunnelMessage(1, '"🌱"');
  expect([...frame.subarray(0, 5)]).toEqual([1, 0, 0, 0, 6]);
  const messages: string[] = [];
  const reader = new TunnelReader(
    (type, size) => decideTunnelHeader('unauthenticated', 'toDaemon', type, size),
    () => true,
    (_, body) => {
      messages.push(body);
    }
  );
  await reader.read(frame.subarray(0, 7));
  expect(reader.partial).toBe(true);
  await reader.read(frame.subarray(7));
  expect(reader.partial).toBe(false);
  expect(messages).toEqual(['"🌱"']);
});

it('dispatches an empty body followed by a coalesced message', async () => {
  const messages: string[] = [];
  const reader = new TunnelReader(
    (type, size) => decideTunnelHeader('unauthenticated', 'toDaemon', type, size),
    () => true,
    (_, body) => {
      messages.push(body);
    }
  );
  await reader.read(Buffer.concat([encodeTunnelMessage(1, ''), encodeTunnelMessage(1, '{}')]));
  expect(messages).toEqual(['', '{}']);
});

describe('admitTunnelRequest', () => {
  it.each([
    [false, 'code', 1, 'POST', '/pair', 'code'],
    [false, 'ticket', 1, 'POST', '/pair2/cancel', 'ticket'],
    [false, 'ticket', 1, 'GET', '/pair2/status?requestId=phone', 'ticket'],
    [false, 'ticket', 1, 'GET', '/pair2/status?requestId=phone&requestId=other', undefined],
    [false, 'code', 1, 'POST', '/pair2/bind', undefined],
    [false, null, 1, 'POST', '/pair', undefined],
    [false, 'ticket', 1, 'GET', '/pair2/pending', undefined],
    [true, null, 1, 'POST', '/pair2/approve', 'ticket'],
    [true, null, 1, 'POST', '/pair2/deny', 'ticket'],
    [true, null, 1, 'GET', '/pair2/pending?after=phone', 'pending'],
    [true, null, 1, 'POST', '/pair2/request', undefined],
    [true, null, 1, 'GET', '/api/sessions/work/messages/photo/images/0', 'image'],
    [true, null, 4, 'GET', '/api/sessions/work/messages/photo/images/0', undefined],
    [true, null, 1, 'GET', '/api/sessions/work/messages/photo/read-images/tool/0', 'image'],
    [false, 'ticket', 1, 'GET', '/api/sessions/work/messages/photo/read-images/tool/0', undefined],
    [true, null, 1, 'GET', '/api/sessions/work/messages/photo/read-images/tool/0?x=1', undefined],
    [true, null, 1, 'GET', '/hello', undefined],
    [true, null, 1, 'GET', '//[', undefined],
  ] as const)(
    'admits %s %s %s %s %s only in its route class',
    (auth, target, type, method, path, route) => {
      expect(admitTunnelRequest(auth, target, type, { id: 'test', method, path })).toBe(route);
    }
  );

  it('accepts only supported attachments in authenticated media frames', () => {
    const request = {
      id: 'test',
      method: 'PUT' as const,
      path: `/api/attachments/${'a'.repeat(64)}`,
      contentType: 'image/png',
      body: 'YQ==',
    };
    expect(admitTunnelRequest(true, null, 4, request)).toBe('upload');
    expect(admitTunnelRequest(false, 'ticket', 4, request)).toBeUndefined();
    expect(admitTunnelRequest(true, null, 1, request)).toBeUndefined();
    expect(admitTunnelRequest(true, null, 4, { ...request, contentType: 'video/mp4' })).toBe(
      'upload'
    );
    expect(admitTunnelRequest(true, null, 4, { ...request, contentType: 'video/quicktime' })).toBe(
      'upload'
    );
    expect(
      admitTunnelRequest(true, null, 4, { ...request, contentType: 'video/webm' })
    ).toBeUndefined();
  });
});
