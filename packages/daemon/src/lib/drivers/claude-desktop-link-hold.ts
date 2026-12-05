import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { workStartedSessionReads } from '../../storage/repositories/work-started-sessions-worker.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';

const MAX_HOLD_MS = 2 * 60_000;
const HoldInput = z
  .object({
    ref: z.object({ adapter: z.literal('claude-desktop'), id: z.string().min(1) }).strict(),
    until: z.number().int(),
  })
  .strict();
const HoldResult = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: z.enum(['forbidden', 'not_found', 'expired']) }),
]);
type Input = z.infer<typeof HoldInput>;
type Result = z.infer<typeof HoldResult>;
type Reason = Extract<Result, { ok: false }>['reason'];
const refuse = (reason: Reason) => ({ reason: { ok: false as const, reason } });
const holdsByGateway = new WeakMap<DbGateway, Map<string, number>>();

function recordHold(holds: Map<string, number>, input: Input, now: number): Result {
  const until = Math.min(input.until, now + MAX_HOLD_MS);
  if (until <= now) return { ok: false, reason: 'expired' };
  for (const [id, expiry] of holds) if (expiry <= now) holds.delete(id);
  holds.set(input.ref.id, Math.max(holds.get(input.ref.id) ?? 0, until));
  return { ok: true };
}

export async function isClaudeDesktopLinkProtected(gateway: DbGateway, id: string, now: number) {
  return (
    (holdsByGateway.get(gateway)?.get(id) ?? 0) > now ||
    gateway.call(workStartedSessionReads, 'linkedClaudeSession', id, now)
  );
}

export function createClaudeDesktopLinkHoldOperation(gateway: DbGateway) {
  const holds = holdsByGateway.get(gateway) ?? new Map<string, number>();
  holdsByGateway.set(gateway, holds);
  const run = (superpipe({})('work.remoteControl.hold') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: Input, caller: OperationCaller) =>
        caller.source === 'rpc' && caller.device?.kind === 'daemon'
          ? { value: input }
          : refuse('forbidden'),
      ['input', 'caller'],
      'result:outcome'
    )
    .pipe(
      async (input: Input) =>
        (await gateway.call(workStartedSessionReads, 'trustedWorker', input.ref))
          ? { value: input }
          : refuse('not_found'),
      'outcome',
      'result:outcome'
    )
    .pipe((input: Input) => recordHold(holds, input, Date.now()), 'outcome', 'outcome')
    .endAsync('outcome') as (input: Input, caller: OperationCaller) => Promise<Result>;

  return defineOperation({
    name: 'work.remoteControl.hold',
    description:
      'Let a paired daemon briefly protect a linked worker from idle Remote Control shutoff.',
    inputSchema: HoldInput,
    resultSchema: HoldResult,
    policy: { safetyClass: 'mutate', roles: [] },
    execute: run,
  });
}
