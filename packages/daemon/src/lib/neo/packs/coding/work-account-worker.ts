import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { parsePrUrl } from '../../../github/parse-pr-url.ts';
import type { NeoTodoWorkAccount } from '../../pack-contract.ts';
import { codingPrKey } from './pr-key.ts';
import type { CodingLedgerRow } from './pr-ledger.ts';
import { CodingTodoPrRepository } from './todo-prs.ts';
import { codingNamedPrKeys } from './turn-owner.ts';
import { codingCanonicalRepo } from './watched-repos.ts';

type Size = NonNullable<NeoTodoWorkAccount['size']>;
type Subject = { repo: string; number: number; head: string };
type AccountInput = {
  id: string;
  urls: readonly string[];
  closed?: readonly string[];
  reviewHead?: string;
};

const emptySize = (): Size => ({ files: 0, lines: 0, testLines: 0 });

export function codingApprovedHead(url: string, evidence: string | null): string | undefined {
  const prefix = url + ' approved on ';
  return evidence?.startsWith(prefix)
    ? /^[a-f\d]{40}(?= \()/i.exec(evidence.slice(prefix.length))?.[0]
    : undefined;
}

type Measurement = Subject & { state?: CodingLedgerRow['state']; size?: Size; review?: boolean };

function writeMeasurements(db: Database, rows: readonly Measurement[]): number {
  const insert = db.prepare(
    `INSERT INTO pack_coding_pr_measurements
       (repo, number, head, changes_requested, failing, merged, observed, size_json, review_size_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo, number, head) DO UPDATE SET
       changes_requested = MAX(changes_requested, excluded.changes_requested),
       failing = MAX(failing, excluded.failing), merged = MAX(merged, excluded.merged),
       observed = MAX(observed, excluded.observed), size_json = COALESCE(size_json, excluded.size_json),
       review_size_json = COALESCE(review_size_json, excluded.review_size_json)`
  );
  for (const { repo, number, head, state, size, review } of rows) {
    const encoded = size ? JSON.stringify(size) : null;
    insert.run(
      repo,
      number,
      head,
      Number(state === 'changes_requested'),
      Number(state === 'failing'),
      Number(state === 'merged'),
      Number(state !== undefined),
      review ? null : encoded,
      review ? encoded : null
    );
  }
  return rows.length;
}

const recordMeasurements = (superpipe({})('coding.record-pr-measurements') as PipelineAPI)
  .input(['db', 'rows'])
  .pipe(writeMeasurements, ['db', 'rows'], 'written')
  .end('written') as (db: Database, rows: readonly Measurement[]) => number;

export class CodingPrMeasurementRepository {
  constructor(private readonly db: Database) {}

  recordObserved(rows: readonly CodingLedgerRow[]): void {
    recordMeasurements(this.db, rows);
  }

  pending(): Subject[] {
    const pending = this.db
      .prepare(
        `SELECT l.repo, l.number, l.head, l.owner FROM pack_coding_pr_ledger l
        JOIN pack_coding_pr_measurements m USING (repo, number, head)
       WHERE l.state = 'merged' AND m.size_json IS NULL`
      )
      .all() as (Subject & { owner: string | null })[];
    if (!pending.length) return [];
    const urls = this.db
      .prepare(
        `SELECT u.value AS url FROM neo_todos t, json_each(t.check_json, '$.params.urls') u
       WHERE json_extract(t.check_json, '$.pack') = 'coding' AND u.type = 'text'
       UNION
       SELECT json_extract(p.value, '$.url') AS url FROM pack_coding_todo_prs t, json_each(t.prs_json) p`
      )
      .all() as { url: string }[];
    const linked = new Set(
      urls.flatMap(({ url }) => {
        const pr = parsePrUrl(url);
        return pr
          ? [codingCanonicalRepo(this.db, pr.owner + '/' + pr.repo) + '#' + Number(pr.number)]
          : [];
      })
    );
    return pending.filter(({ owner, repo, number }) => owner || linked.has(repo + '#' + number));
  }

  reviewRecorded(repo: string, number: number, head: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM pack_coding_pr_measurements
       WHERE repo = ? AND number = ? AND head = ? AND review_size_json IS NOT NULL`
        )
        .get(codingCanonicalRepo(this.db, repo), number, head)
    );
  }

  record(subject: Subject, size: Size, review: boolean): void {
    recordMeasurements(this.db, [
      {
        ...subject,
        repo: codingCanonicalRepo(this.db, subject.repo),
        size,
        review,
      },
    ]);
  }

  shipped(todoIds: readonly string[]): string[] {
    const opened = this.db
      .prepare(
        `SELECT t.id AS id, json_extract(p.value, '$.url') AS url
           FROM json_each(?) asked CROSS JOIN neo_todos t ON t.id = asked.value
           JOIN pack_coding_todo_prs r ON r.todo_id = t.id, json_each(r.prs_json) p
          WHERE t.state = 'done' AND json_extract(t.check_json, '$.kind') = 'pr_merged'
            AND json_extract(p.value, '$.createdAt') >= t.started_at`
      )
      .all(JSON.stringify(todoIds)) as { id: string; url: string }[];
    const changed = this.db.prepare(
      `SELECT 1 FROM pack_coding_pr_measurements
        WHERE repo = ? AND number = ? AND merged = 1 AND json_extract(size_json, '$.files') > 0`
    );
    return opened.flatMap(({ id, url }) => {
      const pr = parsePrUrl(url);
      return pr &&
        changed.get(codingCanonicalRepo(this.db, `${pr.owner}/${pr.repo}`), Number(pr.number))
        ? [id]
        : [];
    });
  }

  read(todos: readonly NeoTodo[]): [string, NeoTodoWorkAccount][] {
    const todoPrs = new CodingTodoPrRepository(this.db);
    const inputs = todos.flatMap((todo): AccountInput[] => {
      if (todo.check?.pack !== 'coding') return [];
      if (todo.check.kind === 'pr_approved') {
        const url = String(todo.check.params.url);
        const reviewHead = codingApprovedHead(url, todo.evidence);
        return reviewHead && codingPrKey(url) ? [{ id: todo.id, urls: [url], reviewHead }] : [];
      }
      const prs = todoPrs.prs(todo.id);
      return [
        {
          id: todo.id,
          urls: [...codingNamedPrKeys(todo), ...prs.flatMap((pr) => codingPrKey(pr.url) ?? [])],
          closed: prs
            .filter((pr) => pr.state === 'CLOSED')
            .flatMap((pr) => codingPrKey(pr.url) ?? []),
        },
      ];
    });
    const key = (url: string) => {
      const pr = parsePrUrl(url)!;
      return [codingCanonicalRepo(this.db, pr.owner + '/' + pr.repo), Number(pr.number)] as const;
    };
    const facts = this.db.prepare(
      `SELECT SUM(changes_requested) AS changes_requested, SUM(failing) AS failing,
              MAX(observed) AS observed, MAX(CASE WHEN merged THEN size_json END) AS size
       FROM pack_coding_pr_measurements WHERE repo = ? AND number = ?`
    );
    const review = this.db.prepare(
      `SELECT review_size_json AS size FROM pack_coding_pr_measurements
       WHERE repo = ? AND number = ? AND head = ?`
    );
    return inputs.flatMap(({ id, urls, closed, reviewHead }) => {
      if (!urls.length) return [];
      if (reviewHead) {
        const row = review.get(...key(urls[0]), reviewHead) as { size: string | null } | null;
        return row?.size ? [[id, { size: JSON.parse(row.size) as Size }]] : [];
      }
      const closedKeys = new Set(closed?.map((url) => JSON.stringify(key(url))));
      const keys = new Map(urls.map((url) => [JSON.stringify(key(url)), key(url)]));
      const rows = [...keys].map(([ref, args]) => ({
        ...(facts.get(...args) as {
          changes_requested: number;
          failing: number;
          observed: number;
          size: string | null;
        }),
        closed: closedKeys.has(ref),
      }));
      const account: NeoTodoWorkAccount = {};
      if (rows.every((row) => row.observed)) {
        account.rework = {
          changes_requested: rows.reduce((sum, row) => sum + row.changes_requested, 0),
          failing: rows.reduce((sum, row) => sum + row.failing, 0),
        };
      }
      const sized = rows.filter((row) => !row.closed || row.size);
      if (sized.length && sized.every((row) => row.size)) {
        account.size = sized.reduce((total, row) => {
          const { files, lines, testLines } = JSON.parse(row.size!) as Size;
          return {
            files: total.files + files,
            lines: total.lines + lines,
            testLines: total.testLines + testLines,
          };
        }, emptySize());
      }
      return account.size || account.rework ? [[id, account]] : [];
    });
  }
}

export const codingPrMeasurementReads = defineRepositoryOp(
  'coding.prMeasurementReads',
  'read',
  CodingPrMeasurementRepository,
  ['pending', 'reviewRecorded', 'shipped', 'read'] as const
);
export const codingPrMeasurementWrites = defineRepositoryOp(
  'coding.prMeasurementWrites',
  'write',
  CodingPrMeasurementRepository,
  ['record'] as const
);
