import type { Job } from '../../storage/repositories/job-queue-repository.ts';
import { jobQueueWrites } from '../../storage/repositories/job-queue-repository.ts';
import {
  neoFrontInputReads,
  neoFrontInputWrites,
} from '../../storage/repositories/neo-front-input-worker.ts';
import { handOffToNeo } from './front-handoff.ts';
import type { NeoService } from './service.ts';

const SETTLEMENT_TIMEOUT_MS = 30 * 60_000;

export async function settleConvoInput(
  service: NeoService,
  job: Job,
  conversationId: string,
  sessionId: string,
  messageId: string,
  failure?: 'delivery' | 'superseded'
) {
  const owner = await service.db.gateway.call(neoFrontInputReads, 'get', conversationId, messageId);
  if (owner?.owner === 'neo') return { delivered: true, outcome: 'handed_off' };
  const ask = await service.asks.read('find', conversationId, messageId);
  if (!ask) return { delivered: false };
  const sendStatus = (id: string) =>
    service.db.gateway.call(neoFrontInputReads, 'sendStatus', ask.askOrigin.sessionId, id);
  const status = await sendStatus(messageId);
  if (status === 'consumed') return { delivered: true, outcome: 'handed_off' };
  const deadline = Date.parse(ask.createdAt) + SETTLEMENT_TIMEOUT_MS;
  const pending = async () => {
    const now = Date.now();
    await service.db.gateway.call(
      jobQueueWrites,
      'requeue',
      job.id,
      now < deadline ? Math.min(now + 1000, deadline) : now + 60_000,
      job.claimToken
    );
    return { delivered: false, pending: true };
  };
  if ((failure === 'superseded' && Date.now() < deadline) || (status && status !== 'failed'))
    return pending();
  const terminal =
    (await service.db.gateway.call(
      neoFrontInputReads,
      'terminal',
      conversationId,
      sessionId,
      messageId
    )) ??
    (failure === 'delivery' || status === 'failed' || Date.now() >= deadline
      ? { messageIds: [messageId] }
      : null);
  if (!terminal) return pending();
  const deliveries = await Promise.all(
    terminal.messageIds.map(async (id) => ({
      id,
      status: id === messageId ? status : await sendStatus(id),
    }))
  );
  if (deliveries.some(({ status }) => status && status !== 'consumed' && status !== 'failed'))
    return pending();
  const ids = deliveries.filter(({ status }) => status !== 'consumed').map(({ id }) => id);
  if (!ids.length) return { delivered: true, outcome: 'handed_off' };
  const open: string[] = [];
  for (const id of ids) {
    const input = await service.db.gateway.call(neoFrontInputReads, 'get', conversationId, id);
    if (input?.owner === 'neo') continue;
    open.push(id);
  }
  const markFailed = (id: string, origin: string) =>
    service.db.gateway.call(
      neoFrontInputWrites,
      'failSettled',
      conversationId,
      sessionId,
      id,
      origin
    );
  const handOff = async (id: string) => {
    const openAsk = id === messageId ? ask : await service.asks.read('find', conversationId, id);
    if (!openAsk) return 'settled' as const;
    const origin = openAsk.askOrigin.sessionId;
    if (!service.db.getSession(origin)) return markFailed(id, origin);
    const reserved = await handOffToNeo(service, conversationId, openAsk, id);
    if (reserved === 'reserved') return 'handed_off' as const;
    if (reserved === 'stale') return 'stale' as const;
    return markFailed(id, origin);
  };
  let self = 'failed';
  let contended = false;
  for (const id of open) {
    const outcome = await handOff(id);
    if (outcome === 'stale') contended = true;
    if (id === messageId) self = outcome;
  }
  if (contended) return pending();
  return { delivered: true, outcome: self === 'handed_off' ? 'handed_off' : 'failed' };
}
