import { describe, expect, test } from 'bun:test';
import type { Space } from '@hyperneo/shared';
import type { SpaceWorkspaceRecord } from '../../../../../space/src/storage/space-workspace-repository.ts';
import {
  SpaceWorkspaceManager,
  WorkspaceRegistrationError,
  WorkspaceRemovalBlockedError,
  type SpaceWorkspaceManagerDeps,
  type WorkspaceSessionReferences,
  type WorkspaceTaskReferences,
  type WorkspaceGoalReferences,
} from '../../../../../space/src/workspaces/workspace-manager.ts';
import type { WorkspaceValidationIo } from '../../../../../space/src/workspaces/validation-pipeline.ts';

const SPACE_A = 'space-a';
const SPACE_B = 'space-b';

function fakeSpace(
  id: string,
  workspacePath: string,
  status: 'active' | 'archived' = 'active'
): Space {
  return {
    id,
    slug: id,
    workspacePath,
    name: id,
    description: '',
    backgroundContext: '',
    instructions: '',
    sessionIds: [],
    status,
    paused: false,
    stopped: false,
    maxConcurrentTasks: 1,
    createdAt: 0,
    updatedAt: 0,
  };
}

function row(
  spaceId: string,
  path: string,
  id: string,
  isPrimary = false,
  label = ''
): SpaceWorkspaceRecord {
  return { id, spaceId, path, label, isPrimary, createdAt: 0, updatedAt: 0 };
}

class FakeSpaces {
  constructor(private readonly spaces: Space[]) {}
  getSpace(id: string): Space | null {
    return this.spaces.find((s) => s.id === id) ?? null;
  }
  listSpaces(includeArchived = false): Space[] {
    return this.spaces.filter((s) => includeArchived || s.status === 'active');
  }
}

class FakeWorkspaces {
  rows: SpaceWorkspaceRecord[];
  failCreateWith: Error | null = null;
  claimRacedBy: SpaceWorkspaceRecord | null = null;
  private nextId = 0;

  constructor(initial: SpaceWorkspaceRecord[] = []) {
    this.rows = [...initial];
  }

  create(params: {
    spaceId: string;
    path: string;
    label?: string;
    isPrimary?: boolean;
  }): SpaceWorkspaceRecord {
    if (this.failCreateWith) throw this.failCreateWith;
    const record: SpaceWorkspaceRecord = {
      id: `ws-${this.nextId++}`,
      spaceId: params.spaceId,
      path: params.path,
      label: params.label ?? '',
      isPrimary: params.isPrimary ?? false,
      createdAt: 0,
      updatedAt: 0,
    };
    this.rows.push(record);
    return record;
  }

  createUnclaimed(params: {
    spaceId: string;
    path: string;
    label?: string;
    isPrimary?: boolean;
  }): SpaceWorkspaceRecord | null {
    if (this.claimRacedBy) return null;
    return this.create(params);
  }

  findOwnerByPath(path: string): SpaceWorkspaceRecord | null {
    if (this.claimRacedBy) return this.claimRacedBy;
    return this.rows.find((r) => r.path === path) ?? null;
  }

  getById(id: string): SpaceWorkspaceRecord | null {
    return this.rows.find((r) => r.id === id) ?? null;
  }

  listBySpace(spaceId: string): SpaceWorkspaceRecord[] {
    return this.rows.filter((r) => r.spaceId === spaceId);
  }

  updateLabel(spaceId: string, workspaceId: string, label: string): boolean {
    const row = this.rows.find((r) => r.id === workspaceId && r.spaceId === spaceId);
    if (!row) return false;
    row.label = label;
    row.updatedAt = 1;
    return true;
  }

  delete(spaceId: string, workspaceId: string): boolean {
    const index = this.rows.findIndex((r) => r.id === workspaceId && r.spaceId === spaceId);
    if (index === -1) return false;
    this.rows.splice(index, 1);
    return true;
  }
}

