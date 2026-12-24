import { AGENT_DEFAULT_INSTRUCTIONS, fillPrompt } from '@hyperneo/prompts';
import type {
  AgentModelPoolEntry,
  CreateSpaceAgentTemplateParams,
  SettingSource,
  SpaceAgentAutonomyLevel,
  Thinking,
} from '@hyperneo/shared';
import { slugifyWithinLimit } from '../../../daemon/src/lib/agents/slug.ts';

export interface AgentTemplateDerivationSource {
  displayName: string;
  handle: string | null;
  description: string | null;
  instructions: string;
  model: string | null;
  provider: string | null;
  thinkingLevel: string | null;
  settingSources: SettingSource[] | null;
  tools: string[] | null;
  modelPool: AgentModelPoolEntry[] | null;
  autonomyLevel: number | null;
}

export interface DeriveAgentTemplateOptions {
  key: string;
  emptyInstructions?: string;
}

export function deriveAgentTemplate(
  source: AgentTemplateDerivationSource,
  options: DeriveAgentTemplateOptions
): CreateSpaceAgentTemplateParams {
  const emptyInstructions =
    options.emptyInstructions ??
    fillPrompt(AGENT_DEFAULT_INSTRUCTIONS, { name: source.displayName });
  return {
    key: options.key,
    handle: slugifyWithinLimit(source.handle?.trim() || source.displayName),
    displayName: source.displayName,
    description: source.description ?? '',
    instructions: source.instructions || emptyInstructions,
    suggestedAutonomyLevel: clampAutonomyLevel(source.autonomyLevel),
    model: source.model,
    provider: source.provider,
    modelPool: source.modelPool,
    thinkingLevel: source.thinkingLevel as Thinking | null,
    settingSources: source.settingSources,
    tools: source.tools,
  };
}

function clampAutonomyLevel(level: number | null): SpaceAgentAutonomyLevel {
  if (level != null && Number.isInteger(level) && level >= 1 && level <= 5) {
    return level as SpaceAgentAutonomyLevel;
  }
  return 2;
}
