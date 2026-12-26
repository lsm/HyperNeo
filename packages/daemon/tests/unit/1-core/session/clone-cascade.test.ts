import { describe, expect, test } from 'bun:test';
import type { Session } from '@hyperneo/shared';
import {
  createResolveClones,
  type CloneCascadeDependencies,
} from '../../../../src/lib/session/clone-cascade';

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

interface Harness {
  children: Session[];
  detached: string[];
  archived: string[];
  deleted: string[];
  deps: CloneCascadeDependencies;
}

function makeHarness(overrides: Partial<Harness> = {}): Harness {
  const h: Harness = {
    children: [child('c1', 'First clone'), child('c2', 'Second clone')],
    detached: [],
    archived: [],
    deleted: [],
    deps: {} as CloneCascadeDependencies,
    ...overrides,
  };
  h.deps = {
    listChildren: (parentId) => (parentId === 'parent' ? h.children : []),
    detach: async (id) => {
      h.detached.push(id);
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
    const listChildren = (parentId: string) =>
      parentId === 'parent' ? h.children : parentId === 'c1' ? [grandchild] : [];
    const resolveClones = createResolveClones({ ...h.deps, listChildren });
    expect(await resolveClones('parent', 'cascade', 'archive')).toBeNull();
    expect(h.archived).toEqual(['g1', 'c1']);
  });

  test('flatten only detaches without a before-detach callback', async () => {
    const h = makeHarness();
    expect(await createResolveClones(h.deps)('parent', 'flatten', 'archive')).toBeNull();
    expect(h.detached).toEqual(['c1', 'c2']);
    expect(h.archived).toEqual([]);
    expect(h.deleted).toEqual([]);
  });

  test('flatten runs the callback for each clone before detaching it', async () => {
    const h = makeHarness();
    const seen: Array<[string, string, string[]]> = [];
    const beforeDetach = async (parentId: string, clone: Session) => {
      seen.push([parentId, clone.id, [...h.detached]]);
    };
    await createResolveClones({ ...h.deps, beforeDetach })('parent', 'flatten', 'delete');
    expect(seen).toEqual([
      ['parent', 'c1', []],
      ['parent', 'c2', ['c1']],
    ]);
    expect(h.detached).toEqual(['c1', 'c2']);
  });

  test('cascade never runs the before-detach callback', async () => {
    const h = makeHarness();
    const seen: string[] = [];
    const beforeDetach = async (_parentId: string, clone: Session) => {
      seen.push(clone.id);
    };
    await createResolveClones({ ...h.deps, beforeDetach })('parent', 'cascade', 'archive');
    expect(seen).toEqual([]);
  });

  test('a failing callback leaves that clone attached', async () => {
    const h = makeHarness();
    const beforeDetach = async (_parentId: string, clone: Session) => {
      if (clone.id === 'c2') throw new Error('no agent');
    };
    await expect(
      createResolveClones({ ...h.deps, beforeDetach })('parent', 'flatten', 'archive')
    ).rejects.toThrow('no agent');
    expect(h.detached).toEqual(['c1']);
  });
});
