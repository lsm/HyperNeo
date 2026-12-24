import {
  canonicalThinkingFields,
  storedThinking,
} from '../../../daemon/src/lib/thinking-level-write.ts';
import type { SpaceWorkflow } from '@hyperneo/shared';

export function workflowWithCanonicalThinking(workflow: SpaceWorkflow): SpaceWorkflow {
  return {
    ...workflow,
    nodes: workflow.nodes.map((node) => ({
      ...node,
      agents: node.agents.map((agent) => canonicalThinkingFields(agent, storedThinking)),
    })),
    ...(workflow.templateSnapshots && {
      templateSnapshots: Object.fromEntries(
        Object.entries(workflow.templateSnapshots).map(([key, snapshot]) => [
          key,
          canonicalThinkingFields(snapshot, storedThinking),
        ])
      ),
    }),
  };
}

export function stableVersionTimestamp(versionHash: string): number {
  let h = 0;
  for (let i = 0; i < versionHash.length; i++) {
    h = (Math.imul(31, h) + versionHash.charCodeAt(i)) | 0;
  }
  return h;
}
