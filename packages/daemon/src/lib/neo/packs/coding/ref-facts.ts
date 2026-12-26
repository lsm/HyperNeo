import type { Database } from '../../../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { callCodingBranchDb } from './branch-facts-db.ts';
import { codingRefReads, codingRefWrites } from './ref-facts-db.ts';
import { factRequests, factRow, factState, sharedRequest, writeFact } from './fact-reader.ts';
import { Logger } from '../../../logger.ts';
import { spawnInWorker, type SpawnFn } from '../../../runtime-spawn/index.ts';
import { readGithubRefStates, type NeoRef, type NeoRefState } from './ask-prs.ts';

const log = new Logger('NeoCodingLedger');
const FACTS = {
  table: 'pack_coding_ref_facts',
  key: 'subject',
  coverage: 'ref-state-view',
  source: 'github-reference-view',
  value: null as NeoRefState | null,
} as const;
const refRequests = factRequests<ReturnType<CodingRefFactsRepository['read']>>();

export class CodingRefFactsRepository {
  constructor(private readonly db: Database) {}

  private canonical(ref: NeoRef): NeoRef {
    const repo = `${ref.owner}/${ref.repo}`.toLowerCase();
    const alias = this.db
      .prepare('SELECT canonical FROM pack_coding_repo_aliases WHERE alias=?')
      .get(repo) as { canonical: string } | null;
    const [owner, name] = (alias?.canonical.toLowerCase() ?? repo).split('/');
    return { owner, repo: name, number: ref.number };
  }

  read(ref: NeoRef, now = Date.now(), maxAgeMs = 120_000) {
    const canonical = this.canonical(ref),
      row = factRow(this.db, FACTS, JSON.stringify(canonical));
    return {
      ref: canonical,
      ...factState(row, FACTS, now, maxAgeMs),
    };
  }

  readCurrent(ref: NeoRef, at = Date.now(), maxAgeMs = 120_000) {
    return callCodingBranchDb(
      () => gatewayFor(this.db).call(codingRefReads, 'read', ref, at, maxAgeMs),
      'coding.ref.db'
    );
  }

  refresh(
    ref: NeoRef,
    spawn: SpawnFn = spawnInWorker,
    now = Date.now,
    reuseTerminal = false
  ): Promise<ReturnType<CodingRefFactsRepository['read']>> {
    const reads = refRequests(this.db);
    const key = `${reuseTerminal ? 'read' : 'refresh'}:${JSON.stringify({
      owner: ref.owner.toLowerCase(),
      repo: ref.repo.toLowerCase(),
      number: ref.number,
    })}`;
    return sharedRequest(reads, key, () => this.collectCurrent(ref, spawn, now, reuseTerminal));
  }

  private async collectCurrent(
    ref: NeoRef,
    spawn: SpawnFn,
    now: () => number,
    reuseTerminal: boolean
  ) {
    const current = await this.readCurrent(ref, now());
    if (
      reuseTerminal &&
      current.view.status === 'known' &&
      current.view.value.kind === 'pr' &&
      current.view.value.done
    )
      return current;
    const canonical = current.ref,
      key = JSON.stringify(canonical);
    return sharedRequest(refRequests(this.db), key, () =>
      this.collect(canonical, current.observationRevision, spawn, now)
    );
  }

  private async collect(ref: NeoRef, revision: number, spawn: SpawnFn, now: () => number) {
    let value: NeoRefState | null = null,
      requests = 0;
    try {
      const measured: SpawnFn = (args, options) => {
        requests++;
        return spawn(args, options);
      };
      value = (await readGithubRefStates([ref], measured, true))?.[0] ?? null;
    } catch {}
    log.info('PR ledger reference GitHub read', { ref, lookups: requests, ok: value !== null });
    return callCodingBranchDb(
      () => gatewayFor(this.db).call(codingRefWrites, 'observe', ref, revision, value, now()),
      'coding.ref.db'
    );
  }

  observe(ref: NeoRef, revision: number, value: NeoRefState | null, at: number) {
    const key = JSON.stringify(ref);
    const before = factRow(this.db, FACTS, key);
    if ((before?.observation_revision ?? 0) === revision)
      writeFact(this.db, FACTS, key, before, value, revision, at);
    return this.read(ref, at);
  }
}
