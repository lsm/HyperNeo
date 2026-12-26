import { homedir } from 'node:os';
import { basename } from 'node:path';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { parsePrUrl } from '../../../github/parse-pr-url.ts';
import { spawnInWorker } from '../../../runtime-spawn/index.ts';
import type { NeoTodoWorkAccount } from '../../pack-contract.ts';
import { CodingPrFilePages, codingPrFilePagesMatch, readCodingPrFilePages } from './pr-files.ts';
import { codingPrMeasurementReads, codingPrMeasurementWrites } from './work-account-worker.ts';

type Size = NonNullable<NeoTodoWorkAccount['size']>;

const emptySize = (): Size => ({ files: 0, lines: 0, testLines: 0 });
const excluded = /(?:\.lockb?|\.snap|\.mdx?|\.rst|\.adoc)$/i;
const lockfiles = new Set(['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json']);
const docs = /(?:^|\/)(?:docs?|documentation)\//i;
const tests = /(?:^|\/)(?:__tests__|test|tests)\/|\.(?:test|spec)\.[^.]+$/i;

async function readSize(url: string, head: string): Promise<Size | null> {
  const meta = parsePrUrl(url);
  if (!meta) return null;
  const response = await readCodingPrFilePages(meta, homedir(), spawnInWorker, true);
  const pages = CodingPrFilePages.safeParse(response.ok ? response.data : null);
  if (!pages.success) return null;
  const first = pages.data[0].data.repository.pullRequest;
  if (!codingPrFilePagesMatch(pages.data, { headRefOid: head, baseRefOid: first.baseRefOid }))
    return null;
  const files = pages.data.flatMap((page) => page.data.repository.pullRequest.files.nodes);
  if (
    new Set(files.map(({ path }) => path)).size !== files.length ||
    pages.data.some((page) => page.data.repository.pullRequest.files.totalCount !== files.length)
  )
    return null;
  const size = emptySize();
  for (const { path, additions, deletions } of files) {
    if (additions === undefined || deletions === undefined) return null;
    if (docs.test(path) || excluded.test(path) || lockfiles.has(basename(path))) continue;
    size.files++;
    size[tests.test(path) ? 'testLines' : 'lines'] += additions + deletions;
  }
  return size;
}

export function createCodingWorkAccounts(database: () => Database, host: string) {
  const gateway = () => gatewayFor(database());
  return {
    async captureMerged() {
      for (const subject of await gateway().call(codingPrMeasurementReads, 'pending')) {
        const size = await readSize(
          `https://${host}/${subject.repo}/pull/${subject.number}`,
          subject.head
        );
        if (size) await gateway().call(codingPrMeasurementWrites, 'record', subject, size, false);
      }
    },
    async captureReview(url: string, head: string) {
      const pr = parsePrUrl(url);
      if (!pr) return;
      const subject = { repo: pr.owner + '/' + pr.repo, number: Number(pr.number), head };
      if (
        await gateway().call(
          codingPrMeasurementReads,
          'reviewRecorded',
          subject.repo,
          subject.number,
          head
        )
      )
        return;
      const size = await readSize(url, head);
      if (size) await gateway().call(codingPrMeasurementWrites, 'record', subject, size, true);
    },
    async read(todos: readonly NeoTodo[]) {
      return new Map(await gateway().call(codingPrMeasurementReads, 'read', todos));
    },
    async shipped(todoIds: readonly string[]): Promise<string[]> {
      return gateway().call(codingPrMeasurementReads, 'shipped', todoIds);
    },
  };
}
