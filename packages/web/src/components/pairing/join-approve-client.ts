import superpipe, { type PipelineAPI } from 'superpipe';

export type JoinRequest = {
  requestId: string;
  browser: string;
  address: string;
  expiresAt: number;
};
export type JoinListing =
  | { kind: 'list'; requests: JoinRequest[] }
  | { kind: 'not_paired' }
  | { kind: 'refused' };
export type JoinApproveOutcome = 'approved' | 'denied' | 'gone' | 'not_paired' | 'failed';

type Reply = {
  status: number;
  body: { now?: number; requests?: JoinRequest[]; error?: string };
};

const postJoin = async (path: string, body: object): Promise<Reply> => {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!response) return { status: 0, body: {} };
  return {
    status: response.status,
    body: await response.json().catch(() => ({})),
  };
};

export function toJoinListing(reply: Reply, now: number): JoinListing | null {
  if (reply.status === 403)
    return { kind: reply.body.error === 'transport_refused' ? 'refused' : 'not_paired' };
  const { requests, now: daemonNow } = reply.body;
  if (reply.status !== 200 || !Array.isArray(requests) || typeof daemonNow !== 'number')
    return null;
  const offset = now - daemonNow;
  return {
    kind: 'list',
    requests: requests.map((r) => ({ ...r, expiresAt: r.expiresAt + offset })),
  };
}

export function toJoinApproveOutcome(reply: Reply): JoinApproveOutcome {
  if (reply.status === 200) return 'approved';
  if (reply.status !== 403) return 'failed';
  if (reply.body.error === 'denied') return 'denied';
  if (reply.body.error === 'not_pending') return 'gone';
  return reply.body.error === 'not_allowed' ? 'not_paired' : 'failed';
}

export function timeLeft(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} left`;
}

export const readJoinRequests = (superpipe({})('read-join-requests') as PipelineAPI)
  .input(['now'])
  .pipe(() => postJoin('/join/pending', {}), 'now', 'reply')
  .pipe(toJoinListing, ['reply', 'now'], 'listing')
  .endAsync('listing') as (now: number) => Promise<JoinListing | null>;

export const approveJoinRequest = (superpipe({})('approve-join-request') as PipelineAPI)
  .input(['requestId', 'code'])
  .pipe(
    (requestId: string, code: string) => postJoin('/join/approve', { requestId, code }),
    ['requestId', 'code'],
    'reply'
  )
  .pipe(toJoinApproveOutcome, 'reply', 'outcome')
  .endAsync('outcome') as (requestId: string, code: string) => Promise<JoinApproveOutcome>;
