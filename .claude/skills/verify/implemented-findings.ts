process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';
import {
  createNeoOperations,
  createNeoService,
} from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';

const [revision] = process.argv.slice(2, -1);
const run = resolve(process.argv.at(-1)!);
assert(basename(run).startsWith('hyperneo-proof-') || /^\/(private\/)?tmp\//.test(run));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const dir of ['home', 'workspace', 'bin', 'evidence'])
  mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
const at = Date.now(),
  realNow = Date.now;
let clock = at;
Date.now = () => clock;
const evidence: Record<string, unknown> = {
  head: revision ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  checks: [],
};
const config = getConfig({
  port: 0,
  host: '127.0.0.1',
  dbPath: join(run, 'data/daemon.db'),
  workspaceRoot: join(run, 'workspace'),
});
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
try {
  app = await createDaemonApp({
    config: { ...config, disableWorktrees: true, disableGoalProcessing: true },
    verbose: false,
  });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  (evidence.ports ??= [] as number[]);
  (evidence.ports as number[]).push(app.server.port!);
  service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  const db = app.db.getDatabase();
  const root = 'neo:00000000-0000-4000-8000-00000000d351';
  db.prepare(
    'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    root,
    'Synthetic driver',
    'general',
    join(run, 'workspace'),
    new Date(at).toISOString(),
    new Date(at).toISOString(),
    'active',
    '{}',
    '{}'
  );
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
    const day = 24 * 60 * 60_000;
  const open = (askId: string) =>
    service!.todos.openMatter({
      id: askId,
      sessionId: root,
      projectId: null,
      originMessageId: `todo:fixture-${askId}`,
      title: askId,
      request: 'Synthetic work',
      createdAt: at - 3 * day,
    });
  const todo = (
    askId: string,
    id: string,
    workKind: string,
    check: 'pr_merged' | 'issue_closed' | null,
    startedAt: number,
    dependsOn: string[] = []
  ) => {
    const added = service!.todos.addTodo(
      id,
      askId,
      {
        title: `${id} step`,
        doneWhen: 'Done',
        check: check ? { pack: 'coding', kind: check, params: {} } : null,
        instruction: null,
        named: { workKind },
        dependsOn,
      },
      at - 3 * day
    );
    service!.todos.updateTodo(
      added,
      { state: 'done', evidence: 'Done', startedAt, finishedAt: startedAt + 1000 },
      startedAt + 1000
    );
  };
  const merged = (todoId: string, number: number, files: number) => {
    new CodingTodoPrRepository(db).record(
      todoId,
      [
        {
          url: `https://github.com/synthetic/app/pull/${number}`,
          state: 'MERGED',
          checks: 'none',
          review: 'approved',
          createdAt: at - 2 * day + 500,
        },
      ],
      at
    );
    db.prepare(
      `INSERT INTO pack_coding_pr_measurements (repo, number, head, merged, size_json)
       VALUES ('synthetic/app', ?, 'head', 1, ?)`
    ).run(number, JSON.stringify({ files, lines: files, testLines: 0 }));
  };
  open('shipped');
  todo('shipped', 'fix-in-place', 'investigate', 'pr_merged', at - 2 * day);
  merged('fix-in-place', 1, 2);
  open('documented');
  todo('documented', 'audit', 'investigate', 'pr_merged', at - 2 * day);
  merged('audit', 2, 0);
  open('built-later');
  todo('built-later', 'earlier', 'general', null, at - 2 * day - 2000);
  todo('built-later', 'review', 'investigate', 'issue_closed', at - 2 * day, ['earlier']);
  todo('built-later', 'build', 'coding.write', 'pr_merged', at - day, ['earlier']);
  open('unbuilt');
  todo('unbuilt', 'older-build', 'coding.write', 'pr_merged', at - 2 * day - 2000);
  todo('unbuilt', 'findings', 'investigate', 'issue_closed', at - 2 * day);
  await service.sweepPacks();
  clock += 10 * 60_000;
  await service.sweepPacks();
  const turns = (
    db
      .prepare(
        `SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue
          WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?`
      )
      .all(root) as { text: string }[]
  )
    .map((row) => String(row.text))
    .join('\n');
  (evidence.checks as unknown[]).push({ name: 'attention round', turns });
  const reminded = [...turns.matchAll(/\(([a-z-]+)\): [^\n]*add an implementation todo/g)].map(
    (match) => match[1]
  );
  assert.deepEqual([...new Set(reminded)].toSorted(), ['audit', 'findings']);
  const settle = createNeoOperations(service).find((op) => op.name === 'neo.matter.settle')!;
  for (const matterId of ['shipped', 'built-later', 'documented', 'unbuilt']) {
    const refused = matterId === 'documented' || matterId === 'unbuilt';
    const result = (await settle.execute(
      settle.inputSchema.parse({ matterId, status: 'done', outcome: 'Finished' }),
      { source: 'mcp' as const, sessionId: root, role: 'neo' as const }
    )) as { ok: boolean; reason?: string };
    (evidence.checks as unknown[]).push({ name: `settle ${matterId}`, result });
    assert.equal(result.ok, !refused, result.reason);
    if (refused) assert.match(result.reason ?? '', /^follow_up_missing/);
  }
  evidence.passed = true;
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await service?.dispose();
  await app?.cleanup();
  Date.now = realNow;
  evidence.resourcesClosed = true;
  writeFileSync(join(run, 'evidence/result.json'), JSON.stringify(evidence, null, 2));
}
