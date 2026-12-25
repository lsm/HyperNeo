import { subscribeToStructuredLogs } from '@hyperneo/shared/logger';
import { expect, it, vi } from 'vitest';
import {
  createRelayTunnel,
  type RelayPin,
  type RelayTunnelHandlers,
} from '../../../../src/lib/relay/relay-phone.ts';
import { createRelayHttp } from '../../../../src/lib/relay/relay-routes.ts';
import { MAX_IMAGE_BYTES } from '../../../../src/lib/rpc-handlers/attachment-upload-route.ts';
import { encodeTunnelMessage, TunnelReader } from '../../../../src/lib/relay/tunnel-frames.ts';

const pin: RelayPin = {
  peer: new Uint8Array(32),
  credential: new Uint8Array(32),
  host: 'relay.example',
  deviceId: 'phone',
  target: null,
};

async function connectPhone(readImage: () => Promise<Response | null>) {
  const none = async () => null;
  const http = createRelayHttp(async () => new Response(), null, readImage, none);
  const message: RelayTunnelHandlers<object>['handlers']['message'] = (socket, body) => {
    socket.send(`echo ${body}`);
  };
  const replies: [number, string][] = [];
  const reader = new TunnelReader(
    (type) => ({ value: type as 1 }),
    () => true,
    (type, body) => {
      replies.push([type, body]);
    }
  );
  const close = vi.fn();
  const phone = createRelayTunnel<object>({
    authenticate: async () => ({ value: {} }),
    handlers: { message },
    http,
  }).attach('peer', {
    current: async () => pin,
    canWrite: () => true,
    send: (frame) => reader.read(Buffer.from(frame)),
    close,
  });
  phone.receive(encodeTunnelMessage(2, '"credential"'));
  await vi.waitFor(() => expect(replies).toEqual([[2, '{"ok":true}']]));
  return async (path: string) => {
    replies.length = 0;
    phone.receive(encodeTunnelMessage(1, JSON.stringify({ id: 'ask', method: 'GET', path })));
    phone.receive(encodeTunnelMessage(3, 'after'));
    await vi.waitFor(() => expect(replies).toContainEqual([3, 'echo after']));
    expect(close).not.toHaveBeenCalled();
    return JSON.parse(replies[0][1]);
  };
}

it('keeps the phone session when pairing requests are turned off', async () => {
  const ask = await connectPhone(async () => null);
  expect(await ask('/pair2/pending')).toMatchObject({ id: 'ask', status: 404 });
});

it('keeps the phone session when an image is too large for Relay', async () => {
  const ask = await connectPhone(async () => new Response(new Uint8Array(MAX_IMAGE_BYTES + 1)));
  expect(await ask('/api/sessions/work/messages/photo/images/0')).toMatchObject({
    id: 'ask',
    status: 413,
  });
});

it.each([
  ['its own chunk', false],
  ['the same chunk', true],
])('records how long a hub message waited, arriving in %s', async (_name, together) => {
  const marks: unknown[] = [];
  const unsubscribe = subscribeToStructuredLogs(({ module, metadata }) => {
    if (module === 'hyperneo:daemon:relay-phone') marks.push(metadata);
  });
  const slow = Promise.withResolvers<void>();
  const handled: string[] = [];
  const phone = createRelayTunnel<object>({
    authenticate: async () => ({ value: {} }),
    handlers: {
      async message(_socket, body) {
        if (body.includes('slow')) await slow.promise;
        handled.push(body);
      },
    },
    http: async () => undefined,
  }).attach('peer', {
    current: async () => pin,
    canWrite: () => true,
    send: async () => {},
    close: () => {},
  });
  phone.receive(encodeTunnelMessage(2, '"credential"'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const messages = ['slow', 'quick'].map((method) =>
    encodeTunnelMessage(3, JSON.stringify({ method }))
  );
  for (const chunk of together ? [Buffer.concat(messages)] : messages) phone.receive(chunk);
  await new Promise((resolve) => setTimeout(resolve, 20));
  slow.resolve();
  await vi.waitFor(() => expect(handled).toHaveLength(2));
  phone.close();
  unsubscribe();
  expect(marks).toEqual([
    expect.objectContaining({ method: 'quick', behind: 'slow', waitMs: expect.any(Number) }),
    expect.objectContaining({ messages: 2, waited: 1 }),
  ]);
});
