import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitHubEventExtensionRepository } from '../../../../src/lib/external-events/github/github-repository.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createWatchedTable } from '../../helpers/github-watched-read-fixture.ts';

describe('GitHub repository with Space tables absent', () => {
  let db: Database;
  const tables = () =>
    (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[])
      .map((row) => row.name)
      .sort();

  beforeEach(() => {
    db = new Database(':memory:');
    createWatchedTable(db);
  });
  afterEach(() => db.close());

  it('constructs no tables and leaves legacy rows unread for session scope', () => {
    db.prepare(
      `INSERT INTO space_github_watched_repos (id, space_id, polling_enabled) VALUES ('r', 'sessions', 1)`
    ).run();
    const repo = new GitHubEventExtensionRepository(db);
    expect(tables()).toEqual(['github_session_watched_repos', 'space_github_watched_repos']);
    expect(repo.listWatchedRepos()).toEqual([]);
    expect(repo.listWatchedRepos('sessions')).toEqual([]);
  });
});
