import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
const folder = join(run, 'data', 'Neo');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN'])
  assert.equal(process.env[key], undefined);
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(folder, { recursive: true });
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-C', folder, '-c', 'user.name=verify', '-c', 'user.email=verify@example.invalid', ...args],
    { encoding: 'utf8' }
  );
git('init', '--quiet');
writeFileSync(join(folder, 'direction.md'), 'Committed.\n');
git('add', 'direction.md');
git('commit', '--quiet', '-m', 'marker');
writeFileSync(join(folder, 'direction.md'), 'Edited.\n');
writeFileSync(join(folder, 'untracked.md'), 'Untracked.\n');

const snapshot = () =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return `${relative(folder, path)} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
    })
    .sort();

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let socket: WebSocket | undefined;
const evidence: Record<string, unknown> = { verified: false };

async function open() {
  app = await createDaemonApp({
    config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data', 'daemon.db') }),
    verbose: false,
  });
  assert(![8399, 8499].includes(app.server.port));
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await waitForSdkBodyCopy(app.db.getDatabase());
  socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => {
    socket!.onopen = () => done();
    socket!.onerror = () => fail(new Error('Isolated RPC unavailable'));
  });
}

async function close() {
  socket?.close();
  socket = undefined;
  await app?.cleanup();
  app = undefined;
}

function invoke<T = Record<string, unknown>>(name: string, input: unknown = {}): Promise<T> {
  return new Promise((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      socket!.removeEventListener('message', receive);
      fail(new Error(`${name} timed out`));
    }, 15_000);
    const receive = (event: MessageEvent) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timer);
      socket!.removeEventListener('message', receive);
      if (reply.error) fail(new Error(JSON.stringify(reply.error)));
      else done(reply.data as T);
    };
    socket!.addEventListener('message', receive);
    socket!.send(
      JSON.stringify({
        id,
        type: 'REQ',
        method: 'operation.invoke',
        data: { name, input },
        sessionId: 'global',
        timestamp: new Date().toISOString(),
        version: '1.0.0',
      })
    );
  });
}

try {
  const before = snapshot();
  await open();
  const sessionId = `neo:${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  await app!.db.createSession({
    id: sessionId,
    title: 'Neo',
    workspacePath: folder,
    createdAt: now,
    lastActiveAt: now,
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
  new NeoRepository(app!.db.getDatabase()).reserveBinding({
    sessionId,
    kind: 'neo',
    projectId: null,
  });
  const calls: Record<string, string> = {};
  for (const [name, input] of [
    ['neo.home.init', {}],
    ['neo.home.read', { path: 'direction.md' }],
    ['neo.home.save', { path: 'note.md', content: 'x', message: 'x' }],
    ['neo.home.github', { askId: 'synthetic' }],
  ] as const) {
    calls[name] = await invoke(name, input).then(
      (reply) => JSON.stringify(reply),
      (error: Error) => error.message
    );
    assert.match(calls[name], /unknown/i, name);
  }
  await close();
  await open();
  const after = snapshot();
  assert.deepEqual(after, before);
  Object.assign(evidence, {
    verified: true,
    calls,
    files: after.length,
    status: git('status', '--porcelain').trim().split('\n'),
    log: git('log', '--format=%s').trim(),
  });
} finally {
  await close();
  writeFileSync(join(run, 'evidence', 'neo-home-git-removed.json'), JSON.stringify(evidence, null, 2));
}
assert.equal(evidence.verified, true);
console.log(JSON.stringify(evidence));
