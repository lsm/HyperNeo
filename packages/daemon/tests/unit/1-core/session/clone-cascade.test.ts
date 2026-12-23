import { describe, expect, test } from 'bun:test';
import type { Session, SpaceLongHorizonAgent } from '@hyperneo/shared';
import {
  createResolveClones,
  type CloneCascadeDependencies,
} from '../../../../src/lib/session/clone-cascade';
import { nameClonedAgent } from '../../../../../space/src/agents/agent-identity.ts';

function child(id: string, title = id): Session {
  const now = new Date().toISOString();
  return {
    id,
    title,
    workspacePath: '/repo',
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: {},
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
    parentSessionId: 'parent',
  } as Session;
}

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
} as SpaceLongHorizonAgent;

interface Harness {
  children: Session[];
  goalOwners: string[];
  owner: SpaceLongHorizonAgent | null;
  agents: SpaceLongHorizonAgent[];
  detached: string[];
  archived: string[];
  deleted: string[];
  created: Array<Record<string, unknown>>;
  stamped: Array<{ sessionId: string; agentId?: string; source: string }>;
  deps: CloneCascadeDependencies;
}

function makeHarness(overrides: Partial<Harness> = {}): Harness {
  const h: Harness = {
    children: [child('c1', 'First clone'), child('c2', 'Second clone')],
    goalOwners: [],
    owner: null,
    agents: [],
    detached: [],
    archived: [],
    deleted: [],
    created: [],
    stamped: [],
    deps: {} as CloneCascadeDependencies,
    ...overrides,
  };
  h.deps = {
    listChildren: (parentId) => (parentId === 'parent' ? h.children : []),
    ownsActiveGoal: (id) => h.goalOwners.includes(id),
    detach: async (id) => {
      h.detached.push(id);
    },
    agents: {
      agentOwning: () => h.owner,
      listAgents: () => h.agents,
      nameAgent: nameClonedAgent,
      createAgent: (params) => {
        h.created.push(params);
        const agent = { ...OWNER, ...params, id: `agent-${h.created.length}` };
        h.agents = [...h.agents, agent];
        return agent;
      },
      stampProvenance: async (sessionId, provenance) => {
        h.stamped.push({ sessionId, agentId: provenance.agentId, source: provenance.source });
      },
    },
    archiveChild: async (id) => {
      h.archived.push(id);
    },
    deleteChild: async (id) => {
      h.deleted.push(id);
    },
  };
  return h;
}

describe('resolveClones', () => {
  test('a parent without clones needs no choice', async () => {
    const h = makeHarness({ children: [] });
    expect(await createResolveClones(h.deps)('parent', undefined, 'archive')).toBeNull();
  });

  test('a parent with clones and no choice is rejected with the clone list', async () => {
    const h = makeHarness();
    expect(await createResolveClones(h.deps)('parent', undefined, 'delete')).toEqual({
      accepted: false,
      reason: 'has_clones',
      clones: [
        { id: 'c1', title: 'First clone' },
        { id: 'c2', title: 'Second clone' },
      ],
    });
    expect(h.archived).toEqual([]);
    expect(h.deleted).toEqual([]);
  });

  test.each(['archive', 'delete'] as const)(
    'flatten refuses to %s a parent whose child runs a goal, before detaching any child',
    async (action) => {
      const h = makeHarness({ goalOwners: ['c2'] });
      expect(await createResolveClones(h.deps)('parent', 'flatten', action)).toEqual({
        accepted: false,
        reason: 'owns_goals',
        clones: [{ id: 'c2', title: 'Second clone' }],
      });
      expect(h.detached).toEqual([]);
      expect(h.archived).toEqual([]);
      expect(h.deleted).toEqual([]);
    }
  );

  test('cascade archives or deletes every clone to match the parent action', async () => {
    const a = makeHarness();
    expect(await createResolveClones(a.deps)('parent', 'cascade', 'archive')).toBeNull();
    expect(a.archived).toEqual(['c1', 'c2']);
    expect(a.deleted).toEqual([]);

    const d = makeHarness();
    expect(await createResolveClones(d.deps)('parent', 'cascade', 'delete')).toBeNull();
    expect(d.deleted).toEqual(['c1', 'c2']);
    expect(d.archived).toEqual([]);
  });

  test('cascade reaches grandchildren before their parent', async () => {
    const h = makeHarness({ children: [child('c1')] });
    const grandchild = { ...child('g1'), parentSessionId: 'c1' };
    h.deps.listChildren = (parentId) =>
      parentId === 'parent' ? h.children : parentId === 'c1' ? [grandchild] : [];
    expect(await createResolveClones(h.deps)('parent', 'cascade', 'archive')).toBeNull();
    expect(h.archived).toEqual(['g1', 'c1']);
  });

  test('flatten only detaches when Space agents are not available', async () => {
    const h = makeHarness({ owner: OWNER });
    const { agents: _agents, ...deps } = h.deps;
    expect(await createResolveClones(deps)('parent', 'flatten', 'archive')).toBeNull();
    expect(h.detached).toEqual(['c1', 'c2']);
    expect(h.created).toEqual([]);
  });

  test('flatten detaches the clones of a plain session', async () => {
    const h = makeHarness();
    expect(await createResolveClones(h.deps)('parent', 'flatten', 'archive')).toBeNull();
    expect(h.detached).toEqual(['c1', 'c2']);
    expect(h.created).toEqual([]);
  });

  test('flatten turns the clones of a Space agent into agents that own them', async () => {
    const h = makeHarness({ owner: OWNER, agents: [OWNER] });
    expect(await createResolveClones(h.deps)('parent', 'flatten', 'delete')).toBeNull();
    expect(h.created).toHaveLength(2);
    expect(h.created[0]).toMatchObject({
      spaceId: 'space-1',
      handle: 'first-clone',
      displayName: 'First clone',
      sessionId: 'c1',
      instructions: 'Be helpful.',
      model: 'claude-sonnet-5',
      toolPermissions: { tools: ['Read'] },
    });
    expect(h.stamped).toEqual([
      { sessionId: 'c1', agentId: 'agent-1', source: 'flattened_clone' },
      { sessionId: 'c2', agentId: 'agent-2', source: 'flattened_clone' },
    ]);
    expect(h.detached).toEqual(['c1', 'c2']);
    expect(h.deleted).toEqual([]);
  });

  test('flattened display names never collide and never end up empty', async () => {
    const h = makeHarness({
      owner: OWNER,
      agents: [OWNER, { ...OWNER, id: 'x', handle: 'taken', displayName: 'Fix login' }],
      children: [child('c1', 'Fix login'), child('c2', '   ')],
    });
    await createResolveClones(h.deps)('parent', 'flatten', 'archive');
    expect(h.created[0]?.displayName).toBe('Fix login (2)');
    expect(h.created[1]?.displayName).toBe(h.created[1]?.handle);
  });

  test('flattened handles never collide with existing agents', async () => {
    const h = makeHarness({
      owner: OWNER,
      agents: [OWNER, { ...OWNER, id: 'x', handle: 'first-clone' }],
      children: [child('c1', 'First clone')],
    });
    await createResolveClones(h.deps)('parent', 'flatten', 'archive');
    expect(h.created[0]?.handle).not.toBe('first-clone');
    expect(h.created[0]?.handle).toMatch(/^first-clone/);
  });
});
