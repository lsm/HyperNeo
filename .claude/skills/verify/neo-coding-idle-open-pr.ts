process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { SessionExternalEventStore } from '../../../packages/daemon/src/lib/external-events/session-external-event-store.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const dir of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;
const HOUR = 3_600_000;
const at = Date.now();
const realNow = Date.now;
let clock = at;
Date.now = () => clock;
const evidence: Record<string, unknown> = { checks: [] };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({
        port: 0,
        host: '127.0.0.1',
        dbPath: join(run, 'data/daemon.db'),
        workspaceRoot: join(run, 'workspace'),
      }),
      disableWorktrees: true,
      disableGoalProcessing: true,
    },
    verbose: false,
  });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  const db = app.db.getDatabase();
  const root = 'neo:00000000-0000-4000-8000-00000000a771';
  db.prepare(
    'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    root,
    'Synthetic Neo',
    'general',
    join(run, 'workspace'),
    new Date(at).toISOString(),
    new Date(at).toISOString(),
    'active',
    '{}',
    '{}'
  );
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const { todos, todoSessions } = service;
  todos.openMatter({
    id: 'ask',
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: 'Synthetic ask',
    request: 'Synthetic work',
    createdAt: at,
  });
  const add = (id: string) =>
    todos.addTodo(
      id,
      'ask',
      {
        title: id,
        doneWhen: 'Merged',
        check: null,
        named: null,
        instruction: 'Ship the synthetic change.',
        approvedAt: at,
        dependsOn: [],
      },
      at
    );
  const worker = (id: string, live: string) => {
    const ref = { adapter: 'hyperneo', id: `worker-${id}` };
    todoSessions.create(id, { verb: 'send', ref });
    todoSessions.recordRef(id, ref, at);
    todos.updateTodo(todos.getTodo(id)!, { state: 'doing', startedAt: at }, at);
    todoSessions.recordNudge(id, { since: at, nudges: 0, live });
  };
  const pr = (id: string, number: number, state: string, closedAt: number | null) => {
    const url = `https://github.com/acme/synthetic/pull/${number}`;
    db.prepare(
      'INSERT INTO pack_coding_todo_prs (todo_id, prs_json, read_at) VALUES (?, ?, ?)'
    ).run(id, JSON.stringify([{ url, state: closedAt ? 'MERGED' : 'OPEN' }]), at);
    db.prepare(
      `INSERT INTO pack_coding_pr_ledger
         (repo, number, title, branch, head, state, state_since, closed_at, read_at)
       VALUES ('acme/synthetic', ?, ?, 'b', 'abc1234', ?, ?, ?, ?)`
    ).run(number, id, state, at, closedAt, at);
  };
  add('idle-step');
  worker('idle-step', 'done');
  pr('idle-step', 1, 'waiting_review', null);
  add('ci-step');
  worker('ci-step', 'done');
  pr('ci-step', 4, 'waiting_ci', null);
  add('approved-step');
  worker('approved-step', 'done');
  pr('approved-step', 5, 'approved_pending', null);
  db.prepare('UPDATE pack_coding_pr_ledger SET nudges = 3 WHERE number IN (1, 4, 5)').run();
  add('running-step');
  worker('running-step', 'running');
  pr('running-step', 2, 'waiting_review', null);
  const reviewStep = 'review-step';
  add(reviewStep);
  worker(reviewStep, 'done');
  pr(reviewStep, 6, 'waiting_review', null);
  const preference = db.prepare(
    `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
     VALUES ('coding', 'repo', 'acme/synthetic', ?, ?, 'human', ?)`
  );
  preference.run('mergePolicy', '"review_bot"', at);
  preference.run('reviewBot', '"review-bot"', at);
  const failure = 'review-bot could not complete this review: timeout. (run 41)';
  const events = new SessionExternalEventStore(db);
  const comment = (id: string, body: string, minutes: number) =>
    events.store({
      id,
      spaceId: 'sessions',
      source: 'github',
      topic: 'github/acme/synthetic/pull_request/6.comment_polled',
      dedupeKey: id,
      occurredAt: at + minutes * 60_000,
      ingestedAt: at + minutes * 60_000,
      summary: 'Synthetic bot comment',
      payload: {
        eventType: 'issue_comment',
        actor: 'review-bot[bot]',
        actorType: 'Bot',
        body,
      },
    });
  const queue = (name: string) =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text
             FROM job_queue WHERE queue = ?
              AND json_extract(payload, '$.to.sessionId') = ? ORDER BY created_at, rowid`
        )
        .all(name, root) as { text: string }[]
    ).map((row) => String(row.text));
  const sweep = async (name: string, hours: number) => {
    clock = at + hours * HOUR;
    await service!.sweepPacks();
    await service!.sweepPacks();
    const told = {
      digests: queue('neo_notes').filter((text) => text.startsWith('Todo "')),
      wakes: queue('mailbox'),
    };
    (evidence.checks as unknown[]).push({ name, hours, ...told });
    return told;
  };
  const idle = (state: string) =>
    `Todo "idle-step" (idle-step) has an idle worker and an open pull request: https://github.com/acme/synthetic/pull/1 (${state}). Continue its worker if the pull request needs work; otherwise it waits on review, CI or the merge.`;
  const stuck = async (name: string, hours: number) => {
    db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ? WHERE number = 6').run(
      at + hours * HOUR
    );
    return (await sweep(name, hours)).wakes.filter((text) => text.includes('/pull/6'));
  };
  comment('running', '| 1 | `abc1234` | in progress |', 0);
  assert.deepEqual(await stuck('a review that is still running', 1), []);
  comment('failure', failure, 70);
  comment('failed', '| 1 | `abc1234` | failed |', 70);
  assert.deepEqual(await stuck('just after the bot reports a timeout', 1.5), []);
  const reported = await stuck('half an hour after the bot reported a timeout', 1.7);
  assert.equal(reported.length, 1, 'the missing verdict reaches Neo once');
  assert(reported[0].includes(failure), 'the wake quotes the bot');
  assert.equal((await stuck('while nothing changes', 2.3)).length, 2, 'the reminder repeats');
  db.prepare("UPDATE pack_coding_pr_ledger SET state = 'approved_pending' WHERE number = 6").run();
  assert.equal((await stuck('after the verdict arrives', 3)).length, 2, 'a verdict ends it');
  add('merged-step');
  worker('merged-step', 'done');
  pr('merged-step', 3, 'merged', at);
  const before = queue('mailbox').length;
  const first = await sweep('after review and CI have waited four hours', 4);
  assert.deepEqual(first.digests, [], 'review and running CI are quiet');
  assert(
    first.wakes.length > before &&
      first.wakes.slice(before).every((text) => text.includes('Todo "merged-step" (merged-step)')),
    'only a worker without an open pull request wakes Neo'
  );
  db.prepare(
    "UPDATE pack_coding_pr_ledger SET state = 'failing', nudges = 0, state_since = ? WHERE number = 1"
  ).run(at + 5 * HOUR);
  const changed = await sweep('after the pull request starts failing', 5);
  assert.equal(changed.digests.at(-1), idle('failing CI'), 'a state change is told anew');
  todoSessions.recordNudge('idle-step', { since: at + 6 * HOUR, nudges: 0, live: 'running' });
  const resumed = await sweep('after the worker runs again', 10);
  assert.equal(resumed.digests.length, 1, 'a running worker is not told');
  assert(
    resumed.wakes.slice(changed.wakes.length).every((text) => !text.includes('"idle-step"')),
    'the step whose worker resumed never wakes Neo as stuck'
  );
  const waits = (id: string, number: number, state: string) => {
    add(id);
    worker(id, 'done');
    pr(id, number, state, null);
    const url = `https://github.com/acme/synthetic/pull/${number}`;
    todos.updateTodo(
      todos.getTodo(id)!,
      {
        state: 'blocked',
        blockedBy: 'waiting',
        wait: {
          since: at,
          until: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
          reviewAt: at + 7 * 24 * HOUR,
          resumeWorker: true,
        },
      },
      at
    );
    db.prepare('UPDATE pack_coding_pr_ledger SET state_since = ? WHERE number = ?').run(
      at + 11 * HOUR,
      number
    );
  };
  waits('conflict-waits', 7, 'dirty');
  waits('draft-waits', 8, 'draft');
  const waited = async (name: string, hours: number, number: number) => {
    db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ? WHERE number IN (7, 8)').run(
      at + hours * HOUR
    );
    const { wakes } = await sweep(name, hours);
    return wakes.filter((text) => text.includes(`/pull/${number} has been`)).length;
  };
  assert.equal(await waited('just before a waiting conflict passes its limit', 11.9, 7), 0);
  assert.equal(await waited('a conflict on a todo waiting for its merge', 12, 7), 1);
  assert.equal(await waited('just before a waiting draft passes its limit', 34.9, 8), 0);
  assert.equal(await waited('a draft on a todo waiting for its merge', 35, 8), 1);
  evidence.passed = true;
  console.log('PASS');
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await service?.dispose();
  await app?.cleanup();
  Date.now = realNow;
  writeFileSync(
    join(run, 'evidence/neo-coding-idle-open-pr.json'),
    JSON.stringify(evidence, null, 2)
  );
}
