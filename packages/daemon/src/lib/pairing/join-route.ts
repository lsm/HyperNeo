import { z } from 'zod';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { pairingRequestReads } from '../../storage/repositories/pairing-request-repository.ts';
import { browserJoinWrites } from '../../storage/repositories/browser-join-write.ts';
import { answerPaired, readBoundedText } from './pair-route.ts';
import type { Pair2Identity } from './pair2-route.ts';
import { pairingRequestState, verifyJoinPoll } from './pair-request-v2.ts';

const MINUTE = 60_000;
const POLLS_PER_MINUTE = 60;
const COMPLETIONS_PER_MINUTE = 20;
const LOOPBACK_PEERS = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

export interface JoinRouteDeps {
  readonly db: DbGateway;
  readonly now: () => number;
  readonly port: () => number;
  readonly httpsHosts: () => readonly string[];
  readonly authenticate: (
    req: Request,
    remoteAddress: string | null
  ) => Promise<Pair2Identity | null>;
}

const RequestId = z.string().trim().min(8).max(80);
const Signature = z.string().trim().min(16).max(200);
const CreateBody = z.object({
  browserKey: z.string().trim().min(16).max(80),
  browser: z.string().trim().min(1).max(80).optional(),
});
const StatusBody = z.object({ requestId: RequestId, signature: Signature });
const ApproveBody = z.object({ requestId: RequestId, code: z.string().max(16) });
const CompleteBody = StatusBody.extend({ secret: z.string().min(32).max(128) });

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

export function judgeJoinTransport(
  req: Request,
  peer: string | null,
  port: number,
  httpsHosts: readonly string[]
): { clientAddress: string } | null {
  if (peer === null || !LOOPBACK_PEERS.includes(peer)) return null;
  const host = req.headers.get('host')?.toLowerCase() ?? '';
  const origin = req.headers.get('origin');
  const forwarded = [...req.headers.keys()].some(
    (name) => name === 'forwarded' || name.startsWith('x-forwarded-')
  );
  const local = ['localhost', '127.0.0.1', '[::1]'].map((name) => `${name}:${port}`);
  if (!forwarded && local.includes(host) && origin === `http://${host}`)
    return { clientAddress: peer };
  if (!URL.canParse(`https://${host}`) || req.headers.get('x-forwarded-proto') !== 'https')
    return null;
  const https = new URL(`https://${host}`);
  const trusted = httpsHosts.some((name) => name.toLowerCase() === https.hostname);
  if (!trusted || origin !== https.origin) return null;
  const client = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim();
  return { clientAddress: client || 'proxy' };
}

function minuteBudget(limit: number) {
  const seen = new Map<string, number[]>();
  return (key: string, now: number) => {
    for (const [name, times] of seen)
      if (times.every((at) => now - at >= MINUTE)) seen.delete(name);
    const recent = (seen.get(key) ?? []).filter((at) => now - at < MINUTE);
    if (recent.length >= limit) return false;
    seen.set(key, [...recent, now]);
    return true;
  };
}

async function readBody<T>(req: Request, schema: z.ZodType<T>): Promise<T | null> {
  const text = await readBoundedText(req);
  try {
    const parsed = schema.safeParse(text ? JSON.parse(text) : null);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function createJoinRoute({ db, now, port, httpsHosts, authenticate }: JoinRouteDeps) {
  const pollBudget = minuteBudget(POLLS_PER_MINUTE);
  const completeBudget = minuteBudget(COMPLETIONS_PER_MINUTE);
  const paths = [
    '/join/request',
    '/join/status',
    '/join/pending',
    '/join/approve',
    '/join/complete',
  ];

  return async (req: Request, remoteAddress: string | null): Promise<Response | null> => {
    const path = new URL(req.url).pathname;
    if (req.method !== 'POST' || !paths.includes(path)) return null;
    const transport = judgeJoinTransport(req, remoteAddress, port(), httpsHosts());
    if (!transport) return answer(403, { error: 'transport_refused' });

    if (path === '/join/request') {
      const body = await readBody(req, CreateBody);
      if (!body) return answer(400, { error: 'invalid_request' });
      const at = now();
      const made = await db.call(
        browserJoinWrites,
        'create',
        body.browserKey,
        transport.clientAddress,
        body.browser ?? 'Browser',
        at
      );
      if (made.ok) return answer(200, { ...made, now: at });
      return answer(made.reason === 'first_device' ? 409 : 429, { error: made.reason });
    }

    if (path === '/join/status') {
      const body = await readBody(req, StatusBody);
      if (!body) return answer(400, { error: 'invalid_request' });
      const row = await db.call(pairingRequestReads, 'joinRow', body.requestId);
      const signed =
        row?.phoneKey &&
        row.bindNonce &&
        verifyJoinPoll(row.phoneKey, row.id, row.bindNonce, body.signature);
      if (!row || !signed) return answer(404, { error: 'not_found' });
      if (!pollBudget(row.id, now())) return answer(429, { error: 'poll_rate_limited' });
      const state = pairingRequestState(row, now());
      return answer(200, {
        state: state === 'bound' ? 'pending' : state,
        expiresAt: row.expiresAt,
      });
    }

    if (path === '/join/pending') {
      const identity = await authenticate(req, remoteAddress);
      const synthetic = /^(local-rpc|agent-read):/.test(identity?.deviceId ?? '');
      if (identity?.kind !== 'human' || synthetic) return answer(403, { error: 'not_allowed' });
      const at = now();
      return answer(200, {
        now: at,
        requests: await db.call(pairingRequestReads, 'pendingJoins', at),
      });
    }

    if (path === '/join/approve') {
      const identity = await authenticate(req, remoteAddress);
      if (identity?.kind !== 'human') return answer(403, { error: 'not_allowed' });
      const body = await readBody(req, ApproveBody);
      if (!body) return answer(400, { error: 'invalid_request' });
      const outcome = await db.call(
        browserJoinWrites,
        'approve',
        body.requestId,
        identity.deviceId,
        body.code,
        now()
      );
      return outcome === 'approved' ? answer(200, { ok: true }) : answer(403, { error: outcome });
    }

    if (!completeBudget('all', now())) return answer(429, { error: 'join_rate_limited' });
    const body = await readBody(req, CompleteBody);
    if (!body) return answer(400, { error: 'invalid_request' });
    const done = await db.call(
      browserJoinWrites,
      'complete',
      body.requestId,
      body.secret,
      body.signature,
      now()
    );
    if (!done.ok) return answer(done.reason === 'not_found' ? 404 : 403, { error: done.reason });
    return answerPaired(req, {
      device: { id: done.deviceId, kind: 'human' },
      credential: done.credential,
    });
  };
}
