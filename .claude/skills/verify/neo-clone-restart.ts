import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';

const run = resolve(process.argv.at(-1)!);
const crashing = process.argv[2] === 'crash';
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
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

const marker = join(run, 'crash-ready.json');
if (crashing) {
  const app = await boot();
  const config = { provider: 'anthropic', model: 'sonnet' } as const;
  const root = await app.sessionManager.createSession({
    sessionId: `neo:${crypto.randomUUID()}`,
    title: 'Neo',
    config,
  });
  const db = app.db.getDatabase();
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const ids = {
    root,
    worked: 'neo:clone:worked',
    unanswered: 'neo:clone:unanswered',
    plain: 'plain',
  };
  for (const sessionId of [ids.worked, ids.unanswered, ids.plain]) {
    await app.sessionManager.createSession({
      sessionId,
      title: sessionId,
      ...(sessionId === ids.plain ? {} : { parentSessionId: root }),
      config,
    });
    const uuid = crypto.randomUUID();
    await app.db.saveSDKMessage(sessionId, {
      type: 'user',
      uuid,
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { role: 'user', content: 'Work on these items.' },
    } as never);
    db.prepare("UPDATE sdk_messages SET send_status = 'consumed' WHERE session_id = ?").run(
      sessionId
    );
    if (sessionId !== ids.unanswered)
      await app.db.saveSDKMessage(sessionId, {
        type: 'assistant',
        uuid: crypto.randomUUID(),
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Working.' }] },
      } as never);
    db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(
      JSON.stringify({ status: 'processing', messageId: uuid }),
      sessionId
    );
  }
  writeFileSync(marker, JSON.stringify(ids));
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
const ids = (await Bun.file(marker).json()) as Record<
  'root' | 'worked' | 'unanswered' | 'plain',
  string
>;

const app = await boot();
const evidence: Record<string, unknown> = {};
try {
  const inbox = (id: string) =>
    app.db
      .getDatabase()
      .prepare(
        `SELECT queue, status FROM job_queue
          WHERE json_extract(payload, '$.to.sessionId') = ?
             OR json_extract(payload, '$.sessionId') = ?`
      )
      .all(id, id);
  const deadline = Date.now() + 15_000;
  while (!inbox(ids.plain).length && Date.now() < deadline) await Bun.sleep(50);
  await Bun.sleep(500);
  for (const [name, id] of Object.entries(ids))
    evidence[name] = { status: app.db.getSession(id)?.status, resumedWith: inbox(id) };
  console.log(JSON.stringify(evidence, null, 2));
  assert(inbox(ids.plain).length > 0, 'an ordinary cut turn still resumes');
  for (const id of [ids.worked, ids.unanswered]) {
    assert.deepEqual(inbox(id), [], `${id} must not resume`);
    assert.equal(app.db.getSession(id)?.status, 'archived', `${id} must be archived`);
  }
  assert.equal(app.db.getSession(ids.root)?.status, 'active');
  assert.equal(app.db.getSession(ids.plain)?.status, 'active');
  console.log('PASS a crash archives leftover clones and resumes only the ordinary turn');
} finally {
  writeFileSync(join(run, 'evidence/neo-clone-restart.json'), JSON.stringify(evidence, null, 2));
  await app.sessionManager.interruptInMemorySession(ids.plain);
  await app.cleanup();
}
