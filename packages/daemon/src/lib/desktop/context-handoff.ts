import type { Session } from '@hyperneo/shared';
import { isOxapHarness } from '@hyperneo/shared/types/oxap-harnesses';
import superpipe, { type PipelineAPI, type Result } from 'superpipe';
import { z } from 'zod';
import type { AgentSession } from '../agent/agent-session.ts';
import { workStartedSessionReads } from '../../storage/repositories/work-started-sessions-worker.ts';
import type { Database } from '../../storage/index.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';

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

export function createContextHandoffOperation(
  db: Database,
  getLive: (id: string) => AgentSession | null
) {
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