function fakeIo(overrides: Partial<WorkspaceValidationIo> = {}): WorkspaceValidationIo {
  return {
    realpath: async (path) => path,
    isDirectory: async () => true,
    isGitRepositoryRoot: async () => true,
    canHostTaskWorktree: async () => true,
    ...overrides,
  };
}

const noActiveSessions: WorkspaceSessionReferences = {
  countActiveSessionsByWorkspacePath: () => 0,
};

const noActiveTasks: WorkspaceTaskReferences = {
  countActiveTasksByWorkspacePath: () => 0,
};

const noActiveGoals: WorkspaceGoalReferences = {
  countActiveGoalsByWorkspacePath: () => 0,
};

function newManager(
  options: {
    spaces?: Space[];
    workspaces?: FakeWorkspaces;
    io?: WorkspaceValidationIo;
    sessionReferences?: WorkspaceSessionReferences;
    transaction?: <T>(fn: () => T) => T;
    taskReferences?: WorkspaceTaskReferences;
    goalReferences?: WorkspaceGoalReferences;
  } = {}
): { manager: SpaceWorkspaceManager; workspaces: FakeWorkspaces } {
  const workspaces = options.workspaces ?? new FakeWorkspaces();
  const deps: SpaceWorkspaceManagerDeps = {
    spaces: new FakeSpaces(options.spaces ?? [fakeSpace(SPACE_A, '/primary-a')]),
    workspaces,
    sessionReferences: options.sessionReferences ?? noActiveSessions,
    taskReferences: options.taskReferences ?? noActiveTasks,
    goalReferences: options.goalReferences ?? noActiveGoals,
    io: options.io ?? fakeIo(),
    transaction: options.transaction,
  };
  return { manager: new SpaceWorkspaceManager(deps), workspaces };
}

async function registrationError(
  manager: SpaceWorkspaceManager,
  rawPath: string
): Promise<WorkspaceRegistrationError> {
  const err = await manager.registerWorkspace(SPACE_A, rawPath).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(WorkspaceRegistrationError);
  return err as WorkspaceRegistrationError;
}

