import { approveMatter } from '../../../packages/daemon/tests/unit/helpers/approved-matter.ts';
import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Place, Result, WorkArchived, WorkUnarchived } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { COMPACT_SUMMARY_COMMAND } from '../../../packages/daemon/src/lib/agent/message-queue.ts';
import { getNeoReadCheckoutPath } from '../../../packages/daemon/src/lib/neo/packs/coding/read-checkout-path.ts';
import { createNeoService } from '../../../packages/daemon/src/lib/neo/packs/runtime.ts';
import { releaseNeoTodoWorkers } from '../../../packages/daemon/src/lib/neo/todo-release.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationMcpServer } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';
import { remoteDaemons } from '../../../packages/daemon/src/lib/remote-daemons/registry.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { sdkMessageBodyAt } from '../../../packages/daemon/src/storage/repositories/sdk-message-body-read.ts';
import { hyperneoInputText } from '../../../packages/daemon/src/storage/repositories/hyperneo-work-detail-read.ts';
import { recordWorkArchived, recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const fixtures = join(run, 'fixtures');
const selectWorker = process.argv.includes('--same-matter');
const repository = selectWorker && process.argv.includes('--repository');
const prepared = selectWorker && process.argv.includes('--prepared');
const closeDuringCompaction = prepared && process.argv.includes('--close-during-compaction');
const preparation = (head: string) => ({ pack: 'coding', parameters: { target: 'dev', head } });
const root = selectWorker ? `neo:${crypto.randomUUID()}` : 'neo:archive-proof';
const identity = { provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'high' };
const desktopId = 'local_archive-proof';
const compact = selectWorker || process.argv.includes('--compact');
const deliveryId = compact ? 'compact-worker' : 'doing';
const todoRelease = process.argv.includes('--todo-release');
const desktopUnarchive = process.argv.includes('--desktop-unarchive');
const retainedCodex = process.argv.includes('--retained-codex');
const codexRef = { adapter: 'codex-desktop', id: 'retained-proof' } as const;
const sweepRef = { ...codexRef, id: 'sweep-proof' };
const codexCheckout = (home: string, id: string) => join(home, '.codex/worktrees', id, 'fixtures');
const ref = (id: string) => ({ adapter: 'hyperneo', id });
const now = new Date().toISOString();
const session = {
  title: 'Archive proof',
  createdAt: now,
  lastActiveAt: now,
  status: 'active' as const,
  config: { queryMode: 'manual' as const },
  metadata: { messageCount: 0, totalTokens: 0, totalCost: 0 },
};
const start = async () => {
  const app = await createDaemonApp({
    config: getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: run,
    }),
    verbose: false,
  });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert(app.server.port > 0 && app.server.port !== 8399);
  return app;
};

function connect(port: number, dir: string) {
  const url = `ws://127.0.0.1:${port}/ws`;
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    url,
    createSocket: (url) => createLocalSocket(url, join(dir, 'data/local-rpc.credential')),
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  return {
    url,
    open: () => transport.initialize(),
    rpc: <T>(method: string, input: unknown) => hub.request<T>(method, input),
    async close() {
      await transport.close();
      hub.cleanup();
    },
  };
}

