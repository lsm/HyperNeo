import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { planNeoRound } from '../../../packages/daemon/src/lib/neo/attention/round-plan.ts';
import { codingReminderStates } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-reminder-worker.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { neoAttentionCommitRound } from '../../../packages/daemon/src/storage/repositories/neo-attention-round-write.ts';
import { readHeldNeoNotes } from '../../../packages/daemon/src/storage/repositories/neo-wake-queue-repository.ts';
import { SDKMessageRepository } from '../../../packages/daemon/src/storage/repositories/sdk-message-repository.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { en } from '../../../packages/web/src/lib/i18n/en.ts';
import { zhHans } from '../../../packages/web/src/lib/i18n/zh-Hans.ts';

const run = resolve(process.argv[2]);
const repo = 'synthetic/issues';
const sessionId = 'neo:10000000-0000-4000-8000-000000001314';
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(process.env[key], undefined);
mkdirSync(join(run, 'evidence'), { recursive: true });
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

const MIN = 60_000;
const HOUR = 60 * MIN;
const start = Date.now();
const pageFile = join(run, 'evidence/issue-page.json');
const writePage = (assigned: readonly number[]) => {
  const nodes = Array.from({ length: 12 }, (_, index) => ({
    number: 50 + index,
    title: `Synthetic issue ${50 + index}`,
    body: 'Steps to fix.\n\nAgent: synthetic-model (effort: low) via Synthetic',
    createdAt: new Date(start - 6 * HOUR + index * MIN).toISOString(),
    state: 'OPEN',
    assignees: { totalCount: assigned.includes(50 + index) ? 1 : 0 },
    labels: { nodes: [] },
    closedByPullRequestsReferences: { nodes: [] },
    parent: null,
  }));
  writeFileSync(
    pageFile,
    JSON.stringify({
      data: {
        search: {
          issueCount: nodes.length,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes,
        },
      },
    })
  );
};
writePage([]);
writeFileSync(
  join(run, 'bin/gh'),
  `#!/bin/sh
case "$*" in *type:ISSUE*) ;; *) exit 1 ;; esac
echo "$*" >> "${join(run, 'evidence/gh-issue-reads.log')}"
printf 'HTTP/2.0 200 OK\\r\\nx-ratelimit-resource: graphql\\r\\nx-ratelimit-remaining: 4999\\r\\n\\r\\n'
cat "${pageFile}"
`,
  { mode: 0o700 }
);

const evidence: Record<string, unknown> = { passed: false };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let neo: ReturnType<typeof createNeoService> | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
let transport: WebSocketClientTransport | undefined;
const invoke = <T>(name: string, input: unknown) =>
  hub.request<T>('operation.invoke', { name, input });
const render = (
  dict: Record<string, string>,
  { code, params }: { code: string; params: Record<string, string> }
) => dict[code].replace(/\{(\w+)\}/g, (_, name: string) => params[name]);

type Card = {
  id: string;
  text: string;
  options: string[];
  textCodes?: { code: string; params: Record<string, string> }[];
  optionCodes?: { code: string; params: Record<string, string> }[];
};
const snapshot = async () =>
  (
    (await invoke<{ standaloneQuestions?: Card[] }>('neo.snapshot', {})).standaloneQuestions ?? []
  ).filter(({ text }) => text.startsWith('Nobody took'));

