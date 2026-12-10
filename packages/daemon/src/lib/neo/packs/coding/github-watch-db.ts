import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { SessionEventSubscriptionRepository } from '../../../../storage/repositories/session-event-subscription-repository.ts';

class GitHubWatchSources {
  constructor(private readonly db: Database) {}

  list(): { topics: string[]; repos: (string | null)[] } {
    const todos = this.db
      .prepare(`SELECT DISTINCT coalesce(p.repo, a.repo) AS repo
      FROM neo_todos t JOIN neo_matters a ON a.id = t.matter_id
      LEFT JOIN pack_coding_todos p ON p.todo_id = t.id
      JOIN sessions s ON s.id = a.session_id
      WHERE s.status != 'archived' AND a.status = 'open' AND t.state IN ('todo', 'doing', 'blocked')
        AND json_extract(t.check_json, '$.pack') = 'coding'`)
      .all() as { repo: string | null }[];
    return {
      topics: new SessionEventSubscriptionRepository(this.db).listAll().map(({ topic }) => topic),
      repos: todos.map(({ repo }) => repo),
    };
  }
}

export const githubWatchReads = defineRepositoryOp(
  'github.watch.sources',
  'read',
  GitHubWatchSources,
  ['list']
);
