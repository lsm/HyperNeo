import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { vi } from 'vitest';
import { Database } from '../../../../src/storage/sqlite-compat';
import { GitHubEventExtensionRepository } from '../../../../src/lib/external-events/github/github-repository';
import { createSpaceGitHubTables } from '../../../../../space/src/storage/schema/space-github';
import { persistGitHubFilterCurrentUser } from '../../../../src/storage/repositories/github-filter-persist';
import { persistGitHubSpaceEnabled } from '../../../../src/storage/repositories/github-space-enabled-persist';
import { persistGitHubPollingIntent } from '../../../../src/storage/repositories/github-polling-intent-persist';
import { persistGitHubWatchedRepoUpdate } from '../../../../src/storage/repositories/github-watched-update-persist';
import {
  createWatchedTable,
  insertWatchedRow,
  mappedWatchedRow,
} from '../../helpers/github-watched-read-fixture';

describe('GitHub column writes', () => {
  let db: Database;
  let runs: { sql: string; args: unknown[] }[];
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE spaces(id TEXT PRIMARY KEY)');
    createWatchedTable(db);
    createSpaceGitHubTables(db);
    new GitHubEventExtensionRepository(db);
    insertWatchedRow(db);
    runs = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((...args) => {
      const statement = prepare(...args);
      return new Proxy(statement, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (typeof value !== 'function') return value;
          return (...bindings: unknown[]) => {
            if (key === 'run') runs.push({ sql: args[0], args: bindings });
            return Reflect.apply(value, target, bindings);
          };
        },
      });
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  test.each([
    ['filter_current_user', persistGitHubFilterCurrentUser],
    ['polling_intent', persistGitHubPollingIntent],
  ])('%s upsert keeps its statement text', (column, persist) => {
    expect(persist(db, 'synthetic-space', true, 41)).toBeUndefined();
    expect(runs).toEqual([
      {
        sql: `INSERT INTO space_github_source_settings (space_id, enabled, ${column}, created_at, updated_at)
				 VALUES (?, 1, ?, ?, ?)
				 ON CONFLICT(space_id) DO UPDATE SET ${column} = excluded.${column}, updated_at = excluded.updated_at`,
        args: ['synthetic-space', 1, 41, 41],
      },
    ]);
  });

  test('enabled upsert keeps its statement text', () => {
    expect(persistGitHubSpaceEnabled(db, 'synthetic-space', false, 41)).toBe(1);
    expect(runs[0]).toEqual({
      sql: `INSERT INTO space_github_source_settings (space_id, enabled, created_at, updated_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(space_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      args: ['synthetic-space', 0, 41, 41],
    });
    expect(runs).toHaveLength(2);
  });

  const identity = { spaceId: 'synthetic-space', owner: 'OwnerZ', repo: 'repo-z' };
  const bits = () => {
    const { args } = runs[0];
    return [args[0], args[1], args[2], args[6], args[7]];
  };

  test('watched update keeps stored flags when the caller omits them', () => {
    persistGitHubWatchedRepoUpdate(db, identity, mappedWatchedRow, 41);
    expect(bits()).toEqual([1, 1, 1, 1, 0]);
    expect(runs[0].args[9]).toBe('synthetic diagnostic');
    runs = [];
    persistGitHubWatchedRepoUpdate(
      db,
      identity,
      {
        ...mappedWatchedRow,
        enabled: false,
        webhookEnabled: false,
        pollingEnabled: false,
        webhookAutoRegistered: false,
        webhookActive: null,
      },
      41
    );
    expect(bits()).toEqual([0, 0, 0, 0, null]);
  });

  test.each([
    [true, true, 1],
    [false, false, 0],
    [false, null, null],
  ])('watched update prefers caller flags %p and active %p', (flag, active, expected) => {
    persistGitHubWatchedRepoUpdate(
      db,
      {
        ...identity,
        enabled: flag,
        webhookEnabled: flag,
        pollingEnabled: flag,
        webhookAutoRegistered: flag,
        webhookActive: active,
        webhookLastError: null,
      },
      { ...mappedWatchedRow, webhookActive: true },
      41
    );
    const bit = flag ? 1 : 0;
    expect(bits()).toEqual([bit, bit, bit, bit, expected]);
    expect(runs[0].args[9]).toBeNull();
  });
});
