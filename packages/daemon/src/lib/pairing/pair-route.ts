import { DEVICE_COOKIE } from './upgrade-auth.ts';
import { z } from 'zod';
import type { DevicePairingRepository } from '../../storage/repositories/device-pairing-repository.ts';
import type { PairingLimiter } from './pairing-limiter.ts';
import type { RelayQrPeer } from '../../storage/repositories/relay-qr-repository.ts';
import { PAIR_HOLD_MS, type PairWaits } from './pair-waits.ts';
import { pairingAttempt } from './pair-request.ts';

const PairRequest = z.object({
  code: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(80),
  requestId: z.string().trim().min(16).max(80).optional(),
  attempt: pairingAttempt,
});

export interface PairRouteDeps {
  readonly daemonId?: string;
  readonly repo: DevicePairingRepository;
  readonly limiter: PairingLimiter;
  readonly now: () => number;
  readonly waits: PairWaits;
}

const MAX_BODY_BYTES = 4 * 1024;

export async function readBoundedText(
  req: Request,
  maxBytes = MAX_BODY_BYTES,
  signal?: AbortSignal
): Promise<string | null> {
  if (signal?.aborted || Number(req.headers.get('content-length') ?? 0) > maxBytes) return null;
  const reader = req.body?.getReader();
  if (!reader) return '';
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        cancel();
        return null;
      }
      chunks.push(value);
    }
    return signal?.aborted ? null : Buffer.concat(chunks).toString('utf8');
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

function deviceCookie(credential: string, origin: string): string {
  return [
    `${DEVICE_COOKIE}=${credential}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
    ...(origin.startsWith('https://') ? ['Secure'] : []),
  ].join('; ');
}

export function answerPaired(
  req: Request,
  paired: { device: { id: string; kind: string }; credential: string },
  daemonId?: string
): Response {
  const origin = req.headers.get('origin');
  const device = {
    deviceId: paired.device.id,
    kind: paired.device.kind,
    ...(paired.device.kind === 'daemon' && daemonId ? { daemonId } : {}),
  };
  if (!origin || paired.device.kind === 'agent')
    return answer(200, { ...device, credential: paired.credential });
  const response = answer(200, device);
  response.headers.set('set-cookie', deviceCookie(paired.credential, origin));
  return response;
}

export function createPairRoute({ repo, limiter, now, waits, daemonId }: PairRouteDeps) {
  return async (req: Request, peer?: RelayQrPeer): Promise<Response> => {
    if (req.method !== 'POST') return answer(405, { error: 'method_not_allowed' });
    const admitted = limiter.admit(now());
    if (!admitted.ok)
      return answer(429, { error: admitted.error, retryAfterMs: admitted.retryAfterMs });
    const text = await readBoundedText(req);
    if (text === null) {
      limiter.fail(now());
      return answer(413, { error: 'request_too_large' });
    }
    const parsed = PairRequest.safeParse(parseJson(text));
    if (!parsed.success) {
      limiter.fail(now());
      return answer(400, { error: 'invalid_request' });
    }
    const request = { ...parsed.data, browser: !!req.headers.get('origin') };
    let at = now();
    let outcome = await repo.redeemAsync(request, at, peer);
    const { hold } = outcome;
    if (
      hold &&
      (await waits.hold(hold.codeId, Math.min(PAIR_HOLD_MS, hold.expiresAt - at), req.signal))
    ) {
      at = now();
      outcome = await repo.redeemAsync(request, at, peer);
    }
    const { paired, pendingExpiresAt, usedElsewhere, refusal, browserCodeKind } = outcome;
    if (paired) return answerPaired(req, paired, daemonId);
    if (pendingExpiresAt !== undefined)
      return answer(403, { error: 'awaiting_approval', expiresAt: pendingExpiresAt });
    limiter.fail(at);
    if (browserCodeKind)
      return answer(400, { error: 'non_human_code_in_browser', kind: browserCodeKind });
    return usedElsewhere
      ? answer(409, { error: 'code_used_elsewhere' })
      : answer(401, { error: refusal ?? 'invalid_code' });
  };
}
