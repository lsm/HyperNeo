import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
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
  named: join(run, 'projects/named'),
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
  db.exec("DELETE FROM neo_conversation; DELETE FROM neo_session_bindings WHERE kind='neo'");
  new NeoRepository(db).reserveBinding({ sessionId: session, kind: 'neo', projectId: null });
  const conversationId = new NeoRepository(db).conversationId();
  const requestId = crypto.randomUUID();
  const said = new NeoConversationAskRepository(db).append({
    conversationId,
    requestId,
    askOrigin: { sessionId: session, messageId: requestId },
    content: `Please work in ${folders.named} today`,
  });
  assert(said.accepted, 'The synthetic chat message was stored');
  const prepare = db.prepare.bind(db);
  const mainChatReads: string[] = [];
  db.prepare = ((sql: string) => {
    if (sql.includes('neo_conversation_asks')) mainChatReads.push(sql);
    return prepare(sql);
  }) as typeof db.prepare;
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
  const named = await start('folder the human named in chat', 'evidence', folders.named);
  db.prepare = prepare;
  observed.mainChatReads = mainChatReads;
  console.log(JSON.stringify(observed, null, 2));
  assert.notEqual(coding.reason, 'invalid_place', 'A coding PR todo may start in its repository folder');
  assert.notEqual(worked.reason, 'invalid_place', 'A recorded worker folder is not an invented place');
  assert.equal(invented.reason, 'invalid_place', 'An invented folder stays refused');
  assert.notEqual(named.reason, 'invalid_place', 'A folder the human named in chat is admitted');
  assert.deepEqual(mainChatReads, [], 'The chat is searched off the main thread');
  console.log('PASS: place gate admits recorded and human-named places, and still refuses an invented folder.');
} finally {
  writeFileSync(join(run, 'evidence/recorded-start-places.json'), JSON.stringify(observed, null, 2));
  await app.cleanup();
}
