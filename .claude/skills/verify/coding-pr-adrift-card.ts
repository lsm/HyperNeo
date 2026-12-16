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
const repo = 'synthetic/adrift';
const sessionId = 'neo:10000000-0000-4000-8000-000000001310';
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(process.env[key], undefined);
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

const MIN = 60_000;
const HOUR = 60 * MIN;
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
const cardsOf = (view: { standaloneQuestions?: Card[] }) =>
  (view.standaloneQuestions ?? []).filter(({ text }) => text.includes('Nobody is moving'));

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
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO neo_questions(id, session_id, text, kind, state, created_at)
    SELECT 'past-'||i, '${sessionId}', 'Earlier question', 'reply', 'retired', i FROM n`);
  const start = Date.now();
  const insert = db.prepare(
    `INSERT INTO pack_coding_pr_ledger
       (repo, number, title, branch, head, state, state_since, owner, read_at, author_is_bot)
     VALUES (?, ?, ?, 'b', ?, 'dirty', ?, NULL, ?, 0)`
  );
  insert.run(repo, 7, 'Conflict nobody owns', 'a'.repeat(40), start - 30 * MIN, start);
  insert.run(repo, 8, 'Another conflict', 'c'.repeat(40), start - 30 * MIN, start);
  const coding = neo.builtinPacks.find((pack) => pack.id === 'coding');
  assert(coding?.sweep);
  const prepare = db.prepare;
  const times: number[] = [];
  let direct = 0;
  const sweep = async (when: number) => {
    db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ?').run(when);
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
  const adrift = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue
            WHERE queue = 'neo_notes' ORDER BY id`
        )
        .all() as { text: string }[]
    ).filter(({ text }) => text.includes('PR adrift:')).length;
  const since = (number: number) =>
    (
      db
        .prepare('SELECT adrift_since AS at FROM pack_coding_pr_ledger WHERE number = ?')
        .get(number) as { at: number | null }
    ).at;
  const sdk = new SDKMessageRepository(db);
  const take = async () => {
    const held = readHeldNeoNotes(db, sessionId).map((row) => ({ ...row, covered: false }));
    const plan = planNeoRound(held, [], [], { busy: true, settled: true }, Date.now());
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
  };
  const lastGot = async () => {
    const states = await gatewayFor(db).run(codingReminderStates, {
      kind: 'coding.pr_adrift',
      subject: `${repo}#7@${since(7)}`,
      neoSessionId: sessionId,
    });
    const got = states.flatMap((item) => (item.state === 'got' ? [item.at] : []));
    return { count: got.length, first: Math.min(...got), last: Math.max(...got) };
  };

  await sweep(start);
  assert.equal(adrift(), 2);
  await take();
  for (const gap of [2 * HOUR, 4 * HOUR]) {
    await sweep((await lastGot()).last + gap);
    await take();
  }
  const got = await lastGot();
  assert.equal(got.count, 3);
  assert.equal(adrift(), 6);
  evidence.remindersNeoGot = got.count;

  const due = Math.max(got.last + 18 * HOUR, got.first + 24 * HOUR);
  await sweep(due - MIN);
  const before = await invoke<{ standaloneQuestions?: Card[] }>('neo.snapshot', {});
  assert.equal(cardsOf(before).length, 0);
  await sweep(due);
  const view = await invoke<{ standaloneQuestions?: Card[] }>('neo.snapshot', {});
  const cards = cardsOf(view);
  assert.equal(cards.length, 2);
  assert.equal(adrift(), 6);
  const [card7, card8] = ['/pull/7', '/pull/8'].map(
    (pr) => cards.find(({ text }) => text.includes(pr))!
  );
  assert(card7 && card8);
  const shown = (dict: Record<string, string>) => ({
    text: card7.textCodes!.map((code) => render(dict, code)).join(' '),
    options: card7.optionCodes!.map((code) => render(dict, code)),
  });
  const zh = shown(zhHans);
  assert.deepEqual(zh.options, ['让 Neo 找人接手', '关闭它', '先放着']);
  assert(zh.text.includes('没人推进'));
  assert.deepEqual(shown(en).options, card7.options);
  evidence.cardOpened = { english: shown(en), chinese: zh };

  await sweep(due + HOUR);
  assert.equal(cardsOf(await invoke<{ standaloneQuestions?: Card[] }>('neo.snapshot', {})).length, 2);
  assert.equal(adrift(), 6);
  evidence.openCardIsTheReminder = true;

  await invoke('neo.question.answer', { questionId: card7.id, answer: ['Leave it'] });
  db.prepare('UPDATE pack_coding_pr_ledger SET closed_at = ? WHERE number = 8').run(due);
  const answeredSince = since(7);
  await sweep(due + 2 * HOUR);
  assert.equal(since(7), answeredSince);
  assert.equal(since(8), null);
  assert.equal(adrift(), 6);
  const card8State = (
    db.prepare('SELECT state FROM neo_questions WHERE id = ?').get(card8.id) as { state: string }
  ).state;
  assert.equal(card8State, 'retired');
  evidence.leaveItQuiet = true;
  evidence.closedCardRetired = card8State;

  db.prepare("UPDATE pack_coding_pr_ledger SET head = ? WHERE number = 7").run('f'.repeat(40));
  await sweep(due + 3 * HOUR);
  assert.equal(since(7), due + 3 * HOUR);
  assert.equal(adrift(), 7);
  evidence.newHeadNewEpisode = true;
  console.log(JSON.stringify({direct, times}));
  assert.equal(direct, 0);
  evidence.passed = true;
  console.log('PASS: three taken reminders opened one card per pull request, in both languages');
} finally {
  await transport?.close();
  hub.cleanup();
  await neo?.dispose();
  await app?.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/coding-pr-adrift-card.json'), JSON.stringify(evidence, null, 2));
}
