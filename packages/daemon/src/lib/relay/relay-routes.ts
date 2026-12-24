import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { createPairRoute } from '../pairing/pair-route.ts';
import type { createPair2Route } from '../pairing/pair2-route.ts';
import { AttachmentVideoType, MAX_IMAGE_BYTES } from '../rpc-handlers/attachment-upload-route.ts';
import { SERVED_MEDIA_TYPES } from '../rpc-handlers/message-image-link.ts';
import { MESSAGE_IMAGE_PATH } from '../rpc-handlers/message-image-route.ts';
import type { RelayPin } from './relay-phone.ts';
import { decideTunnelHeader, MAX_RELAY_VIDEO_BYTES } from './tunnel-frames.ts';

const envelope = z.strictObject({
  id: z.string().min(1).max(128),
  method: z.enum(['GET', 'POST', 'PUT']),
  path: z.string().max(2048),
  contentType: z.string().max(128).optional(),
  body: z.string().optional(),
});
type Envelope = z.infer<typeof envelope>;
type Route = 'code' | 'ticket' | 'pending' | 'image' | 'upload';
type Scope = {
  peerId: string;
  credential: string | undefined;
  type: 1 | 4;
  body: string;
  pin: RelayPin;
};
type Media = (req: Request, remoteAddress: null) => Promise<Response | null>;
type Reply = { type: 1 | 4; body: string };

const host = 'relay';
const origin = `http://${host}`;
const upload = /^\/api\/attachments\/[a-f0-9]{64}$/i;

function uploadLimit(contentType: string | undefined) {
  if (SERVED_MEDIA_TYPES.includes(contentType ?? '')) return MAX_IMAGE_BYTES;
  if (AttachmentVideoType.safeParse(contentType).success) return MAX_RELAY_VIDEO_BYTES;
  return 0;
}

export function admitTunnelRequest(
  authenticated: boolean,
  target: RelayPin['target'],
  type: 1 | 4,
  { method, path, contentType, body }: Envelope
): Route | undefined {
  if (!path.startsWith('/') || /[\s\\#]|%(?:2f|5c)/i.test(path)) return;
  const url = URL.parse(path, origin);
  if (!url) return;
  const pathname = url.pathname;
  if (url.origin !== origin || pathname !== path.split('?')[0]) return;
  if (method === 'GET' && (body !== undefined || contentType !== undefined)) return;
  const query = [...url.searchParams.keys()];
  if (!authenticated && type === 1 && target === 'code' && method === 'POST' && path === '/pair')
    return 'code';
  if (!authenticated && type === 1 && target === 'ticket') {
    if (method === 'GET' && pathname === '/pair2/status' && query.join() === 'requestId')
      return 'ticket';
    if (method === 'POST' && ['/pair2/bind', '/pair2/complete', '/pair2/cancel'].includes(path))
      return 'ticket';
  }
  if (!authenticated) return;
  if (
    type === 4 &&
    method === 'PUT' &&
    path === pathname &&
    upload.test(path) &&
    body &&
    uploadLimit(contentType)
  )
    return 'upload';
  if (type !== 1) return;
  if (
    method === 'GET' &&
    pathname === '/pair2/pending' &&
    (!query.length || query.join() === 'after')
  )
    return 'pending';
  if (method === 'POST' && ['/pair2/approve', '/pair2/deny'].includes(path)) return 'ticket';
  if (method === 'GET' && path === pathname && MESSAGE_IMAGE_PATH.test(path)) return 'image';
}

function decodeRequest(scope: Scope) {
  try {
    const incoming = envelope.parse(JSON.parse(scope.body));
    const route = admitTunnelRequest(!!scope.credential, scope.pin.target, scope.type, incoming);
    if (!route) return { reason: false as const };
    const headers = new Headers({ host });
    if (scope.credential) headers.set('authorization', `Bearer ${scope.credential}`);
    if (incoming.contentType) headers.set('content-type', incoming.contentType);
    if (
      route === 'upload' &&
      incoming.body &&
      Buffer.byteLength(incoming.body, 'base64') > uploadLimit(incoming.contentType)
    )
      return { reason: false as const };
    const bytes = incoming.body === undefined ? undefined : Buffer.from(incoming.body, 'base64');
    if (bytes && bytes.toString('base64') !== incoming.body) return { reason: false as const };
    return {
      value: {
        route,
        id: incoming.id,
        request: new Request(origin + incoming.path, {
          headers,
          method: incoming.method,
          body: bytes,
        }),
        peer: {
          host: scope.pin.host,
          credential: Buffer.from(scope.pin.credential).toString('hex'),
          peerId: scope.peerId,
        },
      },
    };
  } catch {
    return { reason: false as const };
  }
}

function boundedReply(type: 1 | 4, body: string): Reply | undefined {
  if ('value' in decideTunnelHeader('authenticated', 'toPhone', type, Buffer.byteLength(body)))
    return { type, body };
}

async function encodeReply(response: Response, id: string, route: Route) {
  const contentType = response.headers.get('content-type') ?? undefined;
  const envelope = { id, status: response.status, contentType };
  const tooLarge: Reply = { type: 1, body: JSON.stringify({ id, status: 413 }) };
  if (route === 'pending' && response.ok) {
    const { requests } = (await response.json()) as { requests: { requestId: string }[] };
    let page: Reply | undefined;
    for (let size = 0; size <= requests.length; size++) {
      const nextAfter = size < requests.length ? requests[size - 1]?.requestId : undefined;
      const body = Buffer.from(JSON.stringify({ requests: requests.slice(0, size), nextAfter }));
      const reply = boundedReply(1, JSON.stringify({ ...envelope, body: body.toString('base64') }));
      if (!reply) return page;
      page = reply;
    }
    return page;
  }
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : undefined;
  if (route === 'image' && body && body.length > MAX_IMAGE_BYTES) return tooLarge;
  const encoded = JSON.stringify({ ...envelope, body: body?.toString('base64') });
  return boundedReply(route === 'image' ? 4 : 1, encoded) ?? tooLarge;
}

export function createRelayHttp(
  pair: ReturnType<typeof createPairRoute>,
  pair2: ReturnType<typeof createPair2Route> | null,
  readImage: Media,
  stageAttachment: Media
) {
  type Decoded = NonNullable<ReturnType<typeof decodeRequest>['value']>;
  const handle = ({ route, request, peer }: Decoded) => {
    if (route === 'code') return pair(request, peer);
    if (route === 'upload') return stageAttachment(request, null);
    if (route === 'image') return readImage(request, null);
    return pair2?.(request, null, peer);
  };
  const dispatch = (superpipe({})('relay.http.dispatch') as PipelineAPI)
    .input('scope')
    .pipe(decodeRequest, 'scope', 'result:request')
    .pipe(handle, 'request', 'response')
    .pipe(
      (response: Response | null | undefined, { id, route }: Decoded) =>
        encodeReply(response ?? new Response(null, { status: 404 }), id, route),
      ['response', 'request'],
      'reply'
    )
    .endAsync('reply') as (scope: Scope) => Promise<Reply | undefined | false>;
  return async (
    peerId: string,
    credential: string | undefined,
    type: 1 | 4,
    body: string,
    pin: RelayPin
  ) => (await dispatch({ peerId, credential, type, body, pin })) || undefined;
}