describe('registerWorkspace', () => {
  test('creates a non-primary record from the canonicalized path', async () => {
    const { manager, workspaces } = newManager({
      io: fakeIo({ realpath: async () => '/canon/repo' }),
    });
    const record = await manager.registerWorkspace(SPACE_A, '/raw/repo', 'my label');
    expect(record.path).toBe('/canon/repo');
    expect(record.label).toBe('my label');
    expect(record.isPrimary).toBe(false);
    expect(workspaces.rows).toEqual([record]);
  });

  test('trims the label and stores a blank label as none', async () => {
    const { manager } = newManager();
    expect((await manager.registerWorkspace(SPACE_A, '/one', '  docs  ')).label).toBe('docs');
    expect((await manager.registerWorkspace(SPACE_A, '/two', '   ')).label).toBe('');
  });

  test('rejects a label another workspace of the space already uses', async () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/one', 'w1', false, 'docs')]);
    const { manager } = newManager({ workspaces, io: fakeIo({ realpath: async () => '/two' }) });
    const err = await manager.registerWorkspace(SPACE_A, '/two', 'docs').catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      'Workspace label "docs" is already used by /one in this space.'
    );
    expect(workspaces.rows).toHaveLength(1);
  });

  test('rejects a label shaped like a path', async () => {
    const { manager, workspaces } = newManager({ io: fakeIo({ realpath: async () => '/two' }) });
    const err = await manager.registerWorkspace(SPACE_A, '/two', '/two').catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      'Workspace label "/two" looks like a path; choose a name instead.'
    );
    expect(workspaces.rows).toEqual([]);
  });

  test('throws a plain error for an unknown space', async () => {
    const { manager } = newManager({ spaces: [] });
    const err = await manager.registerWorkspace('ghost', '/repo').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(WorkspaceRegistrationError);
    expect((err as Error).message).toBe('Space not found: ghost');
  });

  test('surfaces an io-driven rejection with its verdict', async () => {
    const { manager } = newManager({
      io: fakeIo({
        realpath: async () => {
          throw new Error('ENOENT');
        },
      }),
    });
    const err = await registrationError(manager, '/gone');
    expect(err.reason).toBe('path_not_found');
    expect(err.verdict.reason).toBe('path_not_found');
    expect(err.verdict.accepted).toBe(false);
  });

  test('rejects a path claimed as another space primary, including archived spaces', async () => {
    for (const status of ['active', 'archived'] as const) {
      const { manager } = newManager({
        spaces: [fakeSpace(SPACE_A, '/primary-a'), fakeSpace(SPACE_B, '/shared', status)],
      });
      const err = await registrationError(manager, '/shared');
      expect(err.reason).toBe('path_claimed_by_another_space');
      expect(err.verdict.conflictSpaceId).toBe(SPACE_B);
    }
  });

  test('rejects a duplicate of a registered workspace of the same space', async () => {
    const { manager } = newManager({
      workspaces: new FakeWorkspaces([row(SPACE_A, '/dup', 'w1')]),
    });
    const err = await registrationError(manager, '/dup');
    expect(err.reason).toBe('duplicate_of_registered_workspace');
  });

  test('rejects ambiguous nesting against the same space', async () => {
    const { manager } = newManager({
      workspaces: new FakeWorkspaces([row(SPACE_A, '/work', 'w1')]),
    });
    const err = await registrationError(manager, '/work/sub-repo');
    expect(err.reason).toBe('ambiguous_nesting');
    expect(err.verdict.nestingDirection).toBe('candidate_inside_existing');
  });

  test('rejects when the per-space cap is reached', async () => {
    const rows = Array.from({ length: 127 }, (_, i) => row(SPACE_A, `/w${i}`, `w${i}`));
    const { manager } = newManager({ workspaces: new FakeWorkspaces(rows) });
    const err = await registrationError(manager, '/new-repo');
    expect(err.reason).toBe('workspace_cap_reached');
    expect(err.verdict.limit).toBe(128);
  });

  test('propagates insert failures untouched', async () => {
    const workspaces = new FakeWorkspaces();
    workspaces.failCreateWith = new Error('disk full');
    const { manager } = newManager({ workspaces });
    const err = await manager.registerWorkspace(SPACE_A, '/repo').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(WorkspaceRegistrationError);
    expect((err as Error).message).toBe('disk full');
  });

  test('rejects when another space claims the path after validation', async () => {
    const workspaces = new FakeWorkspaces();
    workspaces.claimRacedBy = row(SPACE_B, '/repo', 'stolen');
    const { manager } = newManager({ workspaces });
    const err = await registrationError(manager, '/repo');
    expect(err.reason).toBe('path_claimed_by_another_space');
    expect(err.verdict.conflictSpaceId).toBe(SPACE_B);
    expect(workspaces.rows).toHaveLength(0);
  });

  test('rejects when the same space claims the path after validation', async () => {
    const workspaces = new FakeWorkspaces();
    workspaces.claimRacedBy = row(SPACE_A, '/repo', 'stolen');
    const { manager } = newManager({ workspaces });
    const err = await registrationError(manager, '/repo');
    expect(err.reason).toBe('duplicate_of_registered_workspace');
    expect(workspaces.rows).toHaveLength(0);
  });

  test('rejects when a concurrent writer nests a workspace before the insert transaction', async () => {
    const workspaces = new FakeWorkspaces();
    const lateRow = row(SPACE_A, '/work', 'late');
    const { manager } = newManager({
      workspaces,
      transaction: (fn) => {
        workspaces.rows.push(lateRow);
        return fn();
      },
    });
    const err = await registrationError(manager, '/work/sub-repo');
    expect(err.reason).toBe('ambiguous_nesting');
    expect(workspaces.rows).toEqual([lateRow]);
  });
});