async function seedOwner(app: Awaited<ReturnType<typeof start>>) {
  const raw = app.db.getDatabase();
  for (const id of [root, 'doing', 'running', 'unowned'])
    await app.db.createSession({ ...session, id, workspacePath: run });
  for (const id of ['doing', 'running', 'finished']) recordWorkerStarted(raw, ref(id));
  recordWorkerStarted(raw, { adapter: 'claude-desktop', id: desktopId });
  raw
    .prepare('UPDATE sessions SET processing_state = ? WHERE id = ?')
    .run(JSON.stringify({ status: 'processing' }), 'running');
  if (todoRelease) {
    const checkout = join(run, 'checkout');
    execFileSync('git', ['init', '-q', checkout]);
    writeFileSync(join(checkout, '.git/hyperneo-source-checkout'), '');
    writeFileSync(join(checkout, 'draft'), 'keep');
    const scratch = join(workerWorkLocations(checkout).scratch, 'probe');
    mkdirSync(scratch, {recursive:true});
    await app.db.createSession({ ...session, id:'probe', workspacePath:scratch });
    for (const id of ['dirty', 'named', 'shared', 'reuse', 'chatted', 'left']) {
      await app.db.createSession({ ...session, id, workspacePath: id === 'dirty' ? checkout : run });
      recordWorkerStarted(raw, ref(id), {
        startedBy: root, machine: 'owner', harness: 'hyperneo',
        ...(id === 'dirty' && { checkout }),
        ...(id === 'left' && { released: true }),
      });
    }
  }
  const todos = new NeoAskTodoRepository(raw);
  const ask = todos.openMatter({
    id: 'guard',
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: 'Keep working',
    request: 'Keep working',
    createdAt: Date.now(),
  });
  const todo = todos.addTodo(
    'guard-todo',
    ask.id,
    { title: 'Doing todo', doneWhen: 'Done', instruction: null, named: null, check: null },
    Date.now()
  );
  todos.updateTodo(todo, { state: 'doing' }, Date.now());
  new NeoTodoSessionRepository(raw).bind(todo.id, ref('doing'), Date.now());

  mkdirSync(fixtures);
  const initProject = (cwd: string) => {
    execFileSync('git', ['init', '-q', '-b', 'dev', cwd]);
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'Fixture'], {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Archive proof',
        GIT_AUTHOR_EMAIL: 'proof@example.com',
        GIT_COMMITTER_NAME: 'Archive proof',
        GIT_COMMITTER_EMAIL: 'proof@example.com',
      },
    });
  };
  initProject(fixtures);
  if (repository) initProject(getNeoReadCheckoutPath('example', 'project'));
  const origin = join(run, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'dev', origin], { cwd: run });
  execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: fixtures });
  execFileSync('git', ['push', '-qu', 'origin', 'dev'], { cwd: fixtures });
  const worktree = await app.sessionManager.getWorktreeManager().createWorktree({
    sessionId: 'finished',
    repoPath: fixtures,
  });
  assert(worktree?.worktreePath);
  writeFileSync(join(worktree.worktreePath, 'draft.txt'), 'Preserve this draft');
  await app.db.createSession({
    ...session,
    id: 'finished',
    workspacePath: worktree.worktreePath,
    worktree,
  });
  for (const id of todoRelease ? ['finished', 'chatted'] : ['finished'])
    await app.db.saveUserMessage(id, {
      type: 'user',
      uuid: crypto.randomUUID(),
      session_id: id,
      parent_tool_use_id: null,
      inputKind: 'human',
      message: { role: 'user', content: 'Keep this conversation' },
    });
}

