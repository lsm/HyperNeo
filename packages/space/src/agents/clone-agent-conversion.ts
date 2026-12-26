import type { SessionMetadata, SpaceLongHorizonAgent } from '@hyperneo/shared';
import type { BeforeCloneDetach } from '../../../daemon/src/lib/session/clone-cascade.ts';
import { nameClonedAgent } from './agent-identity.ts';

interface CloneAgentConversionDependencies {
  readonly agentOwning: (sessionId: string) => SpaceLongHorizonAgent | null;
  readonly listAgents: (spaceId: string) => SpaceLongHorizonAgent[];
  readonly createAgent: (
    params: Pick<
      SpaceLongHorizonAgent,
      | 'spaceId'
      | 'handle'
      | 'displayName'
      | 'sessionId'
      | 'instructions'
      | 'autonomyLevel'
      | 'model'
      | 'thinkingLevel'
      | 'provider'
      | 'settingSources'
      | 'toolPermissions'
    >
  ) => SpaceLongHorizonAgent;
  readonly stampProvenance: (
    sessionId: string,
    provenance: NonNullable<SessionMetadata['promptProvenance']>
  ) => Promise<void>;
}

export function createCloneAgentConversion(
  deps: CloneAgentConversionDependencies
): BeforeCloneDetach {
  return async (parentId, child) => {
    const owner = deps.agentOwning(parentId);
    if (!owner) return;
    const { handle, displayName } = nameClonedAgent(deps.listAgents(owner.spaceId), child.title);
    const agent = deps.createAgent({
      spaceId: owner.spaceId,
      handle,
      displayName,
      sessionId: child.id,
      instructions: owner.instructions,
      autonomyLevel: owner.autonomyLevel,
      model: owner.model,
      thinkingLevel: owner.thinkingLevel,
      provider: owner.provider,
      settingSources: owner.settingSources,
      toolPermissions: owner.toolPermissions,
    });
    await deps.stampProvenance(child.id, {
      source: 'flattened_clone',
      hash: agent.id,
      agentId: agent.id,
      agentName: agent.handle,
    });
  };
}
