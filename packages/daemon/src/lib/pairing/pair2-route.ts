import { z } from 'zod';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { readBoundedText } from './pair-route.ts';
import {
  pairingRequestReads,
  pairingRequestWrites,
} from '../../storage/repositories/pairing-request-repository.ts';
import { pairingStateReads } from '../../storage/repositories/pairing-state-read.ts';
import type { PairingLimiter } from './pairing-limiter.ts';
import type { RelayInvitationIssuer } from '../relay/relay-enrollment.ts';
import type { RelayQrPeer } from '../../storage/repositories/relay-qr-repository.ts';
import { pairingAttempt } from './pair-request.ts';

export interface Pair2Identity {
  deviceId: string;
  kind: 'human' | 'relay' | 'daemon' | 'agent';
}

export interface Pair2RouteDeps {
  readonly db: DbGateway;
  readonly limiter: PairingLimiter;
  readonly now: () => number;
  readonly relayInvitation?: (
    req: Request,
    peer: string | null
  ) => RelayInvitationIssuer | undefined;
  readonly authenticate: (
    req: Request,
    remoteAddress: string | null
  ) => Promise<Pair2Identity | null>;
}

const BindBody = z.object({
  ticket: z.string().trim().min(16).max(80),
  phoneKey: z.string().trim().min(16).max(80),
  name: z.string().trim().min(1).max(80).optional(),
});
const RequestBody = z.object({
  requestId: z.string().trim().min(8).max(80),
});
const CompleteBody = RequestBody.extend({
  phoneKey: z.string().trim().min(16).max(80),
  signature: z.string().trim().min(16).max(200),
  attempt: pairingAttempt,
});
const JoinCancelBody = RequestBody.extend({
  signature: z.string().trim().min(16).max(200),
}).strict();

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

async function readJson(req: Request): Promise<unknown | null> {
  const text = await readBoundedText(req);
  if (text === null) return null;
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return null;
  }
}

