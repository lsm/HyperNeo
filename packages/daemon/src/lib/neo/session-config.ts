import type { Session, SessionConfig } from '@hyperneo/shared';
import type { NeoPackSetting } from '@hyperneo/shared/types/neo-snapshot';
import { OPERATIONS_MCP_SERVER_NAME } from '../mcp/built-in-servers.ts';
import type { NeoPackBrief } from './pack-contract.ts';
import { NEO_RESIDENT_FAMILIES } from '../operations/resident-tools.ts';
import { neoPrompt } from './prompt.ts';

export function neoReadTools(clone = false) {
  const tools = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'Bash', 'Skill'];
  return {
    sdkToolsPreset: tools,
    allowedTools: [
      ...tools,
      `mcp__${OPERATIONS_MCP_SERVER_NAME}__invoke`,
      ...NEO_RESIDENT_FAMILIES.filter(({ name }) => !clone || name !== 'neo_publish').map(
        ({ name }) => `mcp__${OPERATIONS_MCP_SERVER_NAME}__${name}`
      ),
      'mcp__fetch-mcp',
      'mcp__exa',
    ],
    permissionMode: 'dontAsk' as const,
    coordinatorMode: false,
    settingSources: [],
    agent: undefined,
    agents: undefined,
  };
}

export function neoHelperTools() {
  const tools = ['Read', 'Grep', 'Glob'];
  return {
    ...neoReadTools(true),
    sdkToolsPreset: tools,
    allowedTools: [
      ...tools,
      ...['invoke', 'neo_work', 'neo_todo', 'neo_matter', 'neo_question'].map(
        (name) => `mcp__${OPERATIONS_MCP_SERVER_NAME}__${name}`
      ),
    ],
    plugins: undefined,
  };
}

export function neoPromptTools(
  packs: readonly NeoPackBrief[],
  rules: readonly string[] = [],
  settings: readonly NeoPackSetting[] = []
) {
  return { systemPrompt: neoPrompt(packs, rules, settings), ...neoReadTools() };
}

export function planNeoSessionConfig(
  session: Session | null,
  packs: readonly NeoPackBrief[],
  rules: readonly string[] = [],
  settings: readonly NeoPackSetting[] = []
): SessionConfig | null {
  if (!session?.config) return null;
  const config = session.config;
  const defaults = neoPromptTools(packs, rules, settings);
  const current = { ...config, ...defaults, sandbox: undefined };
  return JSON.stringify(config) === JSON.stringify(current) ? null : current;
}
