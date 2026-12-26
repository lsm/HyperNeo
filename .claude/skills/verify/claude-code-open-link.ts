import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const registrations = join(run, 'home/.claude/sessions');
for (const dir of [registrations, join(run, 'evidence')]) mkdirSync(dir, { recursive: true });
const id = '00000000-0000-4000-8000-000000000002';
const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], {
  env: { LC_ALL: 'C', TZ: 'UTC' },
  encoding: 'utf8',
}).trim();
writeFileSync(
  join(registrations, `${process.pid}.json`),
  JSON.stringify({
    sessionId: id,
    pid: process.pid,
    procStart: started,
    entrypoint: 'cli',
    version: 'fixture',
    status: 'waiting',
    waitingFor: 'permission prompt',
    statusUpdatedAt: Date.now(),
    bridgeSessionId: 'session_fixture',
  })
);
const backgroundId = '00000000-0000-4000-8000-000000000004';
const parentStarted = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.ppid)], {
  env: { LC_ALL: 'C', TZ: 'UTC' },
  encoding: 'utf8',
}).trim();
writeFileSync(
  join(registrations, `${process.ppid}.json`),
  JSON.stringify({
    sessionId: backgroundId,
    pid: process.ppid,
    procStart: parentStarted,
    entrypoint: 'cli',
    version: 'fixture',
    status: 'waiting',
    waitingFor: 'permission prompt',
    statusUpdatedAt: Date.now(),
    kind: 'bg',
    jobId: '1a2b3c4d',
  })
);
const listed = [
  { sessionId: id, pid: process.pid, name: 'fixture', status: 'waiting' },
  { sessionId: backgroundId, pid: process.ppid, name: 'background', status: 'waiting' },
];
writeFileSync(
  join(run, 'bin/claude'),
  `#!/bin/sh\n[ "$1" = agents ] && [ "$2" = --json ] || exit 2\nprintf '%s\\n' '${JSON.stringify(listed)}'\n`,
  { mode: 0o700 }
);
for (const name of ['gh', 'open'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const registry = app.sessionManager.getOperationRegistry();
const neo = 'neo:10000000-0000-4000-8000-000000000001';
const caller = { source: 'mcp', sessionId: neo, role: 'neo' } as const;
const link = 'https://claude.ai/code/session_fixture';
const dist = resolve('packages/web/dist');
const front = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request, server) {
    const refused = await app.guardRequest(request);
    if (refused) return refused;
    const path = new URL(request.url).pathname;
    if (path === '/ws') {
      const device = await app.authenticateUpgrade(request, '127.0.0.1');
      if (!device) return new Response('Device pairing required', { status: 401 });
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
        return new Response(null, { status: 204 });
      if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
      return new Response('Upgrade required', { status: 426 });
    }
    const file = Bun.file(join(dist, path === '/neo' ? 'neo/index.html' : path));
    if (await file.exists()) return new Response(file);
    return fetch(new Request(`http://127.0.0.1:${app.server.port}${path}`, request));
  },
  websocket: createWebSocketHandlers(app.transport, app.sessionManager),
});
const run_ = async (name: string, input: unknown) => {
  const outcome = await invokeOperation(registry, name, input, caller);
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  return (outcome as { value: Record<string, unknown> }).value;
};
try {
  await app.jobProcessor.stop();
  const ref = { adapter: 'claude-code', id };
  const now = new Date().toISOString();
  await app.db.createSession({
    id: neo,
    title: 'Neo',
    workspacePath: join(run, 'data'),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {},
  });
  new NeoRepository(app.db.getDatabase()).reserveBinding({
    sessionId: neo,
    kind: 'neo',
    projectId: null,
  });
  const askId = '10000000-0000-4000-8000-000000000003';
  new NeoAskTodoRepository(app.db.getDatabase()).openMatter({
    id: askId,
    sessionId: neo,
    projectId: null,
    originMessageId: null,
    title: 'Waiting Claude Code session',
    request: 'Synthetic permission prompt',
    createdAt: Date.now(),
  });
  const asked = await run_('neo.question.ask', {
    askId,
    kind: 'choice',
    options: ['Answered in the app'],
    text: 'Claude Code is waiting on a permission prompt. Can you approve or deny it in that session?',
    sourceSession: ref,
    retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'never') } },
  });
  assert(asked.question, JSON.stringify(asked));
  const source = (asked.question as { sourceSession?: { link: string | null } }).sourceSession;
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(asked, null, 2));
  const backgroundAskId = '10000000-0000-4000-8000-000000000005';
  new NeoAskTodoRepository(app.db.getDatabase()).openMatter({
    id: backgroundAskId,
    sessionId: neo,
    projectId: null,
    originMessageId: null,
    title: 'Waiting background session',
    request: 'Synthetic permission prompt without Remote Control',
    createdAt: Date.now(),
  });
  const background = await run_('neo.question.ask', {
    askId: backgroundAskId,
    kind: 'choice',
    options: ['Answered in the terminal'],
    text: 'A background Claude Code session is waiting on a permission prompt. Can you answer it?',
    sourceSession: { adapter: 'claude-code', id: backgroundId },
    retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'never') } },
  });
  const attached = (
    background.question as { sourceSession?: { link: string | null; attach?: string } } | undefined
  )?.sourceSession;
  writeFileSync(join(run, 'evidence/background.json'), JSON.stringify(background, null, 2));
  if (process.env.VERIFY_BROWSER) {
    const shot = Bun.spawn(
      [
        'node',
        '.claude/skills/verify/claude-code-open-link.mjs',
        String(front.port),
        run,
        askId,
        backgroundAskId,
      ],
      { env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stderr: 'inherit' }
    );
    assert.equal(await shot.exited, 0, 'card screenshot');
  }
  assert.equal(source?.link, link);
  assert.equal(attached?.link, null);
  assert.equal(attached?.attach, '1a2b3c4d');
  console.log('PASS: waiting claude-code cards carry a link, or the job to attach to.');
} finally {
  front.stop(true);
  await app.cleanup();
}
