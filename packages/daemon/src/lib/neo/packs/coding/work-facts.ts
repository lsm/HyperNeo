import type { NeoWorkPr } from '@hyperneo/shared/types/neo-snapshot';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { callCodingBranchDb } from './branch-facts-db.ts';
import { codingWorkReads, codingWorkWrites } from './work-facts-db.ts';
import { parsePrUrl } from '../../../github/parse-pr-url.ts';
import { factRequests, factRow, factState, sharedRequest, writeFact } from './fact-reader.ts';
import { Logger } from '../../../logger.ts';
import { spawnInWorker, type SpawnFn } from '../../../runtime-spawn/index.ts';
import { NEO_WORK_PR_READ_MS, readGithubPrs } from './work-prs.ts';

const log = new Logger('NeoCodingLedger');
const FACTS = {
  table: 'pack_coding_work_facts',
  key: 'url',
  coverage: 'work-pr-view',
  source: 'github-work-view',
  value: null as NeoWorkPr | null,
} as const;
const workRequests = factRequests<ReturnType<CodingWorkFactsRepository['read']>>();

export class CodingWorkFactsRepository {
  constructor(private readonly db: Database) {}

  private canonical(url: string): string | null {
    const pr = parsePrUrl(url.toLowerCase());
    if (!pr) return null;
    const repo = `${pr.owner}/${pr.repo}`;
    const alias =
      pr.host === 'github.com'
        ? (this.db
            .prepare('SELECT canonical FROM pack_coding_repo_aliases WHERE alias=?')
            .get(repo) as { canonical: string } | null)
        : null;
    return `https://${pr.host}/${alias?.canonical.toLowerCase() ?? repo}/pull/${pr.number}`;
  }

  read(url: string, now = Date.now(), maxAgeMs = NEO_WORK_PR_READ_MS) {
    const canonical = this.canonical(url),
      row = canonical ? factRow(this.db, FACTS, canonical) : null;
    return {
      url: canonical ?? url,
      ...factState(row, FACTS, now, maxAgeMs),
    };
  }

  readCurrent(url: string, at = Date.now(), maxAgeMs = NEO_WORK_PR_READ_MS) {
    return callCodingBranchDb(
      () => gatewayFor(this.db).call(codingWorkReads, 'read', url, at, maxAgeMs),
      'coding.work.db'
    );
  }

  refresh(
    url: string,
    spawn: SpawnFn = spawnInWorker,
    now = Date.now
  ): Promise<ReturnType<CodingWorkFactsRepository['read']>> {
    const reads = workRequests(this.db),
      key = `request:${url.toLowerCase()}:status`;
    return sharedRequest(reads, key, () => this.collectCurrent(url, spawn, now));
  }

  private async collectCurrent(url: string, spawn: SpawnFn, now: () => number) {
    const valid = parsePrUrl(url.toLowerCase());
    const current = await this.readCurrent(url, now());
    if (!valid) return current;
    const canonical = current.url;
    return sharedRequest(workRequests(this.db), `${canonical}:status`, () =>
      this.collect(canonical, current.observationRevision, spawn, now)
    );
  }

  private async collect(url: string, revision: number, spawn: SpawnFn, now: () => number) {
    let value: NeoWorkPr | null = null,
      requests = 0;
    try {
      const measured: SpawnFn = (args, options) => {
        requests++;
        return spawn(args, options);
      };
      value = (await readGithubPrs([url], measured))?.[0] ?? null;
    } catch {}
    log.info('PR ledger work GitHub read', { url, lookups: requests, ok: value !== null });
    return callCodingBranchDb(
      () => gatewayFor(this.db).call(codingWorkWrites, 'observe', url, revision, value, now()),
      'coding.work.db'
    );
  }

  observe(url: string, revision: number, value: NeoWorkPr | null, at: number) {
    const before = factRow(this.db, FACTS, url);
    if ((before?.observation_revision ?? 0) === revision)
      writeFact(this.db, FACTS, url, before, value, revision, at);
    return this.read(url, at);
  }
}
