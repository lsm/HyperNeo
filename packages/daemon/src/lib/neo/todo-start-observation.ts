import type { WorkRef } from '../drivers/types.ts';
import type {
  RecoveredStart,
  TodoStartRecovery,
} from '../../storage/repositories/neo-todo-start-recovery.ts';
import { FindWorkResultSchema } from '../drivers/find-operation.ts';
import { ReadWorkInputSchema, ReadWorkResultSchema } from '../drivers/read-operation.ts';
import { workInputWindowIsFull } from '../drivers/work-messages.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import {
  messageOpening,
  readDriverIdentity,
  readDriverInputs,
  readDriverLive,
} from './driver-work.ts';

export const todoDispatchMarker = (id: string, claimedAt: number) =>
  `Todo dispatch: ${id}/${claimedAt}`;

type Observation = { value: RecoveredStart | null } | { reason: null };
type Read = (name: string, input: Record<string, unknown>) => Promise<OperationOutcome>;

async function readExactInput(ref: WorkRef, marker: string, read: Read) {
  const input = ReadWorkInputSchema.safeParse({
    sessionId: ref.id,
    daemon: ref.daemon,
    input: { adapter: ref.adapter, marker },
  });
  if (!input.success) return;
  const outcome = await read('work.read', input.data);
  const result = ReadWorkResultSchema.safeParse(
    outcome.kind === 'completed' ? outcome.value : null
  );
  if (!result.success || !result.data.ok) return;
  return result.data.value.turns.find(
    ({ role, text }) => role === 'user' && (text === marker || text.startsWith(`${marker}\n`))
  );
}

async function observeInput(
  ref: WorkRef,
  { todo, claimedAt, input }: TodoStartRecovery,
  known: boolean,
  read: Read
): Promise<Observation> {
  const since = ref.daemon ? undefined : Math.max(0, claimedAt - 1);
  const outcome = await read('work.status', { ref, ...(since === undefined ? {} : { since }) });
  const inputs = readDriverInputs(outcome);
  const live = readDriverLive(outcome);
  const full = inputs !== null && workInputWindowIsFull(inputs, since);
  const opening = input && messageOpening(input.message);
  const marker = todoDispatchMarker(todo.id, claimedAt);
  const landed =
    inputs?.find(
      ({ at, text }) =>
        text.includes(marker) ||
        (!ref.daemon && at >= claimedAt && (opening ? text.includes(opening) : known))
    ) ?? (!inputs || full || ref.daemon ? await readExactInput(ref, marker, read) : undefined);
  if (landed)
    return {
      value: {
        ref,
        startedAt: ref.daemon ? claimedAt : landed.at,
        link: live?.link,
        ...readDriverIdentity(outcome),
      },
    };
  return !inputs ||
    full ||
    !live ||
    live.status === 'queued' ||
    (known && live.status === 'running')
    ? { reason: null }
    : { value: null };
}

export async function observeTodoStart(
  candidate: TodoStartRecovery,
  read: Read
): Promise<Observation> {
  const { target, claimedAt, input } = candidate;
  const delivery = input?.outcome;
  if (input && delivery && 'ref' in delivery)
    return {
      value: {
        ...delivery,
        sent: {
          inputBefore: claimedAt - 1,
          opening: messageOpening(input.message),
          receipt: delivery.receipt,
          delivery: delivery.delivery,
        },
      },
    };
  if (delivery?.notSent) return { value: null };
  const attempted =
    input?.target.verb === 'send' || input?.target.verb === 'start' ? input.target : target;
  if (attempted.verb === 'send') return observeInput(attempted.ref, candidate, true, read);
  const daemon = attempted.place?.daemon;
  let cursor: string | undefined;
  const seen = new Set<string>();
  let pending = false;
  do {
    const found = await read('work.find', {
      adapters: [attempted.adapter],
      ...(daemon ? { daemon } : { localOnly: true }),
      includeClosed: true,
      since: daemon ? 0 : claimedAt,
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
    const result = FindWorkResultSchema.safeParse(found.kind === 'completed' ? found.value : null);
    if (!result.success) return { reason: null };
    pending ||= result.data.unreachable.length > 0;
    for (const { ref } of result.data.places.flatMap(({ work }) => work)) {
      if (ref.adapter !== attempted.adapter || ref.daemon !== daemon) continue;
      const observation = await observeInput(ref, candidate, false, read);
      if ('reason' in observation) pending = true;
      else if (observation.value) return observation;
    }
    cursor = result.data.more ? result.data.cursor : undefined;
    if (result.data.more && (!cursor || seen.has(cursor))) return { reason: null };
    if (cursor) seen.add(cursor);
  } while (cursor);
  return pending ? { reason: null } : { value: null };
}
