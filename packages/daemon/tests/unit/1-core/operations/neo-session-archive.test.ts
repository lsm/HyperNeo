import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKUserMessage } from '@hyperneo/shared/sdk';
import {
  configureLogger,
  getLoggerConfig,
  LogLevel,
  subscribeToStructuredLogs,
} from '../../../../src/lib/logger.ts';
import { createNeoSessionArchiveOperation } from '../../../../src/lib/neo/session-archive-operation.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import type { ArchiveAdmission, WorkRef } from '../../../../src/lib/drivers/types.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { recordWorkerStarted } from '../../../../src/storage/repositories/work-started-sessions-worker.ts';
import { NEO_WORK_CLOSED_DONE_PREFIX } from '@hyperneo/shared/types/neo-snapshot';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';

describe('neo.session.archive', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let repo: NeoRepository;
  const ref = { adapter: 'test', id: 'worker' };
  const user: OperationCaller = { source: 'rpc', principal: 'local' };
  const peer: OperationCaller = {
    source: 'rpc',
    principal: 'local',
    clientId: 'peer-daemon',
    device: { deviceId: 'peer-daemon', kind: 'daemon' },
  };
  let caller: OperationCaller;
  const archive = mock(
    async (
      _ref: WorkRef,
      admit: ArchiveAdmission,
      ..._rest: [unknown?, unknown?, unknown?, boolean?]
    ) => (await admit()) ?? { ok: true as const, value: { archived: true } }
  );
  const remote = {
    list: () => [],
    invoke: mock(async () => ({ ok: true, value: { archived: true } })),
  };
  let workerCheckout: ((target: WorkRef) => Promise<string | null>) | undefined;
  const invoke = (target: WorkRef = ref, who = user, capable = true) =>
    invokeOperation(
      createOperationRegistry([
        createNeoSessionArchiveOperation({
          db,
          daemonName: 'here',
          remote,
          workerCheckout,
          adapters: () => [
            {
              id: 'test',
              capabilities: capable ? ['find', 'archive'] : ['find'],
              find: () => [],
              archive: capable ? archive : undefined,
            },
          ],
          freshAdapters: async () => [],
        }),
      ]),
      'neo.session.archive',
      { ref: target },
      who
    );

  beforeEach(async () => {
    db = await createTestDb();
    repo = new NeoRepository(db.getDatabase());
    for (const id of ['root', 'worker']) await db.createSession(createTestSession(id));
    repo.reserveBinding({ sessionId: 'root', kind: 'neo', projectId: null });
    db.getSDKMessageRepo().saveSDKMessage('root', {
      type: 'user',
      uuid: 'human',
      session_id: 'root',
      parent_tool_use_id: null,
      inputKind: 'human',
      message: { role: 'user', content: 'Archive the finished session.' },
    } as unknown as SDKUserMessage);
    caller = {
      source: 'mcp',
      role: 'neo',
      sessionId: 'root',
    };
    archive.mockClear();
    remote.invoke.mockClear();
    workerCheckout = undefined;
  });
  afterEach(() => db.close());

  test('reports the completed archive when its provenance write fails', async () => {
    recordWorkerStarted(db.getDatabase(), ref);
    db.getDatabase().exec(`CREATE TRIGGER archive_record_fault BEFORE UPDATE OF archived_at ON work_started_sessions
      BEGIN SELECT RAISE(FAIL, 'synthetic provenance failure'); END`);
    const priorLogging = getLoggerConfig();
    configureLogger({ level: LogLevel.WARN });
    const messages: { message: string; level: string }[] = [];
    const unsubscribe = subscribeToStructuredLogs((event) => messages.push(event));
    try {
      expect(await invoke(ref, caller)).toMatchObject({
        value: { ok: true, value: { archived: true } },
      });
      expect(archive).toHaveBeenCalledTimes(1);
      expect(
        messages.some(
          (event) =>
            event.level === 'warn' && event.message.includes('Archive provenance write failed')
        )
      ).toBe(true);
    } finally {
      unsubscribe();
      configureLogger(priorLogging);
    }
  });

  test('preserves the retained worktree receipt through operation validation', async () => {
    const worktree = {
      directory: '/owned/worktrees/worker',
      removed: false,
      reason: 'Unpushed commits; kept.',
    };
    const result = { ok: true as const, value: { archived: true, worktree } };
    archive.mockImplementationOnce(async (_ref, admit) => (await admit()) ?? result);
    expect(await invoke()).toMatchObject({ kind: 'completed', value: result });
  });

  test.each(['human', 'neo', 'paired daemon'] as const)(
    'refuses a doing todo for %s until it is done',
    async (kind) => {
      const actor = { human: user, neo: caller, 'paired daemon': peer }[kind];
      const todo = (target: WorkRef) => {
        db.getDatabase().exec(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
          VALUES ('ask', 'root', 'Ship', 'Ship it', 'open', 1, 1);
        INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
          VALUES ('todo', 'ask', 0, 'Fix the loader', 'Merged', 'doing', 1, 1)`);
        db.getDatabase()
          .prepare('INSERT INTO neo_todo_sessions (todo_id, target, ref) VALUES (?, ?, ?)')
          .run('todo', JSON.stringify({ verb: 'send', ref: target }), JSON.stringify(target));
      };
      todo(ref);
      recordWorkerStarted(db.getDatabase(), ref);
      expect(await invoke(ref, actor)).toMatchObject({
        value: {
          ok: false,
          reason: 'live_todo',
          detail: expect.stringContaining('Fix the loader'),
        },
      });
      expect(archive).not.toHaveBeenCalled();
      db.getDatabase().exec("UPDATE neo_todos SET state = 'done' WHERE id = 'todo'");
      expect(await invoke(ref, actor)).toMatchObject({ value: { ok: true } });
    }
  );

  test('admits the bound Neo session as well as the ordinary local user', async () => {
    recordWorkerStarted(db.getDatabase(), ref);
    expect(await invoke(ref, caller)).toMatchObject({ value: { ok: true } });
    expect(await invoke(ref, user)).toMatchObject({ value: { ok: true } });
    expect(archive).toHaveBeenCalledTimes(2);
  });

  test('tells the driver only a human caller pressed Archive', async () => {
    recordWorkerStarted(db.getDatabase(), ref);
    await invoke(ref, user);
    await invoke(ref, caller);
    expect(archive.mock.calls.map((call) => call[5])).toEqual([true, false]);
  });

  test('keeps an unmarked session for Neo while allowing a human to archive it', async () => {
    expect(await invoke(ref, caller)).toMatchObject({
      value: { ok: false, reason: 'not_started_by_us' },
    });
    expect(archive).not.toHaveBeenCalled();
    expect(await invoke(ref, user)).toMatchObject({ value: { ok: true } });
  });

  test("checks Neo's started-session record through the database gateway", async () => {
    const raw = db.getDatabase();
    const prepare = raw.prepare.bind(raw);
    const inGateway = () => {
      const flags = raw as unknown as { isTransaction?: boolean; inTransaction?: boolean };
      return flags.isTransaction ?? flags.inTransaction ?? false;
    };
    const direct: string[] = [];
    const watched = async (call: () => Promise<unknown>) => {
      raw.prepare = ((sql: string) => {
        if (sql.includes('work_started_sessions') && !inGateway()) direct.push(sql);
        return prepare(sql);
      }) as typeof raw.prepare;
      try {
        return await call();
      } finally {
        raw.prepare = prepare;
      }
    };
    expect(await watched(() => invoke(ref, caller))).toMatchObject({
      value: { ok: false, reason: 'not_started_by_us' },
    });
    recordWorkerStarted(raw, ref);
    expect(await watched(() => invoke(ref, caller))).toMatchObject({ value: { ok: true } });
    expect(direct).toEqual([]);
  });

  test('lets a paired daemon archive only workers started here', async () => {
    expect(await invoke(ref, peer)).toMatchObject({
      value: { ok: false, reason: 'not_started_by_us' },
    });
    expect(archive).not.toHaveBeenCalled();
    recordWorkerStarted(db.getDatabase(), ref);
    expect(await invoke(ref, peer)).toMatchObject({
      value: { ok: true, value: { archived: true } },
    });
    expect(await invoke({ ...ref, daemon: 'onward' }, peer)).toMatchObject({
      value: { ok: false, reason: 'invalid_place' },
    });
    expect(remote.invoke).not.toHaveBeenCalled();
  });

  test('forwards a remote Neo archive without a local ownership record', async () => {
    const target = { ...ref, daemon: 'remote' };
    expect(await invoke(target, caller)).toMatchObject({ value: { ok: true } });
    expect(remote.invoke).toHaveBeenCalledWith('remote', 'neo.session.archive', { ref }, undefined);
  });

  test.each(['worker_binding', 'unbound', 'no_session', 'internal', 'untrusted_rpc'])(
    'refuses %s callers before driver or remote effects',
    async (kind) => {
      if (kind === 'worker_binding') {
        repo.reserveBinding({ sessionId: 'worker', kind: 'worker', projectId: null });
        caller = { ...caller, sessionId: 'worker' };
      }
      if (kind === 'no_session') caller = { source: 'mcp', role: 'neo' };
      if (kind === 'unbound') caller = { ...caller, sessionId: 'worker' };
      if (kind === 'internal') caller = { ...caller, source: 'internal' };
      if (kind === 'untrusted_rpc') caller = { source: 'rpc' };
      expect(await invoke(ref, caller)).toMatchObject({
        value: { ok: false, reason: 'human_only' },
      });
      expect(archive).not.toHaveBeenCalled();
      expect(remote.invoke).not.toHaveBeenCalled();
    }
  );

  test('forwards one hop after admission and refuses unsupported or failed drivers', async () => {
    const target = { ...ref, daemon: 'remote' };
    expect(await invoke(target)).toMatchObject({ value: { ok: true } });
    expect(remote.invoke).toHaveBeenCalledWith('remote', 'neo.session.archive', { ref }, undefined);
    expect(remote.invoke).toHaveBeenCalledTimes(1);
    expect(await invoke(ref, user, false)).toMatchObject({
      value: { ok: false, reason: 'unsupported' },
    });
    archive.mockImplementationOnce(async () => {
      throw new Error('offline');
    });
    expect(await invoke(ref, user)).toMatchObject({
      value: { ok: false, reason: 'unreachable', detail: 'offline' },
    });
  });

  describe('with a folder the daemon created', () => {
    let root: string;
    let checkout: string;
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd,
        stdio: 'ignore',
      });
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'archive-folder-'));
      const repo = join(root, 'repo');
      checkout = join(root, 'worker');
      mkdirSync(repo);
      git(repo, 'init', '-q');
      writeFileSync(join(repo, 'code.txt'), 'base');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '--no-gpg-sign', '-m', 'base');
      git(repo, 'worktree', 'add', '-q', '--detach', checkout);
      recordWorkerStarted(db.getDatabase(), ref);
      workerCheckout = async () => checkout;
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    test.each(['human', 'neo', 'paired daemon'] as const)(
      'refuses leftovers with their names for %s and archives once the folder is clean',
      async (kind) => {
        const actor = { human: user, neo: caller, 'paired daemon': peer }[kind];
        writeFileSync(join(checkout, 'code.txt'), 'edited');
        writeFileSync(join(checkout, 'notes.txt'), 'scratch');
        expect(await invoke(ref, actor)).toMatchObject({
          value: {
            ok: false,
            reason: 'worker_folder_dirty',
            detail: '2 files left: code.txt, notes.txt',
          },
        });
        git(checkout, 'checkout', '--', 'code.txt');
        rmSync(join(checkout, 'notes.txt'));
        expect(await invoke(ref, actor)).toMatchObject({
          value: { ok: true, value: { archived: true } },
        });
      }
    );

    test('reports a busy session before it looks at the folder', async () => {
      writeFileSync(join(checkout, 'notes.txt'), 'scratch');
      archive.mockImplementationOnce(
        async () =>
          ({ ok: false, reason: 'busy', detail: 'The session still has a live turn.' }) as never
      );
      expect(await invoke()).toMatchObject({ value: { ok: false, reason: 'busy' } });
    });

    test('refuses a folder it cannot read', async () => {
      workerCheckout = async () => {
        throw new Error('checkout unreadable');
      };
      expect(await invoke()).toMatchObject({
        value: { ok: false, reason: 'unreachable', detail: 'checkout unreadable' },
      });
    });

    test('archives a session whose folder the daemon did not create', async () => {
      writeFileSync(join(checkout, 'human.txt'), 'human work');
      workerCheckout = async () => null;
      expect(await invoke()).toMatchObject({ value: { ok: true } });
    });

    test("passes on a paired daemon's refusal and reads nothing here", async () => {
      const read = mock(async () => checkout);
      workerCheckout = read;
      const refusal = { ok: false, reason: 'worker_folder_dirty', detail: '1 file left: a.txt' };
      remote.invoke.mockImplementationOnce(async () => refusal as never);
      expect(await invoke({ ...ref, daemon: 'remote' }, caller)).toMatchObject({ value: refusal });
      expect(read).not.toHaveBeenCalled();
    });
  });
});
