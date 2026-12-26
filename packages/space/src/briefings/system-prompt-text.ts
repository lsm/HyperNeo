import type { AgentSession } from '../../../daemon/src/lib/agent/agent-session.ts';
import type { SessionScopeResolver } from '../runtime/space-scope-resolver.ts';
import { assembleSessionBriefing } from './assemble-session-briefing.ts';
import type { AuthoredCapabilityContribution } from './contribution.ts';
import { operationsCapabilityContribution } from './door-briefing.ts';

export async function sessionOperationsContribution(
  session: AgentSession
): Promise<AuthoredCapabilityContribution> {
  return operationsCapabilityContribution(
    await session.getOperationMcpServer(),
    session.resolveOperationRegistry(),
    { ...session.operationCallerIdentity(), source: 'mcp' }
  );
}

export function createSpaceSystemPromptText(
  resolveScope: SessionScopeResolver,
  attachedCapabilities: (session: AgentSession) => readonly AuthoredCapabilityContribution[]
) {
  return async (session: AgentSession): Promise<string | undefined> => {
    const scope = resolveScope(session.session.id);
    if (!scope) return undefined;
    return assembleSessionBriefing({
      scope: [scope],
      capabilities: [
        await sessionOperationsContribution(session),
        ...attachedCapabilities(session),
      ],
    }).text;
  };
}
