import { joinCompleteMessage, joinPollMessage } from '@hyperneo/shared/browser-join-proof';
import superpipe, { type PipelineAPI } from 'superpipe';

type RequestDetails = {
  requestId: string;
  bindNonce: string;
  matchCode: string;
  expiresAt: number;
  now: number;
};

type JoinResult =
  | 'paired'
  | 'expired'
  | 'denied'
  | 'cancelled'
  | 'first_device'
  | 'transport_refused'
  | 'busy'
  | 'failed';

type Reply = Partial<RequestDetails> & { state?: string; error?: string };

const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

export const makeJoinKey = () => crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);

const utf8 = (text: string) => new TextEncoder().encode(text);

async function post(path: string, body: object, signal: AbortSignal) {
  const response = await fetch(`/join/${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }).catch(() => null);
  return {
    status: response?.status ?? 0,
    body: (await response?.json().catch(() => ({}))) as Reply | undefined,
  };
}

function readRequest(status: number, body: Reply | undefined): RequestDetails | JoinResult {
  if (body?.error === 'first_device' || body?.error === 'transport_refused') return body.error;
  if (status === 429) return 'busy';
  const { requestId, bindNonce, matchCode, expiresAt, now } = body ?? {};
  return status === 200 && requestId && bindNonce && matchCode && expiresAt && now !== undefined
    ? { requestId, bindNonce, matchCode, expiresAt, now }
    : 'failed';
}

function ended(reason: string | undefined): JoinResult | null {
  if (reason === 'transport_refused' || reason === 'denied' || reason === 'expired') return reason;
  if (reason === 'revoked' || reason === 'cancelled') return 'cancelled';
  return reason === 'not_found' ? 'expired' : null;
}

async function requestJoin(key: CryptoKeyPair, signal: AbortSignal) {
  const raw = await crypto.subtle.exportKey('raw', key.publicKey);
  const { status, body } = await post(
    'request',
    { browserKey: encode(new Uint8Array(raw)) },
    signal
  );
  return readRequest(status, body);
}

async function watchJoin(
  request: RequestDetails | JoinResult,
  key: CryptoKeyPair,
  controller: AbortController,
  show: (request: { matchCode: string; requestId: string; deadline: number }) => void
): Promise<JoinResult> {
  if (typeof request === 'string') return request;
  const { requestId, bindNonce, matchCode, expiresAt, now } = request;
  const { signal } = controller;
  if (signal.aborted) return 'cancelled';
  const deadline = Date.now() + Math.max(0, expiresAt - now);
  show({ requestId, matchCode, deadline });
  const timeout = setTimeout(() => controller.abort(), deadline - Date.now());
  try {
    const sign = async (message: string) =>
      encode(new Uint8Array(await crypto.subtle.sign('Ed25519', key.privateKey, utf8(message))));
    const poll = { requestId, signature: await sign(joinPollMessage(requestId, bindNonce)) };
    const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(secret)));
    const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const complete = {
      requestId,
      secret,
      signature: await sign(joinCompleteMessage(requestId, bindNonce, hash)),
    };
    while (!signal.aborted) {
      const status = await post('status', poll, signal);
      const finished = ended(status.body?.state ?? status.body?.error);
      if (finished) return finished;
      if (status.body?.state === 'approved' || status.body?.state === 'granted') {
        const result = await post('complete', complete, signal);
        if (result.status === 200) return 'paired';
        const refused = ended(result.body?.error);
        if (refused) return refused;
        if (result.status === 403) return 'failed';
      }
      if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return Date.now() >= deadline ? 'expired' : 'cancelled';
  } finally {
    clearTimeout(timeout);
  }
}

export const joinBrowser = (superpipe({})('join-browser') as PipelineAPI)
  .input(['key', 'controller', 'show'])
  .pipe(
    (key: CryptoKeyPair, controller: AbortController) => requestJoin(key, controller.signal),
    ['key', 'controller'],
    'request'
  )
  .pipe(watchJoin, ['request', 'key', 'controller', 'show'], 'result')
  .endAsync('result') as (
  key: CryptoKeyPair,
  controller: AbortController,
  show: (request: { matchCode: string; requestId: string; deadline: number }) => void
) => Promise<JoinResult>;