if (process.argv.includes('--owner')) {
  if (retainedCodex) {
    const dir = join(process.env.HOME!, '.codex');
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, 'state_5.sqlite'));
    db.exec(`CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
      CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
      CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
        cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);`);
    const rollout = join(run, 'codex-rollout.jsonl');
    writeFileSync(rollout, '');
    const thread = db.prepare("INSERT INTO threads VALUES (?, '', '', '', ?, 'vscode', 1, ?, ?)");
    for (const { id } of [codexRef, sweepRef])
      thread.run(id, codexCheckout(process.env.HOME!, id), Date.now(), rollout);
    db.close();
  }
  const desktopRecords = join(
    process.env.HOME!, 'Library/Application Support/Claude/claude-code-sessions/account/scope'
  );
  mkdirSync(desktopRecords, { recursive: true });
  writeFileSync(
    join(desktopRecords, desktopId + '.json'),
    JSON.stringify({
      sessionId: desktopId,
      title: 'Claude Desktop archive proof',
      isArchived: desktopUnarchive,
    })
  );
  const owner = await start();
  try {
    await seedOwner(owner);
    if (retainedCodex) {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: fixtures });
      const db = owner.db.getDatabase();
      for (const ref of [codexRef, sweepRef]) {
        const checkout = codexCheckout(process.env.HOME!, ref.id);
        git('worktree', 'add', '-q', '--detach', checkout, 'HEAD');
        git('worktree', 'lock', '--reason', 'HyperNeo retained this worktree during Codex archive', '--', checkout);
        if (ref === codexRef) writeFileSync(join(checkout, 'draft.txt'), 'saved later');
        recordWorkerStarted(db, ref, {
          startedBy: root, machine: hostname(), folder: fixtures, checkout, harness: ref.adapter,
        });
        recordWorkArchived(db, ref, 'fixture');
        db.prepare('INSERT INTO work_cleanup_gone (key, gone_at) VALUES (?, ?)').run(`keep:${checkout}`, Date.now());
      }
    }
    if (compact) {
      await owner.db.createSession({ ...session, id: deliveryId, workspacePath: repository ? fixtures : run,
        ...(selectWorker && { config: { ...session.config, model: identity.model,
          provider: identity.provider, thinkingLevel: identity.effort } }),
      });
      recordWorkerStarted(owner.db.getDatabase(), ref(deliveryId), {
        startedBy: root, machine: 'owner', folder: repository ? fixtures : run, harness: 'hyperneo',
        ...(prepared && { preparation: preparation('first') }),
      });
      const live = await owner.sessionManager.getSessionForControl(deliveryId);
      assert(live);
      const queue = live.messageQueue;
      const enqueue = queue.enqueueWithId;
      const running = queue.isRunning;
      queue.isRunning = () => true;
      queue.enqueueWithId = async (_, command, internal, options) => {
        assert.equal(command, COMPACT_SUMMARY_COMMAND);
        assert(internal && options?.durable && options.prepend);
        writeFileSync(join(run, 'compacted'), command, { flag: 'wx' });
        if (closeDuringCompaction) {
          const resume = once(process, 'message', { signal: AbortSignal.timeout(10000) });
          process.send!('compacting');
          assert.equal((await resume)[0], 'closed');
        }
        queue.enqueueWithId = enqueue;
        queue.isRunning = running;
        await owner.internalEventBus.publish('session.compacted', { sessionId: deliveryId });
      };
    }
    process.on('message', async (action) => {
      if (action !== 'deliver') return;
      const jobs = owner.jobQueue.dequeue('mailbox', 5);
      const handlers = (owner.jobProcessor as unknown as {
        handlers: Map<string, { handler: (job: typeof jobs[number]) => Promise<Record<string, unknown>> }>;
      }).handlers;
      for (const job of jobs) {
        const receipt = await handlers.get('mailbox')!.handler(job);
        assert.equal(receipt.terminal, 'delivered');
        owner.jobQueue.complete(job.id, receipt, job.claimToken);
      }
      const messages = owner.db.getDatabase().prepare(
        `SELECT ${sdkMessageBodyAt('m.rowid')} AS body FROM sdk_messages m
         WHERE session_id = ? AND message_type = 'user' ORDER BY seq`
      ).all(deliveryId) as { body: string }[];
      process.send!({ count: jobs.length, messages: messages.map(({ body }) => hyperneoInputText(body)) });
    });
    const stop = new Promise<void>((done) => process.once('SIGTERM', done));
    process.send!(owner.server.port);
    await stop;
  } finally {
    await owner.cleanup();
  }
  process.exit(0);
} else {
  const evidence: Record<string, unknown> = {};
  mkdirSync(join(run, 'evidence'));
  writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  writeFileSync(join(run, 'bin/script'), '#!/bin/sh\nsleep 12\nexit 1\n', { mode: 0o700 });
  writeFileSync(
    join(run, 'bin/claude'),
    '#!/bin/sh\ncase "$1" in\nagents) echo "[]"; exit 0 ;;\n-p) exit 0 ;;\nesac\nexit 1\n',
    { mode: 0o700 }
  );
  const dir = join(run, 'b');
  for (const part of ['data', 'home', 'tmp']) mkdirSync(join(dir, part), { recursive: true });
  const ownerArgs = [import.meta.path, '--owner', ...process.argv.slice(2, -1), dir];
  const child = spawn(process.execPath, ownerArgs, {
    env: {
      ...process.env,
      HOME: join(dir, 'home'),
      TMPDIR: join(dir, 'tmp'),
      HYPERNEO_DATA_DIR: join(dir, 'data'),
    },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = new Promise((done) => child.once('close', done));
  const stopOwner = async () => {
    if (child.exitCode !== null) return exited;
    child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const exit = await exited;
    clearTimeout(deadline);
    return exit;
  };
  let caller: Awaited<ReturnType<typeof start>> | undefined;
  let local: ReturnType<typeof connect> | undefined;
  let owner: ReturnType<typeof connect> | undefined;
  const client = new Client({ name: 'paired-archive-proof', version: '1' });
  try {
    const ownerPort = await new Promise<number>((done, fail) => {
      const timer = setTimeout(() => fail(new Error('Owner startup timed out')), 30_000);
      child.once('message', (port) => {
        clearTimeout(timer);
        done(Number(port));
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        fail(new Error(`Owner exited with ${code}`));
      });
      child.once('error', fail);
    });
    caller = await start();
    await caller.db.createSession({ ...session, id: root, workspacePath: run });
    new NeoRepository(caller.db.getDatabase()).reserveBinding({
      sessionId: root,
      kind: 'neo',
      projectId: null,
    });
    const registry = caller.sessionManager.getOperationRegistry();
    const server = createOperationMcpServer(
      () => registry,
      () => ({ role: 'neo', sessionId: root })
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverTransport);
    await client.connect(clientTransport);
    local = connect(caller.server.port, run);
    owner = connect(ownerPort, dir);
    await Promise.all([local.open(), owner.open()]);
    const pairing = await owner.rpc<{ ok: boolean; approval: string; code: string }>(
      'operation.invoke',
      {
        name: 'device.pair.create',
        input: { kind: 'daemon' },
      }
    );
    assert(pairing.ok && pairing.approval === 'approved');
    const attached = await local.rpc<{ kind: string }>('operation.invoke', {
      name: 'daemon.attach',
      input: { daemonId: 'paired-owner', url: owner.url, code: pairing.code },
    });
    assert.equal(attached.kind, 'attached');
    evidence.attached = attached.kind;

    const call = async <T>(name: string, input: unknown): Promise<T> => {
      const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
      assert(!reply.isError, JSON.stringify(reply));
      const content = reply.content as { text: string }[];
      return JSON.parse(content[0].text);
    };
    if (retainedCodex) {
      const checkout = codexCheckout(join(dir, 'home'), codexRef.id);
      const sweptCheckout = codexCheckout(join(dir, 'home'), sweepRef.id);
      const archive = () => call<Result<WorkArchived>>('neo.session.archive', {
        ref: { ...codexRef, daemon: 'paired-owner' },
      });
      const dirty = await archive();
      assert(!dirty.ok && dirty.reason === 'worker_folder_dirty', JSON.stringify(dirty));
      assert.equal(readFileSync(join(checkout, 'draft.txt'), 'utf8'), 'saved later');
      unlinkSync(join(checkout, 'draft.txt'));
      const clean = await archive();
      assert(clean.ok && clean.value.worktree?.removed, JSON.stringify(clean));
      assert(!existsSync(checkout));
      const sweep = (peer: typeof local) => peer.rpc<{ removed: { directory: string }[] }>(
        'operation.invoke', { name: 'work.cleanup.sweep', input: {} },
      );
      const callerSweep = await sweep(local);
      assert(existsSync(sweptCheckout));
      const ownerSweep = await sweep(owner);
      assert(ownerSweep.removed.some(({ directory }) => directory === sweptCheckout), JSON.stringify(ownerSweep));
      assert(!existsSync(sweptCheckout));
      evidence.retainedCodex = { dirty, clean, callerSweep, ownerSweep };
      console.log('PASS: a paired request kept the draft and reclaimed the checkout once saved. The owning daemon swept its other retained checkout.');
    }
    const paired = (id: string) => ({ ...ref(id), daemon: 'paired-owner' });
    const getStatus = async (id: string) =>
      (await owner!.rpc<{ session: { status: string } }>('session.get', { sessionId: id })).session
        .status;
    const archive = async (id: string) => {
      const result = await call<Result<WorkArchived>>('neo.session.archive', { ref: paired(id) });
      evidence[id] = { result, status: await getStatus(id) };
      return result;
    };
    const follow = await call('neo.session.follow', { session: paired('finished') });
    const stop = await call('work.stop', { ref: paired('finished') });
    const remoteControl = await call('work.remoteControl', { ref: paired('finished') });
    evidence.lifecycle = { follow, stop, remoteControl };
    assert.deepEqual(stop, { ok: true, value: { stopped: false } });
    assert.equal((remoteControl as { reason: string }).reason, 'unsupported');
    await assert.rejects(
      () =>
        remoteDaemons.invoke('paired-owner', 'neo.session.follow', { session: ref('finished') }),
      /Operation neo.session.follow is not available to a paired daemon device/
    );
    evidence.directPeerFollow = 'forbidden';

    const archived = await archive('finished');
    assert(archived.ok && archived.value.archived, JSON.stringify(archived));
    assert.equal(await getStatus('finished'), 'archived');
    const kept = archived.value.worktree;
    assert(
      kept && !kept.removed && kept.reason?.match(/uncommitted changes/i),
      JSON.stringify(archived)
    );
    assert.equal(readFileSync(join(kept.directory, 'draft.txt'), 'utf8'), 'Preserve this draft');
    const conversation = await owner.rpc('message.sdkMessages', { sessionId: 'finished' });
    assert(JSON.stringify(conversation).includes('Keep this conversation'));
    for (const [id, reason] of [
      ['doing', 'live_todo'],
      ['running', 'busy'],
      ['unowned', 'not_started_by_us'],
    ]) {
      const result = await archive(id);
      assert(!result.ok, JSON.stringify(result));
      assert.equal(result.reason, reason, JSON.stringify(result));
      assert.equal(await getStatus(id), 'active');
    }
    const onward = await remoteDaemons.invoke('paired-owner', 'neo.session.archive', {
      ref: { ...ref('finished'), daemon: 'another-daemon' },
    });
    evidence.onward = onward;
    assert.equal((onward as { reason: string }).reason, 'invalid_place');
    if (compact || process.argv.includes('--follow-up')) {
      const raw = caller.db.getDatabase();
      const todos = new NeoAskTodoRepository(raw);
      const bindings = new NeoTodoSessionRepository(raw);
      const matter = todos.openMatter({
        id: 'notes', projectId: null, sessionId: root, originMessageId: null,
        title: 'Worker notes', request: 'Check delivery order', createdAt: Date.now(),
      });
      const todo = todos.addTodo('notes-todo', matter.id, {
        title: 'Check notes', instruction: 'Original request', check: null,
        doneWhen: 'Notes received', named: null, approvedAt: Date.now(),
      }, Date.now());
      const target = paired(deliveryId);
      bindings.create(todo.id, {
        verb: 'start', adapter: target.adapter,
        place: { machine: 'owner', name: 'Project', daemon: target.daemon },
      });
      const app = caller;
      const tick = async () => {
        raw.exec("UPDATE job_queue SET run_at = 0 WHERE queue = 'worker_input' AND status = 'pending'");
        const jobs = app.jobQueue.dequeueSessionFifo('worker_input', 5);
        assert(jobs.length > 0);
        const handlers = (app.jobProcessor as unknown as {
          handlers: Map<string, { handler: (job: typeof jobs[number]) => Promise<Record<string, unknown>> }>;
        }).handlers;
        for (const job of jobs) await handlers.get('worker_input')!.handler(job);
      };
      const inbox = async (count: number) => {
        const delivered = once(child, 'message', { signal: AbortSignal.timeout(10000) });
        child.send('deliver');
        const [result] = await delivered;
        assert.equal(result.count, count, JSON.stringify(raw.prepare(
          'SELECT message, outcome FROM work_delivery_inputs WHERE todo_id = ?'
        ).all(todo.id)));
        return result.messages.join('\n') as string;
      };
      if (compact) {
        const prepare = (id: string) => remoteDaemons.invoke(target.daemon, 'work.prepareSend', {
          ref: ref(id), sameMatter: true, otherTodo: false,
        });
        assert.deepEqual(await prepare('unowned'), { action: 'send' });
        assert.equal((await prepare('doing') as { reason: string }).reason, 'other_todo');
        await assert.rejects(() => local!.rpc('operation.invoke', {
          name: 'work.prepareSend', input: { ref: ref(deliveryId), sameMatter: true, otherTodo: false },
        }), /requires a paired daemon/);
        bindings.recordRef(todo.id, target);
        todos.updateTodo(todo, { state: 'done', finishedAt: Date.now() }, Date.now());
        if (selectWorker) {
          await owner.rpc('providers.create', {
            params: { providerId: identity.provider, displayName: 'Local mock', kind: 'built_in',
              authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
            credentials: { apiKey: 'sk-devproxy-test-key' },
          });
          await owner.rpc('models.list', { forceRefresh: true });
        }
      }
      if (repository) {
        approveMatter(todos, matter);
        const folder = join(dir, 'fixtures');
        const found = await call<{ places: { place: Place }[] }>(
          'work.find', { daemon: target.daemon, folder, adapters: ['hyperneo'] }
        );
        const place = found.places.find(group => group.place.folder === folder)?.place;
        assert(place?.codeIdentity?.startsWith('git:'), JSON.stringify(found));
        const added = await call<{ ok: boolean; todo: { id: string } }>('neo.todo.add',
          withTodoOperationWork('neo.todo.add', {
            askId: matter.id, after: [todo.id], title: 'Inspect the project', plan: false,
            instruction: 'Next paired task', check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'result') } },
            target: { verb: 'start', adapter: target.adapter, place, ...identity },
          }));
        evidence.repository = { place, added };
        assert(added.ok, JSON.stringify(added));
        assert.deepEqual(bindings.readRef(added.todo.id), target, JSON.stringify(added));
        const received = (await inbox(1)).match(/Next paired task/g) ?? [];
        assert.equal(received.length, 1);
        evidence.received = received.length;
        const refused = await call<{ reason: string; detail: string }>('work.start', {
          todoId: added.todo.id, adapter: target.adapter, ...identity,
          title: 'Unrelated folder', message: 'Do not deliver',
          place: { ...place, folder: join(dir, 'tmp') },
        });
        evidence.unrelated = refused.reason;
        assert.equal(refused.reason, 'invalid_place', JSON.stringify(refused));
        const mirror = getNeoReadCheckoutPath('example', 'project', join(dir, 'data'));
        const lookup = await call<{ places: { place: Place }[] }>('work.find', {
          daemon: target.daemon, folder: mirror, adapters: ['hyperneo'],
        });
        const checkout = lookup.places.find(group => group.place.folder === mirror)?.place;
        assert(checkout?.codeIdentity?.startsWith('git:'));
        const denied = await call<{ reason: string; detail: string }>('work.start', {
          todoId: added.todo.id, adapter: target.adapter, ...identity, model: 'missing-model',
          title: 'Read mirror', message: 'Do not deliver', place: checkout,
        });
        evidence.mirror = denied;
        assert.equal(denied.reason, 'invalid_place', JSON.stringify(denied));
        assert.match(denied.detail, /read mirror/);
        assert.equal(await stopOwner(), 0);
        remoteDaemons.forget(target.daemon);
        const offline = await call<{ reason: string; detail: string }>('work.start', {
          todoId: added.todo.id, adapter: target.adapter, ...identity, place,
          title: 'Disconnected owner', message: 'Do not deliver',
        });
        evidence.offline = offline;
        evidence.unrelatedDetail = refused.detail;
        assert.equal(offline.reason, 'unreachable', JSON.stringify(offline));
        assert(offline.detail.includes(target.daemon) && offline.detail.includes(folder));
        assert(refused.detail.includes(target.daemon) && refused.detail.includes(join(dir, 'tmp')));
        assert.match(refused.detail, /work\.find/);
        console.log('PASS: one paired delivery, distinct folder, read mirror and offline refusals.');
      } else if (compact) {
        const next = todos.addTodo('next-todo', matter.id, {
          title: 'Check again', instruction: 'Next paired task', check: null,
          doneWhen: 'Checked', named: null, approvedAt: Date.now(),
        }, Date.now());
        if (selectWorker) {
          const requestId = crypto.randomUUID();
          const conversationId = new NeoRepository(raw).conversationId()!;
          assert(new NeoConversationAskRepository(raw).append({
            conversationId, requestId, askOrigin: { sessionId: root, messageId: requestId },
            content: `Continue in ${dir}`,
          }).accepted);
          bindings.create(next.id, {
            verb: 'start', adapter: target.adapter, ...identity,
            place: { daemon: target.daemon, machine: 'owner', folder: dir, name: 'Project' },
          });
        } else bindings.create(next.id, { verb: 'send', ref: target });
        const neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
        try {
          if (closeDuringCompaction) child.once('message', (phase) => {
            assert.equal(phase, 'compacting');
            todos.updateTodo(next, { state: 'done', finishedAt: Date.now() }, Date.now());
            child.send('closed');
          });
          const started = prepared
            ? await call('work.start', {
                todoId: next.id, adapter: target.adapter, ...identity,
                title: next.title, message: next.instruction, preparation: preparation('second'),
                place: { daemon: target.daemon, machine: 'owner', folder: dir, name: 'Project' },
              })
            : await neo.todoRunner.start(next.id);
          if (closeDuringCompaction) {
            assert.equal((started as { reason: string }).reason, 'todo_required', JSON.stringify(started));
            assert.equal(bindings.readRef(next.id), null);
          } else assert.deepEqual(bindings.readRef(next.id), target, JSON.stringify(started));
          const command = readFileSync(join(dir, 'compacted'), 'utf8');
          assert.equal(command, COMPACT_SUMMARY_COMMAND);
          const fact = raw.prepare(
            "SELECT value_json FROM pack_facts WHERE pack = 'core' AND key = 'worker_reuse' AND todo_id = ?"
          ).get(next.id) as { value_json: string };
          const reuse = JSON.parse(fact.value_json);
          assert.equal(reuse.result, 'compacted');
          assert.deepEqual(reuse.worker, target);
          if (!selectWorker) {
            assert.equal(await inbox(0), '');
            await tick();
          }
          const received = (await inbox(closeDuringCompaction ? 0 : 1)).match(/Next paired task/g) ?? [];
          assert.deepEqual(received, closeDuringCompaction ? [] : ['Next paired task']);
          evidence.compact = { command, reuse, received, selectWorker, prepared, closeDuringCompaction };
          console.log(`PASS: one paired compaction recorded, ${received.length} new todo deliveries.`);
        } finally {
          await neo.dispose();
        }
      } else {
        const early = await call('neo.todo.continue', { todoId: todo.id, message: 'Early follow-up' });
        assert.match(JSON.stringify(early), /waits for the worker to start/);
        await tick();
        assert.equal(todos.claimStart(todo, Date.now())?.state, 'doing');
        assert.equal(bindings.readRef(todo.id), null);
        const during = await call('neo.todo.continue', { todoId: todo.id, message: 'During startup' });
        assert.match(JSON.stringify(during), /waits for the worker to start/);
        await tick();
        bindings.recordRef(todo.id, target);
        await tick();
        assert.doesNotMatch(await inbox(0), /Early follow-up|During startup/);
        const initial = await invokeOperation(registry, 'work.send', {
          ref: target, message: todo.instruction, todoId: todo.id,
        }, { source: 'internal', role: 'neo', sessionId: root });
        assert.match(JSON.stringify(initial), /"delivered":false/);
        await tick();
        const first = await inbox(1);
        assert.match(first, /Original request/);
        assert.doesNotMatch(first, /Early follow-up|During startup/);
        await tick();
        const second = await inbox(1);
        assert.match(second, /Early follow-up/);
        assert.doesNotMatch(second, /During startup/);
        await tick();
        const received = (await inbox(1)).match(/Original request|Early follow-up|During startup/g);
        assert.deepEqual(received, ['Original request', 'Early follow-up', 'During startup']);
        const outcomes = raw.prepare('SELECT outcome FROM work_delivery_inputs WHERE todo_id = ?')
          .all(todo.id) as { outcome: string }[];
        assert.equal(outcomes.length, 3);
        for (const row of outcomes) assert.equal(JSON.parse(row.outcome)?.ref?.daemon, target.daemon);
        evidence.followUp = { early, during, initial, received, outcomes };
        console.log('PASS: three ordered inputs received once each by the paired worker.');
      }
    } else if (todoRelease) {
      const raw = caller.db.getDatabase();
      const todos = new NeoAskTodoRepository(raw);
      const bindings = new NeoTodoSessionRepository(raw);
      const matter = todos.openMatter({
        id: 'release', projectId: null, sessionId: root, originMessageId: null,
        title: 'Release', request: 'Release', createdAt: 1,
      });
      const add = (id: string) => todos.addTodo(id, matter.id, {
        title: id, instruction: null, check: null, doneWhen: 'Done',
        named: id === 'named' ? { session: 'Keep' } : null,
      }, 1);
      for (const id of ['dirty', 'named', 'shared', 'reuse', 'unowned', 'chatted']) {
        const todo = add(id);
        bindings.create(id, {
          verb: 'start', adapter: 'hyperneo',
          place: { name: id, machine: 'owner', daemon: 'paired-owner',
            ...(id === 'reuse' && { folder: dir }) },
        });
        bindings.recordRef(id, paired(id));
        todos.updateTodo(todo, { state: 'done', finishedAt: id === 'chatted' ? 1 : Date.now() }, Date.now());
      }
      bindings.recordReleased('dirty', { kept: 'remote_worker' });
      bindings.recordReleaseKept('chatted', { kept: 'kept_for_reuse' });
      bindings.bind(add('live').id, paired('shared'), Date.now());
      const failed = add('failed');
      bindings.recordPrepared('failed', paired('left'));
      const sweep = () => releaseNeoTodoWorkers(bindings,
        (actor, name, input) => invokeOperation(registry, name, input, actor),
        (message, error) => console.log(message, error));
      const fact = (id: string, key: string) => JSON.parse((raw.prepare(
        "SELECT value_json FROM pack_facts WHERE pack = 'core' AND todo_id = ? AND key = ?"
      ).get(id, key) as { value_json: string } | null)?.value_json ?? 'null');
      await sweep();
      assert.equal(fact('dirty', 'release_pending')?.code, 'worker_folder_dirty');
      assert.equal(fact('named', 'released')?.kept, 'named_by_human');
      assert.equal(fact('chatted', 'released')?.kept, 'human_input');
      assert.equal(fact('unowned', 'released')?.kept, 'not_started_by_us');
      assert.equal(fact('reuse', 'release_kept')?.kept, 'kept_for_reuse');
      assert.equal(fact('shared', 'released'), null);
      for (const id of ['dirty', 'named', 'shared', 'reuse', 'unowned', 'chatted'])
        assert.equal(await getStatus(id), 'active', id);
      assert.equal(await getStatus('probe'), 'archived');
      assert.equal(await getStatus('left'), 'active');
      todos.updateTodo(failed, { state: 'done', finishedAt: Date.now() }, Date.now());
      await sweep();
      assert.equal(await getStatus('left'), 'archived');
      const request = { ref: ref('chatted'), todoId: 'chatted', sent: false, shared: false, humanNamed: false, finishedAt: 1, lastUse: 1, reuse: null };
      await assert.rejects(() => local!.rpc('operation.invoke', { name: 'work.release', input: request }),
        /requires a paired daemon/);
      await assert.rejects(() => remoteDaemons.invoke('paired-owner', 'work.release',
        { ...request, ref: paired('chatted') }), /daemon/);
      const draft = join(dir, 'checkout/draft');
      assert.equal(readFileSync(draft, 'utf8'), 'keep');
      unlinkSync(draft);
      await sweep();
      assert.equal(await getStatus('dirty'), 'archived');
      assert.equal(fact('dirty', 'released')?.value?.archived, true);
      evidence.release = { archived: 1, kept: 5, dirtyRetried: true, leftByRefusedStart: 'archived', scratchProbeArchived: true };
      console.log('PASS: host archived a scratch probe and one worker after cleanup, five protected sessions active.');
    } else if (!retainedCodex) {
      const desktop = await call<Result<WorkArchived | WorkUnarchived>>(
        desktopUnarchive ? 'neo.session.unarchive' : 'neo.session.archive',
        { ref: { adapter: 'claude-desktop', id: desktopId, daemon: 'paired-owner' } }
      );
      evidence.desktopHandoff = desktop;
      assert(!desktop.ok && desktop.reason === 'not_delivered', JSON.stringify(desktop));
      assert.match(desktop.detail, /Desktop handoff failed/);
      console.log(
        'PASS: one archive receipt, one kept dirty worktree, one retained conversation, and five lifecycle refusals.'
      );
    }
  } finally {
    try {
      remoteDaemons.forget('paired-owner');
      await Promise.all([client.close(), local?.close(), owner?.close()]);
      await caller?.cleanup();
    } finally {
      const exit = await stopOwner();
      evidence.ownerExit = exit;
      writeFileSync(join(run, 'evidence/archive.json'), JSON.stringify(evidence, null, 2));
      assert.equal(exit, 0, 'Owner daemon did not stop cleanly');
    }
  }
}
