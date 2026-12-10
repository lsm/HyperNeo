import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createCodingPack } from '../../../packages/daemon/src/lib/neo/packs/coding/pack.ts';
import { CodingPrEventRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-events.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingPrSweepRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-sweep.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';

const run = resolve(process.argv.at(-1)!);
const repo = 'synthetic/work-size';
const head = (number: number) => number.toString(16).padStart(40, '0');
const url = (number: number) => 'https://github.com/' + repo + '/pull/' + number;
const file = (path: string, additions: number, deletions = 0) => ({ path, additions, deletions });
const firstPage = [
  ...Array.from({ length: 98 }, (_, index) => file('src/file-' + index + '.ts', 1)),
  file('src/__tests__/work.ts', 4, 1),
  file('docs/example.ts', 500),
];
const pages = (number: number, lists: ReturnType<typeof file>[][]) =>
  lists.map((nodes, index) => ({
    data: {
      repository: {
        pullRequest: {
          headRefOid: head(number),
          baseRefOid: head(99),
          files: {
            nodes,
            totalCount: lists.flat().length,
            pageInfo: { hasNextPage: index < lists.length - 1, endCursor: 'cursor-' + index },
          },
        },
      },
    },
  }));

assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(process.env[key], undefined);
for (const dir of ['bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });

const calls = join(run, 'calls');
writeFileSync(calls, '');
writeFileSync(
  join(run, 'pages-1'),
  JSON.stringify(
    pages(1, [
      firstPage,
      [file('bun.lock', 800), file('src/view.snap', 80), file('src/one.ts', 2, 3)],
    ])
  )
);
const secondPrPages = pages(2, [[file('tests/work.spec.ts', 8)]]);
const incomplete = pages(2, [[file('tests/work.spec.ts', 8)], [file('src/unseen.ts', 99)]]);
writeFileSync(join(run, 'pages-2'), JSON.stringify(incomplete.slice(0, 1)));
writeFileSync(join(run, 'pages-3'), JSON.stringify(pages(3, [[file('src/review.ts', 7, 1)]])));
writeFileSync(
  join(run, 'bin/gh'),
  `#!/bin/sh
case "$*" in
  "pr view "*"/pull/3 "*) printf '%s\\n' '{"headRefOid":"${head(3)}","state":"OPEN","body":""}' ;;
  "pr checks "*) printf '%s\\n' '[{"bucket":"pass","name":"CI","link":"https://github.com/check"}]' ;;
  *CodingMergeFiles*)
    for arg in "$@"; do
      case "$arg" in number=*) number=$(printf '%s' "$arg" | cut -d= -f2) ;; esac
    done
    printf '%s\\n' "$number" >> "${calls}"
    cat "${run}/pages-$number"
    ;;
  *) exit 2 ;;
esac
`,
  { mode: 0o700 }
);
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;

const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const now = Date.now();
type State = 'OPEN' | 'MERGED';
const pr = (
  number: number,
  state: State,
  revision = number,
  reviewDecision: string | null = null,
  ci = 'SUCCESS'
) => ({
  number,
  state,
  headRefOid: head(revision),
  reviewDecision,
  title: 'Synthetic PR ' + number,
  headRefName: 'feature-' + number,
  isDraft: false,
  mergeable: 'MERGEABLE',
  closedAt: state === 'MERGED' ? new Date(now).toISOString() : null,
  commits: { nodes: [{ commit: { statusCheckRollup: { state: ci } } }] },
});
const observed: Record<string, unknown> = {};

try {
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const ledger = new CodingPrLedgerRepository(db);
  let open = [pr(1, 'OPEN', 1, 'CHANGES_REQUESTED'), pr(2, 'OPEN')];
  let done: typeof open = [];
  const pack = createCodingPack({
    database: () => db,
    readPrs: async () => [],
    todoPrs: new CodingTodoPrRepository(db),
    prLedger: ledger,
    prEvents: new CodingPrEventRepository(db),
    prSweep: new CodingPrSweepRepository(db),
    projectRepos: () => [repo],
    attend: async () => false,
    prSweepDeps: { tell: async () => false, wake: async () => false },
    readLedgerRepo: async () => ({
      data: {
        rateLimit: { remaining: 4000 },
        repository: {
          nameWithOwner: repo,
          open: { pageInfo: { hasNextPage: false }, nodes: open },
          done: { nodes: done },
        },
      },
    }),
  });
  db.prepare(
    "UPDATE neo_pack_preferences SET value_json = ? WHERE pack = 'coding' AND key = 'watchedRepos'"
  ).run(JSON.stringify([repo]));
  db.prepare(
    "INSERT INTO neo_pack_preferences VALUES ('coding','repo',?,'mergePolicy',?,'human',1)"
  ).run(repo, JSON.stringify('ci_only'));
  const sessionId = 'neo:coding-work-account';
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic PR accounts',
    workspacePath: join(run, 'home'),
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  const store = new NeoAskTodoRepository(db);
  const matter = seedHistoricalAsk(store, sessionId, {
    title: 'Work accounts',
    request: 'Record PR size',
  });
  const work = store.addTodo(
    'work',
    matter.id,
    {
      title: 'Change two PRs',
      doneWhen: 'Both PRs merge',
      instruction: null,
      named: null,
      check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url(1), url(2)] } },
    },
    now
  );
  const review = store.addTodo(
    'review',
    matter.id,
    {
      title: 'Review a PR',
      doneWhen: 'The PR is approved',
      instruction: null,
      named: null,
      check: { pack: 'coding', kind: 'pr_approved', params: { url: url(3) } },
    },
    now
  );
  const read = pack.readWorkAccounts;
  assert.equal(typeof read, 'function', 'Coding must supply the work-account reader');
  assert(read);
  const expected = async (todo: typeof work) => (await read([todo])).get(todo.id);

  await pack.sweep!(now);
  await pack.sweep!(now + 1);
  open = [pr(1, 'OPEN', 1, null, 'FAILURE'), pr(2, 'OPEN')];
  await pack.sweep!(now + 2);
  open = [pr(1, 'OPEN'), pr(2, 'OPEN', 22, null, 'FAILURE')];
  await pack.sweep!(now + 3);
  open = [pr(1, 'OPEN', 1, 'CHANGES_REQUESTED'), pr(2, 'OPEN')];
  await pack.sweep!(now + 4);
  assert.deepEqual(await expected(work), { rework: { changes_requested: 1, failing: 2 } });
  assert.equal(readFileSync(calls, 'utf8'), '');

  open = [];
  done = [pr(1, 'MERGED'), pr(2, 'MERGED'), pr(4, 'MERGED')];
  await pack.sweep!(now + 5);
  assert.deepEqual(await expected(work), { rework: { changes_requested: 1, failing: 2 } });
  writeFileSync(join(run, 'pages-2'), JSON.stringify(secondPrPages));
  await pack.sweep!(now + 6);
  const result = {
    size: { files: 101, lines: 103, testLines: 13 },
    rework: { changes_requested: 1, failing: 2 },
  };
  assert.deepEqual(await expected(work), result);
  const approval = await pack.readFacts!(review);
  const verdict = pack.judge!(review, approval);
  assert.equal(verdict.state, 'done', JSON.stringify(verdict));
  assert(verdict.state === 'done');
  assert.deepEqual(await expected({ ...review, evidence: verdict.evidence }), {
    size: { files: 1, lines: 8, testLines: 0 },
  });
  await pack.readFacts!(review);
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n').sort(), ['1', '2', '2', '3']);
  done = [];
  await pack.sweep!(now + 8 * 24 * 60 * 60_000);
  assert.deepEqual(await expected(work), result);
  observed.work = result;
  observed.review = verdict;
  observed.port = app.server.port;
  observed.fileReads = 4;
} finally {
  await app.cleanup();
  observed.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/coding-work-account.json'), JSON.stringify(observed, null, 2));
}
console.log(JSON.stringify(observed));
