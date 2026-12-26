import type { Session, SessionMetadata, SpaceLongHorizonAgent } from '@hyperneo/shared';
import type { CloneCascadeDependencies } from '../../../daemon/src/lib/session/clone-cascade.ts';

export interface FlattenedCloneAgentDependencies {
  readonly agentOwning: (sessionId: string) => SpaceLongHorizonAgent | null;
  readonly listAgents: (spaceId: string) => SpaceLongHorizonAgent[];
  readonly nameAgent: (
    agents: readonly SpaceLongHorizonAgent[],
    title: string
  ) => { handle: string; displayName: string };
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

export function createFlattenedCloneAgent(
  deps: FlattenedCloneAgentDependencies
): NonNullable<CloneCascadeDependencies['beforeDetach']> {
  return async (parentId: string, child: Session) => {
    const owner = deps.agentOwning(parentId);
    if (!owner) return;
    const { handle, displayName } = deps.nameAgent(deps.listAgents(owner.spaceId), child.title);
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
