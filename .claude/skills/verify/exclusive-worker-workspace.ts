import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { prepareClaudeWorkEnvironment } from '../../../packages/daemon/src/lib/drivers/claude-native-writes.ts';
import { sparseRecord } from '../../../packages/daemon/src/lib/work-locations.ts';
import { folderInUse } from '../../../packages/daemon/src/lib/drivers/work-placement.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
const gitRace = join(run, 'git-race');
mkdirSync(gitRace);
const originalGit = Bun.which('git');
assert(originalGit);
process.env.VERIFY_RECLAIM_GIT = originalGit;
process.env.VERIFY_RECLAIM_RACE = gitRace;
writeFileSync(
  join(run, 'bin/git'),
  `#!/bin/sh
race="$VERIFY_RECLAIM_RACE"
if [ "$1" = --no-optional-locks ] && [ -f "$race/status" ]; then
  curl --noproxy '*' -fsS --max-time 10 "$(cat "$race/status")" >/dev/null || exit 74
fi
if [ "$3" = sparse-checkout ] && [ -f "$race/sparse" ]; then
  curl --noproxy '*' -fsS --max-time 10 "$(cat "$race/sparse")" >/dev/null || exit 74
  if [ -f "$race/interrupt" ]; then
    "$VERIFY_RECLAIM_GIT" "$@" || exit
    exit 75
  fi
fi
if [ "$1" = ls-remote ] && [ -f "$race/checkout" ] && [ "$(pwd -P)" = "$(cat "$race/checkout")" ]; then
  mv "$race/checkout" "$race/reached" || exit
  "$VERIFY_RECLAIM_GIT" update-ref HEAD "$(cat "$race/draft")" || exit
  "$VERIFY_RECLAIM_GIT" reset --hard "$(cat "$race/initial-head")" >/dev/null || exit
fi
exec "$VERIFY_RECLAIM_GIT" "$@"
`,
  { mode: 0o700 }
);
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
let sawRestore = false;
let onSparse: () => Response;
let observedTurns = 0;
const finishTurn = Promise.withResolvers<void>();
const mock = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/sparse') return onSparse();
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
      sawRestore ||= JSON.stringify(body).includes('git restore --ignore-skip-worktree-bits -- assets/');
      observedTurns++;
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

function writeFinderMetadata(directory: string) {
  const data = Buffer.alloc(0x5004);
  const allocator = 0x1000;
  data.writeUInt32BE(1, 0);
  data.write('Bud1', 4);
  data.writeUInt32BE(allocator, 8);
  data.writeUInt32BE(0x800, 12);
  data.writeUInt32BE(allocator, 16);
  data.writeUInt32BE(3, allocator + 4);
  data.writeUInt32BE(0x100b, allocator + 12);
  data.writeUInt32BE(0x2005, allocator + 16);
  data.writeUInt32BE(0x400c, allocator + 20);
  const directoryTable = allocator + 12 + 256 * 4;
  data.writeUInt32BE(1, directoryTable);
  data.writeUInt8(4, directoryTable + 4);
  data.write('DSDB', directoryTable + 5);
  data.writeUInt32BE(1, directoryTable + 9);
  data.writeUInt32BE(2, 0x2004);
  data.writeUInt32BE(1, 0x2010);
  data.writeUInt32BE(4096, 0x2014);
  writeFileSync(join(directory, '.DS_Store'), data);
}

async function ensureFinished(sessionId: string, previousTurns: number) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const state = app.sessionManager.getCachedSession(sessionId)?.getProcessingState().status;
    if (observedTurns > previousTurns && state === 'idle') return;
    await Bun.sleep(100);
  }
  assert.fail('The real SDK did not finish its fixture turn.');
}

