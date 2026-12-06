import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { folderInUse } from '../../../packages/daemon/src/lib/drivers/work-placement.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
process.env.GIT_ALLOW_PROTOCOL = 'file';

const source = join(run, 'source');
const remote = join(run, 'remote');
const submodule = join(run, 'submodule');
const identity = {
  GIT_AUTHOR_NAME: 'Synthetic',
  GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
  GIT_COMMITTER_NAME: 'Synthetic',
  GIT_COMMITTER_EMAIL: 'synthetic@example.invalid',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...identity },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
git(run, 'init', '--initial-branch=dev', submodule);
writeFileSync(join(submodule, 'fixture.txt'), 'Synthetic submodule');
git(submodule, 'add', 'fixture.txt');
git(submodule, 'commit', '-m', 'Initial submodule');
git(run, 'init', '--initial-branch=dev', source);
git(source, 'submodule', 'add', submodule, 'dependency');
git(source, 'commit', '-m', 'Initial');
git(run, 'init', '--bare', '--initial-branch=dev', remote);
git(source, 'remote', 'add', 'origin', remote);
git(source, 'push', 'origin', 'dev');
const provider = 'custom:synthetic';
const model = 'claude-haiku-4-5-20251001';
const prompt = 'Exclusive workspace admission proof';
let observedTurn = false;
const finishTurn = Promise.withResolvers<void>();
const mock = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === 'HEAD') return new Response(null);
    if (path.endsWith('/models'))
      return Response.json({
        data: [
          {
            id: model,
            type: 'model',
            display_name: 'Fixture Haiku',
            created_at: '2025-10-01T00:00:00Z',
          },
        ],
        has_more: false,
      });
    if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 50 });
    if (!path.endsWith('/messages')) return new Response(null, { status: 404 });
    const body = (await request.json()) as { stream?: boolean; messages?: unknown[] };
    if (JSON.stringify(body.messages).includes(prompt)) {
      observedTurn = true;
      await finishTurn.promise;
    }
    const text = 'Exclusive workspace proof reply';
    const usage = { input_tokens: 50, output_tokens: 10 };
    const message = {
      id: `msg_${crypto.randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage,
    };
    if (!body.stream) return Response.json(message);
    const event = (type: string, value: unknown) =>
      `event: ${type}\ndata: ${JSON.stringify(value)}\n\n`;
    return new Response(
      [
        event('message_start', {
          type: 'message_start',
          message: { ...message, content: [], stop_reason: null },
        }),
        event('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        }),
        event('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        }),
        event('content_block_stop', { type: 'content_block_stop', index: 0 }),
        event('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 10 },
        }),
        event('message_stop', { type: 'message_stop' }),
      ].join(''),
      { headers: { 'content-type': 'text/event-stream' } }
    );
  },
});
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const evidence: Record<string, unknown> = {};

const rpc = async (name: string, input: unknown) => {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)],
    {
      env: { ...process.env, VERIFY_PORT: String(app.server.port) },
      stdout: 'pipe',
      stderr: 'inherit',
    }
  );
  const [body, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(code, 0, body);
  return JSON.parse(body).reply;
};

const start = (folder: string, exclusiveWorkspace = false, title = 'Exclusive workspace owner') =>
  rpc('work.start', {
    adapter: 'hyperneo',
    place: { machine: hostname(), folder, name: 'Synthetic source' },
    title,
    message: prompt,
    provider,
    model,
    effort: 'high',
    ...(exclusiveWorkspace ? { exclusiveWorkspace } : {}),
  });
const checkout = async (sessionId: string) =>
  (await rpc('rpc:session.get', { sessionId })).session.worktree.worktreePath;

try {
  await rpc('rpc:customEndpoints.add', {
    endpoint: {
      id: 'synthetic',
      name: 'Synthetic',
      type: 'anthropic-messages',
      baseUrl: `http://127.0.0.1:${mock.port}`,
      models: [{ id: model, name: 'Synthetic' }],
    },
  });
  const registry = (await rpc('rpc:mcp.registry.list', {})) as { servers: { id: string }[] };
  for (const { id } of registry.servers)
    await rpc('rpc:mcp.registry.setEnabled', { id, enabled: false });
  await rpc('rpc:models.list', { forceRefresh: true });

  const db = app.db.getDatabase();
  const beforeFailure = git(source, 'worktree', 'list', '--porcelain');
  const branchesBeforeFailure = git(source, 'branch', '--format=%(refname)');
  db.exec(`CREATE TRIGGER reject_exclusive_owner BEFORE INSERT ON sessions
    WHEN NEW.title = 'Rejected exclusive owner'
    BEGIN SELECT RAISE(ABORT, 'synthetic session insert failure'); END`);
  try {
    const refused = await start(source, true, 'Rejected exclusive owner');
    assert.match(JSON.stringify(refused), /synthetic session insert failure/);
    const claimCount = db
      .prepare(`SELECT COUNT(*) AS count FROM work_started_sessions
      WHERE exclusive_workspace IS NOT NULL`)
      .get() as { count: number };
    const checkoutRemains = git(source, 'worktree', 'list', '--porcelain') !== beforeFailure;
    const branchRemains = git(source, 'branch', '--format=%(refname)') !== branchesBeforeFailure;
    evidence.rejectedStart = { claimsLeft: claimCount.count, checkoutRemains, branchRemains };
    assert.deepEqual(evidence.rejectedStart, {
      claimsLeft: 0,
      checkoutRemains: false,
      branchRemains: false,
    });
  } finally {
    db.exec('DROP TRIGGER reject_exclusive_owner');
  }

  const owner = await start(source, true);
  assert(owner.ok, JSON.stringify(owner));
  const { ref } = owner.value;
  const directory = await checkout(ref.id);
  evidence.ownerPath = directory;
  assert.notEqual(directory, source);
  assert.equal(git(directory, 'rev-parse', '--git-common-dir'), join(source, '.git'));
  evidence.submoduleInitialized = existsSync(join(directory, 'dependency/fixture.txt'));
  assert.equal(evidence.submoduleInitialized, true);
  const nested = join(directory, 'nested');
  mkdirSync(nested);

  const duplicate = await start(directory);
  evidence.duplicate = duplicate;
  assert.equal(duplicate.ok, false, 'A second worker could start in the owner’s checkout.');
  assert.equal(duplicate.reason, 'invalid_place');

  const alias = join(run, 'alias');
  symlinkSync(nested, alias);
  const chat = await rpc('rpc:session.create', {
    workspacePath: alias,
    worktreeMode: 'direct',
    title: 'Other session',
    config: { provider, model },
  });
  evidence.chatRefused = !!chat.error;
  assert(chat.error, 'A direct chat attached to the exclusive checkout through an alias.');

  const deadline = Date.now() + 60_000;
  while (!observedTurn && Date.now() < deadline) await Bun.sleep(100);
  assert(observedTurn, 'The Claude SDK must send the worker turn to the local model.');
  evidence.liveRuntime = await folderInUse(directory);
  assert.equal(evidence.liveRuntime, true, 'The SDK process is using the checkout.');
  const liveArchive = await rpc('neo.session.archive', { ref });
  evidence.liveArchive = liveArchive;
  assert.equal(liveArchive.reason, 'busy', JSON.stringify(liveArchive));
  finishTurn.resolve();
  for (let tries = 0; tries < 60; tries++) {
    const state = app.sessionManager.getCachedSession(ref.id)?.getProcessingState().status;
    if (!state || ['idle', 'interrupted'].includes(state)) break;
    await Bun.sleep(500);
  }
  const archived = await rpc('neo.session.archive', { ref });
  evidence.archived = archived;
  assert.equal(archived.value?.archived, true, JSON.stringify(archived));
  assert(existsSync(directory), 'Admission-only archive must keep the checkout.');
  evidence.runtimeStillUsingCheckout = await folderInUse(directory, true);
  assert.equal(
    evidence.runtimeStillUsingCheckout,
    false,
    'The checkout must have no remaining runtime handles.'
  );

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
  console.log(
    'PASS: the daemon assigned separate linked checkouts, refused a second writer, and fenced the archived owner.'
  );
} finally {
  finishTurn.resolve();
  await app.cleanup();
  await mock.stop(true);
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
