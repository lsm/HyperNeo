import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { GitHubEventExtensionRepository } from '../../../../src/lib/external-events/github/github-repository.ts';
import type { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('GitHubEventExtensionRepository tables', () => {
  let db: Database;
  let repo: GitHubEventExtensionRepository;
  let registerTables: (id?: string) => void;
  let updateSharedAutoHook: typeof import('../../../../../space/src/github/webhooks/webhook-repo-store').updateSharedAutoHook;

  const copyTable = (from: string, to: string) => {
    const { sql } = db.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(from) as {
      sql: string;
    };
    db.exec(sql.replace(from, to));
  };
  const watch = (spaceId: string, name: string) =>
    repo.upsertWatchedRepo({
      spaceId,
      owner: 'acme',
      repo: name,
      pollingEnabled: true,
      webhookAutoRegistered: true,
      webhookRemoteId: 7,
      webhookSecret: 'synthetic-secret',
      webhookUrl: 'https://example.invalid/hook',
    });
  const polled = () => repo.listPollingRepos().map((row) => row.repo);

  beforeEach(async () => {
    vi.resetModules();
    const { createTables, runMigrations } = await import('../../../../src/storage/schema/index.ts');
    const sqlite = await import('../../../../src/storage/sqlite-compat.ts');
    const { registerSchemaExtension } = await import(
      '../../../../src/storage/schema/extensions.ts'
    );
    const github = await import('../../../../src/lib/external-events/github/github-repository.ts');
    db = new sqlite.Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    copyTable('github_session_watched_repos', 'plugin_repos');
    copyTable('github_session_source_settings', 'plugin_settings');
    db.exec("CREATE TABLE plugin_owners (id TEXT); INSERT INTO plugin_owners VALUES ('team')");
    registerTables = (id = 'plugin') =>
      registerSchemaExtension({
        id,
        tables: () => {},
        githubTables: {
          watched: 'plugin_repos',
          settings: 'plugin_settings',
          owners: 'plugin_owners',
        },
      });
    ({ updateSharedAutoHook } = await import(
      '../../../../../space/src/github/webhooks/webhook-repo-store.ts'
    ));
    repo = new github.GitHubEventExtensionRepository(db);
  });
  afterEach(() => db.close());

  test('polls its own repositories plus those in the tables an extension registered', () => {
    registerTables();
    watch('sessions', 'own');
    watch('team', 'shared');
    expect(polled()).toEqual(['own', 'shared']);
    expect(db.prepare('SELECT repo FROM plugin_repos').all()).toEqual([{ repo: 'shared' }]);
    expect(repo.removeWatchedRepo('team', 'acme', 'shared')).toBe(true);
    expect(polled()).toEqual(['own']);
  });

  test('saves an extension scope in the registered settings table', () => {
    registerTables();
    repo.setRepoEnabled('team', false);
    repo.setPollingIntent('team', true);
    expect(repo.isScopeEnabled('team')).toBe(false);
    expect(repo.isScopeEnabled('sessions')).toBe(true);
    expect(
      db.prepare('SELECT space_id, enabled, polling_intent FROM plugin_settings').all()
    ).toEqual([{ space_id: 'team', enabled: 0, polling_intent: 1 }]);
  });

  test('counts polling only for scopes that still exist', () => {
    registerTables();
    for (const scope of ['team', 'gone']) {
      watch(scope, 'shared');
      repo.setPollingIntent(scope, true);
    }
    expect(repo.listAllPollingConfiguredRepos().map((row) => row.spaceId)).toEqual(['team']);
    expect(repo.countSpacesWithPollingIntent()).toBe(1);
  });

  test('updates a shared webhook in every registered table', () => {
    registerTables();
    watch('sessions', 'shared');
    watch('team', 'shared');
    updateSharedAutoHook(db, {
      owner: 'acme',
      repo: 'shared',
      previousWebhookRemoteId: 7,
      webhookRemoteId: 8,
      webhookSecret: 'synthetic-next',
      webhookUrl: 'https://example.invalid/next',
      webhookActive: true,
      webhookLastCheckedAt: 1,
      webhookConfiguredAt: 1,
    });
    expect(repo.listWatchedRepos().map((row) => row.webhookRemoteId)).toEqual([8, 8]);
  });

  test('refuses GitHub tables from a second extension, whose scopes it could not route', () => {
    registerTables();
    registerTables();
    expect(() => registerTables('second')).toThrow(
      'Extension "plugin" already registered the GitHub tables'
    );
    watch('team', 'shared');
    expect(polled()).toEqual(['shared']);
  });

  test('leaves the tables of an extension that is turned off alone', async () => {
    const { SPACE_SCHEMA } = await import(
      '../../../../../space/src/storage/schema/space-schema.ts'
    );
    copyTable('github_session_watched_repos', SPACE_SCHEMA.githubTables!.watched);
    db.exec(`INSERT INTO ${SPACE_SCHEMA.githubTables!.watched}
      (id, space_id, owner, repo, enabled, polling_enabled, created_at, updated_at)
      VALUES ('old', 'old-space', 'acme', 'old', 1, 1, 1, 1)`);
    watch('sessions', 'own');
    expect(polled()).toEqual(['own']);
    expect(repo.getWatchedRepo('old-space', 'acme', 'old')).toBeNull();
    expect(repo.getWatchedRepoById('old')).toBeNull();
    expect(repo.removeWatchedRepo('old-space', 'acme', 'old')).toBe(false);
    expect(() => watch('old-space', 'new')).toThrow('not initialized for scope "old-space"');
  });
});
