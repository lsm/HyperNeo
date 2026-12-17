import superpipe, { type PipelineAPI } from 'superpipe';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { codingCanonicalRepo } from './watched-repos.ts';
import { retireCodingReminders } from './pr-reminder-worker.ts';
import type { CodingIssueTodo } from './unclaimed-issues.ts';
import {
  NeoMatterRepository,
  type NeoQuestionDraft,
} from '../../../../storage/repositories/neo-matter-repository.ts';
import { openDaemonCard } from '../../daemon-card-write.ts';
import { CODING_ISSUES_UNCLAIMED, codingIssueSystemCards } from './issue-card.ts';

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
  .input(['db', 'repo', 'watch', 'retired'])
  .pipe(writeCodingIssueWatch, ['db', 'repo', 'watch'], 'saved')
  .pipe(
    (db: Database, retired: readonly string[]) =>
      retireCodingReminders(db, 'coding.issue_unclaimed', retired),
    ['db', 'retired'],
    'retiredCount'
  )
  .end('retiredCount') as (
  db: Database,
  repo: string,
  watch: CodingIssueWatch,
  retired: readonly string[]
) => number;

class CodingIssueWatchRepository {
  constructor(private readonly db: Database) {}

  forSweep(repo: string) {
    const canonical = codingCanonicalRepo(this.db, repo);
    return { canonical, watch: this.get(canonical) };
  }

  get(repo: string): (CodingIssueWatch & { repo: string }) | null {
    const key = repo.toLowerCase();
    const row = this.db
      .prepare(
        `SELECT repo, started_at AS startedAt, read_at AS readAt, episodes_json AS episodes
          FROM pack_coding_issue_watch
         WHERE repo = ? OR repo IN (SELECT alias FROM pack_coding_repo_aliases WHERE canonical = ?)
         ORDER BY repo = ? DESC, started_at LIMIT 1`
      )
      .get(key, key, key) as
      | { repo: string; startedAt: number; readAt: number | null; episodes: string }
      | undefined;
    return row ? { ...row, episodes: JSON.parse(row.episodes) } : null;
  }

  aliases(repo: string): string[] {
    return (
      this.db
        .prepare('SELECT alias FROM pack_coding_repo_aliases WHERE canonical = ? AND alias != ?')
        .all(repo.toLowerCase(), repo.toLowerCase()) as { alias: string }[]
    ).map(({ alias }) => alias);
  }

  latestCard(repo: string) {
    const row = this.db
      .prepare(
        `SELECT id FROM neo_questions WHERE cause = ? AND subject_json ->> '$.params.repo' = ?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(CODING_ISSUES_UNCLAIMED, repo) as { id: string } | undefined;
    return row ? new NeoMatterRepository(this.db).getQuestion(row.id) : null;
  }

  openCard(repo: string, id: string, sessionId: string, draft: NeoQuestionDraft, now: number) {
    const store = new NeoMatterRepository(this.db);
    if (this.latestCard(repo)?.state === 'open' || store.getQuestion(id)) return false;
    openDaemonCard(store, id, { sessionId }, draft, now, [{ systemCards: codingIssueSystemCards }]);
    return true;
  }

  retireCard(id: string, now: number) {
    const store = new NeoMatterRepository(this.db);
    const card = store.getQuestion(id);
    if (card?.state === 'open')
      store.retireQuestion(card, 'Someone took each issue on it, or it closed.', null, now);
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

  save(repo: string, watch: CodingIssueWatch, retired: readonly string[] = []): void {
    saveCodingIssueWatch(this.db, repo, watch, retired);
  }
}

export const codingIssueWatchReads = defineRepositoryOp(
  'coding.issue.watch.read',
  'read',
  CodingIssueWatchRepository,
  ['get', 'forSweep', 'aliases', 'latestCard', 'openTodos']
);
export const codingIssueWatchWrites = defineRepositoryOp(
  'coding.issue.watch.write',
  'write',
  CodingIssueWatchRepository,
  ['save', 'openCard', 'retireCard']
);
