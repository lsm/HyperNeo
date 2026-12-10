import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NEO_PACK_SWEEP } from '../../../packages/daemon/src/lib/neo/pack-sweep.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
const crashing = process.argv[2] === 'crash';
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

type App = Awaited<ReturnType<typeof createDaemonApp>>;
const boot = async () => {
  const app = await createDaemonApp({
    config: {
      ...getConfig({
        port: 0,
        host: '127.0.0.1',
        dbPath: join(run, 'data/daemon.db'),
        workspaceRoot: run,
      }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  return app;
};
const sweep = async (app: App) => {
  const job = app.jobProcessor['handlers'].get(NEO_PACK_SWEEP);
  assert(job, 'the daemon registers its sweep');
  await job.handler({ id: crypto.randomUUID(), queue: NEO_PACK_SWEEP, payload: {} } as never);
  await Bun.sleep(300);
};
const briefs = (app: App) =>
  app.db
    .getDatabase()
    .prepare(
      `SELECT json_extract(payload, '$.to.sessionId') AS helper,
              json_extract(payload, '$.message.message.content') AS text
         FROM job_queue WHERE queue = 'mailbox'
          AND json_extract(payload, '$.to.sessionId') LIKE 'neo:clone:%'
        ORDER BY created_at, rowid`
    )
    .all() as { helper: string; text: string }[];
const neoRounds = (app: App) =>
  (
    app.db
      .getDatabase()
      .prepare(
        `SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue
          WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') LIKE 'neo:%'
            AND json_extract(payload, '$.to.sessionId') NOT LIKE 'neo:clone:%'
          ORDER BY created_at, rowid`
      )
      .all() as { text: string }[]
  ).map(({ text }) => String(text));
const rows = (app: App) =>
  (
    app.db
      .getDatabase()
      .prepare(
        `SELECT json_extract(payload, '$.neoAttention.subject.type') AS type,
                json_extract(payload, '$.neoAttention.subject.id') AS id,
                json_extract(payload, '$.neoAttention.handed') AS handed, status
           FROM job_queue WHERE queue = 'neo_notes'
            AND json_extract(payload, '$.neoAttention.subject.id') IN ('failed', 'stalled')
          ORDER BY json_extract(payload, '$.neoAttention.subject.id')`
      )
      .all() as { type: string; id: string; handed: number | null; status: string }[]
  ).map((row) => ({ ...row }));
const queued = (status: string, handed: number) => [
  { type: 'step', id: 'failed', handed, status },
  { type: 'todo', id: 'stalled', handed, status },
];

const marker = join(run, 'crash-ready.json');
if (crashing) {
  const app = await boot();
  const db = app.db.getDatabase();
  const manager = app.sessionManager;
  const root = await manager.createSession({ sessionId: `neo:${crypto.randomUUID()}`, title: 'Neo' });
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const ref = {
    adapter: 'hyperneo',
    id: await manager.createSession({ sessionId: crypto.randomUUID(), title: 'Worker' }),
  };
  const since = Date.now() - 5 * 3_600_000;
  const matters = new NeoMatterRepository(db);
  const workers = new NeoTodoSessionRepository(db);
  for (const [id, kind, type, blockedBy] of [
    ['stalled', 'todo.stalled', 'todo', 'stalled'],
    ['failed', 'neo.turn_list', 'step', 'failure'],
  ] as const) {
    matters.openMatter({
      id: `${id}-matter`,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: id,
      request: 'Synthetic work',
      createdAt: since,
    });
    const todo = matters.addTodo(
      id,
      `${id}-matter`,
      {
        title: id,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: 'Do the synthetic step.',
        approvedAt: since,
        dependsOn: [],
      },
      since
    );
    workers.create(id, { verb: 'send', ref });
    workers.recordRef(id, ref, since);
    workers.recordNudge(id, { since, nudges: 0, live: 'done' });
    matters.updateTodo(todo, { state: 'blocked', blockedBy, startedAt: since }, since);
    db.prepare(
      'INSERT INTO neo_turn_told (kind, subject_type, id, since, times, told_at) VALUES (?, ?, ?, ?, 1, ?)'
    ).run(kind, type, id, since, since);
  }
  await sweep(app);
  const first = { briefs: briefs(app), rows: rows(app) };
  for (const id of ['stalled', 'failed']) {
    matters.updateTodo(
      matters.getTodo(id)!,
      { state: 'doing', blockedBy: null, blockedReason: null },
      Date.now()
    );
    workers.recordNudge(id, { since: Date.now(), nudges: 0, live: 'running' });
  }
  matters.askQuestion(
    'card',
    'stalled-matter',
    {
      text: 'Which host?',
      kind: 'choice',
      options: ['Staging', 'Production'],
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todos: ['stalled'],
    },
    Date.now()
  );
  writeFileSync(marker, JSON.stringify(first));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);
const child = Bun.spawn([process.execPath, import.meta.path, 'crash', run], {
  stdout: 'inherit',
  stderr: 'inherit',
});
process.on('exit', () => child.kill('SIGKILL'));
while (!existsSync(marker)) {
  assert.equal(child.exitCode, null, 'the first daemon exited before it was killed');
  await Bun.sleep(100);
}
await Bun.sleep(200);
child.kill('SIGKILL');
await child.exited;
assert.equal(child.signalCode, 'SIGKILL');

const first = (await Bun.file(marker).json()) as {
  briefs: ReturnType<typeof briefs>;
  rows: ReturnType<typeof rows>;
};
const evidence: Record<string, unknown> = { beforeCrash: first };
const app = await boot();
try {
  assert.equal(first.briefs.length, 1, 'one helper got both items');
  assert.match(first.briefs[0]!.text, /Todo "failed"[\s\S]*Todo "stalled"/);
  assert.doesNotMatch(first.briefs[0]!.text, /a helper had this/);

  await sweep(app);
  await sweep(app);
  const again = briefs(app).filter(({ helper }) => helper !== first.briefs[0]!.helper);
  evidence.afterCrash = { briefs: again, rows: rows(app), toNeo: neoRounds(app) };
  const aboutItems = (texts: string[]) => texts.filter((text) => /Todo \\?"(failed|stalled)/.test(text));
  assert.deepEqual(aboutItems(neoRounds(app)), [], 'Neo gets nothing about them while a helper has them');
  assert.deepEqual(
    neoRounds(app).filter((text) => text.includes('was not delivered')),
    [],
    'closing the crashed helper tells Neo nothing about its cancelled brief'
  );
  assert.equal(again.length, 1, 'both items come back once, to one fresh helper');
  assert.match(again[0]!.text, /Todo "failed"[\s\S]*Todo "stalled"/);
  assert.equal(again[0]!.text.match(/a helper had this and stopped before reporting/g)?.length, 2);
  assert.deepEqual(first.rows, queued('pending', 1));
  assert.deepEqual(rows(app), queued('pending', 2));

  const helper = again[0]!.helper;
  const say = (status: 'processing' | 'idle') =>
    app.internalEventBus.publish('session.updated', {
      sessionId: helper,
      processingState: { status },
    } as never);
  await say('processing');
  await app.db.saveSDKMessage(helper, {
    type: 'result',
    subtype: 'success',
    is_error: false,
    uuid: crypto.randomUUID(),
    session_id: helper,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: 'done',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  } as never);
  await say('idle');
  const deadline = Date.now() + 10_000;
  while (!['ended', 'archived'].includes(app.db.getSession(helper)?.status ?? '') && Date.now() < deadline)
    await Bun.sleep(50);
  const sent = briefs(app).length;
  await sweep(app);
  const toNeo = aboutItems(neoRounds(app));
  evidence.afterFinish = { rows: rows(app), toNeo };
  assert.equal(briefs(app).length, sent, 'no third helper');
  assert.equal(toNeo.length, 1, 'items back from two helpers go to Neo once');
  assert.match(toNeo[0]!, /## P3[\s\S]*Todo \\?"failed\\?"[\s\S]*Todo \\?"stalled\\?"/);
  assert.equal(toNeo[0]!.match(/a helper had this and stopped before reporting/g)?.length, 2);
  assert.deepEqual(rows(app), queued('completed', 2));
  await sweep(app);
  assert.equal(aboutItems(neoRounds(app)).length, 1, 'nothing is sent twice');
  console.log('PASS items a helper left unreported come back once, then go to Neo');
} finally {
  writeFileSync(join(run, 'evidence/neo-helper-crash.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
