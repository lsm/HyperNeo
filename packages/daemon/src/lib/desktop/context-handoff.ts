import type { Session } from '@hyperneo/shared';
import { isOxapHarness } from '@hyperneo/shared/types/oxap-harnesses';
import superpipe, { type PipelineAPI, type Result } from 'superpipe';
import { z } from 'zod';
import type { AgentSession } from '../agent/agent-session.ts';
import { workStartedSessionReads } from '../../storage/repositories/work-started-sessions-worker.ts';
import { desktopContextHandoffReads } from '../../storage/repositories/desktop-context-handoff-worker.ts';
import type { Database } from '../../storage/index.ts';
import { invokeOperation } from '../operations/invoke.ts';
import {
  defineOperation,
  type OperationCaller,
  type OperationRegistry,
} from '../operations/registry.ts';

const Input = z.object({ note: z.string().trim().min(1).max(4_000) });
const Output = z.discriminatedUnion('accepted', [
  z.object({ accepted: z.literal(true), message: z.string() }),
  z.object({ accepted: z.literal(false), reason: z.string() }),
]);
type Outcome = z.infer<typeof Output>;

export function supportsDesktopHandoff(session: Session): boolean {
  return session.config.toolProfile === 'desktop' && !isOxapHarness(session.config.harness);
}

export function formatHandoff(brief: string, note: string): string {
  return [
    brief,
    '## Handoff from your earlier context',
    note,
    'Take a screenshot first and check whether your last action finished.',
  ].join('\n\n');
}

const ROOM_LEFT =
  'This context still has room, so do not hand off. If you are waiting for something, end your turn now; a new message will wake you.';
const STALLED =
  'Handoffs are repeating with no new message and no desktop action. Do not hand off again. End your turn now and wait for a new message.';
const UNREPORTED =
  'Neo could not be told. Send `report` with kind blocked saying handoffs are repeating, then end your turn.';
const STALL_REPORT =
  'The desktop worker kept handing off to fresh contexts with no new message and no action beyond looking. HyperNeo stopped it; it stays idle until it gets a message.';
const Delivered = z.object({
  kind: z.literal('completed'),
  value: z.object({ kind: z.enum(['accepted', 'recorded']) }),
});

export function gateContextNearlyFull(live: AgentSession): Result<AgentSession, Outcome> {
  const budget = live.desktopContextBudget;
  return budget?.noticed || budget?.gated
    ? { value: live }
    : { reason: { accepted: false, reason: ROOM_LEFT } };
}

export function createContextHandoffOperation(
  db: Database,
  getLive: (id: string) => AgentSession | null,
  operations: () => OperationRegistry
) {
  const gateProgress = async (
    live: AgentSession,
    caller: OperationCaller
  ): Promise<Result<AgentSession, Outcome>> => {
    const stall = await db.gateway.call(desktopContextHandoffReads, 'readStall', {
      sessionId: live.getSessionData().id,
    });
    if (!stall) return { value: live };
    const sent =
      stall.target &&
      (await invokeOperation(
        operations(),
        'message.send',
        {
          to: stall.target.to,
          kind: 'blocked',
          text: STALL_REPORT,
          idempotencyKey: `handoff-stall:${stall.key}`,
        },
        caller
      ));
    const unreported = stall.target && !Delivered.safeParse(sent).success;
    return { reason: { accepted: false, reason: unreported ? UNREPORTED : STALLED } };
  };
  const forbidden = {
    reason: { accepted: false, reason: 'Only a started desktop worker can hand off.' } as const,
  };
  const admit = (caller: OperationCaller): Result<AgentSession, Outcome> => {
    const live = caller.source === 'mcp' && caller.sessionId ? getLive(caller.sessionId) : null;
    return live && supportsDesktopHandoff(live.getSessionData()) ? { value: live } : forbidden;
  };

  const execute = (superpipe({})('context.self.handoff') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admit, 'caller', 'result:outcome')
    .pipe(
      async (live: AgentSession): Promise<Result<AgentSession, Outcome>> =>
        (await db.gateway.call(workStartedSessionReads, 'trustedWorker', {
          adapter: 'hyperneo',
          id: live.getSessionData().id,
        }))
          ? { value: live }
          : forbidden,
      'outcome',
      'result:outcome'
    )
    .pipe(gateContextNearlyFull, 'outcome', 'result:outcome')
    .pipe(gateProgress, ['outcome', 'caller'], 'result:outcome')
    .pipe(
      (live: AgentSession, { note }: z.infer<typeof Input>) => live.saveDesktopHandoff(note),
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof Input>,
    caller: OperationCaller
  ) => Promise<Outcome>;

  return defineOperation({
    name: 'context.self.handoff',
    description: 'Save a handoff note with the task, progress and next step, then end your turn.',
    inputSchema: Input,
    resultSchema: Output,
    policy: { safetyClass: 'mutate', roles: ['direct_task_worker', 'long_term_agent'] },
    execute,
  });
}
