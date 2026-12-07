import type { SessionToolSelection } from '@hyperneo/shared/types/session-tool-choice';
import { describe, expect, it } from 'vitest';
import { oxapChoiceCatalog, oxapChoicePayload } from '../../../../src/lib/oxap/oxap-tool-choices';

describe('OXAP tool and skill choices', () => {
  const catalog = oxapChoiceCatalog(
    {
      'run.tool_selection': { level: 'degraded', constraints: { unexcludable: ['fixed'] } },
      'session.tool_selection': { level: 'native' },
      'run.skill_selection': { level: 'unavailable' },
      'session.skill_selection': { level: 'degraded' },
    },
    [
      { id: 'local', protocol: 'mcp' },
      { id: 'pinned', protocol: 'mcp' },
      { id: 'remote', protocol: 'http' },
    ],
    [
      { name: 'mcp.local.lookup', source: 'local' },
      { name: 'mcp.local.edit', source: 'local' },
      { name: 'fixed', source: 'pinned' },
      { name: 'extension', source: 'remote' },
    ],
    [{ name: 'draft', description: 'Draft a response', enabled: true }]
  );
  const selection: SessionToolSelection = {
    version: 1,
    choices: {
      'mcp:local': { selected: false },
      'mcp:pinned': { selected: false },
      'mcp:remote': { selected: false },
      'skill:draft': { selected: false },
    },
  };

  it('sends all names of an excludable MCP source only on the run', () => {
    expect(catalog.tool?.entries.map(({ key }) => key)).toEqual(['mcp:local']);
    expect(oxapChoicePayload(catalog, selection, 'run')).toEqual({
      tool_choice: { disallowed: ['mcp.local.lookup', 'mcp.local.edit'] },
      allow_degraded_features: ['run.tool_selection'],
    });
  });

  it('omits choices and degradation opt-ins when there are no exclusions', () => {
    expect(oxapChoicePayload(catalog, undefined, 'run')).toEqual({});
    const enabled: SessionToolSelection = {
      version: 1,
      choices: { 'mcp:local': { selected: true }, 'skill:draft': { selected: true } },
    };
    expect(oxapChoicePayload(catalog, enabled, 'run')).toEqual({});
    expect(oxapChoicePayload(catalog, enabled, 'session')).toEqual({});
  });

  it('sends only session-scoped choices when opening the session', () => {
    expect(oxapChoicePayload(catalog, selection, 'session')).toEqual({
      skill_choice: { disallowed: ['draft'] },
      allow_degraded_features: ['session.skill_selection'],
    });
  });
});
