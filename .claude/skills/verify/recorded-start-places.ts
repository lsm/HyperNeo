import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'), { recursive: true });
const session = 'neo:00000000-0000-4000-8000-00000000f01d';
const caller = { source: 'internal', role: 'neo', sessionId: session } as const;
const folders = {
  repository: join(run, 'projects/synthetic-repo'),
  worked: join(run, 'projects/worked'),
  invented: join(run, 'projects/invented'),
};
for (const folder of Object.values(folders)) mkdirSync(folder, { recursive: true });
const observed: Record<string, unknown> = {};
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  db.prepare(
    "INSERT INTO neo_matters (id,session_id,title,request,status,created_at,updated_at) VALUES ('ask',?,'Ask','Ask','open',1,1)"
  ).run(session);
  const todo = (id: string, check: unknown) =>
    db
      .prepare(
        "INSERT INTO neo_todos (id,matter_id,position,title,done_when,check_json,state,created_at,updated_at) VALUES (?,'ask',1,?,'Done',?,'doing',1,1)"
      )
      .run(id, id, JSON.stringify(check));
  todo('coding', {
    pack: 'coding',
    kind: 'pr_merged',
    params: { urls: ['https://github.com/synthetic/repo/pull/1'] },
  });
  todo('evidence', { pack: 'core', kind: 'evidence', params: { path: join(run, 'out.md') } });
  recordWorkerStarted(
    db,
    { adapter: 'synthetic', id: 'earlier' },
    { startedBy: session, machine: hostname(), folder: folders.worked, harness: 'synthetic' }
  );
  const start = async (name: string, todoId: string, folder: string) => {
    const outcome = await invokeOperation(
      app.sessionManager.getOperationRegistry(),
      'work.start',
      {
        todoId,
        adapter: 'verify-no-such-adapter',
        title: name,
        message: 'Synthetic start; no harness exists.',
        place: { machine: hostname(), folder, name },
      },
      caller
    );
    assert.equal(outcome.kind, 'completed');
    const value = outcome.value as { ok: boolean; reason?: string; detail?: string };
    observed[name] = value;
    return value;
  };
  const coding = await start('coding PR todo in its repository folder', 'coding', folders.repository);
  const worked = await start('send replacement in a recorded worker folder', 'evidence', folders.worked);
  const invented = await start('invented folder', 'evidence', folders.invented);
  console.log(JSON.stringify(observed, null, 2));
  assert.notEqual(coding.reason, 'invalid_place', 'A coding PR todo may start in its repository folder');
  assert.notEqual(worked.reason, 'invalid_place', 'A recorded worker folder is not an invented place');
  assert.equal(invented.reason, 'invalid_place', 'An invented folder stays refused');
  console.log('PASS: place gate admits recorded places and still refuses an invented folder.');
} finally {
  writeFileSync(join(run, 'evidence/recorded-start-places.json'), JSON.stringify(observed, null, 2));
  await app.cleanup();
}
