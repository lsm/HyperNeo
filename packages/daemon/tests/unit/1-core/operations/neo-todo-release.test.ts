import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  WORKTREE_IN_USE,
  WORKTREE_MARKED,
  cleanupOwnedWorktree,
  WORKTREE_UNSAVED,
} from '../../../../src/lib/drivers/work-placement.ts';
import { configureWorkerSandbox } from '../../../../src/lib/drivers/worker-sandbox.ts';
import {
  DESKTOP_STARTER_NOT_RUNNING,
  type WorkAdapter,
  type WorkRef,
} from '../../../../src/lib/drivers/types.ts';
import type { NeoDriverTarget } from '../../../../src/lib/neo/driver-work.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { prepareCodingExecution } from '../../../../src/lib/neo/packs/coding/prepare-execution.ts';
import {
  admitSessionArchive,
  NEO_TODO_RELEASE_PRINCIPAL,
} from '../../../../src/lib/neo/session-archive-operation.ts';
import { createPrepareSendOperation } from '../../../../src/lib/neo/todo-prepare-send.ts';
import { releaseNeoTodoWorkers } from '../../../../src/lib/neo/todo-release.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import { invokeOperation, type OperationOutcome } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { remoteDaemons } from '../../../../src/lib/remote-daemons/registry.ts';
import { workerWorkLocations } from '../../../../src/lib/work-locations.ts';
import { WorktreeManager } from '../../../../src/lib/worktree-manager.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import {
  readStartedWork,
  recordWorkArchived,
  recordWorkerStarted,
} from '../../../../src/storage/repositories/work-started-sessions-worker.ts';
import { readTurnTodoFacts } from '../../../../src/storage/repositories/work-turn-todo-worker.ts';
import { planTurnTodo } from '../../../../src/lib/neo/turn-todo.ts';
import { recordedWorkInvoke } from '../../helpers/recorded-work-invoke.ts';

const worker = { adapter: 'hyperneo', id: 'worker-1' };
const startedByUs = (db: Database) => readStartedWork(db, null, undefined, worker).length > 0;
const completed = (value: unknown): OperationOutcome =>
  ({ kind: 'completed', value }) as OperationOutcome;
const scratch = mkdtempSync(join(tmpdir(), 'todo-release-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: 'ignore',
  });
function pushedCheckout() {
  const root = mkdtempSync(join(scratch, 'repo-'));
  git(root, 'init', '-q', '--bare', 'origin.git');
  git(root, 'clone', '-q', 'origin.git', 'work');
  const work = join(root, 'work');
  writeFileSync(join(work, 'a.txt'), 'a');
  git(work, 'add', 'a.txt');
  git(work, 'commit', '-q', '--no-gpg-sign', '-m', 'a');
  git(work, 'push', '-q', 'origin', 'HEAD');
  return work;
}

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  db.prepare(
    "INSERT INTO neo_conversation (singleton,id,created_at) VALUES (1,'conversation',0)"
  ).run();
  new JobQueueRepository(db).commitSubmissionReceipt('neo-turn-report:v2:cutoff', 'v2', () => 0);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  recordWorkerStarted(db, worker);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: 'm1',
    title: 'Rows',
    request: 'Build the rows',
    createdAt: 1,
  });
  const archived: unknown[] = [];
  const compacted: string[] = [];
  const events: string[] = [];
  let cacheUntil: WorkAdapter['cacheUntil'];
  let compact: WorkAdapter['compact'] = async (ref) => {
    compacted.push(ref.id);
    events.push(`compact ${ref.id}`);
    return { ok: true, value: { compacted: true } };
  };
  const notices: string[] = [];
  let tells = 0;
  const sent: { ref: WorkRef; message: string }[] = [];
  let send: () => unknown = () => ({
    ok: true,
    value: { delivered: false, inputId: crypto.randomUUID() },
  });
  let archivedInApp: (ref: WorkRef) => boolean = () => false;
  const told = new Map<string, string>();
  const searches: unknown[] = [];
  let found: unknown = { places: [], unreachable: [] };
  let tellFailures = 0;
  let archive: (caller: OperationCaller, ref: WorkRef) => unknown = () => ({
    ok: true,
    value: { archived: true },
  });
  let onStatus = () => {};
  let folder = pushedCheckout();
  let next = worker;
  let onStart: ((input: Record<string, unknown>) => unknown) | undefined;
  const packs: NeoPack[] = [];
  const reuse = (mode: string) =>
    db
      .prepare(
        `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
         VALUES ('core', 'global', '', 'sessionReuse', ?, 'human', 1)
         ON CONFLICT (pack, scope_kind, scope_key, key) DO UPDATE SET value_json = excluded.value_json`
      )
      .run(JSON.stringify(mode));
  reuse('per_todo');
  const invoke = recordedWorkInvoke(sessions.inputs, async (caller, name, input) => {
    if (name === 'work.start' && onStart) return completed(await onStart(input));
    if (name === 'work.start')
      return completed({
        ok: true,
        value: {
          ref: next,
          receipt: { executionId: next.id, inputId: 'i' },
          lastActivityAt: 1,
        },
      });
    if (name === 'work.send' && input.notice) {
      sent.push({ ref: input.ref as WorkRef, message: input.message as string });
      return completed(send());
    }
    if (name === 'work.send') {
      events.push(`send ${(input.ref as typeof worker).id}`);
      return completed({
        ok: true,
        value: { delivered: true, receipt: { executionId: worker.id, inputId: 'i' } },
      });
    }
    if (name === 'neo.session.archive') {
      archived.push(input.ref);
      return completed(await archive(caller, input.ref as WorkRef));
    }
    if (name === 'work.find') {
      searches.push(input);
      return completed(found);
    }
    if (name === 'work.status') onStatus();
    if (name === 'work.status')
      return completed({
        ok: true,
        value: {
          ref: input.ref,
          execution: { directory: folder, machine: 'laptop' },
          humanInputSince: false,
          ...(archivedInApp(input.ref as WorkRef) ? { archived: true } : {}),
        },
      });
    return completed(null);
  });
  const runner = createNeoTodoRunner({
    limits: () => ({ running: 99, perGroup: 99 }),
    write: gatewayFor(db).run.bind(gatewayFor(db)),
    store,
    sessions,
    invoke,
    workerCompact: () => ({ compact, cacheUntil }),
    packs: () => packs,
    tell: async (_ask, _todo, note, key) => {
      if (tellFailures-- > 0) throw new Error('mailbox unavailable');
      tells++;
      if ((told.get(key) ?? note) !== note) throw new Error('idempotency_conflict');
      if (!told.has(key)) notices.push(note);
      told.set(key, note);
    },
    attend: async () => {},
    changed: () => {},
  });
  const add = (
    target: NeoDriverTarget,
    named: Record<string, unknown> | null = null,
    askId = 'ask',
    createdAt = 1
  ) => {
    const todo = store.addTodo(
      crypto.randomUUID(),
      askId,
      {
        approvedAt: 1,
        dependsOn: [],
        title: 'Rows',
        doneWhen: 'PR merged',
        check: null,
        instruction: 'Build the rows.',
        named,
      },
      createdAt
    );
    sessions.create(todo.id, target);
    return todo;
  };
  const finishTodo = async (todo: NeoTodo) => {
    await runner.start(todo.id);
    store.updateTodo(
      store.getTodo(todo.id)!,
      { state: 'done', finishedAt: Date.now() },
      Date.now()
    );
  };
  const refresh = async (warn: (message: string, error: unknown) => void = () => {}) => {
    await runner.refresh(warn);
    await runner.workerReleases();
  };
  return {
    db,
    add,
    finishTodo,
    refresh,
    archived,
    searches,
    compacted,
    events,
    start: (todoId: string) => runner.start(todoId),
    fill: () => runner.fill(),
    setCompact: (next: WorkAdapter['compact']) => {
      compact = next;
    },
    setCacheUntil: (next: WorkAdapter['cacheUntil']) => {
      cacheUntil = next;
    },
    notices,
    tells: () => tells,
    sent,
    setSend: (next: typeof send) => {
      send = next;
    },
    archiveInApp: (only?: WorkRef) => {
      archivedInApp = (ref) => !only || ref.id === only.id;
    },
    failTell: (times: number) => {
      tellFailures = times;
    },
    setArchive: (next: (caller: OperationCaller, ref: WorkRef) => unknown) => {
      archive = next;
    },
    setFound: (next: unknown) => {
      found = next;
    },
    setFolder: (next: string) => {
      folder = next;
    },
    setOnStart: (next: typeof onStart) => {
      onStart = next;
    },
    packs,
    setOnStatus: (next: () => void) => {
      onStatus = next;
    },
    sessions,
    invoke,
    released: () =>
      db.prepare("SELECT todo_id FROM pack_facts WHERE pack = 'core' AND key = 'released'").all(),
    queueOn: (todoId: string) => sessions.queueOn(todoId, worker, 'Next step.'),
    folder: () => folder,
    reuse,
    startNext: (ref: typeof worker) => {
      next = ref;
      recordWorkerStarted(db, ref);
    },
    store,
  };
}

const started: NeoDriverTarget = {
  verb: 'start',
  adapter: 'hyperneo',
  place: { machine: 'laptop', name: 'repo', folder: '/repo' },
};

