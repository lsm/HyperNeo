import superpipe, { type PipelineAPI } from 'superpipe';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import type { CodingIssueTodo } from './unclaimed-issues.ts';

export type CodingIssueWatch = {
  startedAt: number;
  readAt: number | null;
  episodes: Record<string, number>;
};

function writeCodingIssueWatch(db: Database, repo: string, watch: CodingIssueWatch) {
  db.prepare(`INSERT INTO pack_coding_issue_watch (repo, started_at, read_at, episodes_json)
    VALUES (?, ?, ?, ?) ON CONFLICT(repo) DO UPDATE SET started_at = excluded.started_at,
      read_at = excluded.read_at, episodes_json = excluded.episodes_json`).run(
    repo.toLowerCase(),
    watch.startedAt,
    watch.readAt,
    JSON.stringify(watch.episodes)
  );
}

const saveCodingIssueWatch = (superpipe({})('coding.issue-watch.save') as PipelineAPI)
  .input(['db', 'repo', 'watch'])
  .pipe(writeCodingIssueWatch, ['db', 'repo', 'watch'], 'saved')
  .end('saved') as (db: Database, repo: string, watch: CodingIssueWatch) => void;

class CodingIssueWatchRepository {
  constructor(private readonly db: Database) {}

  get(repo: string): CodingIssueWatch | null {
    const row = this.db
      .prepare(
        'SELECT started_at AS startedAt, read_at AS readAt, episodes_json AS episodes FROM pack_coding_issue_watch WHERE repo = ?'
      )
      .get(repo.toLowerCase()) as
      | { startedAt: number; readAt: number | null; episodes: string }
      | undefined;
    return row ? { ...row, episodes: JSON.parse(row.episodes) } : null;
  }

  openTodos(): CodingIssueTodo[] {
    return this.db
      .prepare(`SELECT coalesce(p.repo, m.repo) AS repo, t.title || ' ' || coalesce(t.instruction, '') || ' ' ||
        coalesce(t.check_json, '') || ' ' || coalesce(t.artifacts_json, '') AS text
      FROM neo_todos t JOIN neo_matters m ON m.id = t.matter_id
      LEFT JOIN pack_coding_todos p ON p.todo_id = t.id
      WHERE m.status = 'open' AND t.state IN ('todo', 'doing', 'blocked')`)
      .all() as CodingIssueTodo[];
  }

  save(repo: string, watch: CodingIssueWatch): void {
    saveCodingIssueWatch(this.db, repo, watch);
  }
}

export const codingIssueWatchReads = defineRepositoryOp(
  'coding.issue.watch.read',
  'read',
  CodingIssueWatchRepository,
  ['get', 'openTodos']
);
export const codingIssueWatchWrites = defineRepositoryOp(
  'coding.issue.watch.write',
  'write',
  CodingIssueWatchRepository,
  ['save']
);