describe('removeWorkspace', () => {
  test('deletes a secondary workspace and returns true', () => {
    const workspaces = new FakeWorkspaces([
      row(SPACE_A, '/primary-a', 'primary', true),
      row(SPACE_A, '/sec', 'w2'),
    ]);
    const { manager } = newManager({ workspaces });
    expect(manager.removeWorkspace(SPACE_A, 'w2')).toBe(true);
    expect(workspaces.rows.map((r) => r.id)).toEqual(['primary']);
  });

  test('returns false for an unknown workspace id', () => {
    const { manager } = newManager();
    expect(manager.removeWorkspace(SPACE_A, 'ghost')).toBe(false);
  });

  test('returns false when the workspace belongs to another space', () => {
    const workspaces = new FakeWorkspaces([row(SPACE_B, '/sec', 'w2')]);
    const { manager } = newManager({ workspaces });
    expect(manager.removeWorkspace(SPACE_A, 'w2')).toBe(false);
    expect(workspaces.rows).toHaveLength(1);
  });

  test('blocks removal of the primary workspace', () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/primary-a', 'primary', true)]);
    const { manager } = newManager({ workspaces });
    let err: unknown;
    try {
      manager.removeWorkspace(SPACE_A, 'primary');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WorkspaceRemovalBlockedError);
    expect((err as WorkspaceRemovalBlockedError).reason).toBe('primary');
    expect(workspaces.rows).toHaveLength(1);
  });

  test('blocks removal while active sessions reference the workspace', () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/sec', 'w2')]);
    const calls: Array<[string, string]> = [];
    const { manager } = newManager({
      workspaces,
      sessionReferences: {
        countActiveSessionsByWorkspacePath: (spaceId, workspacePath) => {
          calls.push([spaceId, workspacePath]);
          return 2;
        },
      },
    });
    let err: unknown;
    try {
      manager.removeWorkspace(SPACE_A, 'w2');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WorkspaceRemovalBlockedError);
    expect((err as WorkspaceRemovalBlockedError).reason).toBe('active_sessions');
    expect(calls).toEqual([[SPACE_A, '/sec']]);
    expect(workspaces.rows).toHaveLength(1);
  });

  test('blocks removal while active tasks reference the workspace', () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/sec', 'w2')]);
    const calls: Array<[string, string]> = [];
    const { manager } = newManager({
      workspaces,
      taskReferences: {
        countActiveTasksByWorkspacePath: (spaceId, workspacePath) => {
          calls.push([spaceId, workspacePath]);
          return 3;
        },
      },
    });
    let err: unknown;
    try {
      manager.removeWorkspace(SPACE_A, 'w2');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WorkspaceRemovalBlockedError);
    expect((err as WorkspaceRemovalBlockedError).reason).toBe('active_tasks');
    expect(calls).toEqual([[SPACE_A, '/sec']]);
    expect(workspaces.rows).toHaveLength(1);
  });

  test('blocks removal while active goals reference the workspace', () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/sec', 'w2')]);
    const calls: Array<[string, string]> = [];
    const { manager } = newManager({
      workspaces,
      goalReferences: {
        countActiveGoalsByWorkspacePath: (spaceId, workspacePath) => {
          calls.push([spaceId, workspacePath]);
          return 1;
        },
      },
    });
    let err: unknown;
    try {
      manager.removeWorkspace(SPACE_A, 'w2');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WorkspaceRemovalBlockedError);
    expect((err as WorkspaceRemovalBlockedError).reason).toBe('active_goals');
    expect(calls).toEqual([[SPACE_A, '/sec']]);
    expect(workspaces.rows).toHaveLength(1);
  });
});

