import type { SpaceLongHorizonAgent } from '@hyperneo/shared';
import type { SpaceLongHorizonAgentRepository } from '../storage/space-long-horizon-agent-repository.ts';

export interface RetireRemovedPresetAgentsDeps {
  agentRepo: Pick<SpaceLongHorizonAgentRepository, 'listBySpaceId' | 'delete'>;
  hasLinkedState: (agentId: string) => boolean;
  referencedAgentIds: ReadonlySet<string>;
  isPristineRetiredRow: (agent: SpaceLongHorizonAgent) => boolean;
}

export function retireRemovedPresetAgents(
  spaceId: string,
  deps: RetireRemovedPresetAgentsDeps
): string[] {
  const retired: string[] = [];
  for (const agent of deps.agentRepo.listBySpaceId(spaceId)) {
    if (!deps.isPristineRetiredRow(agent)) continue;
    if (deps.referencedAgentIds.has(agent.id)) continue;
    if (deps.hasLinkedState(agent.id)) continue;
    try {
      deps.agentRepo.delete(agent.id);
      retired.push(agent.displayName);
    } catch {}
  }
  return retired;
}