async function journey() {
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
  if (process.argv.includes('--idle-sparse')) {
    finishTurn.resolve();
    const repo = join(run, 'assets-repo');
    git(run, 'init', '-b', 'dev', repo);
    mkdirSync(join(repo, 'assets'));
    writeFileSync(join(repo, 'assets/item'), 'published');
    mkdirSync(join(repo, 'extra'));
    writeFileSync(join(repo, 'extra/item'), 'extra');
    mkdirSync(join(repo, 'later'));
    writeFileSync(join(repo, 'later/item'), 'later');
    writeFileSync(join(repo, '.gitignore'), 'assets/local\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'Published assets');
    git(run, 'init', '--bare', '-b', 'dev', join(run, 'assets-origin'));
    git(repo, 'remote', 'add', 'origin', join(run, 'assets-origin'));
    git(repo, 'push', 'origin', 'dev');
    const started = await start(repo, true);
    assert(started.ok, JSON.stringify(started));
    const { ref } = started.value;
    const folder = await checkout(ref.id);
    await ensureFinished(ref.id, 0);
    const session = app.sessionManager.getCachedSession(ref.id)!;
    await session.cleanup();
    await app.sessionManager.unregisterSession(ref.id);
    await (await prepareClaudeWorkEnvironment(folder))();
    const item = join(folder, 'assets/item');
    const sweep = () => rpc('work.cleanup.sweep', {});
    const kept = async (content = 'published') => {
      const result = await sweep();
      assert(result.kept.live?.includes(folder), JSON.stringify(result));
      assert.equal(readFileSync(item, 'utf8'), content);
    };
    await kept();
    git(repo, 'config', 'hyperneo.workerExclude', 'assets/');
    for (const status of ['processing', 'waiting_for_input', 'queued', 'idle']) {
      await app.db.updateSession(ref.id, { processingState: JSON.stringify({ status }) });
      if (status !== 'idle') await kept();
    }
    const fd = openSync(item, 'r');
    try {
      await kept();
    } finally {
      closeSync(fd);
    }
    git(repo, 'worktree', 'lock', folder);
    await kept();
    git(repo, 'worktree', 'unlock', folder);
    const admin = git(folder, 'rev-parse', '--absolute-git-dir');
    for (const name of ['MERGE_HEAD', 'REBASE_HEAD', 'index.lock']) {
      writeFileSync(join(admin, name), git(folder, 'rev-parse', 'HEAD'));
      await kept();
      unlinkSync(join(admin, name));
    }
    for (const name of ['local', 'draft']) {
      const path = join(folder, 'assets', name);
      writeFileSync(path, 'mine');
      await kept();
      assert.equal(readFileSync(path, 'utf8'), 'mine');
      unlinkSync(path);
    }
    writeFileSync(item, 'edited');
    await kept('edited');
    git(folder, 'update-index', '--assume-unchanged', 'assets/item');
    await kept('edited');
    git(folder, 'update-index', '--no-assume-unchanged', 'assets/item');
    git(folder, 'add', 'assets/item');
    await kept('edited');
    assert.equal(git(folder, 'show', ':assets/item'), 'edited');
    git(folder, 'restore', '--source=HEAD', '--staged', '--worktree', 'assets/item');
    const statusHook = join(gitRace, 'status');
    writeFileSync(statusHook, `http://127.0.0.1:${mock.port}/sparse`);
    let lateFile: number | undefined;
    onSparse = () => {
      lateFile ??= openSync(item, 'r');
      return new Response(null);
    };
    await kept();
    assert(lateFile !== undefined);
    closeSync(lateFile);
    const lateLock = join(admin, 'HEAD.lock');
    onSparse = () => {
      writeFileSync(lateLock, '');
      return new Response(null);
    };
    await kept();
    unlinkSync(lateLock);
    unlinkSync(statusHook);
    writeFileSync(join(gitRace, 'sparse'), `http://127.0.0.1:${mock.port}/sparse`);
    let loading: Promise<boolean> | undefined;
    let premature = false;
    onSparse = () => {
      premature = existsSync(sparseRecord(folder));
      return new Response(null, { status: 409 });
    };
    await kept();
    assert(!existsSync(sparseRecord(folder)));
    onSparse = () => {
      writeFileSync(sparseRecord(folder), 'occupied', { flag: 'wx' });
      return new Response(null);
    };
    await kept();
    assert.equal(readFileSync(sparseRecord(folder), 'utf8'), 'occupied');
    unlinkSync(sparseRecord(folder));
    assert.equal(git(folder, 'ls-files', '-v', 'assets/item'), 'H assets/item');
    evidence.recordFailureRestored = true;
    assert(existsSync(join(folder, 'extra/item')));
    git(repo, 'config', 'hyperneo.workerExclude', 'assets/,extra/');
    const interrupt = join(gitRace, 'interrupt');
    writeFileSync(interrupt, '');
    onSparse = () => {
      evidence.syncUnavailable = app.sessionManager.getSession(ref.id) === null;
      loading = app.sessionManager.getSessionForControl(ref.id).then(
        loaded => !!loaded && !existsSync(item)
      );
      return new Response(null);
    };
    evidence.sweep = await sweep();
    unlinkSync(interrupt);
    assert.equal(evidence.syncUnavailable, true);
    evidence.prematureRecord = premature;
    evidence.loadedAfterCheckout = await loading;
    assert.equal(evidence.loadedAfterCheckout, true, JSON.stringify(evidence));
    assert.equal(premature, false);
    assert(!existsSync(item), JSON.stringify(evidence));
    assert(!existsSync(join(folder, 'extra/item')));
    evidence.updatedExclusions = true;
    unlinkSync(join(gitRace, 'sparse'));
    await app.sessionManager.getCachedSession(ref.id)!.cleanup();
    await app.sessionManager.unregisterSession(ref.id);
    await (await prepareClaudeWorkEnvironment(folder))();
    const record = sparseRecord(folder);
    const pending = readFileSync(record + '.pending', 'utf8');
    assert(!existsSync(record));
    await sweep();
    assert.equal(readFileSync(record, 'utf8'), pending);
    assert(!existsSync(record + '.pending'));
    evidence.recoveredPending = true;
    git(repo, 'config', 'hyperneo.workerExclude', 'assets/,extra/,later/');
    const later = join(folder, 'later/item');
    writeFileSync(later, 'edited');
    await sweep();
    assert.equal(readFileSync(later, 'utf8'), 'edited');
    assert.equal(readFileSync(record, 'utf8'), pending);
    git(folder, 'restore', '--', 'later/item');
    await sweep();
    assert(!existsSync(later));
    assert.equal(readFileSync(record, 'utf8'), pending + ',later/');
    evidence.extendedExclusions = true;
    assert.equal(git(folder, 'ls-files', '-v', 'assets/item'), 'S assets/item');
    assert.equal(git(repo, 'ls-files', '-v', 'assets/item'), 'H assets/item');
    assert(existsSync(join(folder, '.gitignore')));
    assert.equal(readFileSync(join(repo, 'assets/item'), 'utf8'), 'published');
    const previous = observedTurns;
    const sent = await rpc('work.send', { ref, message: prompt });
    assert(sent.ok, JSON.stringify(sent));
    await ensureFinished(ref.id, previous);
    assert(sawRestore, 'Resumed SDK request did not contain the restore command');
    evidence.restore = sawRestore;
    const archive = await rpc('neo.session.archive', { ref });
    evidence.archive = archive;
    assert.equal(archive.value?.worktree?.removed, true, JSON.stringify(archive));
    assert(!existsSync(folder));
    assert(!existsSync(sparseRecord(folder) + '.pending'));
    const narrowed: boolean[] = [];
    for (const exclusive of [false, true]) {
      if (exclusive) {
        const alias = join(run, 'worker-link');
        mkdirSync(join(run, 'worker-target'));
        symlinkSync(join(run, 'worker-target'), alias);
        process.env.HYPERNEO_WORKER_ROOT = alias;
      }
      const before = observedTurns;
      const worker = await start(repo, exclusive, exclusive ? 'Linked root' : 'Named worker');
      assert(worker.ok, JSON.stringify(worker));
      const id = worker.value.ref.id;
      const path = await checkout(id);
      await ensureFinished(id, before);
      await app.sessionManager.getCachedSession(id)!.cleanup();
      await app.sessionManager.unregisterSession(id);
      await (await prepareClaudeWorkEnvironment(path))();
      const branch = git(path, 'branch', '--show-current');
      if (exclusive) assert.notEqual(realpathSync(path), path);
      else assert.equal(branch, 'session/named-worker-' + id.slice(0, 8));
      if (!exclusive) {
        writeFileSync(sparseRecord(path), '0:0:0\nassets/');
        sawRestore = false;
        const turns = observedTurns;
        const resumed = await rpc('work.send', { ref: worker.value.ref, message: prompt });
        assert(resumed.ok, JSON.stringify(resumed));
        await ensureFinished(id, turns);
        assert(!sawRestore);
        evidence.staleRecordIgnored = true;
        await app.sessionManager.getCachedSession(id)!.cleanup();
        await app.sessionManager.unregisterSession(id);
        unlinkSync(sparseRecord(path));
        await (await prepareClaudeWorkEnvironment(path))();
      }
      const asset = join(path, 'assets/item');
      git(path, 'switch', '--detach');
      await sweep();
      assert(existsSync(asset));
      git(path, 'switch', branch);
      const lock = git(path, 'rev-parse', '--path-format=absolute', '--git-path', 'refs/heads/' + branch) + '.lock';
      writeFileSync(lock, '');
      await sweep();
      assert(existsSync(asset));
      unlinkSync(lock);
      await sweep();
      narrowed.push(!existsSync(asset) && existsSync(sparseRecord(path)));
    }
    evidence.namedAndLinked = narrowed;
    assert.deepEqual(narrowed, [true, true]);
    console.log('PASS: 23 protected sweeps, 3 narrowed checkouts, 1 resume brief, 1 archive');
    return;
  }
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
  while (!observedTurns && Date.now() < deadline) await Bun.sleep(100);
  assert(observedTurns, 'The Claude SDK must send the worker turn to the local model.');
  evidence.liveRuntime = await folderInUse(directory);
  assert.equal(evidence.liveRuntime, true, 'The SDK process is using the checkout.');
  const liveArchive = await rpc('neo.session.archive', { ref });
  evidence.liveArchive = liveArchive;
  assert.equal(liveArchive.reason, 'busy', JSON.stringify(liveArchive));
  const liveSweep = await rpc('work.cleanup.sweep', {});
  evidence.liveSweepKept = liveSweep.kept.live?.includes(directory) ?? false;
  assert.equal(evidence.liveSweepKept, true, JSON.stringify(liveSweep));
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

  const turnsBeforeNext = observedTurns;
  const next = await start(source, true);
  assert(next.ok, JSON.stringify(next));
  assert.notEqual(await checkout(next.value.ref.id), directory);
  evidence.freshCheckout = true;
  await ensureFinished(next.value.ref.id, turnsBeforeNext);
  const reclaimSource = join(run, 'reclaim-source');
  const reclaimRemote = join(run, 'reclaim-origin');
  git(run, 'init', '--initial-branch=dev', reclaimSource);
  writeFileSync(join(reclaimSource, 'tracked.txt'), 'published');
  git(reclaimSource, 'add', '.');
  git(reclaimSource, 'commit', '-m', 'Published fixture');
  git(run, 'init', '--bare', '--initial-branch=dev', reclaimRemote);
  git(reclaimSource, 'remote', 'add', 'origin', reclaimRemote);
  git(reclaimSource, 'push', 'origin', 'dev');

  const startReclaim = async () => {
    const previousTurns = observedTurns;
    const started = await start(reclaimSource, true);
    assert(started.ok, JSON.stringify(started));
    const ref = started.value.ref;
    const directory = await checkout(ref.id);
    await ensureFinished(ref.id, previousTurns);
    writeFinderMetadata(directory);
    await (await prepareClaudeWorkEnvironment(directory))();
    return { ref, directory };
  };
  const direct = await startReclaim();
  const directBranch = `refs/heads/session/${direct.ref.id}`;
  const branches = () =>
    git(reclaimSource, 'for-each-ref', '--format=%(refname)', 'refs/heads/').split('\n');
  assert(branches().includes(directBranch));
  const directReceipt = await rpc('neo.session.archive', { ref: direct.ref });
  evidence.generatedArchive = { receipt: directReceipt, remains: existsSync(direct.directory) };
  assert.equal(
    directReceipt.value?.worktree?.removed,
    true,
    JSON.stringify(evidence.generatedArchive)
  );
  assert(!existsSync(direct.directory));
  assert.equal((await rpc('neo.session.unarchive', { ref: direct.ref })).reason, 'not_open');
  const reclaimed = app.db.getSession(direct.ref.id);
  assert(reclaimed);
  assert.equal(
    await app.db.updateSession(direct.ref.id, {
      workspacePath: reclaimSource,
      metadata: { ...reclaimed.metadata, exclusiveWorkspaceReleased: undefined },
    }),
    'written'
  );
  assert.equal(app.db.getSession(direct.ref.id)?.metadata.exclusiveWorkspaceReleased, undefined);
  const reclaimedResume = await rpc('neo.session.unarchive', { ref: direct.ref });
  evidence.reclaimedOwner = {
    resumeRefused: reclaimedResume.reason === 'not_open',
    branchRemains: branches().includes(directBranch),
  };
  assert.deepEqual(evidence.reclaimedOwner, { resumeRefused: true, branchRemains: false });

  const neo = `neo:${crypto.randomUUID()}`;
  const now = Date.now();
  const iso = new Date(now).toISOString();
  db.prepare(`INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES (?,?, 'general', ?,?,?, 'active', '{}', '{}')`).run(
    neo,
    'Synthetic Neo',
    join(run, 'home'),
    iso,
    iso
  );
  new NeoRepository(db).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(db);
  const ask = todos.openMatter({
    id: 'exclusive-cleanup-ask',
    sessionId: neo,
    projectId: null,
    originMessageId: null,
    title: 'Synthetic cleanup',
    request: 'Archive the finished worker',
    createdAt: now,
  });
  const todo = todos.addTodo(
    'exclusive-cleanup-todo',
    ask.id,
    {
      title: 'Finished worker',
      doneWhen: 'Done',
      instruction: null,
      named: null,
      check: {
        pack: 'coding',
        kind: 'pr_merged',
        params: { urls: ['https://github.com/example/fixture/pull/1'] },
      },
    },
    now
  );
  const beforeTodo = observedTurns;
  const outcome = await invokeOperation(
    app.sessionManager.getOperationRegistry(),
    'work.start',
    {
      adapter: 'hyperneo',
      place: { machine: hostname(), folder: reclaimSource, name: 'Synthetic source' },
      title: 'Todo worker',
      message: prompt,
      provider,
      model,
      effort: 'high',
      todoId: todo.id,
    },
    { source: 'internal', role: 'neo', sessionId: neo }
  );
  assert(outcome.kind === 'completed', JSON.stringify(outcome));
  const started = outcome.value as Result<WorkStarted>;
  assert(started.ok, JSON.stringify(started));
  const swept = { ref: started.value.ref, directory: await checkout(started.value.ref.id) };
  await ensureFinished(swept.ref.id, beforeTodo);
  writeFinderMetadata(swept.directory);
  await (await prepareClaudeWorkEnvironment(swept.directory))();
  new NeoTodoSessionRepository(db).create(todo.id, { verb: 'start', adapter: 'hyperneo' });
  db.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?').run(
    JSON.stringify(swept.ref),
    todo.id
  );
  todos.updateTodo(todo, { state: 'done', finishedAt: now }, now);
  const sweep = await rpc('work.cleanup.sweep', {});
  evidence.generatedSweep = { receipt: sweep, remains: existsSync(swept.directory) };
  assert(
    sweep.removed.some(({ directory }: { directory: string }) => directory === swept.directory),
    JSON.stringify(evidence.generatedSweep)
  );
  assert(!existsSync(swept.directory));

  const retained = [];
  for (const reason of ['database', 'settings', 'hidden-edit', 'open-handle', 'changed-path']) {
    const worker = await startReclaim();
    let handle: number | undefined;
    if (reason === 'database') {
      const database = new Database(join(worker.directory, 'record.db'));
      database.exec('CREATE TABLE synthetic_record (id INTEGER)');
      database.close();
    }
    if (reason === 'settings') {
      const settings = join(worker.directory, '.claude/settings.local.json');
      const original = JSON.parse(readFileSync(settings, 'utf8'));
      writeFileSync(settings, JSON.stringify({ ...original, permissions: { allow: ['Read'] } }));
    }
    if (reason === 'hidden-edit') {
      git(worker.directory, 'update-index', '--assume-unchanged', 'tracked.txt');
      writeFileSync(join(worker.directory, 'tracked.txt'), 'private edit');
    }
    if (reason === 'open-handle') handle = openSync(join(worker.directory, '.DS_Store'), 'r');
    if (reason === 'changed-path') {
      const original = `${worker.directory}-original`;
      renameSync(worker.directory, original);
      mkdirSync(worker.directory);
      copyFileSync(join(original, '.git'), join(worker.directory, '.git'));
      writeFileSync(join(worker.directory, 'tracked.txt'), 'published');
      assert(existsSync(original));
    }
    try {
      const receipt = await rpc('neo.session.archive', { ref: worker.ref });
      retained.push({ reason, receipt, remains: existsSync(worker.directory) });
      evidence.retained = retained;
      if (!receipt.ok) assert.equal(receipt.reason, 'worker_folder_dirty', JSON.stringify(receipt));
      else assert.equal(receipt.value?.worktree?.removed, false, JSON.stringify(retained.at(-1)));
      if (reason === 'database') assert(existsSync(join(worker.directory, 'record.db')));
      assert(existsSync(worker.directory));
    } finally {
      if (handle !== undefined) closeSync(handle);
    }
  }

  const pinnedCommits = () =>
    git(reclaimSource, 'for-each-ref', '--format=%(objectname)', 'refs/hyperneo/kept/').split('\n');
  const preserveHistory = async (text: string) => {
    const history = await startReclaim();
    writeFileSync(join(history.directory, 'draft.txt'), text);
    git(history.directory, 'add', 'draft.txt');
    const tree = git(history.directory, 'write-tree');
    const draft = git(history.directory, 'commit-tree', tree, '-p', 'HEAD', '-m', 'Local draft');
    git(history.directory, 'update-ref', 'HEAD', draft);
    git(history.directory, 'reset', '--hard', 'origin/dev');
    const receipt = await rpc('neo.session.archive', { ref: history.ref });
    const pinned = pinnedCommits().includes(draft);
    assert.equal(receipt.value?.worktree?.removed, true, JSON.stringify(receipt));
    assert(pinned, 'Reclaimed checkout must have a retained commit reference.');
    return { draft, receipt, pinned };
  };
  const history = await preserveHistory('synthetic unpublished history');
  evidence.history = history;
  const privateHistory = await preserveHistory('another unpublished draft');

  const branchOnly = await startReclaim();
  const branchRef = `refs/heads/session/${branchOnly.ref.id}`;
  git(branchOnly.directory, 'checkout', '--detach', 'origin/dev');
  const branchTree = git(branchOnly.directory, 'rev-parse', 'HEAD^{tree}');
  const priorTip = git(
    branchOnly.directory,
    'commit-tree',
    branchTree,
    '-p',
    'HEAD',
    '-m',
    'Branch reflog only'
  );
  const branchTip = git(
    branchOnly.directory,
    'commit-tree',
    branchTree,
    '-p',
    'HEAD',
    '-m',
    'Branch tip only'
  );
  git(reclaimSource, 'update-ref', '--create-reflog', branchRef, priorTip);
  git(reclaimSource, 'update-ref', branchRef, branchTip);
  const branchReceipt = await rpc('neo.session.archive', { ref: branchOnly.ref });
  evidence.branchHistory = {
    removed: branchReceipt.value?.worktree?.removed === true && !branches().includes(branchRef),
    pinned: [branchTip, priorTip].every((commit) => pinnedCommits().includes(commit)),
  };
  assert.deepEqual(evidence.branchHistory, { removed: true, pinned: true });

  const sharedBranch = await startReclaim();
  const sharedBranchName = `session/${sharedBranch.ref.id}`;
  const otherCheckout = join(run, 'other-checkout');
  git(sharedBranch.directory, 'checkout', '--detach', 'origin/dev');
  git(reclaimSource, 'worktree', 'add', otherCheckout, sharedBranchName);
  const sharedReceipt = await rpc('neo.session.archive', { ref: sharedBranch.ref });
  evidence.branchInUse = {
    ownerRemoved: sharedReceipt.value?.worktree?.removed === true,
    branchKept: git(otherCheckout, 'branch', '--show-current') === sharedBranchName,
  };
  assert.deepEqual(evidence.branchInUse, { ownerRemoved: true, branchKept: true });

  const late = await startReclaim();
  const initialHead = git(late.directory, 'rev-parse', 'HEAD');
  const tree = git(late.directory, 'rev-parse', 'HEAD^{tree}');
  const lateDraft = git(late.directory, 'commit-tree', tree, '-p', initialHead, '-m', 'Late draft');
  writeFileSync(join(gitRace, 'initial-head'), initialHead);
  writeFileSync(join(gitRace, 'draft'), lateDraft);
  writeFileSync(join(gitRace, 'checkout'), late.directory);
  const lateReceipt = await rpc('neo.session.archive', { ref: late.ref });
  assert(
    existsSync(join(gitRace, 'reached')),
    'Fixture must advance the reflog during remote verification.'
  );
  evidence.lateHistory = { receipt: lateReceipt, remains: existsSync(late.directory) };

  const draftTree = git(reclaimSource, 'rev-parse', `${history.draft}^{tree}`);
  const publishedTip = git(
    reclaimSource,
    'commit-tree',
    draftTree,
    '-p',
    history.draft,
    '-m',
    'Published tip'
  );
  git(reclaimSource, 'update-ref', 'refs/remotes/origin/published-draft', publishedTip);
  await rpc('work.cleanup.sweep', {});
  evidence.staleTrackingKept = pinnedCommits().includes(history.draft);
  assert.equal(
    evidence.staleTrackingKept,
    true,
    'A local tracking ref alone cannot establish publication.'
  );
  git(reclaimSource, 'push', 'origin', `${publishedTip}:refs/heads/published-draft`);
  const pruneSweep = await rpc('work.cleanup.sweep', {});
  const pins = pinnedCommits();
  evidence.pruning = {
    published: pins.includes(history.draft),
    unpublished: pins.includes(privateHistory.draft),
  };
  assert(Array.isArray(pruneSweep.removed), JSON.stringify(pruneSweep));
  assert.deepEqual(
    {
      remains: existsSync(late.directory),
      published: pins.includes(history.draft),
      unpublished: pins.includes(privateHistory.draft),
    },
    { remains: true, published: false, unpublished: true }
  );
  assert.match(lateReceipt.value?.worktree?.reason, /unpushed commits/);
  console.log(
    'PASS: archive and sweep reclaimed released exclusive workspaces, preserved local data, and pinned unpublished history.'
  );
}

try {
  await journey();
} finally {
  finishTurn.resolve();
  await app.cleanup();
  await mock.stop(true);
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
