import type { WorkRef } from '../drivers/types.ts';
import type {
  RecoveredStart,
  TodoStartRecovery,
} from '../../storage/repositories/neo-todo-start-recovery.ts';
import { FindWorkResultSchema } from '../drivers/find-operation.ts';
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

function observeInput(
  ref: WorkRef,
  outcome: OperationOutcome,
  { todo, claimedAt, input }: TodoStartRecovery,
  known: boolean
): Observation {
  const inputs = readDriverInputs(outcome);
  const live = readDriverLive(outcome);
  if (!inputs || !live) return { reason: null };
  const opening = input && messageOpening(input.message);
  const marker = todoDispatchMarker(todo.id, claimedAt);
  const landed = inputs.find(
    ({ at, text }) =>
      at >= claimedAt && (text.includes(marker) || (opening ? text.includes(opening) : known))
  );
  if (landed)
    return {
      value: { ref, startedAt: landed.at, link: live.link, ...readDriverIdentity(outcome) },
    };
  return live.status === 'queued' || (known && live.status === 'running')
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
  const readInput = async (ref: WorkRef, known: boolean) =>
    observeInput(
      ref,
      await read('work.status', { ref, since: Math.max(0, claimedAt - 1) }),
      candidate,
      known
    );
  if (attempted.verb === 'send') return readInput(attempted.ref, true);
  const daemon = attempted.place?.daemon;
  const found = await read('work.find', {
    adapters: [attempted.adapter],
    ...(daemon ? { daemon } : { localOnly: true }),
    includeClosed: true,
    since: claimedAt,
    limit: 50,
  });
  const result = FindWorkResultSchema.safeParse(found.kind === 'completed' ? found.value : null);
  if (!result.success) return { reason: null };
  let pending = result.data.more || result.data.unreachable.length > 0;
  for (const { work } of result.data.places) {
    for (const { ref, lastActivityAt } of work) {
      if (ref.adapter !== attempted.adapter || ref.daemon !== daemon || lastActivityAt < claimedAt)
        continue;
      const observation = await readInput(ref, false);
      if ('reason' in observation) pending = true;
      else if (observation.value) return observation;
    }
  }
  return pending ? { reason: null } : { value: null };
}