describe('resolveRegisteredWorkspacePath', () => {
  test('resolves the primary path from space.workspacePath when no primary row exists', async () => {
    const { manager } = newManager();
    const resolved = await manager.resolveRegisteredWorkspacePath(SPACE_A, '/primary-a');
    expect(resolved).toBe('/primary-a');
  });

  test('resolves a secondary workspace path', async () => {
    const workspaces = new FakeWorkspaces([
      row(SPACE_A, '/primary-a', 'primary', true),
      row(SPACE_A, '/sec', 'w2'),
    ]);
    const { manager } = newManager({ workspaces });
    const resolved = await manager.resolveRegisteredWorkspacePath(SPACE_A, '/sec');
    expect(resolved).toBe('/sec');
  });

  test('canonicalizes the raw path through io.realpath before matching', async () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/canon', 'w1')]);
    const { manager } = newManager({
      workspaces,
      io: fakeIo({ realpath: async () => '/canon' }),
    });
    const resolved = await manager.resolveRegisteredWorkspacePath(SPACE_A, '/raw');
    expect(resolved).toBe('/canon');
  });

  test('rejects an unregistered path with a clear error', async () => {
    const { manager } = newManager();
    const err = await manager
      .resolveRegisteredWorkspacePath(SPACE_A, '/unregistered')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('Workspace path is not registered to space: /unregistered');
  });
});

describe('resolveWorkspaceSelection', () => {
  test('resolves a registered workspace by label', async () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/sec', 'w2', false, 'docs')]);
    const { manager } = newManager({ workspaces });
    const resolved = await manager.resolveWorkspaceSelection(SPACE_A, 'docs');
    expect(resolved).toBe('/sec');
  });

  test('trims the selection before matching a label', async () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/sec', 'w2', false, 'docs')]);
    const { manager } = newManager({ workspaces });
    const resolved = await manager.resolveWorkspaceSelection(SPACE_A, '  docs  ');
    expect(resolved).toBe('/sec');
  });

  test('falls back to path resolution when no label matches', async () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/canon', 'w1', false, 'docs')]);
    const { manager } = newManager({
      workspaces,
      io: fakeIo({ realpath: async () => '/canon' }),
    });
    const resolved = await manager.resolveWorkspaceSelection(SPACE_A, '/raw');
    expect(resolved).toBe('/canon');
  });

  test('resolves the primary path selected by path', async () => {
    const { manager } = newManager();
    const resolved = await manager.resolveWorkspaceSelection(SPACE_A, '/primary-a');
    expect(resolved).toBe('/primary-a');
  });

  test('rejects an unknown selection listing registered workspaces and the primary', async () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/sec', 'w2', false, 'docs')]);
    const { manager } = newManager({ workspaces });
    const err = await manager.resolveWorkspaceSelection(SPACE_A, 'nope').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain('Unknown workspace "nope" for space space-a');
    expect(message).toContain('"docs" (/sec)');
    expect(message).toContain('/primary-a (primary)');
  });

  test('rejects an empty selection', async () => {
    const { manager } = newManager();
    const err = await manager.resolveWorkspaceSelection(SPACE_A, '   ').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('Workspace selection must not be empty');
  });

  test('rejects a label registered for multiple workspaces', async () => {
    const workspaces = new FakeWorkspaces([
      row(SPACE_A, '/one', 'w1', false, 'docs'),
      row(SPACE_A, '/two', 'w2', false, 'docs'),
    ]);
    const { manager } = newManager({ workspaces });
    const err = await manager.resolveWorkspaceSelection(SPACE_A, 'docs').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain('Ambiguous workspace label "docs" for space space-a');
    expect(message).toContain('(/one, /two)');
    expect(message).toContain('Use the workspace path instead.');
  });

  test('resolves a registered path that ends in whitespace without trimming it', async () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/spaced ', 'w1')]);
    const { manager } = newManager({ workspaces });
    const resolved = await manager.resolveWorkspaceSelection(SPACE_A, '/spaced ');
    expect(resolved).toBe('/spaced ');
  });

  test('resolves an absolute selection as a path even when a label collides with it', async () => {
    const workspaces = new FakeWorkspaces([
      row(SPACE_A, '/one', 'w1', false, '/two'),
      row(SPACE_A, '/two', 'w2'),
    ]);
    const { manager } = newManager({ workspaces });
    const resolved = await manager.resolveWorkspaceSelection(SPACE_A, '/two');
    expect(resolved).toBe('/two');
  });

  test('matches a label with significant whitespace exactly', async () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/sec', 'w2', false, ' docs ')]);
    const { manager } = newManager({ workspaces });
    const resolved = await manager.resolveWorkspaceSelection(SPACE_A, ' docs ');
    expect(resolved).toBe('/sec');
  });

  test('rejects a relative selection instead of resolving it against the daemon cwd', async () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/canon', 'w1', false, 'docs')]);
    const { manager } = newManager({
      workspaces,
      io: fakeIo({ realpath: async () => '/canon' }),
    });
    const err = await manager
      .resolveWorkspaceSelection(SPACE_A, 'project')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain('Unknown workspace "project"');
    expect(message).toContain('not an absolute path');
    expect(message).toContain('"docs" (/canon)');
  });
});