try {
  app = await createDaemonApp({
    config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    verbose: false,
  });
  await app.jobProcessor.stop();
  assert(app.server.port && app.server.port !== 8399);
  neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  const at = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic Neo',
    workspacePath: join(run, 'home'),
    createdAt: at,
    lastActiveAt: at,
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
  neo.repo.reserveBinding({ sessionId, projectId: null, kind: 'neo' });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    createSocket: (url) => createLocalSocket(url),
  });
  hub.registerTransport(transport);
  await transport.connect();
  const watched = await invoke<{ ok: boolean }>('pack.preferences.set', {
    pack: 'coding',
    scope: { kind: 'global', key: '' },
    key: 'watchedRepos',
    value: [repo],
  });
  assert.equal(watched.ok, true);

  const db = app.db.getDatabase();
  db.prepare(
    `INSERT INTO pack_coding_issue_watch (repo, started_at, read_at, episodes_json)
     VALUES (?, ?, NULL, '{}')`
  ).run(repo, start - 10 * HOUR);
  const coding = neo.builtinPacks.find((pack) => pack.id === 'coding');
  assert(coding?.sweep);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO neo_questions(id, session_id, text, kind, state, created_at)
    SELECT 'past-'||i, '${sessionId}', 'Earlier question', 'reply', 'retired', i FROM n`);
  const prepare = db.prepare;
  const times: number[] = [];
  let direct = 0;
  const sweep = async (when: number) => {
    db.prepare = new Proxy(prepare, {
      apply(target, receiver, args) {
        if (String(args[0]).includes('FROM neo_questions WHERE id = ?')) direct++;
        return Reflect.apply(target, receiver, args);
      },
    });
    const began = performance.now();
    try {
      await coding.sweep!(when);
    } finally {
      db.prepare = prepare;
      times.push(performance.now() - began);
    }
  };
  const reminders = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue
            WHERE queue = 'neo_notes' ORDER BY id`
        )
        .all() as { text: string }[]
    ).filter(({ text }) => text.includes('Issue unclaimed:')).length;
  const sdk = new SDKMessageRepository(db);
  const take = async () => {
    for (let held = readHeldNeoNotes(db, sessionId); held.length; held = readHeldNeoNotes(db, sessionId)) {
      const plan = planNeoRound(
        held.map((row) => ({ ...row, covered: false })),
        [],
        [],
        { busy: true, settled: true },
        Date.now()
      );
      assert(plan.message);
      await gatewayFor(db).run(neoAttentionCommitRound, {
        sessionId,
        now: Date.now(),
        deliveryMode: 'defer',
        plan,
      });
      app!.jobProcessor.start();
      const deadline = performance.now() + 10_000;
      while (sdk.getUserSendStatus(sessionId, plan.message.uuid) !== 'deferred') {
        assert(performance.now() < deadline, 'the round was not deferred');
        await new Promise((done) => setTimeout(done, 25));
      }
      await app!.jobProcessor.stop();
      const row = sdk.findMessageIdByUuid(sessionId, plan.message.uuid);
      assert(row);
      sdk.updateMessageStatus([row], 'consumed');
    }
  };
  const episodes = () =>
    JSON.parse(
      (db.prepare('SELECT episodes_json AS e FROM pack_coding_issue_watch').get() as { e: string })
        .e
    ) as Record<string, number>;
  const got = async () => {
    const all = await Promise.all(
      Object.entries(episodes()).map(([number, since]) =>
        gatewayFor(db).run(codingReminderStates, {
          kind: 'coding.issue_unclaimed',
          subject: `${repo}#${number}@${since}`,
          neoSessionId: sessionId,
        })
      )
    );
    const times = all.map((states) =>
      states.flatMap((item) => (item.state === 'got' ? [item.at] : []))
    );
    const dueAt = times.map((at) => Math.max(Math.max(...at) + 16 * HOUR, Math.min(...at) + 24 * HOUR));
    return {
      count: times.flat().length,
      last: Math.max(...times.flat()),
      firstDue: Math.min(...dueAt),
      lastDue: Math.max(...dueAt),
    };
  };

  await sweep(start);
  assert.equal(reminders(), 12);
  await take();
  await sweep((await got()).last + 8 * HOUR);
  assert.equal(reminders(), 24);
  await take();
  const told = await got();
  assert.equal(told.count, 24);
  evidence.remindersNeoGot = told.count;

  const due = told.lastDue;
  await sweep(told.firstDue - MIN);
  assert.equal((await snapshot()).length, 0);
  await sweep(due);
  const [card] = await snapshot();
  assert(card && (await snapshot()).length === 1);
  assert.equal(reminders(), 24);
  assert(card.text.includes('Nobody took 10 issues'));
  assert(card.text.includes('The next question will cover 2 more.'));
  const document = (
    db.prepare('SELECT document FROM neo_questions WHERE id = ?').get(card.id) as {
      document: string;
    }
  ).document;
  assert.equal(document.split('\n').length, 10);
  assert(document.includes(`github.com/${repo}/issues/50 `));
  assert(!document.includes('/issues/60 '));
  const shown = (dict: Record<string, string>) => ({
    text: card.textCodes!.map((code) => render(dict, code)).join(' '),
    options: card.optionCodes!.map((code) => render(dict, code)),
  });
  const zh = shown(zhHans);
  assert.deepEqual(zh.options, ['让 Neo 接手', '先放一边']);
  assert(zh.text.includes('没人接手') && zh.text.includes('还有 2 个'));
  assert.deepEqual(shown(en).options, card.options);
  evidence.cardOpened = { english: shown(en), chinese: zh, document };

  await sweep(due + HOUR);
  assert.equal((await snapshot()).length, 1);
  assert.equal(reminders(), 24);
  evidence.openCardBlocksASecond = true;

  await invoke('neo.question.answer', { questionId: card.id, answer: ['Let Neo take them'] });
  await sweep(due + 2 * HOUR);
  const [next] = await snapshot();
  assert(next && next.id !== card.id);
  assert(next.text.includes('Nobody took 2 issues') && !next.text.includes('The next question will cover'));
  assert.equal(reminders(), 34);
  evidence.afterAnswer = { nextCard: next.text, newFirstReminders: reminders() - 24 };

  writePage([60, 61]);
  await sweep(due + 8 * HOUR);
  const state = (
    db.prepare('SELECT state FROM neo_questions WHERE id = ?').get(next.id) as { state: string }
  ).state;
  assert.equal(state, 'retired');
  assert.equal((await snapshot()).length, 0);
  evidence.takenCardRetired = state;
  console.log(JSON.stringify({direct, times}));
  assert.equal(direct, 0);
  evidence.passed = true;
  console.log('PASS: one card per repository with the oldest ten, a next card after the answer');
} finally {
  await transport?.close();
  hub.cleanup();
  await neo?.dispose();
  await app?.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/coding-issue-card.json'), JSON.stringify(evidence, null, 2));
}
