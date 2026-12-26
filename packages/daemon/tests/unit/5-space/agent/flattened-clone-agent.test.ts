import { describe, expect, test } from 'bun:test';
import type { Session, SpaceLongHorizonAgent } from '@hyperneo/shared';
import { nameClonedAgent } from '../../../../../space/src/agents/agent-identity.ts';
import { createFlattenedCloneAgent } from '../../../../../space/src/session-resolution/flattened-clone-agent.ts';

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
} as unknown as SpaceLongHorizonAgent;

const child = (id: string, title: string) => ({ id, title }) as Session;

function makeHarness(owner: SpaceLongHorizonAgent | null, extra: SpaceLongHorizonAgent[] = []) {
  const agents = [OWNER, ...extra];
  const created: Array<Record<string, unknown>> = [];
  const stamped: Array<{ sessionId: string; agentId?: string; source: string }> = [];
  const flatten = createFlattenedCloneAgent({
    agentOwning: () => owner,
    listAgents: () => agents,
    nameAgent: nameClonedAgent,
    createAgent: (params) => {
      created.push(params);
      const agent = { ...OWNER, ...params, id: `agent-new-${created.length}` };
      agents.push(agent);
      return agent;
    },
    stampProvenance: async (sessionId, provenance) => {
      stamped.push({ sessionId, agentId: provenance.agentId, source: provenance.source });
    },
  });
  return { flatten, created, stamped };
}

describe('flattening a clone of a Space agent', () => {
  test('a clone of a plain session gets no agent', async () => {
    const h = makeHarness(null);
    await h.flatten('parent', child('c1', 'First clone'));
    expect(h.created).toEqual([]);
    expect(h.stamped).toEqual([]);
  });

  test('a clone of a Space agent becomes an agent that owns it', async () => {
    const h = makeHarness(OWNER);
    await h.flatten('parent', child('c1', 'First clone'));
    expect(h.created).toEqual([
      expect.objectContaining({
        spaceId: 'space-1',
        handle: 'first-clone',
        displayName: 'First clone',
        sessionId: 'c1',
        instructions: 'Be helpful.',
        model: 'claude-sonnet-5',
        toolPermissions: { tools: ['Read'] },
      }),
    ]);
    expect(h.stamped).toEqual([
      { sessionId: 'c1', agentId: 'agent-new-1', source: 'flattened_clone' },
    ]);
  });

  test('display names never collide and never end up empty', async () => {
    const h = makeHarness(OWNER, [
      { ...OWNER, id: 'x', handle: 'taken', displayName: 'Fix login' },
    ]);
    await h.flatten('parent', child('c1', 'Fix login'));
    await h.flatten('parent', child('c2', '   '));
    expect(h.created[0]?.displayName).toBe('Fix login (2)');
    expect(h.created[1]?.displayName).toBe(h.created[1]?.handle);
  });

  test('handles never collide with existing agents', async () => {
    const h = makeHarness(OWNER, [{ ...OWNER, id: 'x', handle: 'first-clone' }]);
    await h.flatten('parent', child('c1', 'First clone'));
    expect(h.created[0]?.handle).not.toBe('first-clone');
    expect(h.created[0]?.handle).toMatch(/^first-clone/);
  });
});
