import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { browserJoinWrites } from '../../storage/repositories/browser-join-write.ts';
import { pairingRequestReads } from '../../storage/repositories/pairing-request-repository.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { fromDoor } from './pairing-operations.ts';

const Pending = z.object({
  requestId: z.string(),
  browser: z.string().nullable(),
  address: z.string().nullable(),
  expiresAt: z.number(),
});
const Approval = z.object({ requestId: z.uuid(), matchCode: z.string().min(1) }).strict();
const Refused = z.object({ accepted: z.literal(false), reason: z.string() });
const refuse = (reason: string) => ({ accepted: false as const, reason });
const terminalOff = 'Terminal approval is off. Use a paired browser or phone.';
const requireTerminal = (caller: OperationCaller) =>
  fromDoor(caller) &&
  caller.device?.kind === 'human' &&
  caller.device.deviceId.startsWith('local-rpc:')
    ? { value: true }
    : { reason: refuse('Run hyperneo devices approve on the daemon machine.') };

type Outcome = 'approved' | 'denied' | 'not_pending' | 'not_allowed';
const approvalResult = (outcome: Outcome) =>
  outcome === 'approved'
    ? { accepted: true as const }
    : refuse(
        {
          denied: 'The match code did not match. The browser join request was denied.',
          not_pending: 'This browser join request is no longer pending.',
          not_allowed: terminalOff,
        }[outcome]
      );

export function createBrowserJoinOperations(db: DbGateway) {
  const pending = (superpipe({})('device.pair.join.pending') as PipelineAPI)
    .input(['caller'])
    .pipe(requireTerminal, 'caller', 'result:pending')
    .pipe(
      async () => ({ pending: await db.call(pairingRequestReads, 'terminalPendingJoins') }),
      'pending',
      'listed'
    )
    .pipe(
      (listed: { pending: z.infer<typeof Pending>[] | null }) =>
        listed.pending ? { accepted: true, pending: listed.pending } : refuse(terminalOff),
      'listed',
      'pending'
    )
    .endAsync('pending') as (caller: OperationCaller) => Promise<unknown>;

  const approve = (superpipe({})('device.pair.join.approve') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(requireTerminal, 'caller', 'result:approval')
    .pipe(
      (_allowed: true, input: z.infer<typeof Approval>) =>
        db.call(browserJoinWrites, 'approve', input.requestId, 'terminal', input.matchCode),
      ['approval', 'input'],
      'outcome'
    )
    .pipe(approvalResult, 'outcome', 'approval')
    .endAsync('approval') as (
    input: z.infer<typeof Approval>,
    caller: OperationCaller
  ) => Promise<unknown>;

  return [
    defineOperation({
      name: 'device.pair.join.pending',
      description:
        'List pending browser join requests for the local terminal while terminal approval is on. Match codes are never returned.',
      policy: { safetyClass: 'human_only' },
      inputSchema: z.object({}).strict(),
      resultSchema: z.union([
        z.object({ accepted: z.literal(true), pending: z.array(Pending) }),
        Refused,
      ]),
      execute: (_input, caller) => pending(caller),
    }),
    defineOperation({
      name: 'device.pair.join.approve',
      description:
        'Approve a pending browser join from the local terminal with the four-letter code read from the new browser. A wrong code denies the request.',
      policy: { safetyClass: 'human_only' },
      inputSchema: Approval,
      resultSchema: z.union([z.object({ accepted: z.literal(true) }), Refused]),
      execute: (input, caller) => approve(input, caller),
    }),
  ];
}
