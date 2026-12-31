import { describe, it, expect } from 'vitest';
import type { AppSkill } from '@hyperneo/shared';
import { buildDisabledSkillsList } from '../ToolsModal.utils.ts';

function makeMcpSkill(overrides: Partial<AppSkill> = {}): AppSkill {
  return {
    id: 'skill-1',
    name: 'chrome-devtools-mcp',
    displayName: 'Chrome DevTools (MCP)',
    description: '',
    sourceType: 'mcp_server',
    config: { type: 'mcp_server', appMcpServerId: 'server-1' },
    enabled: true,
    builtIn: false,
    validationStatus: 'valid',
    createdAt: 0,
    ...overrides,
  };
}

function makeBuiltinSkill(overrides: Partial<AppSkill> = {}): AppSkill {
  return {
    id: 'skill-builtin',
    name: 'playwright',
    displayName: 'Playwright',
    description: '',
    sourceType: 'builtin',
    config: { type: 'builtin', commandName: 'playwright' },
    enabled: true,
    builtIn: true,
    validationStatus: 'valid',
    createdAt: 0,
    ...overrides,
  };
}

function makePluginSkill(overrides: Partial<AppSkill> = {}): AppSkill {
  return {
    id: 'skill-plugin',
    name: 'my-plugin',
    displayName: 'My Plugin',
    description: '',
    sourceType: 'plugin',
    config: { type: 'plugin', pluginPath: '/tmp/my-plugin' },
    enabled: true,
    builtIn: false,
    validationStatus: 'valid',
    createdAt: 0,
    ...overrides,
  };
}

describe('buildDisabledSkillsList', () => {
  it('returns the IDs of skills currently in the pending set', () => {
    const skills = [
      makeBuiltinSkill({ id: 'a' }),
      makeMcpSkill({ id: 'b' }),
      makePluginSkill({ id: 'c' }),
    ];
    expect(buildDisabledSkillsList(skills, new Set(['a', 'c']))).toEqual(['a', 'c']);
  });

  it('drops pending IDs that no longer correspond to a registry entry', () => {
    const skills = [makeBuiltinSkill({ id: 'still-here' })];
    expect(buildDisabledSkillsList(skills, new Set(['still-here', 'ghost-id']))).toEqual([
      'still-here',
    ]);
  });

  it('returns an empty array when nothing is pending', () => {
    const skills = [makeBuiltinSkill({ id: 'a' })];
    expect(buildDisabledSkillsList(skills, new Set())).toEqual([]);
  });
});
