import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));

const source = join(run, 'source');
const identity = {
  GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
  GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'synthetic@example.invalid',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...identity }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git(run, 'init', '--initial-branch=dev', source);
git(source, 'commit', '--allow-empty', '-m', 'Initial');
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
const evidence: Record<string, unknown> = {};

const rpc = async (name: string, input: unknown) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const [body, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(code, 0, body);
  return JSON.parse(body).reply;
};

const provider = 'custom:synthetic';
const model = 'synthetic';
const start = (folder: string, exclusiveWorkspace = false) => rpc('work.start', {
  adapter: 'hyperneo', place: { machine: hostname(), folder, name: 'Synthetic source' },
  title: 'Exclusive workspace owner', message: 'Synthetic placement only', provider, model,
  effort: 'high', ...(exclusiveWorkspace ? { exclusiveWorkspace } : {}),
});
const checkout = async (sessionId: string) =>
  (await rpc('rpc:session.get', { sessionId })).session.worktree.worktreePath;

try {
  await rpc('rpc:customEndpoints.add', { endpoint: { id: 'synthetic', name: 'Synthetic', type: 'anthropic-messages', baseUrl: 'http://127.0.0.1:1', models: [{ id: model, name: 'Synthetic' }] } });
  await rpc('rpc:models.list', { forceRefresh: true });
  const owner = await start(source, true);
  assert(owner.ok, JSON.stringify(owner));
  const { ref } = owner.value;
  const directory = await checkout(ref.id);
  evidence.ownerPath = directory;
  assert.notEqual(directory, source);
  assert.equal(git(directory, 'rev-parse', '--git-common-dir'), join(source, '.git'));
  const nested = join(directory, 'nested');
  mkdirSync(nested);

  const duplicate = await start(directory);
  evidence.duplicate = duplicate;
  assert.equal(duplicate.ok, false, 'A second worker could start in the owner’s checkout.');
  assert.equal(duplicate.reason, 'invalid_place');

  const alias = join(run, 'alias');
  symlinkSync(nested, alias);
  const chat = await rpc('rpc:session.create', {
    workspacePath: alias, worktreeMode: 'direct', title: 'Other session', config: { provider, model },
  });
  evidence.chatRefused = !!chat.error;
  assert(chat.error, 'A direct chat attached to the exclusive checkout through an alias.');

  for (let tries = 0; tries < 60; tries++) {
    const state = app.sessionManager.getCachedSession(ref.id)?.getProcessingState().status;
    if (!state || ['idle', 'interrupted'].includes(state)) break;
    await Bun.sleep(500);
  }
  const archived = await rpc('neo.session.archive', { ref });
  evidence.archived = archived;
  assert.equal(archived.value?.archived, true, JSON.stringify(archived));
  assert(existsSync(directory), 'Admission-only archive must keep the checkout.');

  const resume = await rpc('neo.session.unarchive', { ref });
  evidence.resume = resume;
  assert.equal(resume.reason, 'not_open', JSON.stringify(resume));
  assert.equal(app.db.getSession(ref.id)?.status, 'archived');
  const send = await rpc('work.send', { ref, message: 'Do not run in the released checkout' });
  evidence.send = send;
  assert.equal(send.ok, false, JSON.stringify(send));

  const next = await start(source, true);
  assert(next.ok, JSON.stringify(next));
  assert.notEqual(await checkout(next.value.ref.id), directory);
  evidence.freshCheckout = true;
  console.log('PASS: the daemon assigned separate linked checkouts, refused a second writer, and fenced the archived owner.');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