describe('listWorkspaces', () => {
  test('returns the repository rows of the space', () => {
    const workspaces = new FakeWorkspaces([
      row(SPACE_A, '/primary-a', 'primary', true),
      row(SPACE_B, '/other', 'w2'),
      row(SPACE_A, '/sec', 'w3'),
    ]);
    const { manager } = newManager({ workspaces });
    expect(manager.listWorkspaces(SPACE_A).map((r) => r.id)).toEqual(['primary', 'w3']);
  });

  test('throws for an unknown space', () => {
    const { manager } = newManager({ spaces: [] });
    expect(() => manager.listWorkspaces('ghost')).toThrow('Space not found: ghost');
  });
});

describe('updateWorkspaceLabel', () => {
  test('updates the label of the workspace and returns true', () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/sec', 'w2')]);
    const { manager } = newManager({ workspaces });
    expect(manager.updateWorkspaceLabel(SPACE_A, 'w2', 'renamed')).toBe(true);
    expect(workspaces.rows[0]!.label).toBe('renamed');
  });

  test('returns false for an unknown workspace id', () => {
    const { manager } = newManager();
    expect(manager.updateWorkspaceLabel(SPACE_A, 'ghost', 'renamed')).toBe(false);
  });

  test('trims the label and lets a workspace keep its own label', () => {
    const workspaces = new FakeWorkspaces([row(SPACE_A, '/sec', 'w2', false, 'docs')]);
    const { manager } = newManager({ workspaces });
    expect(manager.updateWorkspaceLabel(SPACE_A, 'w2', ' docs ')).toBe(true);
    expect(workspaces.rows[0]!.label).toBe('docs');
  });

  test('rejects a duplicate or path-shaped label and leaves the row untouched', () => {
    const workspaces = new FakeWorkspaces([
      row(SPACE_A, '/one', 'w1', false, 'docs'),
      row(SPACE_A, '/sec', 'w2', false, 'api'),
    ]);
    const { manager } = newManager({ workspaces });
    expect(() => manager.updateWorkspaceLabel(SPACE_A, 'w2', 'docs')).toThrow(
      'Workspace label "docs" is already used by /one in this space.'
    );
    expect(() => manager.updateWorkspaceLabel(SPACE_A, 'w2', '~/repo')).toThrow(
      'Workspace label "~/repo" looks like a path; choose a name instead.'
    );
    expect(workspaces.rows[1]!.label).toBe('api');
  });

  test('returns false when the workspace belongs to another space and leaves it untouched', () => {
    const workspaces = new FakeWorkspaces([row(SPACE_B, '/sec', 'w2')]);
    const { manager } = newManager({ workspaces });
    expect(manager.updateWorkspaceLabel(SPACE_A, 'w2', 'renamed')).toBe(false);
    expect(workspaces.rows[0]!.label).toBe('');
  });
});