describe('neo todo runner refresh releases finished workers', () => {
  test('asks the paired worker host to release and retries after folder cleanup', async () => {
    const h = setup();
    const send = spyOn(remoteDaemons, 'invoke')
      .mockResolvedValueOnce({ pending: 'draft', code: 'worker_folder_dirty' })
      .mockResolvedValueOnce({ released: { ok: true, value: { archived: true } } });
    try {
      const ref = { ...worker, daemon: 'peer' };
      const todo = h.add({
        verb: 'start',
        adapter: ref.adapter,
        place: { machine: 'peer', name: 'work', daemon: ref.daemon },
      });
      h.sessions.recordRef(todo.id, ref);
      const finishedAt = Date.now();
      h.store.updateTodo(todo, { state: 'done', finishedAt }, finishedAt);
      h.setOnStatus(() => {
        throw new Error('Status belongs on the worker host');
      });
      await h.refresh();
      expect(send.mock.calls[0]?.slice(0, 3)).toEqual([
        'peer',
        'work.release',
        expect.objectContaining({ ref: worker, finishedAt, todoId: todo.id }),
      ]);
      expect(h.released()).toHaveLength(0);
      expect(h.sent.map((notice) => notice.ref)).toEqual([ref]);
      await h.refresh();
      await h.refresh();
      expect(send).toHaveBeenCalledTimes(2);
      expect(h.released()).toHaveLength(1);
      expect(h.archived).toEqual([]);
      expect(h.searches).toEqual([]);
      expect(readStartedWork(h.db, null, undefined, worker)[0]?.releasedAt).toBeNull();
    } finally {
      send.mockRestore();
      h.db.close();
    }
  });

  test('keeps a paired worker pending when the host cannot run release', async () => {
    const h = setup();
    const send = spyOn(remoteDaemons, 'invoke').mockRejectedValue(new Error('unavailable'));
    try {
      const ref = { ...worker, daemon: 'peer' };
      const todo = h.add({ verb: 'send', ref });
      h.sessions.recordRef(todo.id, ref);
      h.store.updateTodo(todo, { state: 'done', finishedAt: Date.now() }, Date.now());
      await h.refresh();
      expect(send).toHaveBeenCalledTimes(1);
      expect(h.released()).toHaveLength(0);
      expect(h.sessions.finishedWorkers(0)[0]?.pending?.code).toBe('error');
    } finally {
      send.mockRestore();
      h.db.close();
    }
  });

  test('archives the worker a finished todo started, once', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      await h.refresh();
      await h.refresh();
      expect(h.archived).toEqual([worker]);
    } finally {
      h.db.close();
    }
  });

  test('archives a worker a finished todo started even when the todo has no session binding', async () => {
    const h = setup();
    try {
      const todo = h.add(started);
      await h.finishTodo(todo);
      h.db
        .prepare('UPDATE work_started_sessions SET todo_id = ? WHERE adapter = ? AND id = ?')
        .run(todo.id, worker.adapter, worker.id);
      h.db.prepare('DELETE FROM neo_todo_sessions WHERE todo_id = ?').run(todo.id);
      h.db
        .prepare('UPDATE neo_todos SET finished_at = ? WHERE id = ?')
        .run(Date.now() - 30 * 24 * 60 * 60_000, todo.id);
      await h.refresh();
      await h.refresh();
      expect(h.archived).toEqual([worker]);
    } finally {
      h.db.close();
    }
  });

  test('leaves a worker open that a person reopened while its folder cleanup was pending', async () => {
    const h = setup();
    const finishedAt = Date.now();
    const now = spyOn(Date, 'now').mockReturnValue(finishedAt);
    try {
      await h.finishTodo(h.add(started));
      now.mockReturnValue(finishedAt + 1000);
      h.setArchive((_caller, ref) => {
        recordWorkArchived(h.db, ref, 'todo release');
        return {
          ok: true,
          value: { archived: true, worktree: { directory: '/repo', reason: WORKTREE_IN_USE } },
        };
      });
      await h.refresh();
      expect(h.archived).toEqual([worker]);

      now.mockReturnValue(finishedAt + 60 * 60_000);
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(h.released()).toHaveLength(1);
    } finally {
      now.mockRestore();
      h.db.close();
    }
  });

  test('retries and archives a superseded worker after its replacement was released', async () => {
    const h = setup();
    try {
      const todo = h.add(started);
      await h.finishTodo(todo);
      const previous = { ...worker, id: 'old-worker' };
      recordWorkerStarted(h.db, previous, {
        startedBy: 'neo',
        todoId: todo.id,
        machine: 'laptop',
        harness: 'hyperneo',
      });
      h.sessions.recordReleased(todo.id, { ok: true, value: { archived: true } });
      h.setArchive(() => ({ ok: false, reason: 'busy' }));

      await h.refresh();
      h.setArchive(() => ({ ok: true, value: { archived: true } }));
      await h.refresh();
      await h.refresh();

      expect(h.archived).toEqual([previous, previous]);
    } finally {
      h.db.close();
    }
  });

  test('keeps a superseded worker bound to live work', async () => {
    const h = setup();
    try {
      const todo = h.add(started);
      await h.finishTodo(todo);
      const previous = { ...worker, id: 'old-worker' };
      recordWorkerStarted(h.db, previous, {
        startedBy: 'neo',
        todoId: todo.id,
        machine: 'laptop',
        harness: 'hyperneo',
      });
      h.sessions.recordReleased(todo.id, { ok: true, value: { archived: true } });
      const live = h.add({ verb: 'send', ref: previous });
      h.sessions.recordRef(live.id, previous);
      h.store.updateTodo(live, { state: 'doing' }, Date.now());

      await h.refresh();

      expect(h.archived).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('archives the probe sessions a finished worker opened in its scratch folder', async () => {
    const h = setup();
    try {
      const todo = h.add(started);
      const probe = { adapter: 'claude-desktop', id: 'local_probe' };
      const elsewhere = { adapter: 'claude-desktop', id: 'local_elsewhere' };
      const at = (folder: string, ref: WorkRef) => ({
        ref,
        title: ref.id,
        place: { machine: 'laptop', folder, name: ref.id },
      });
      h.setFound({
        places: [
          {
            place: { machine: 'laptop', folder: '/probe', name: 'probe' },
            lastActivityAt: 1,
            openCount: 2,
            archivedCount: 0,
            work: [
              at(join(workerWorkLocations(h.folder(), todo.id).scratch, 'rcprobe'), probe),
              at('/elsewhere', elsewhere),
            ],
          },
        ],
        unreachable: [],
      });
      const db = { getDatabase: () => h.db } as never;
      const ours = (ref: WorkRef) => readStartedWork(h.db, null, undefined, ref).length > 0;
      const refused: unknown[] = [];
      h.setArchive(async (caller, ref) => {
        const refusal = await admitSessionArchive(ref, caller, db, ours(ref));
        if (refusal) refused.push(refusal);
        return refusal ?? { ok: true, value: { archived: true } };
      });
      await h.finishTodo(todo);
      await h.refresh();
      expect(h.archived).toEqual([probe, worker]);
      expect(refused).toEqual([]);
      expect(h.released()).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('archives an open probe session of a worker that is already archived', async () => {
    const h = setup();
    const finishedAt = Date.now();
    const now = spyOn(Date, 'now').mockReturnValue(finishedAt);
    try {
      const todo = h.add(started);
      const probe = { adapter: 'claude-desktop', id: 'local_probe' };
      const folder = join(workerWorkLocations(h.folder(), todo.id).scratch, 'rcprobe');
      h.setFound({
        places: [
          {
            place: { machine: 'laptop', folder, name: 'probe' },
            lastActivityAt: 1,
            openCount: 1,
            archivedCount: 0,
            work: [
              { ref: probe, title: 'probe', place: { machine: 'laptop', folder, name: 'probe' } },
            ],
          },
        ],
        unreachable: [],
      });
      await h.finishTodo(todo);
      now.mockReturnValue(finishedAt + 1000);
      recordWorkArchived(h.db, worker, 'todo release');
      h.archiveInApp(worker);
      await h.refresh();
      expect(h.archived).toEqual([probe, worker]);
      expect(h.released()).toHaveLength(1);
    } finally {
      now.mockRestore();
      h.db.close();
    }
  });

  test('still archives the worker when a scratch-folder probe cannot be archived', async () => {
    const h = setup();
    try {
      const todo = h.add(started);
      const probe = { adapter: 'claude-code', id: 'plain-probe' };
      h.setFound({
        places: [
          {
            place: { machine: 'laptop', folder: '/probe', name: 'probe' },
            lastActivityAt: 1,
            openCount: 1,
            archivedCount: 0,
            work: [
              {
                ref: probe,
                title: 'probe',
                place: {
                  machine: 'laptop',
                  folder: join(workerWorkLocations(h.folder(), todo.id).scratch, 'probe'),
                  name: 'probe',
                },
              },
            ],
          },
        ],
        unreachable: [],
      });
      h.setArchive((_caller, ref) =>
        ref.id === probe.id
          ? { ok: false, reason: 'unsupported', detail: 'Not a background session.' }
          : { ok: true, value: { archived: true } }
      );
      await h.finishTodo(todo);
      await h.refresh();
      expect(h.archived).toEqual([probe, worker]);
      expect(h.released()).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('keeps a reused existing session once, even when the target requested a start', async () => {
    const h = setup();
    try {
      const db = { getDatabase: () => h.db } as never;
      h.setArchive(
        async (caller) =>
          (await admitSessionArchive(worker, caller, db, startedByUs(h.db))) ?? {
            ok: true,
            value: { archived: true },
          }
      );
      await h.finishTodo(h.add(started));
      h.db
        .prepare('DELETE FROM work_started_sessions WHERE adapter = ? AND id = ?')
        .run(worker.adapter, worker.id);
      await h.refresh();
      await h.refresh();
      expect(h.archived).toEqual([]);
      expect(
        h.db
          .prepare('SELECT 1 FROM work_started_sessions WHERE adapter = ? AND id = ?')
          .get(worker.adapter, worker.id)
      ).toBeNull();
      expect(h.released()).toHaveLength(1);
      const fact = h.db
        .prepare("SELECT value_json FROM pack_facts WHERE pack = 'core' AND key = 'released'")
        .get() as { value_json: string };
      expect(JSON.parse(fact.value_json)).toEqual({ kept: 'not_started_by_us' });
    } finally {
      h.db.close();
    }
  });

  test('does not fence an unowned session after work is sent to it', async () => {
    const h = setup();
    try {
      const db = { getDatabase: () => h.db } as never;
      h.setArchive(
        async (caller) =>
          (await admitSessionArchive(worker, caller, db, startedByUs(h.db))) ?? {
            ok: true,
            value: { archived: true },
          }
      );
      h.db
        .prepare('DELETE FROM work_started_sessions WHERE adapter = ? AND id = ?')
        .run(worker.adapter, worker.id);
      await h.finishTodo(h.add({ verb: 'send', ref: worker }));
      await h.refresh();
      await h.refresh();
      expect(
        h.db
          .prepare('SELECT 1 FROM work_started_sessions WHERE adapter = ? AND id = ?')
          .get(worker.adapter, worker.id)
      ).toBeNull();
      expect(h.archived).toEqual([]);
      const fact = h.db
        .prepare("SELECT value_json FROM pack_facts WHERE pack = 'core' AND key = 'released'")
        .get() as { value_json: string };
      expect(JSON.parse(fact.value_json)).toEqual({ kept: 'sent_to_existing' });
    } finally {
      h.db.close();
    }
  });

  test('archives a daemon-started worker after work was sent to it', async () => {
    const h = setup();
    try {
      recordWorkerStarted(h.db, worker);
      const db = { getDatabase: () => h.db } as never;
      h.setArchive(
        async (caller) =>
          (await admitSessionArchive(worker, caller, db, startedByUs(h.db))) ?? {
            ok: true,
            value: { archived: true },
          }
      );
      const todo = h.add({ verb: 'send', ref: worker });
      h.sessions.recordRef(todo.id, worker);
      await h.finishTodo(todo);
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(h.released()).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('archives a released worker again after a later todo reopened it', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      await h.refresh();
      const later = h.add({ verb: 'send', ref: worker });
      h.sessions.recordRef(later.id, worker);
      await h.finishTodo(later);
      await h.refresh();
      expect(h.archived).toEqual([worker, worker]);
      expect(h.released()).toHaveLength(2);
    } finally {
      h.db.close();
    }
  });

  test('keeps a worker the human named', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add({ ...started, name: 'Jason' }, { session: 'Jason' }));
      await h.refresh();
      expect(h.archived).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('archives a worker only Neo named', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add({ ...started, name: 'dev-6' }));
      await h.refresh();
      expect(h.archived).toEqual([worker]);
    } finally {
      h.db.close();
    }
  });

  test('keeps a Neo-named worker the human later chose for another todo', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add({ ...started, name: 'dev-6' }));
      await h.finishTodo(h.add({ verb: 'send', ref: worker }, { session: 'dev-6' }));
      await h.refresh();
      expect(h.archived).toEqual([]);
      expect(h.released()).toHaveLength(2);
    } finally {
      h.db.close();
    }
  });

  test('does not release a worker sent work when the archive does not succeed', async () => {
    const h = setup();
    try {
      h.setArchive(() => ({ ok: false, reason: 'busy' }));
      const todo = h.add({ verb: 'send', ref: worker });
      h.sessions.recordRef(todo.id, worker);
      await h.finishTodo(todo);
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(h.released()).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('keeps a worker another live todo is bound to', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      h.queueOn(h.add(started).id);
      await h.refresh();
      expect(h.archived).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('retries a refused or failing archive on the next refresh without throwing', async () => {
    const h = setup();
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({ ok: false, reason: 'busy', detail: 'still in a turn' }));
      await h.refresh();
      h.setArchive(() => {
        throw new Error('adapter unreachable');
      });
      await h.refresh();
      h.setArchive(() => ({ ok: true, value: { archived: true } }));
      await h.refresh();
      await h.refresh();
      expect(h.archived).toEqual([worker, worker, worker]);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test.each(['unsupported', 'busy'])(
    'retries a worker refused as %s less and less often, down to every ten minutes',
    async (reason) => {
      const h = setup();
      const now = Date.now();
      const clock = spyOn(Date, 'now').mockReturnValue(now);
      try {
        await h.finishTodo(h.add(started));
        h.setArchive(() => ({ ok: false, reason }));
        const tries: number[] = [];
        for (let second = 0; second <= 3600; second += 10) {
          clock.mockReturnValue(now + second * 1000);
          const before = h.archived.length;
          await h.refresh();
          if (h.archived.length > before) tries.push(second);
        }
        expect(tries).toEqual([0, 10, 20, 40, 80, 160, 320, 640, 1240, 1840, 2440, 3040]);
      } finally {
        clock.mockRestore();
        h.db.close();
      }
    }
  );

  test.each(['not_delivered', 'desktop_login_mismatch'])(
    'waits ten minutes before retrying %s',
    async (reason) => {
      const h = setup();
      const now = Date.now();
      const clock = spyOn(Date, 'now').mockReturnValue(now);
      try {
        await h.finishTodo(h.add(started));
        h.setArchive(() => ({ ok: false, reason, detail: 'Desktop unavailable' }));
        await h.refresh();
        clock.mockReturnValue(now + 10 * 60_000 - 1);
        await h.refresh();
        expect(h.archived).toEqual([worker]);
        clock.mockReturnValue(now + 10 * 60_000);
        h.setArchive(() => ({ ok: true, value: { archived: true } }));
        await h.refresh();
        expect(h.archived).toEqual([worker, worker]);
        expect(h.released()).toHaveLength(1);
      } finally {
        clock.mockRestore();
        h.db.close();
      }
    }
  );

  test('asks about a worker with Remote Control on every six hours and tells Neo once', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    const hour = 60 * 60_000;
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({
        ok: false,
        reason: 'remote_control_on',
        detail: 'Remote Control is on for this worker.',
      }));
      await h.refresh();
      for (const at of [hour, 3 * hour, 6 * hour - 1]) {
        clock.mockReturnValue(now + at);
        await h.refresh();
      }
      expect(h.archived).toEqual([worker]);
      for (const pass of [1, 2, 3, 4, 5]) {
        clock.mockReturnValue(now + pass * 6 * hour);
        await h.refresh();
      }
      expect(h.archived).toHaveLength(6);
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toContain('Remote Control is on for this worker.');
      h.setArchive(() => ({ ok: true, value: { archived: true } }));
      clock.mockReturnValue(now + 36 * hour);
      await h.refresh();
      expect(h.released()).toHaveLength(1);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test.each([
    { name: 'a search that found none', found: { places: [], unreachable: [] }, searches: 2 },
    { name: 'a search that gave no answer', found: null, searches: 6 },
    {
      name: 'a search one app did not answer',
      found: { places: [], unreachable: [{ source: 'codex-desktop', reason: 'closed' }] },
      searches: 2,
    },
  ])(
    'retrying an archive after $name looks for probe sessions $searches time(s)',
    async (given) => {
      const h = setup();
      const now = Date.now();
      const clock = spyOn(Date, 'now').mockReturnValue(now);
      try {
        h.setFound(given.found);
        await h.finishTodo(h.add(started));
        h.setArchive(() => ({ ok: false, reason: 'not_delivered', detail: 'helper not open' }));
        for (const pass of [0, 1, 2]) {
          clock.mockReturnValue(now + pass * 10 * 60_000);
          await h.refresh();
        }
        expect(h.archived).toEqual([worker, worker, worker]);
        expect(h.searches).toHaveLength(given.searches);
      } finally {
        clock.mockRestore();
        h.db.close();
      }
    }
  );

  test('a retry that stops early keeps the remembered search', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({ ok: false, reason: 'not_delivered', detail: 'helper not open' }));
      for (const pass of [0, 1, 2]) {
        clock.mockReturnValue(now + pass * 10 * 60_000);
        h.setOnStatus(() => {
          if (pass === 1) throw new Error('status unavailable');
        });
        await h.refresh();
      }
      expect(h.archived).toEqual([worker, worker]);
      expect(h.searches).toHaveLength(2);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('looks for probe sessions again six hours after the last search', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    const hour = 60 * 60_000;
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({ ok: false, reason: 'not_delivered', detail: 'helper not open' }));
      const counts: number[] = [];
      for (const at of [0, 6 * hour - 10 * 60_000, 6 * hour]) {
        clock.mockReturnValue(now + at);
        await h.refresh();
        counts.push(h.searches.length);
      }
      expect(counts).toEqual([2, 2, 4]);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('looks for probe sessions again when the todo finished again after the last search', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      const todo = h.add(started);
      await h.finishTodo(todo);
      h.setArchive(() => ({ ok: false, reason: 'not_delivered', detail: 'helper not open' }));
      await h.refresh();
      clock.mockReturnValue(now + 10 * 60_000);
      h.db.prepare('UPDATE neo_todos SET finished_at = ? WHERE id = ?').run(now + 1, todo.id);
      await h.refresh();
      expect(h.searches).toHaveLength(4);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });
});

describe('neo todo runner refresh releases removed todos and busy folders', () => {
  test('archives the worker a removed todo started', async () => {
    const h = setup();
    try {
      const todo = h.add(started);
      await h.finishTodo(todo);
      h.db.prepare("UPDATE neo_todos SET state = 'removed' WHERE id = ?").run(todo.id);
      await h.refresh();
      expect(h.archived).toEqual([worker]);
    } finally {
      h.db.close();
    }
  });

  test('keeps a folder a running process is inside and retries once it exits', async () => {
    const h = setup();
    const root = join(scratch, `linked-${crypto.randomUUID()}`);
    mkdirSync(root);
    const linked = join(root, 'worker');
    git(h.folder(), 'worktree', 'add', '-q', '--detach', linked);
    h.setFolder(linked);
    h.setArchive(async () => ({
      ok: true,
      value: { archived: true, worktree: await cleanupOwnedWorktree(linked, [root]) },
    }));
    const busy = spawn('sleep', ['60'], { cwd: linked, stdio: 'ignore' });
    try {
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(existsSync(linked)).toBe(true);
      expect(h.released()).toEqual([]);
      busy.kill();
      await new Promise((done) => busy.once('exit', done));
      await h.refresh();
      expect(existsSync(linked)).toBe(true);
      expect(h.released()).toHaveLength(1);
    } finally {
      busy.kill();
      h.db.close();
    }
  });
});

describe('neo todo runner refresh archives a worker with unsaved work', () => {
  for (const [name, change] of [
    ['uncommitted changes', (folder: string) => writeFileSync(join(folder, 'draft.txt'), 'd')],
    [
      'unpushed commits',
      (folder: string) => {
        writeFileSync(join(folder, 'draft.txt'), 'd');
        git(folder, 'add', 'draft.txt');
        git(folder, 'commit', '-q', '--no-gpg-sign', '-m', 'draft');
      },
    ],
  ] as const)
    test(`archives the worker, keeps its ${name} and tells Neo once`, async () => {
      const h = setup();
      const root = join(scratch, `unsaved-${crypto.randomUUID()}`);
      mkdirSync(root);
      const linked = join(root, 'worker');
      git(h.folder(), 'worktree', 'add', '-q', '--detach', linked);
      h.setFolder(linked);
      h.setArchive(async () => ({
        ok: true,
        value: { archived: true, worktree: await cleanupOwnedWorktree(linked, [root]) },
      }));
      try {
        const todo = h.add(started);
        await h.finishTodo(todo);
        change(linked);
        await h.refresh();
        await h.refresh();
        expect(h.archived).toEqual([worker]);
        expect(existsSync(join(linked, 'draft.txt'))).toBe(true);
        expect(h.released()).toHaveLength(1);
        expect(h.notices).toHaveLength(1);
        expect(h.notices[0]).toContain(todo.id);
        expect(h.notices[0]).toContain(linked);
        expect(h.notices[0]).toContain(name);
      } finally {
        h.db.close();
      }
    });
});

describe('neo todo runner refresh retries telling Neo about unsaved work', () => {
  test('tells Neo on a later refresh when the first notice fails', async () => {
    const h = setup();
    const root = join(scratch, `unsaved-retry-${crypto.randomUUID()}`);
    mkdirSync(root);
    const linked = join(root, 'worker');
    git(h.folder(), 'worktree', 'add', '-q', '--detach', linked);
    h.setFolder(linked);
    h.setArchive(async () => ({
      ok: true,
      value: { archived: true, worktree: await cleanupOwnedWorktree(linked, [root]) },
    }));
    try {
      await h.finishTodo(h.add(started));
      writeFileSync(join(linked, 'draft.txt'), 'd');
      h.failTell(1);
      await h.refresh();
      await h.refresh();
      await h.refresh();
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toContain(linked);
      expect(h.released()).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });
});

describe('neo todo runner refresh releases every todo of a worker with unsaved work', () => {
  const kept = (reason: string) => () => ({
    ok: true,
    value: { archived: true, worktree: { directory: '/synthetic/worker', removed: false, reason } },
  });

  test('tells Neo once and stops archiving the worker', async () => {
    const h = setup();
    let archives = 0;
    h.setArchive(() => kept(archives++ ? WORKTREE_MARKED : WORKTREE_UNSAVED[0])());
    try {
      for (let n = 0; n < 4; n++) await h.finishTodo(h.add(started));
      await h.refresh();
      await h.refresh();
      expect(h.released()).toHaveLength(4);
      expect(h.archived).toHaveLength(4);
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toContain(WORKTREE_UNSAVED[0]);
    } finally {
      h.db.close();
    }
  });

  test('tells Neo about new unsaved work in a folder it already heard of', async () => {
    const h = setup();
    h.setArchive(kept(WORKTREE_UNSAVED[0]));
    try {
      await h.finishTodo(h.add(started));
      await h.refresh();
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.released()).toHaveLength(2);
      expect(h.notices).toHaveLength(2);
    } finally {
      h.db.close();
    }
  });
});

describe('neo todo runner refresh names a pending reason in full', () => {
  test('keeps the kept-worktree reason when the folder path is long', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    h.setArchive(() => ({
      ok: true,
      value: {
        archived: true,
        worktree: {
          directory: `/${'long-folder-name/'.repeat(30)}worker`,
          removed: false,
          reason: 'A running process is inside the worktree, or the process check failed; kept.',
        },
      },
    }));
    try {
      await h.finishTodo(h.add(started));
      await h.refresh();
      clock.mockReturnValue(now + 24 * 60 * 60 * 1000);
      await h.refresh();
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toContain('A running process is inside the worktree');
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });
});

describe('neo todo runner refresh retries a worktree the archive kept', () => {
  test('records the release only once the kept worktree is removed', async () => {
    const h = setup();
    let kept = true;
    h.setArchive(() => ({
      ok: true,
      value: {
        archived: kept,
        worktree: kept
          ? {
              directory: h.folder(),
              removed: false,
              reason: 'Could not verify or remove the worktree; kept: synthetic failure',
            }
          : { directory: h.folder(), removed: true },
      },
    }));
    try {
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.released()).toEqual([]);
      kept = false;
      await h.refresh();
      expect(h.released()).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });
});

describe('neo todo runner refresh retries a folder whose process check failed', () => {
  test.skipIf(process.platform === 'linux')(
    'keeps the folder and leaves the worker releasable when lsof fails',
    async () => {
      const h = setup();
      const root = join(scratch, `probe-${crypto.randomUUID()}`);
      const bin = join(scratch, `bin-${crypto.randomUUID()}`);
      mkdirSync(root);
      mkdirSync(bin);
      writeFileSync(join(bin, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const linked = join(root, 'worker');
      git(h.folder(), 'worktree', 'add', '-q', '--detach', linked);
      h.setFolder(linked);
      h.setArchive(async () => ({
        ok: true,
        value: { archived: true, worktree: await cleanupOwnedWorktree(linked, [root]) },
      }));
      const path = process.env.PATH;
      try {
        await h.finishTodo(h.add(started));
        process.env.PATH = `${bin}:${path}`;
        await h.refresh();
        expect(existsSync(linked)).toBe(true);
        expect(h.released()).toEqual([]);
        process.env.PATH = path;
        await h.refresh();
        expect(existsSync(linked)).toBe(true);
        expect(h.released()).toHaveLength(1);
      } finally {
        process.env.PATH = path;
        h.db.close();
      }
    }
  );
});

describe('neo todo runner refresh on Linux', () => {
  test.skipIf(process.platform !== 'linux')(
    'finds a live process without lsof and keeps the legacy checkout after exit',
    async () => {
      const h = setup();
      const root = join(scratch, `nolsof-${crypto.randomUUID()}`);
      const bin = join(scratch, `bin-${crypto.randomUUID()}`);
      mkdirSync(root);
      mkdirSync(bin);
      writeFileSync(join(bin, 'lsof'), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
      const linked = join(root, 'worker');
      git(h.folder(), 'worktree', 'add', '-q', '--detach', linked);
      h.setFolder(linked);
      h.setArchive(async () => ({
        ok: true,
        value: { archived: true, worktree: await cleanupOwnedWorktree(linked, [root]) },
      }));
      const busy = spawn('sleep', ['60'], { cwd: linked, stdio: 'ignore' });
      const path = process.env.PATH;
      try {
        await h.finishTodo(h.add(started));
        process.env.PATH = `${bin}:${path}`;
        await h.refresh();
        expect(existsSync(linked)).toBe(true);
        expect(h.released()).toEqual([]);
        busy.kill();
        await new Promise((done) => busy.once('exit', done));
        await h.refresh();
        expect(existsSync(linked)).toBe(true);
        expect(h.released()).toHaveLength(1);
      } finally {
        process.env.PATH = path;
        busy.kill();
        h.db.close();
      }
    }
  );
});

describe('neo todo runner refresh reports a pending release', () => {
  test('recovers old manual archive decisions once for current and superseded Desktop workers', async () => {
    const h = setup();
    try {
      const ref = { adapter: 'claude-desktop', id: 'local_finished' };
      const previous = { ...ref, id: 'local_previous' };
      h.startNext(ref);
      const todo = h.add({ ...started, adapter: ref.adapter });
      await h.finishTodo(todo);
      recordWorkerStarted(h.db, previous, {
        startedBy: 'neo',
        todoId: todo.id,
        machine: 'laptop',
        harness: 'claude-desktop',
      });
      const manual = { kept: 'manual_archive' };
      h.sessions.recordReleased(todo.id, manual);
      h.sessions.recordReleased(
        todo.id,
        manual,
        ':' + JSON.stringify([previous.adapter, previous.id])
      );
      const later = Date.now() + 8 * 24 * 60 * 60 * 1000;
      await releaseNeoTodoWorkers(h.sessions, h.invoke, () => {}, later);
      await releaseNeoTodoWorkers(h.sessions, h.invoke, () => {}, later + 1);
      expect(h.archived).toHaveLength(2);
      expect(h.archived).toContainEqual(ref);
      expect(h.archived).toContainEqual(previous);
    } finally {
      h.db.close();
    }
  });

  test('retries a finished Desktop worker when app archive becomes available', async () => {
    const h = setup();
    try {
      const ref = { adapter: 'claude-desktop', id: 'local_finished' };
      h.startNext(ref);
      await h.finishTodo(h.add({ ...started, adapter: 'claude-desktop' }));
      h.setArchive(() => ({
        ok: false,
        reason: 'unsupported',
        detail: 'Archive this session in Claude Desktop.',
      }));
      await h.refresh();
      expect(h.released()).toHaveLength(0);
      h.setArchive(() => ({ ok: true, value: { archived: true } }));
      await h.refresh();
      await h.refresh();
      expect(h.archived).toEqual([ref, ref]);
      expect(h.released()).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('records an unowned worker with a dirty folder on the first refresh', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      h.db
        .prepare('DELETE FROM work_started_sessions WHERE adapter = ? AND id = ?')
        .run(worker.adapter, worker.id);
      writeFileSync(join(h.folder(), 'draft.txt'), 'draft');
      await h.refresh();
      const fact = h.db
        .prepare("SELECT value_json FROM pack_facts WHERE pack = 'core' AND key = 'released'")
        .get() as { value_json: string };
      expect(JSON.parse(fact.value_json)).toEqual({ kept: 'not_started_by_us' });
      expect(h.archived).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('logs an unchanged pending reason only once', async () => {
    const h = setup();
    const warnings: unknown[] = [];
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({ ok: false, reason: 'busy' }));
      const warn = (message: string, error: unknown) => {
        if (message.includes('worker archive pending')) warnings.push(error);
      };
      await h.refresh(warn);
      await h.refresh(warn);
      expect(warnings).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('logs a pending archive reason once when its details change', async () => {
    const h = setup();
    const warnings: unknown[] = [];
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now());
    let detail = 1;
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({ ok: false, reason: 'busy', detail }));
      const warn = (message: string, error: unknown) => {
        if (message.includes('worker archive pending')) warnings.push(error);
      };
      await h.refresh(warn);
      detail = 2;
      await h.refresh(warn);
      expect(warnings).toHaveLength(1);
      h.setArchive(() => {
        throw new Error('archive unavailable');
      });
      await h.refresh(warn);
      expect(warnings).toHaveLength(2);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('wakes Neo once after a worker remains pending for 24 hours', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      const todo = h.add(started);
      await h.finishTodo(todo);
      h.setArchive(() => ({ ok: false, reason: 'busy' }));
      await h.refresh();
      clock.mockReturnValue(now + 24 * 60 * 60 * 1000);
      await h.refresh();
      await h.refresh();
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toContain(todo.id);
      expect(h.notices[0]).toContain(worker.id);
      expect(h.notices[0]).toContain('busy');
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('tells Neo at once, and only once, that no Desktop starter is running', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      const todo = h.add(started);
      await h.finishTodo(todo);
      h.setArchive(() => ({
        ok: false,
        reason: 'not_delivered',
        detail: DESKTOP_STARTER_NOT_RUNNING,
      }));
      await h.refresh();
      expect(h.tells()).toBe(1);
      expect(h.notices[0]).toContain('send the HyperNeo starter in Claude Desktop one word');
      clock.mockReturnValue(now + 11 * 60 * 1000);
      await h.refresh();
      clock.mockReturnValue(now + 22 * 60 * 1000);
      await h.refresh();
      expect(h.tells()).toBe(1);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('tells Neo about a stopped starter after a 24-hour delay notice for another reason', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({ ok: false, reason: 'busy' }));
      await h.refresh();
      clock.mockReturnValue(now + 24 * 60 * 60 * 1000);
      await h.refresh();
      expect(h.notices).toHaveLength(1);
      h.setArchive(() => ({
        ok: false,
        reason: 'not_delivered',
        detail: DESKTOP_STARTER_NOT_RUNNING,
      }));
      clock.mockReturnValue(now + 25 * 60 * 60 * 1000);
      await h.refresh();
      expect(h.notices).toHaveLength(2);
      expect(h.notices[1]).toContain('send the HyperNeo starter in Claude Desktop one word');
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('still wakes Neo after 24 hours when a stopped starter recovers into another refusal', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({
        ok: false,
        reason: 'not_delivered',
        detail: DESKTOP_STARTER_NOT_RUNNING,
      }));
      await h.refresh();
      expect(h.notices).toHaveLength(1);
      h.setArchive(() => ({ ok: false, reason: 'busy' }));
      clock.mockReturnValue(now + 11 * 60 * 1000);
      await h.refresh();
      clock.mockReturnValue(now + 24 * 60 * 60 * 1000 + 60_000);
      await h.refresh();
      expect(h.notices).toHaveLength(2);
      expect(h.notices[1]).toContain('busy');
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('archives a finished worker whose folder cannot be found', async () => {
    const h = setup();
    try {
      const todo = h.add(started);
      await h.finishTodo(todo);
      h.setFolder(join(h.folder(), 'missing'));
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(h.released()).toEqual([{ todo_id: todo.id }]);
    } finally {
      h.db.close();
    }
  });
});

describe('neo todo runner refresh asks a worker to clean the folder it left dirty', () => {
  test.each([false, true])(
    'normal release rechecks the folder, with recovery available for an already archived worker (%s)',
    async (archivedInApp) => {
      const h = setup();
      try {
        const earlier = h.add(started);
        await h.finishTodo(earlier);
        h.db
          .prepare("UPDATE neo_todos SET state = 'removed', updated_at = ? WHERE id = ?")
          .run(Date.now(), earlier.id);
        const later = h.add(started, null, 'ask', 2);
        await h.finishTodo(later);
        if (archivedInApp) h.archiveInApp();
        const required: (boolean | undefined)[] = [];
        h.setArchive((caller) => {
          required.push(caller.releaseRequiresCleanFolder);
          return { ok: true, value: { archived: true } };
        });
        await h.refresh();
        expect(required.length).toBeGreaterThan(0);
        expect([...new Set(required)]).toEqual([!archivedInApp]);
      } finally {
        h.db.close();
      }
    }
  );

  const dirty = () => ({
    ok: false,
    reason: 'worker_folder_dirty',
    detail: '2 files left: code.txt, notes.txt',
  });
  const DAY = 24 * 60 * 60 * 1000;

  test('asks the worker once, escalates stale leftovers once, and archives after cleanup', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      const todo = h.add(started);
      await h.finishTodo(todo);
      h.setArchive(dirty);
      await h.refresh();
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0].ref).toEqual(worker);
      expect(h.sent[0].message).toContain('2 files left: code.txt, notes.txt');
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toContain(todo.id);
      expect(h.notices[0]).toContain('2 files left: code.txt, notes.txt');
      h.setArchive(() => ({ ok: false, reason: 'busy' }));
      clock.mockReturnValue(now + 60_000);
      await h.refresh();
      h.setArchive(dirty);
      clock.mockReturnValue(now + 2 * DAY);
      await h.refresh();
      expect(h.archived).toHaveLength(3);
      expect(h.sent).toHaveLength(1);
      expect(h.notices).toHaveLength(2);
      expect(h.notices[1]).toContain('pending release for 24 hours');
      expect(h.notices[1]).toContain('preserve the remaining files');
      expect(h.released()).toEqual([]);
      clock.mockReturnValue(now + 3 * DAY);
      await h.refresh();
      expect(h.notices).toHaveLength(2);
      h.setArchive(() => ({ ok: true, value: { archived: true } }));
      clock.mockReturnValue(now + 4 * DAY);
      await h.refresh();
      expect(h.released()).toEqual([{ todo_id: todo.id }]);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('asks a worker that finished several todos only once', async () => {
    const h = setup();
    try {
      for (let n = 0; n < 3; n++) await h.finishTodo(h.add(started));
      h.setArchive(dirty);
      await h.refresh();
      await h.refresh();
      expect(h.sent).toHaveLength(1);
      expect(h.notices).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('asks even when Neo already heard the worker was pending for 24 hours', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({ ok: false, reason: 'busy' }));
      await h.refresh();
      clock.mockReturnValue(now + DAY);
      await h.refresh();
      expect(h.notices).toHaveLength(1);
      h.setArchive(dirty);
      clock.mockReturnValue(now + 2 * DAY);
      await h.refresh();
      expect(h.sent).toHaveLength(1);
      expect(h.notices).toHaveLength(2);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('asks the worker of a removed todo', async () => {
    const h = setup();
    try {
      const todo = h.add(started);
      await h.start(todo.id);
      h.store.updateTodo(h.store.getTodo(todo.id)!, { state: 'removed' }, Date.now());
      h.setArchive(dirty);
      await h.refresh();
      expect(h.sent).toHaveLength(1);
      expect(h.notices).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('only tells Neo about a worker already archived in its own app', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      h.archiveInApp();
      h.setArchive(dirty);
      await h.refresh();
      expect(h.sent).toEqual([]);
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toContain('already archived');
    } finally {
      h.db.close();
    }
  });

  test('asks again on a later refresh when the message was refused', async () => {
    const h = setup();
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(dirty);
      h.setSend(() => ({ ok: false, reason: 'unreachable', detail: 'app closed' }));
      await h.refresh();
      h.setSend(() => ({ ok: true, value: { delivered: false, inputId: 'queued' } }));
      clock.mockReturnValue(now + 60_000);
      await h.refresh();
      clock.mockReturnValue(now + 120_000);
      await h.refresh();
      expect(h.sent).toHaveLength(2);
      expect(h.notices).toHaveLength(1);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });
});

describe('neo todo runner refresh follows the session reuse setting', () => {
  const kept = (h: ReturnType<typeof setup>) =>
    h.db
      .prepare("SELECT value_json FROM pack_facts WHERE pack = 'core' AND key = 'release_kept'")
      .all()
      .map((row) => JSON.parse((row as { value_json: string }).value_json));

  test('archives the worker under per_todo', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(kept(h)).toEqual([]);
      expect(h.compacted).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('keeps the worker under per_ask while its ask is open and releases it once settled', async () => {
    const h = setup();
    try {
      h.reuse('per_ask');
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.archived).toEqual([]);
      expect(h.released()).toEqual([]);
      expect(kept(h)).toEqual([{ kept: 'kept_for_reuse' }]);
      h.store.settleMatter(h.store.getMatter('ask')!, 'done', 'Rows built.', Date.now());
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(h.released()).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('keeps a warm worker without compacting it before its next todo', async () => {
    const h = setup();
    try {
      h.reuse('long_lived');
      h.setCacheUntil(async () => Date.now() + 60_000);
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.compacted).toEqual([]);
      expect(h.archived).toEqual([]);
      expect(kept(h)).toEqual([{ kept: 'kept_for_reuse' }]);
    } finally {
      h.db.close();
    }
  });

  test('releases a long_lived worker once its ask is settled', async () => {
    const h = setup();
    try {
      h.reuse('long_lived');
      await h.finishTodo(h.add(started));
      h.store.settleMatter(h.store.getMatter('ask')!, 'done', 'Rows built.', Date.now());
      await h.refresh();
      expect(h.archived).toEqual([worker]);
    } finally {
      h.db.close();
    }
  });

  test.each(['compacted', 'fresh'] as const)(
    'prepares the send on the paired worker host and records %s',
    async (action) => {
      const h = setup();
      const ref = { ...worker, daemon: 'peer' };
      const peer = setup();
      recordWorkerStarted(peer.db, worker, {
        startedBy: 'neo',
        machine: 'peer',
        folder: h.folder(),
        harness: worker.adapter,
        provider: 'synthetic',
        model: 'model',
        effort: 'high',
      });
      const registry = createOperationRegistry([
        createPrepareSendOperation(
          () => peer.sessions,
          () => ({
            compact: async (local) => {
              expect(local).toEqual(worker);
              h.events.push('prepare on peer');
              return {
                ok: true,
                value: { compacted: action === 'compacted', turnId: 'peer-turn' },
              };
            },
          })
        ),
      ]);
      const remote = spyOn(remoteDaemons, 'invoke').mockImplementation(async (_, name, input) => {
        const result = await invokeOperation(registry, name, input, {
          source: 'rpc',
          device: { deviceId: 'peer', kind: 'daemon' },
        });
        if (result.kind !== 'completed') throw new Error(result.message);
        return result.value;
      });
      try {
        const previous = h.add(started);
        h.sessions.recordRef(previous.id, ref);
        h.store.updateTodo(previous, { state: 'done', finishedAt: Date.now() }, Date.now());
        const next = h.add({ verb: 'send', ref });
        let replacement: Record<string, unknown> | undefined;
        h.setOnStart((input) => {
          replacement = input;
          return { ok: true, value: { ref: { ...ref, id: 'fresh' } } };
        });
        await h.start(next.id);
        expect(remote.mock.calls[0]?.slice(0, 3)).toEqual([
          'peer',
          'work.prepareSend',
          expect.objectContaining({ ref: worker, sameMatter: true }),
        ]);
        expect(h.compacted).toEqual([]);
        if (action === 'compacted') {
          expect(h.events).toEqual(['prepare on peer', `send ${worker.id}`]);
          expect(h.sessions.readRef(next.id)).toEqual(ref);
          const turn = { id: 'peer-turn', inputs: [] };
          expect(planTurnTodo(turn, readTurnTodoFacts(h.db, ref))?.todo).toBe(next.id);
          expect(planTurnTodo(turn, readTurnTodoFacts(h.db, worker))?.todo).not.toBe(next.id);
        } else {
          expect(h.events).toEqual(['prepare on peer']);
          expect(replacement).toMatchObject({
            place: { daemon: 'peer', machine: 'peer', folder: h.folder() },
            excludeRefs: [ref],
            model: 'model',
            provider: 'synthetic',
            effort: 'high',
          });
          expect(h.sessions.readRef(next.id)).toEqual({ ...ref, id: 'fresh' });
        }
      } finally {
        remote.mockRestore();
        peer.db.close();
        h.db.close();
      }
    }
  );

  test('does not repeat preparation or send when the paired worker host loses its reply', async () => {
    const h = setup();
    const ref = { ...worker, daemon: 'peer' };
    const remote = spyOn(remoteDaemons, 'invoke').mockRejectedValue(new Error('reply lost'));
    try {
      const previous = h.add(started);
      h.sessions.recordRef(previous.id, ref);
      h.store.updateTodo(previous, { state: 'done', finishedAt: Date.now() }, Date.now());
      const next = h.add({ verb: 'send', ref });
      await h.start(next.id);
      expect(remote).toHaveBeenCalledTimes(1);
      expect(h.events).toEqual([]);
      expect(h.store.getTodo(next.id)?.state).toBe('blocked');
      expect(h.sessions.readRef(next.id)).toBeNull();
    } finally {
      remote.mockRestore();
      h.db.close();
    }
  });

  test('compacts the worker of the same ask before sending its next todo', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      const next = h.add({ verb: 'send', ref: worker });
      await h.start(next.id);
      expect(h.events).toEqual([`compact ${worker.id}`, `send ${worker.id}`]);
      expect(h.sessions.readRef(next.id)).toEqual(worker);
    } finally {
      h.db.close();
    }
  });

  test('gives the compaction turn to the todo its worker was compacted for', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      const next = h.add({ verb: 'send', ref: worker });
      h.setCompact(async () => ({ ok: true, value: { compacted: true, turnId: 'compaction' } }));
      await h.start(next.id);
      expect(h.events).toEqual([`send ${worker.id}`]);
      expect(
        planTurnTodo({ id: 'compaction', inputs: [] }, readTurnTodoFacts(h.db, worker))?.todo
      ).toBe(next.id);
    } finally {
      h.db.close();
    }
  });

  test('gives the compaction turn to a todo removed before its send', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      const next = h.add({ verb: 'send', ref: worker });
      h.setCompact(async () => {
        h.store.updateTodo(h.store.getTodo(next.id)!, { state: 'removed' }, Date.now());
        return { ok: true, value: { compacted: true, turnId: 'compaction' } };
      });
      await h.start(next.id);
      expect(h.events).toEqual([]);
      expect(
        planTurnTodo({ id: 'compaction', inputs: [] }, readTurnTodoFacts(h.db, worker))?.todo
      ).toBe(next.id);
    } finally {
      h.db.close();
    }
  });

  test.each([
    [
      'refused',
      async () => ({ ok: false as const, reason: 'busy' as const, detail: 'Synthetic refusal' }),
    ],
    [
      'failing',
      async () => {
        throw new Error('Synthetic failure');
      },
    ],
  ])('starts a fresh worker after a %s compaction', async (_name, compact) => {
    const h = setup();
    try {
      h.setCompact(compact);
      await h.finishTodo(h.add(started));
      recordWorkerStarted(h.db, worker, {
        startedBy: 'neo',
        machine: 'laptop',
        folder: h.folder(),
        harness: worker.adapter,
        provider: 'synthetic-provider',
        model: 'synthetic-model',
        effort: 'high',
      });
      const fresh = { adapter: 'hyperneo', id: 'fresh' };
      let startInput: Record<string, unknown> | undefined;
      h.setOnStart((input) => {
        startInput = input;
        return {
          ok: true,
          value: { ref: fresh, receipt: { executionId: fresh.id, inputId: 'i' } },
        };
      });
      const next = h.add({ verb: 'send', ref: worker });
      await h.start(next.id);
      expect(h.events).toEqual([]);
      expect(h.sessions.readRef(next.id)).toEqual(fresh);
      expect(startInput?.excludeRefs).toContainEqual(worker);
      expect(startInput).toMatchObject({
        provider: 'synthetic-provider',
        model: 'synthetic-model',
        effort: 'high',
      });
    } finally {
      h.db.close();
    }
  });

  test('does not send a todo that was removed while its worker compacted', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      const next = h.add({ verb: 'send', ref: worker });
      h.setCompact(async () => {
        h.store.updateTodo(h.store.getTodo(next.id)!, { state: 'removed' }, Date.now());
        return { ok: true, value: { compacted: true } };
      });
      await h.start(next.id);
      expect(h.events).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('starts other queued todos while a worker compacts and sends to it only once', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      let finish = () => {};
      const gate = new Promise<void>((resolve) => (finish = resolve));
      h.setCompact(async () => {
        h.events.push('compacting');
        await gate;
        return { ok: true, value: { compacted: true } };
      });
      h.setOnStart(() => {
        h.events.push('start other');
        return {
          ok: true,
          value: {
            ref: { adapter: 'hyperneo', id: 'worker-2' },
            receipt: { executionId: 'worker-2', inputId: 'i' },
            lastActivityAt: 1,
          },
        };
      });
      const first = h.add({ verb: 'send', ref: worker }, null, 'ask', 2);
      const other = h.add(started, null, 'ask', 3);
      const second = h.add({ verb: 'send', ref: worker }, null, 'ask', 4);
      await h.fill();
      await h.fill();
      expect(h.events).toEqual(['compacting', 'start other']);
      expect(h.sessions.readRef(other.id)?.id).toBe('worker-2');
      expect(h.store.getTodo(first.id)?.state).toBe('doing');
      expect(h.store.getTodo(second.id)?.state).toBe('todo');
      finish();
      while (!h.sessions.readRef(first.id)) await new Promise((done) => setTimeout(done, 1));
      expect(h.events).toEqual(['compacting', 'start other', `send ${worker.id}`]);
    } finally {
      h.db.close();
    }
  });

  test('leaves a todo removed while its start was refused as removed', async () => {
    const h = setup();
    try {
      const next = h.add(started);
      h.setOnStart(() => {
        h.store.updateTodo(h.store.getTodo(next.id)!, { state: 'removed' }, Date.now());
        return { ok: false, reason: 'todo_required', detail: 'closed', notSent: true };
      });
      expect(await h.start(next.id)).toMatchObject({ ok: true, todo: { state: 'removed' } });
      expect(h.notices).toEqual([]);
      expect(h.store.getTodo(next.id)?.state).toBe('removed');
    } finally {
      h.db.close();
    }
  });

  test('sends to a session the human named without compacting it', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      const named = h.add({ verb: 'send', ref: worker }, { session: worker.id });
      await h.start(named.id);
      h.store.updateTodo(
        h.store.getTodo(named.id)!,
        { state: 'done', finishedAt: Date.now() },
        Date.now()
      );
      expect(h.events).toEqual([`send ${worker.id}`]);
    } finally {
      h.db.close();
    }
  });

  test('starts fresh for a worker from another ask', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      recordWorkerStarted(h.db, worker, {
        startedBy: 'neo',
        machine: 'laptop',
        folder: h.folder(),
        harness: worker.adapter,
      });
      h.store.openMatter({
        id: 'other',
        projectId: null,
        sessionId: 'neo',
        originMessageId: 'm2',
        title: 'Other',
        request: 'Other work',
        createdAt: 2,
      });
      const fresh = { adapter: 'hyperneo', id: 'fresh' };
      h.setOnStart(() => ({
        ok: true,
        value: { ref: fresh, receipt: { executionId: 'fresh', inputId: 'i' } },
      }));
      const other = h.add({ verb: 'send', ref: worker }, null, 'other');
      await h.start(other.id);
      expect(h.events).toEqual([]);
      expect(h.sessions.readRef(other.id)).toEqual(fresh);
    } finally {
      h.db.close();
    }
  });

  test('starts fresh for a released worker', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      recordWorkerStarted(h.db, worker, {
        startedBy: 'neo',
        machine: 'laptop',
        folder: h.folder(),
        harness: worker.adapter,
      });
      h.db
        .prepare('UPDATE work_started_sessions SET released_at = ? WHERE adapter = ? AND id = ?')
        .run(Date.now(), worker.adapter, worker.id);
      const fresh = { adapter: 'hyperneo', id: 'fresh' };
      h.setOnStart(() => ({
        ok: true,
        value: { ref: fresh, receipt: { executionId: 'fresh', inputId: 'i' } },
      }));
      const next = h.add({ verb: 'send', ref: worker });
      await h.start(next.id);
      expect(h.events).toEqual([]);
      expect(h.sessions.readRef(next.id)).toEqual(fresh);
    } finally {
      h.db.close();
    }
  });

  test('starts a replacement from the project instead of the old linked worktree', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      const linked = join(scratch, crypto.randomUUID());
      git(h.folder(), 'worktree', 'add', '--detach', linked, 'HEAD');
      recordWorkerStarted(h.db, worker, {
        startedBy: 'neo',
        machine: 'laptop',
        folder: linked,
        harness: worker.adapter,
      });
      h.setCompact(undefined);
      let place: unknown;
      const fresh = { adapter: 'hyperneo', id: 'fresh' };
      h.setOnStart((input) => {
        place = input.place;
        return { ok: true, value: { ref: fresh, receipt: { executionId: 'fresh', inputId: 'i' } } };
      });
      const next = h.add({ verb: 'send', ref: worker });
      await h.start(next.id);
      expect(h.events).toEqual([]);
      expect(h.sessions.readRef(next.id)).toEqual(fresh);
      expect(place).toMatchObject({ folder: realpathSync(h.folder()) });
    } finally {
      h.db.close();
    }
  });

  test('clears the old worker wait reason when starting a replacement', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      recordWorkerStarted(h.db, worker, {
        startedBy: 'neo',
        machine: 'laptop',
        folder: h.folder(),
        harness: worker.adapter,
      });
      h.setCompact(undefined);
      const fresh = { adapter: 'hyperneo', id: 'fresh' };
      h.setOnStart(() => ({
        ok: true,
        value: { ref: fresh, receipt: { executionId: 'fresh', inputId: 'i' } },
      }));
      const next = h.add({ verb: 'send', ref: worker });
      h.store.updateTodo(next, { reason: 'Waiting for worker hyperneo:worker-1.' }, Date.now());
      await h.start(next.id);
      expect(h.sessions.readRef(next.id)).toEqual(fresh);
      expect(h.store.getTodo(next.id)).toMatchObject({ state: 'doing', reason: null });
    } finally {
      h.db.close();
    }
  });

  test.each(['doing', 'blocked'] as const)(
    'starts fresh when the worker holds another %s todo',
    async (state) => {
      const h = setup();
      try {
        await h.finishTodo(h.add(started));
        recordWorkerStarted(h.db, worker, {
          startedBy: 'neo',
          machine: 'laptop',
          folder: h.folder(),
          harness: worker.adapter,
        });
        const holding = h.add(started);
        h.sessions.recordRef(holding.id, worker);
        h.store.updateTodo(holding, { state, startedAt: Date.now() }, Date.now());
        const fresh = { adapter: 'hyperneo', id: 'fresh' };
        h.setOnStart(() => ({
          ok: true,
          value: { ref: fresh, receipt: { executionId: 'fresh', inputId: 'i' } },
        }));
        const next = h.add({ verb: 'send', ref: worker });
        await h.start(next.id);
        expect(h.events).toEqual([]);
        expect(h.sessions.readRef(next.id)).toEqual(fresh);
      } finally {
        h.db.close();
      }
    }
  );

  test('blocks instead of starting unsandboxed when a prepared worker cannot be compacted', async () => {
    const h = setup();
    try {
      configureWorkerSandbox(() => 'off');
      await h.finishTodo(h.add(started));
      recordWorkerStarted(h.db, worker, {
        startedBy: 'neo',
        machine: 'laptop',
        folder: h.folder(),
        harness: worker.adapter,
        preparation: { pack: 'coding', sandbox: true, parameters: {} },
      });
      h.setCompact(undefined);
      let starts = 0;
      h.setOnStart(() => {
        starts++;
        return { ok: false, reason: 'not_delivered', detail: 'unexpected' };
      });
      const next = h.add({
        verb: 'send',
        ref: worker,
        preparationParameters: { target: 'dev' },
        sandbox: true,
      } as NeoDriverTarget);
      await h.start(next.id);
      expect(h.events).toEqual([]);
      expect(starts).toBe(0);
      expect(h.store.getTodo(next.id)?.state).toBe('blocked');
      expect(h.store.getTodo(next.id)?.blockedReason).toContain('sandbox');
    } finally {
      configureWorkerSandbox(() => 'off');
      h.db.close();
    }
  });

  test('keeps a replacement sandboxed when the setting permits it', async () => {
    const h = setup();
    try {
      configureWorkerSandbox(() => 'on-demand');
      await h.finishTodo(h.add(started));
      recordWorkerStarted(h.db, worker, {
        startedBy: 'neo',
        machine: 'laptop',
        folder: h.folder(),
        harness: worker.adapter,
        preparation: { pack: 'coding', sandbox: true, parameters: {} },
      });
      h.packs.push({
        id: 'coding',
        describe: 'coding',
        instructions: () => null,
        prepareExecution: async () => ({ ok: false, reason: 'unused' }),
      });
      h.setCompact(undefined);
      let preparation: unknown;
      const fresh = { adapter: 'hyperneo', id: 'fresh' };
      h.setOnStart((input) => {
        preparation = input.preparation;
        return { ok: true, value: { ref: fresh, receipt: { executionId: 'fresh', inputId: 'i' } } };
      });
      const parameters = { target: 'dev' };
      const next = h.add({
        verb: 'send',
        ref: worker,
        preparationParameters: parameters,
      } as NeoDriverTarget);
      h.store.updateTodo(next, { check: { pack: 'coding', kind: 'pr', params: {} } }, Date.now());
      await h.start(next.id);
      expect(h.events).toEqual([]);
      expect(h.sessions.readRef(next.id)).toEqual(fresh);
      expect(preparation).toEqual({ pack: 'coding', parameters, sandbox: true });
    } finally {
      configureWorkerSandbox(() => 'off');
      h.db.close();
    }
  });

  test('blocks a prepared replacement without checkout parameters', async () => {
    const h = setup();
    try {
      configureWorkerSandbox(() => 'on-demand');
      await h.finishTodo(h.add(started));
      recordWorkerStarted(h.db, worker, {
        startedBy: 'neo',
        machine: 'laptop',
        folder: h.folder(),
        harness: worker.adapter,
        preparation: { pack: 'coding', sandbox: true, parameters: {} },
      });
      h.packs.push({
        id: 'coding',
        describe: 'coding',
        instructions: () => null,
        prepareExecution: prepareCodingExecution,
      });
      h.setCompact(undefined);
      let starts = 0;
      h.setOnStart(() => {
        starts++;
        return { ok: false, reason: 'not_delivered', detail: 'unexpected' };
      });
      const next = h.add({ verb: 'send', ref: worker });
      h.store.updateTodo(next, { check: { pack: 'coding', kind: 'pr', params: {} } }, Date.now());
      await h.start(next.id);
      expect(h.events).toEqual([]);
      expect(starts).toBe(0);
      expect(h.store.getTodo(next.id)?.state).toBe('blocked');
    } finally {
      configureWorkerSandbox(() => 'off');
      h.db.close();
    }
  });

  test.each(['pinned', 'moved', 'missing-prerequisite'] as const)(
    'a queued %s review prepares only its pinned checkout',
    async (scenario) => {
      const h = setup();
      let cleanup: (() => Promise<void>) | undefined;
      try {
        configureWorkerSandbox(() => 'on-demand');
        await h.finishTodo(h.add(started));
        recordWorkerStarted(h.db, worker, {
          startedBy: 'neo',
          machine: 'laptop',
          folder: h.folder(),
          harness: worker.adapter,
          preparation: { pack: 'coding', sandbox: true, parameters: {} },
        });
        h.setCompact(undefined);
        const head = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: h.folder(),
          encoding: 'utf8',
        }).trim();
        git(h.folder(), 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
        const parameters = {
          pullRequest: 7,
          head: scenario === 'moved' ? 'f'.repeat(40) : head,
          role: 'review',
          prerequisiteCommits: [scenario === 'missing-prerequisite' ? '0'.repeat(40) : head],
        };
        h.packs.push({
          id: 'coding',
          describe: 'coding',
          instructions: () => null,
          prepareExecution: prepareCodingExecution,
        });
        let opened = false;
        let checkoutHead: string | null = null;
        h.setOnStart(async (input) => {
          const preparation = input.preparation as { parameters: Record<string, unknown> };
          const destination = join(scratch, crypto.randomUUID());
          const result = await prepareCodingExecution(
            { directory: h.folder(), destination, parameters: preparation.parameters },
            {
              run: async (command, cwd) => {
                const child = spawnSync(command[0], command.slice(1), { cwd, encoding: 'utf8' });
                return {
                  code: child.status ?? 1,
                  stdout: child.stdout ?? '',
                  stderr: child.stderr ?? '',
                };
              },
            }
          );
          if (!result.ok) return { ok: false, reason: 'not_delivered', detail: result.reason };
          cleanup = result.value.release;
          checkoutHead = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: result.value.directory,
            encoding: 'utf8',
          }).trim();
          opened = true;
          return {
            ok: true,
            value: {
              ref: { adapter: 'hyperneo', id: 'fresh' },
              receipt: { executionId: 'fresh', inputId: 'i' },
            },
          };
        });
        const next = h.add({
          verb: 'start',
          adapter: 'hyperneo',
          preparationParameters: parameters,
          sandbox: true,
        });
        h.store.updateTodo(next, { check: { pack: 'coding', kind: 'pr', params: {} } }, Date.now());
        h.queueOn(next.id);
        await h.start(next.id);
        expect(h.events).toEqual([]);
        expect(opened).toBe(scenario === 'pinned');
        if (scenario === 'pinned') expect(String(checkoutHead)).toBe(head);
        else expect(h.store.getTodo(next.id)?.state).toBe('blocked');
      } finally {
        if (cleanup) await cleanup();
        configureWorkerSandbox(() => 'off');
        h.db.close();
      }
    }
  );

  test('releases a kept worker whose prompt cache went cold', async () => {
    const h = setup();
    try {
      h.reuse('long_lived');
      h.setCacheUntil(async () => Date.now() - 60 * 60_000);
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.compacted).toEqual([]);
      expect(h.archived).toEqual([worker]);
      expect(h.released()).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('keeps a per_ask worker of an open ask after its prompt cache went cold', async () => {
    const h = setup();
    try {
      h.reuse('per_ask');
      h.setCacheUntil(async () => Date.now() - 60 * 60_000);
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.archived).toEqual([]);
      expect(kept(h)).toEqual([{ kept: 'kept_for_reuse' }]);
    } finally {
      h.db.close();
    }
  });

  test('uses a one-hour cache window when the adapter cannot report one', async () => {
    const h = setup();
    try {
      h.reuse('long_lived');
      h.setCacheUntil(async () => null);
      await h.finishTodo(h.add(started));
      await releaseNeoTodoWorkers(
        h.sessions,
        h.invoke,
        () => {},
        Date.now() + 59 * 60_000,
        undefined,
        () => ({
          compact: async () => ({ ok: true, value: { compacted: false } }),
          cacheUntil: async () => null,
        })
      );
      expect(h.archived).toEqual([]);
      await releaseNeoTodoWorkers(
        h.sessions,
        h.invoke,
        () => {},
        Date.now() + 61 * 60_000,
        undefined,
        () => ({
          compact: async () => ({ ok: true, value: { compacted: false } }),
          cacheUntil: async () => null,
        })
      );
      expect(h.archived).toEqual([worker]);
    } finally {
      h.db.close();
    }
  });

  test('releases workers whose adapter cannot compact', async () => {
    const h = setup();
    try {
      h.reuse('long_lived');
      h.setCompact(undefined);
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(kept(h)).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('skips a worker claimed during the release sweep', async () => {
    const h = setup();
    try {
      h.reuse('long_lived');
      await h.finishTodo(h.add(started));
      h.setOnStatus(() => {
        h.setOnStatus(() => {});
        h.sessions.recordRef(h.add(started).id, worker);
      });
      await h.refresh();
      expect(h.compacted).toEqual([]);
      expect(h.archived).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('releases a per_ask worker whose target has no place', async () => {
    const h = setup();
    try {
      h.reuse('per_ask');
      await h.finishTodo(h.add({ verb: 'start', adapter: 'hyperneo' }));
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(kept(h)).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('releases a long_lived worker whose target has no place', async () => {
    const h = setup();
    try {
      h.reuse('long_lived');
      await h.finishTodo(h.add({ verb: 'start', adapter: 'hyperneo' }));
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(kept(h)).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('still keeps a worker the human named under long_lived', async () => {
    const h = setup();
    try {
      h.reuse('long_lived');
      await h.finishTodo(h.add({ ...started, name: 'Jason' }, { session: 'Jason' }));
      await h.refresh();
      const fact = h.db
        .prepare("SELECT value_json FROM pack_facts WHERE pack = 'core' AND key = 'released'")
        .get() as { value_json: string };
      expect(JSON.parse(fact.value_json)).toEqual({ kept: 'named_by_human' });
      expect(kept(h)).toEqual([]);
    } finally {
      h.db.close();
    }
  });
});

describe('releaseNeoTodoWorkers', () => {
  test('continues with other workers when recording one keep fails', async () => {
    const h = setup();
    try {
      const first = h.add({ ...started, name: 'Jason' }, { session: 'Jason' });
      const second = h.add({ ...started, name: 'Jason' }, { session: 'Jason' });
      await h.finishTodo(first);
      await h.finishTodo(second);
      h.db.run(`CREATE TRIGGER fail_one_release BEFORE INSERT ON pack_facts
        WHEN NEW.todo_id = '${first.id}' AND NEW.key = 'released'
        BEGIN SELECT RAISE(FAIL, 'synthetic write failure'); END`);
      const warnings: unknown[] = [];
      await releaseNeoTodoWorkers(h.sessions, h.invoke, (_message, error) => warnings.push(error));
      expect(h.released()).toEqual([{ todo_id: second.id }]);
      expect(warnings).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('continues with other workers when recording one pending reason fails', async () => {
    const h = setup();
    try {
      const first = h.add(started);
      const second = h.add(started);
      await h.finishTodo(first);
      await h.finishTodo(second);
      h.setArchive(() => ({ ok: false, reason: 'busy' }));
      h.db.run(`CREATE TRIGGER fail_one_pending BEFORE INSERT ON pack_facts
        WHEN NEW.todo_id = '${first.id}' AND NEW.key = 'release_pending'
        BEGIN SELECT RAISE(FAIL, 'synthetic write failure'); END`);
      await releaseNeoTodoWorkers(h.sessions, h.invoke, () => {});
      const rows = h.db
        .prepare("SELECT todo_id FROM pack_facts WHERE pack = 'core' AND key = 'release_pending'")
        .all();
      expect(rows).toEqual([{ todo_id: second.id }]);
    } finally {
      h.db.close();
    }
  });

  test('keeps retrying a refused archive more than a week after the todo finished', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      h.setArchive(() => ({ ok: false, reason: 'not_delivered' }));
      await releaseNeoTodoWorkers(h.sessions, h.invoke, () => {});
      expect(h.released()).toEqual([]);
      h.setArchive(() => ({ ok: true, value: { archived: true } }));
      const weekLater = Date.now() + 8 * 24 * 60 * 60 * 1000;
      await releaseNeoTodoWorkers(h.sessions, h.invoke, () => {}, weekLater);
      expect(h.archived).toEqual([worker, worker]);
      expect(h.released()).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('keeps a worker another todo queues onto while the folder is checked', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      const next = h.add(started);
      const db = { getDatabase: () => h.db } as never;
      h.setOnStatus(() => h.queueOn(next.id));
      h.setArchive(
        async (caller) =>
          (await admitSessionArchive(worker, caller, db, startedByUs(h.db))) ?? {
            ok: true,
            value: { archived: true },
          }
      );
      await releaseNeoTodoWorkers(h.sessions, h.invoke, () => {});
      expect(h.archived).toEqual([]);
      expect(h.released()).toHaveLength(0);
    } finally {
      h.db.close();
    }
  });
});

describe('neo todo runner refresh settles shared and local-only work', () => {
  test('releases a reused worker after its live follow-up finishes', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      const followUp = h.add({ verb: 'send', ref: worker });
      h.queueOn(followUp.id);
      await h.refresh();
      expect(h.archived).toEqual([]);
      expect(h.released()).toHaveLength(0);
      await h.finishTodo(followUp);
      await h.refresh();
      expect(h.archived).toContainEqual(worker);
      expect(h.released()).toHaveLength(2);
    } finally {
      h.db.close();
    }
  });

  test('records a second finished todo on a worker the first already released', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      await h.finishTodo(h.add(started));
      h.setArchive(() => {
        rmSync(h.folder(), { recursive: true, force: true });
        return { ok: true, value: { archived: true } };
      });
      await h.refresh();
      await h.refresh();
      expect(h.archived).toEqual([worker, worker]);
      expect(h.released()).toHaveLength(2);
    } finally {
      h.db.close();
    }
  });

  test('keeps a worker a failed todo is still bound to', async () => {
    const h = setup();
    try {
      await h.finishTodo(h.add(started));
      const failed = h.add(started);
      h.queueOn(failed.id);
      h.db
        .prepare("UPDATE neo_todos SET state = 'blocked', blocked_by = 'failure' WHERE id = ?")
        .run(failed.id);
      await h.refresh();
      expect(h.archived).toEqual([]);
      const db = { getDatabase: () => h.db } as never;
      expect(
        await admitSessionArchive(
          worker,
          { source: 'internal', role: 'neo', principal: NEO_TODO_RELEASE_PRINCIPAL },
          db,
          startedByUs(h.db)
        )
      ).toMatchObject({
        reason: 'live_todo',
      });
    } finally {
      h.db.close();
    }
  });
});

describe('neo todo runner refresh keeps commits only the session branch holds', () => {
  const sessionWorktree = async (main: string) => {
    process.env.TEST_WORKTREE_BASE_DIR = join(scratch, 'worktrees');
    const manager = new WorktreeManager();
    const metadata = await manager.createWorktree({
      sessionId: crypto.randomUUID(),
      repoPath: main,
    });
    return { manager, metadata: metadata! };
  };

  test('keeps the folder of a detached worker whose commit lives only on its session branch', async () => {
    const h = setup();
    try {
      const { metadata } = await sessionWorktree(h.folder());
      writeFileSync(join(metadata.worktreePath, 'w.txt'), 'w');
      git(metadata.worktreePath, 'add', 'w.txt');
      git(metadata.worktreePath, 'commit', '-q', '--no-gpg-sign', '-m', 'w');
      git(metadata.worktreePath, 'checkout', '-q', '--detach');
      h.setFolder(metadata.worktreePath);
      h.setArchive(async () => ({
        ok: true,
        value: {
          archived: true,
          worktree: await cleanupOwnedWorktree(metadata.worktreePath, [
            dirname(metadata.worktreePath),
          ]),
        },
      }));
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.archived).toEqual([worker]);
      expect(existsSync(join(metadata.worktreePath, 'w.txt'))).toBe(true);
      expect(h.notices).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('archives a detached worker whose commit a branch checked out elsewhere holds', async () => {
    const h = setup();
    try {
      writeFileSync(join(h.folder(), 'base.txt'), 'base');
      git(h.folder(), 'add', 'base.txt');
      git(h.folder(), 'commit', '-q', '--no-gpg-sign', '-m', 'local base');
      const { manager, metadata } = await sessionWorktree(h.folder());
      git(metadata.worktreePath, 'checkout', '-q', '--detach');
      h.setFolder(metadata.worktreePath);
      h.setArchive(async () => {
        await manager.removeWorktree(metadata, true);
        return { ok: true, value: { archived: true } };
      });
      await h.finishTodo(h.add(started));
      await h.refresh();
      expect(h.archived).toEqual([worker]);
    } finally {
      h.db.close();
    }
  });
});

describe('admitSessionArchive', () => {
  test('admits the daemon itself releasing a worker', async () => {
    const h = setup();
    try {
      const db = { getDatabase: () => h.db } as never;
      recordWorkerStarted(h.db, worker);
      expect(
        await admitSessionArchive(
          worker,
          { source: 'internal', role: 'neo', principal: NEO_TODO_RELEASE_PRINCIPAL },
          db,
          startedByUs(h.db)
        )
      ).toBeNull();
      expect(
        await admitSessionArchive(worker, { source: 'mcp', role: 'neo' }, db, startedByUs(h.db))
      ).not.toBeNull();
      expect(
        await admitSessionArchive(
          worker,
          { source: 'internal', role: 'neo' },
          db,
          startedByUs(h.db)
        )
      ).not.toBeNull();
    } finally {
      h.db.close();
    }
  });

  test('refuses the daemon when a queued todo was bound to the worker after the sweep read', async () => {
    const h = setup();
    try {
      const db = { getDatabase: () => h.db } as never;
      h.queueOn(h.add(started).id);
      expect(
        await admitSessionArchive(
          worker,
          { source: 'internal', role: 'neo', principal: NEO_TODO_RELEASE_PRINCIPAL },
          db,
          startedByUs(h.db)
        )
      ).toMatchObject({
        ok: false,
        reason: 'live_todo',
      });
    } finally {
      h.db.close();
    }
  });
});
