import { describe, expect, test } from 'bun:test';
import type { Session, SpaceLongHorizonAgent } from '@hyperneo/shared';
import { createCloneAgentConversion } from '../../../../../space/src/agents/clone-agent-conversion.ts';

const OWNER = {
  id: 'agent-1',
  spaceId: 'space-1',
  handle: 'lead',
  displayName: 'Lead',
  status: 'active',
  sessionId: 'parent',
  instructions: 'Be helpful.',
  autonomyLevel: 3,
  model: 'claude-sonnet-5',
  thinkingLevel: 'low',
  provider: 'anthropic',
  settingSources: null,
  toolPermissions: { tools: ['Read'] },
  templateKey: null,
  createdAt: 1,
  updatedAt: 1,
} as SpaceLongHorizonAgent;

function clone(id: string, title: string): Session {
  return { id, title, parentSessionId: 'parent' } as Session;
}

function makeHarness(
  owner: SpaceLongHorizonAgent | null = OWNER,
  agents: SpaceLongHorizonAgent[] = [OWNER]
) {
  const created: Array<Record<string, unknown>> = [];
  const stamped: Array<{ sessionId: string; agentId?: string; source: string }> = [];
  const known = [...agents];
  const convert = createCloneAgentConversion({
    agentOwning: () => owner,
    listAgents: () => known,
    createAgent: (params) => {
      created.push(params);
      const agent = { ...OWNER, ...params, id: `agent-${created.length + 1}` };
      known.push(agent);
      return agent;
    },
    stampProvenance: async (sessionId, provenance) => {
      stamped.push({ sessionId, agentId: provenance.agentId, source: provenance.source });
    },
  });
  return { convert, created, stamped };
}

describe('flattened clone conversion', () => {
  test('leaves the clones of a plain session alone', async () => {
    const h = makeHarness(null);
    await h.convert('parent', clone('c1', 'First clone'));
    expect(h.created).toEqual([]);
    expect(h.stamped).toEqual([]);
  });

  test('turns the clone of a Space agent into an agent that owns it', async () => {
    const h = makeHarness();
    await h.convert('parent', clone('c1', 'First clone'));
    expect(h.created).toEqual([
      {
        spaceId: 'space-1',
        handle: 'first-clone',
        displayName: 'First clone',
        sessionId: 'c1',
        instructions: 'Be helpful.',
        autonomyLevel: 3,
        model: 'claude-sonnet-5',
        thinkingLevel: 'low',
        provider: 'anthropic',
        settingSources: null,
        toolPermissions: { tools: ['Read'] },
      },
    ]);
    expect(h.stamped).toEqual([{ sessionId: 'c1', agentId: 'agent-2', source: 'flattened_clone' }]);
  });

  test('flattened display names never collide and never end up empty', async () => {
    const h = makeHarness(OWNER, [
      OWNER,
      { ...OWNER, id: 'x', handle: 'taken', displayName: 'Fix login' },
    ]);
    await h.convert('parent', clone('c1', 'Fix login'));
    await h.convert('parent', clone('c2', '   '));
    expect(h.created[0]?.displayName).toBe('Fix login (2)');
    expect(h.created[1]?.displayName).toBe(h.created[1]?.handle);
  });

  test('flattened handles never collide with existing agents', async () => {
    const h = makeHarness(OWNER, [OWNER, { ...OWNER, id: 'x', handle: 'first-clone' }]);
    await h.convert('parent', clone('c1', 'First clone'));
    expect(h.created[0]?.handle).not.toBe('first-clone');
    expect(h.created[0]?.handle).toMatch(/^first-clone/);
  });
});