describe('validateDefaultTaskWorkspace', () => {
  test('blocks a single-workspace space whose only workspace is not a git repo', async () => {
    const { manager } = newManager({
      workspaces: new FakeWorkspaces([row(SPACE_A, '/primary-a', 'w1', true)]),
      io: fakeIo({ canHostTaskWorktree: async () => false }),
    });
    const message = await manager.validateDefaultTaskWorkspace(SPACE_A);
    expect(message).toContain('its only workspace /primary-a which is not a git repository');
    expect(message).toContain('No registered workspace of this space can currently host');
  });

  test('null for a single-workspace space whose workspace is a git repo', async () => {
    const { manager } = newManager({
      workspaces: new FakeWorkspaces([row(SPACE_A, '/primary-a', 'w1', true)]),
      io: fakeIo({ canHostTaskWorktree: async () => true }),
    });
    await expect(manager.validateDefaultTaskWorkspace(SPACE_A)).resolves.toBeNull();
  });

  test('blocks when no workspace rows exist and the space path is not a git repo', async () => {
    const { manager } = newManager({
      workspaces: new FakeWorkspaces(),
      io: fakeIo({ canHostTaskWorktree: async () => false }),
    });
    const message = await manager.validateDefaultTaskWorkspace(SPACE_A);
    expect(message).toContain('its only workspace');
  });

  test('null for a multi-workspace space whose primary is a git repo root', async () => {
    const { manager } = newManager({
      workspaces: new FakeWorkspaces([
        row(SPACE_A, '/primary-a', 'w1', true),
        row(SPACE_A, '/repo-b', 'w2'),
      ]),
      io: fakeIo({ canHostTaskWorktree: async () => true }),
    });
    await expect(manager.validateDefaultTaskWorkspace(SPACE_A)).resolves.toBeNull();
  });

  test('actionable message for a multi-workspace space with a non-git primary', async () => {
    const { manager } = newManager({
      workspaces: new FakeWorkspaces([
        row(SPACE_A, '/primary-a', 'w1', true),
        row(SPACE_A, '/repo-b', 'w2', false, 'dolmen'),
        row(SPACE_A, '/repo-c', 'w3'),
      ]),
      io: fakeIo({ canHostTaskWorktree: async (path) => path !== '/primary-a' }),
    });
    const message = await manager.validateDefaultTaskWorkspace(SPACE_A);
    expect(message).toContain('/primary-a');
    expect(message).toContain('is not a git repository');
    expect(message).toContain('"dolmen" (/repo-b)');
    expect(message).toContain('/repo-c');
    expect(message).toContain('"workspace"');
  });

  test('counts the backfilled primary when no primary row exists', async () => {
    const { manager } = newManager({
      workspaces: new FakeWorkspaces([row(SPACE_A, '/repo-b', 'w2')]),
      io: fakeIo({ canHostTaskWorktree: async (path) => path === '/repo-b' }),
    });
    const message = await manager.validateDefaultTaskWorkspace(SPACE_A);
    expect(message).toContain('/primary-a');
    expect(message).toContain('/repo-b');
  });

  test('null for an unknown space', async () => {
    const { manager } = newManager({ spaces: [] });
    await expect(manager.validateDefaultTaskWorkspace('ghost')).resolves.toBeNull();
  });

  test('drops unusable secondaries from the alternatives and names the none-usable case', async () => {
    const { manager } = newManager({
      workspaces: new FakeWorkspaces([
        row(SPACE_A, '/primary-a', 'w1', true),
        row(SPACE_A, '/repo-b', 'w2', false, 'dolmen'),
        row(SPACE_A, '/repo-c', 'w3'),
      ]),
      io: fakeIo({ canHostTaskWorktree: async (path) => path === '/repo-c' }),
    });
    const message = await manager.validateDefaultTaskWorkspace(SPACE_A);
    expect(message).toContain('/repo-c');
    expect(message).not.toContain('/repo-b');

    const noneUsable = await newManager({
      workspaces: new FakeWorkspaces([
        row(SPACE_A, '/primary-a', 'w1', true),
        row(SPACE_A, '/repo-b', 'w2'),
      ]),
      io: fakeIo({ canHostTaskWorktree: async () => false }),
    }).manager.validateDefaultTaskWorkspace(SPACE_A);
    expect(noneUsable).toContain('No registered workspace of this space can currently host');
    expect(noneUsable).toContain('"workspace"');
  });
});
