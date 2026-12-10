import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../../storage/db-gateway/db-gateway.ts';
import { githubWatchReads } from '../../../storage/repositories/github-watch-inventory-worker.ts';
import { githubRepoOfTopic } from '../session-event-operations.ts';
import type { GitHubWatchedRepo } from './github-repository.ts';
import type { NeoAttentionEvent } from '../../neo/attention/decide.ts';
import { deliverCodingHealth } from '../../neo/packs/coding/health-delivery.ts';
import type { CodingPrLedgerRepository } from '../../neo/packs/coding/pr-ledger.ts';

type Repo = { owner: string; repo: string };

export class GitHubWatchInventory {
  constructor(private readonly db: Database) {}

  async list(): Promise<Repo[]> {
    const { topics, repos } = await gatewayFor(this.db).call(githubWatchReads, 'list');
    const candidates = [
      ...topics.map(githubRepoOfTopic),
      ...repos.map((repo) =>
        repo && /^(github\.com\/)?[\w.-]+\/[\w.-]+$/.test(repo)
          ? githubRepoOfTopic(`github/${repo.replace(/^github\.com\//, '')}/`)
          : null
      ),
    ];
    return [
      ...new Map(
        candidates
          .filter((repo): repo is Repo => repo !== null)
          .map((repo) => [`${repo.owner}/${repo.repo}`.toLowerCase(), repo])
      ).values(),
    ];
  }

  async references(owner: string, repo: string): Promise<boolean> {
    return (await this.list()).some(
      (row) =>
        row.owner.toLowerCase() === owner.toLowerCase() &&
        row.repo.toLowerCase() === repo.toLowerCase()
    );
  }
}

export const reportGitHubWatchHealth = (superpipe({})('github-watch-health') as PipelineAPI)
  .input(['ledger', 'repos', 'reached', 'attend', 'now'])
  .pipe(
    async (
      ledger: CodingPrLedgerRepository,
      repos: GitHubWatchedRepo[],
      reached: Set<string>,
      now: number
    ) => {
      const groups = new Map<string, boolean>();
      for (const repo of repos) {
        const key = `polling:${repo.owner}/${repo.repo}`.toLowerCase();
        groups.set(key, (groups.get(key) ?? true) && reached.has(repo.id));
      }
      for (const [key, complete] of groups)
        await ledger.write('recordHealth', key, {
          at: now,
          outcome: complete ? 'complete' : 'not_reached',
        });
      return [...groups.keys()];
    },
    ['ledger', 'repos', 'reached', 'now'],
    'keys'
  )
  .pipe(deliverCodingHealth, ['ledger', 'keys', 'attend', 'now'])
  .endAsync() as (
  ledger: CodingPrLedgerRepository,
  repos: GitHubWatchedRepo[],
  reached: Set<string>,
  attend: (event: NeoAttentionEvent) => Promise<unknown>,
  now: number
) => Promise<void>;