export function createPair2Route({
  db,
  limiter,
  now,
  authenticate,
  relayInvitation,
}: Pair2RouteDeps) {
  const admitHuman = async (req: Request, remoteAddress: string | null) => {
    const identity = await authenticate(req, remoteAddress);
    return identity?.kind === 'human' ? identity : null;
  };

  const mayApprove = async (req: Request, remoteAddress: string | null) => {
    const identity = await admitHuman(req, remoteAddress);
    if (!identity) return null;
    const synthetic =
      identity.deviceId.startsWith('local-rpc:') || identity.deviceId.startsWith('agent-read:');
    if (synthetic) return null;
    const active = await db.call(pairingStateReads, 'isActiveDevice', identity.deviceId);
    return active ? identity : null;
  };

  return async (
    req: Request,
    remoteAddress: string | null = null,
    peer?: RelayQrPeer
  ): Promise<Response> => {
    const url = new URL(req.url);
    const admitted = limiter.admit(now());
    if (!admitted.ok) {
      return answer(429, { error: admitted.error, retryAfterMs: admitted.retryAfterMs });
    }

    if (url.pathname === '/pair2/status' && req.method === 'GET') {
      const status = await db.call(
        pairingRequestReads,
        'requestStatus',
        url.searchParams.get('requestId') ?? '',
        now(),
        peer
      );
      return status ? answer(200, status) : answer(404, { error: 'not_found' });
    }

    if (url.pathname === '/pair2/pending' && req.method === 'GET') {
      const identity = await mayApprove(req, remoteAddress);
      if (!identity) return answer(403, { error: 'not_allowed' });
      return answer(200, {
        requests: await db.call(
          pairingRequestReads,
          'pendingForApproval',
          now(),
          peer ? url.searchParams.get('after') : null
        ),
      });
    }
    const knownPath = [
      '/pair2/bind',
      '/pair2/request',
      '/pair2/approve',
      '/pair2/deny',
      '/pair2/cancel',
      '/pair2/complete',
    ].includes(url.pathname);
    if (!knownPath) return answer(404, { error: 'not_found' });
    if (req.method !== 'POST') return answer(405, { error: 'method_not_allowed' });

    if (url.pathname === '/pair2/bind') {
      const parsed = BindBody.safeParse(await readJson(req));
      if (!parsed.success) {
        limiter.fail(now());
        return answer(400, { error: 'invalid_request' });
      }
      const bound = await db.call(
        pairingRequestWrites,
        'bindTicket',
        parsed.data.ticket,
        parsed.data.phoneKey,
        parsed.data.name ?? null,
        now(),
        peer
      );
      if (!bound.ok) {
        limiter.fail(now());
        return answer(403, { error: 'ticket_unusable' });
      }
      return answer(200, bound);
    }

    if (url.pathname === '/pair2/request') {
      const identity = await admitHuman(req, remoteAddress);
      if (!identity) return answer(403, { error: 'not_allowed' });
      const relayOnly = url.searchParams.get('relayOnly') === '1';
      const issue = relayInvitation?.(req, remoteAddress);
      if (relayOnly && !issue) return answer(404, { error: 'relay_unavailable' });
      const ticket = await db.call(pairingRequestWrites, 'createRequest', now());
      const relay = await issue?.({ requestId: ticket.requestId }).catch(() => undefined);
      if (relayOnly && !relay) {
        await db.call(pairingRequestWrites, 'cancelRequest', ticket.requestId, now());
        return answer(404, { error: 'relay_unavailable' });
      }
      return answer(200, relay ? { ...ticket, relay } : ticket);
    }

    const body = await readJson(req);
    const parsed = (url.pathname === '/pair2/complete' ? CompleteBody : RequestBody).safeParse(
      body
    );
    if (!parsed.success) {
      limiter.fail(now());
      return answer(400, { error: 'invalid_request' });
    }

    if (url.pathname === '/pair2/approve') {
      const identity = await mayApprove(req, remoteAddress);
      if (!identity) return answer(403, { error: 'not_allowed' });
      const outcome = await db.call(
        pairingRequestWrites,
        'approveRequest',
        parsed.data.requestId,
        identity.deviceId,
        now()
      );
      return outcome === 'approved' ? answer(200, { ok: true }) : answer(403, { error: outcome });
    }

    if (url.pathname === '/pair2/deny') {
      const identity = await admitHuman(req, remoteAddress);
      if (!identity) return answer(403, { error: 'not_allowed' });
      return (await db.call(pairingRequestWrites, 'denyRequest', parsed.data.requestId, now()))
        ? answer(200, { ok: true })
        : answer(403, { error: 'not_pending' });
    }

    if (url.pathname === '/pair2/cancel') {
      const join = JoinCancelBody.safeParse(body);
      if (join.success) {
        if (await admitHuman(req, remoteAddress))
          return answer(403, { error: 'signed_request_with_approver_credential' });
        const outcome = await db.call(
          pairingRequestWrites,
          'cancelBoundRequest',
          join.data.requestId,
          join.data.signature,
          now(),
          peer
        );
        if (outcome === 'cancelled') return answer(200, { ok: true });
        return outcome === 'granted'
          ? answer(409, { error: 'granted' })
          : answer(403, { error: 'not_pending' });
      }
      const approver = RequestBody.strict().safeParse(body);
      if (!approver.success) {
        limiter.fail(now());
        return answer(400, { error: 'invalid_request' });
      }
      const identity = await admitHuman(req, remoteAddress);
      if (!identity) return answer(403, { error: 'not_allowed' });
      return (await db.call(pairingRequestWrites, 'cancelRequest', approver.data.requestId, now()))
        ? answer(200, { ok: true })
        : answer(403, { error: 'not_pending' });
    }

    if (url.pathname === '/pair2/complete') {
      const body = parsed.data as z.infer<typeof CompleteBody>;
      const outcome = await db.call(
        pairingRequestWrites,
        'completeRequest',
        body.requestId,
        body.phoneKey,
        body.signature,
        now(),
        peer,
        body.attempt
      );
      if (outcome.ok) return answer(200, outcome);
      if (outcome.reason === 'used') return answer(409, { error: outcome.reason });
      if (outcome.reason !== 'not_approved') limiter.fail(now());
      return answer(403, { error: outcome.reason });
    }

    return answer(404, { error: 'not_found' });
  };
}
