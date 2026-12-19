process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const [evidenceDirectory, directory] = process.argv.slice(2);
const run = resolve(directory);
const defaultRoot = join(run, 'data', 'Neo');
const relocatedRoot = join(resolve(evidenceDirectory), 'workspace', 'relocated-neo');
const root = `neo:${crypto.randomUUID()}`;
const metadata = {
  messageCount: 0,
  totalTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalCost: 0,
  toolCallCount: 0,
};
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN'])
  assert.equal(process.env[key], undefined);
for (const folder of ['evidence', 'bin']) mkdirSync(join(run, folder), { recursive: true });
writeFileSync(
  join(run, 'home', '.gitconfig'),
  '[user]\n name = Synthetic Home\n email = home@example.invalid\n[commit]\n gpgsign = false\n'
);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const seedRepo = (folder: string, remote: string) => {
  mkdirSync(folder, { recursive: true });
  git(folder, 'init', '--quiet');
  git(folder, 'commit', '--quiet', '--allow-empty', '-m', 'Synthetic project');
  git(folder, 'remote', 'add', 'origin', remote);
};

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

interface PlaceGroupView {
  place: { folder?: string; name: string };
  work: { ref: { id: string }; place: { folder?: string } }[];
}

const findFolders = async () => {
  const result = await invoke<{ places: PlaceGroupView[] }>('work.find', {
    adapters: ['hyperneo'],
    localOnly: true,
    includeClosed: true,
  });
  return result.places;
};

try {
  await open();
  const now = new Date().toISOString();
  await app!.db.createSession({
    id: root,
    title: 'Neo',
    workspacePath: defaultRoot,
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata,
  });
  new NeoRepository(app!.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  seedRepo(join(defaultRoot, 'scratch'), 'https://github.com/synthetic/default-scratch.git');
  await app!.db.createSession({
    id: crypto.randomUUID(),
    title: 'Default scratch worker',
    workspacePath: join(defaultRoot, 'scratch'),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata,
  });
  const initialHome = await invoke<{ ok: boolean; path: string }>('neo.home.init');
  assert(initialHome.ok && initialHome.path === defaultRoot, JSON.stringify(initialHome));
  const initialPlaces = await findFolders();
  assert(initialPlaces.some((group) => group.place.folder === defaultRoot));
  assert.equal(
    new NeoRepository(app!.db.getDatabase()).listProjects().some((project) => project.title === 'Scratch'),
    false
  );
  await close();

  mkdirSync(relocatedRoot, { recursive: true });
  seedRepo(join(relocatedRoot, 'scratch'), 'https://github.com/synthetic/relocated-scratch.git');
  const relocatedDb = new Database(join(run, 'data', 'daemon.db'));
  relocatedDb.prepare('UPDATE sessions SET workspace_path = ? WHERE id = ?').run(relocatedRoot, root);
  await relocatedDb.close();

  await open();
  await app!.db.createSession({
    id: crypto.randomUUID(),
    title: 'Relocated scratch worker',
    workspacePath: join(relocatedRoot, 'scratch'),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata,
  });
  const movedHome = await invoke<{ ok: boolean; path: string }>('neo.home.init');
  assert(movedHome.ok && movedHome.path === relocatedRoot, JSON.stringify(movedHome));
  writeFileSync(join(relocatedRoot, 'proof.md'), 'Relocated Neo root document.\n');
  const read = await invoke<{ ok: boolean; path: string; content: string }>('neo.home.read', {
    path: 'proof.md',
  });
  assert(read.ok && read.path === 'proof.md', JSON.stringify(read));
  assert.equal(read.content, 'Relocated Neo root document.\n');

  const movedPlaces = await findFolders();
  const folded = movedPlaces.find((group) => group.place.folder === relocatedRoot);
  const leftBehind = movedPlaces.find(
    (group) => group.place.folder === join(defaultRoot, 'scratch')
  );
  assert(folded?.work.some((item) => item.place.folder === relocatedRoot));
  assert(leftBehind?.work.some((item) => item.place.folder === join(defaultRoot, 'scratch')));
  const projects = new NeoRepository(app!.db.getDatabase()).listProjects();
  assert.equal(projects.some((project) => /relocated/i.test(project.title)), false);
  const storedRoot = app!.db.getSession(root);
  assert.equal(storedRoot?.workspacePath, relocatedRoot);

  evidence.defaultRoot = { home: initialHome.path, folded: true };
  evidence.relocatedRoot = {
    home: movedHome.path,
    read: join(relocatedRoot, read.path),
    foldedWorkers: folded!.work.length,
    leftBehindFolder: leftBehind!.place.folder,
    projectTitles: projects.map((project) => project.title),
    storedWorkspacePath: storedRoot?.workspacePath,
  };
  evidence.verified = true;
} finally {
  await close();
  evidence.resourcesClosed = true;
  writeFileSync(join(run, 'evidence', 'neo-root-folder.json'), JSON.stringify(evidence, null, 2));
}
assert.equal(evidence.verified, true);
console.log(JSON.stringify({ verified: evidence.verified, resourcesClosed: true }));
