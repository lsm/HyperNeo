import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { vi } from 'vitest';
import { NEO_NON_CODING_FILES } from '@hyperneo/prompts';
import { selectLocalStartFolder } from '../../../../src/lib/drivers/start-folder.ts';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations.ts';
import { createCodingStartPlacePolicy } from '../../../../src/lib/neo/packs/coding/start-place.ts';
import { neoStartPlace } from '../../../../src/lib/neo/start-place.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoConversationAskRepository } from '../../../../src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { recordWorkerStarted } from '../../../../src/storage/repositories/work-started-sessions-worker.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

let root: string;
let db: Database;
let projects: NeoRepository;
let store: NeoAskTodoRepository;
const sessionId = 'neo:10000000-0000-4000-8000-000000000002';
const caller = { source: 'mcp', role: 'neo', sessionId } as const;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'project-start-place-'));
  vi.stubEnv('HYPERNEO_DATA_DIR', join(root, 'data'));
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('HYPERNEO_WORKER_ROOT', join(root, 'data'));
  mkdirSync(join(root, 'home'));
  mkdirSync(join(root, 'workspace'));
  db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  db.prepare(
    "INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, 'Synthetic', '/tmp', '2026-10-24T00:00:00Z', '2026-10-24T00:00:00Z', 'active', '{}', '{}')"
  ).run(sessionId);
  projects = new NeoRepository(db);
  projects.reserveBinding({ sessionId, kind: 'neo', projectId: null });
  projects.saveProject({ id: 'project:life', title: 'Life admin', summary: '', context: '' }, 0);
  store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: 'project:life',
    sessionId,
    originMessageId: null,
    title: 'Life admin',
    request: 'Organize life admin',
    createdAt: 1,
  });
  store.addTodo(
    'todo',
    'ask',
    { title: 'Task', doneWhen: 'Worker started', instruction: null, check: null, named: null },
    1
  );
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function named(path: string, owner = sessionId) {
  const id = crypto.randomUUID();
  expect(
    new NeoConversationAskRepository(db).append({
      conversationId: projects.conversationId(),
      requestId: id,
      askOrigin: { sessionId: owner, messageId: id },
      content: `Please create a session in ${path}`,
    }).accepted
  ).toBe(true);
}

async function start(
  folder?: string,
  extra: Record<string, unknown> = {},
  workspaceRoot: string | null = join(root, 'workspace')
) {
  const registry = createOperationRegistry(
    createWorkVerbOperations({
      adapters: () => [
        {
          id: 'synthetic',
          capabilities: ['start'],
          find: () => [],
          identity: { fixedProvider: 'synthetic', configurable: false },
          start: async (input) => {
            if (input.model === 'unavailable' || input.effort === 'invalid')
              return {
                ok: false,
                reason: input.model ? 'unsupported_model' : 'unsupported_effort',
                detail: 'Synthetic configuration refused',
              };
            const folder = await selectLocalStartFolder(
              input,
              {
                machine: 'local',
                folderExists: existsSync,
                makeFolder: (path) => {
                  mkdirSync(path);
                },
                homeDir: join(root, 'home'),
              },
              'Choose a folder'
            );
            if ('reason' in folder) return folder.reason;
            return {
              ok: true,
              value: {
                ref: { adapter: 'synthetic', id: 'worker' },
                title: input.title,
                place: input.place,
                status: 'running',
                lastActivityAt: 1,
              },
            };
          },
        },
      ],
      daemonName: 'local',
      remote: {
        list: () => [],
        invoke: async () => {
          throw new Error('Unexpected remote');
        },
      },
      isOpenTodo: (id, owner) => id === 'todo' && owner === sessionId,
      acceptedTodo: () => true,
      noticeReply: () => true,
      startPlace: neoStartPlace({
        db,
        machine: 'local',
        workspaceRoot: workspaceRoot ?? undefined,
        policy: createCodingStartPlacePolicy(db),
      }),
    })
  );
  const outcome = await invokeOperation(
    registry,
    'work.start',
    {
      todoId: 'todo',
      adapter: 'synthetic',
      title: 'Task',
      message: 'Synthetic work',
      model: 'm',
      effort: 'medium',
      ...(folder
        ? { place: { machine: 'local', folder, name: 'Folder' }, createFolder: true }
        : {}),
      ...extra,
    },
    caller
  );
  if (outcome.kind !== 'completed') throw new Error(outcome.message);
  return outcome.value;
}

describe('shared non-coding work.start home', () => {
  test('shares one default home across non-coding projects without assigning project homes', async () => {
    const folder = join(root, 'workspace');
    expect(await start()).toMatchObject({
      ok: true,
      value: { place: { folder, machine: 'local' } },
    });
    expect(existsSync(folder)).toBe(true);
    projects.saveProject({ id: 'project:another', title: 'Another', summary: '', context: '' }, 0);
    db.prepare('UPDATE neo_matters SET project_id = ? WHERE id = ?').run('project:another', 'ask');
    expect(await start()).toMatchObject({ ok: true, value: { place: { folder } } });
    expect(projects.getProject('project:life')?.homePath).toBeNull();
    expect(projects.getProject('project:another')?.homePath).toBeNull();
  });
  test('appends folder guidance only for direct starts that bypass the todo worker message', async () => {
    const placeGate = neoStartPlace({
      db,
      machine: 'local',
      workspaceRoot: join(root, 'workspace'),
      policy: () => 'shared-home',
    });
    const input = {
      adapter: 'synthetic',
      title: 'Task',
      message: 'Work',
      place: { machine: 'local', folder: join(root, 'workspace'), name: 'Workspace' },
      createFolder: true,
    };
    const direct = await placeGate(input, caller);
    const check = await placeGate(
      { ...input, todoId: 'todo', role: 'check' },
      { ...caller, planCheckAttempt: 'attempt-1' }
    );
    const agentTodoStart = await placeGate({ ...input, todoId: 'todo', role: 'do' }, caller);
    const runnerTodoStart = await placeGate(
      { ...input, todoId: 'todo', role: 'do' },
      { ...caller, source: 'internal' }
    );
    expect(direct).toMatchObject({ value: { message: `Work\n\n${NEO_NON_CODING_FILES}` } });
    expect(check).toMatchObject({ value: { message: `Work\n\n${NEO_NON_CODING_FILES}` } });
    expect(agentTodoStart).toMatchObject({ value: { message: `Work\n\n${NEO_NON_CODING_FILES}` } });
    expect(runnerTodoStart).toMatchObject({ value: { message: 'Work' } });
  });
  test('refuses an invented external path despite agent-supplied named metadata', async () => {
    const folder = join(root, 'invented');
    expect(await start(folder, { named: { folder } })).toMatchObject({
      ok: false,
      reason: 'invalid_place',
      detail: expect.stringContaining('path named by the user'),
    });
    expect(existsSync(folder)).toBe(false);
  });
  test('rejects unsupported adapters before creating any folder', async () => {
    const folder = join(root, 'workspace/not-created');
    expect(await start(undefined, { adapter: 'unknown' })).toMatchObject({
      ok: false,
      reason: 'unknown_adapter',
    });
    expect(existsSync(folder)).toBe(false);
  });
  test.each([{ model: 'unavailable' }, { effort: 'invalid' }])(
    'refused configuration creates no named folder: %j',
    async (extra) => {
      const folder = join(root, 'home/refused');
      named(folder);
      expect(await start(folder, extra)).toMatchObject({ ok: false });
      expect(existsSync(folder)).toBe(false);
      const shared = join(root, 'new-shared');
      expect(await start(undefined, extra, shared)).toMatchObject({ ok: false });
      expect(existsSync(shared)).toBe(false);
    }
  );
  test.each([
    'outside/child',
    'home/.hidden/child',
    'home/Library/child',
    'home/Applications/child',
    'home/missing/child',
  ])('keeps creation guards for a human-named folder: %s', async (path) => {
    const folder = join(root, path);
    if (!path.includes('/missing/')) mkdirSync(dirname(folder), { recursive: true });
    named(folder);
    expect(await start(folder)).toMatchObject({ ok: false, reason: 'invalid_place' });
    expect(existsSync(folder)).toBe(false);
    if (path.includes('/missing/')) expect(existsSync(dirname(folder))).toBe(false);
  });
  test('defaults to visible ~/HyperNeo under the isolated HOME', async () => {
    const folder = join(root, 'home/HyperNeo');
    expect(existsSync(folder)).toBe(false);
    expect(await start(undefined, {}, null)).toMatchObject({
      ok: true,
      value: { place: { folder } },
    });
    expect(existsSync(folder)).toBe(true);
  });
  test('never uses the home root even when the human names it', async () => {
    const folder = join(root, 'home');
    named(folder);
    expect(await start(folder)).toMatchObject({ ok: false, reason: 'invalid_place' });
  });
  test('allows a path named in persisted human input', async () => {
    const folder = join(root, 'home/named');
    named(folder);
    expect(await start(folder)).toMatchObject({ ok: true, value: { place: { folder } } });
    expect(existsSync(folder)).toBe(true);
  });
  test('refuses an invented different folder even inside the configured workspace', async () => {
    const folder = join(root, 'workspace/new');
    expect(await start(folder)).toMatchObject({ ok: false, reason: 'invalid_place' });
    expect(existsSync(folder)).toBe(false);
  });
  test('refuses a symlink escaping the workspace', async () => {
    mkdirSync(join(root, 'outside'));
    symlinkSync(join(root, 'outside'), join(root, 'workspace/link'));
    expect(await start(join(root, 'workspace/link/invented'))).toMatchObject({
      ok: false,
      reason: 'invalid_place',
    });
    expect(existsSync(join(root, 'outside/invented'))).toBe(false);
  });
  test('a longer path, another session, or agent instruction cannot authorize a folder', async () => {
    const folder = join(root, 'invented');
    named(`${folder}-other`);
    named(folder, 'another-session');
    expect(await start(folder, { message: `Please create ${folder}` })).toMatchObject({
      ok: false,
      reason: 'invalid_place',
    });
    expect(existsSync(folder)).toBe(false);
  });
  test('coding keeps its explicit repository place', async () => {
    const folder = join(root, 'repo');
    mkdirSync(folder);
    db.prepare('UPDATE neo_matters SET repo = ? WHERE id = ?').run('synthetic/repo', 'ask');
    expect(await start(folder, { createFolder: false })).toMatchObject({
      ok: true,
      value: { place: { folder } },
    });
    expect(await start()).toMatchObject({ ok: false, reason: 'invalid_place' });
    expect(existsSync(join(root, 'home/HyperNeo'))).toBe(false);
  });
  test('a coding todo whose check names a pull request starts in its repository folder', async () => {
    const folder = join(root, 'repo');
    mkdirSync(folder);
    db.prepare('UPDATE neo_todos SET check_json = ? WHERE id = ?').run(
      JSON.stringify({
        pack: 'coding',
        kind: 'pr_merged',
        params: { urls: ['https://github.com/synthetic/repo/pull/1'] },
      }),
      'todo'
    );
    expect(await start(folder, { createFolder: false })).toMatchObject({
      ok: true,
      value: { place: { folder } },
    });
  });
  test('a folder where a recorded worker started is not an invented place', async () => {
    const folder = join(root, 'worked');
    mkdirSync(folder);
    expect(await start(folder, { createFolder: false })).toMatchObject({
      ok: false,
      reason: 'invalid_place',
    });
    recordWorkerStarted(
      db,
      { adapter: 'synthetic', id: 'earlier' },
      { startedBy: sessionId, machine: 'local', folder, harness: 'synthetic' }
    );
    expect(await start(folder, { createFolder: false })).toMatchObject({
      ok: true,
      value: { place: { folder } },
    });
    expect(await start(join(folder, 'invented'), { createFolder: false })).toMatchObject({
      ok: false,
      reason: 'invalid_place',
    });
  });
  test('an existing non-coding place also requires a human-named path', async () => {
    const folder = join(root, 'existing');
    mkdirSync(folder);
    expect(await start(folder, { createFolder: false })).toMatchObject({
      ok: false,
      reason: 'invalid_place',
    });
    named(folder);
    expect(await start(folder, { createFolder: false })).toMatchObject({
      ok: true,
      value: { place: { folder } },
    });
  });
  test('human path authorization survives a fresh repository reader and later intake pages', async () => {
    for (let index = 0; index < 101; index++) named(join(root, `unrelated-${index}`));
    const folder = join(root, 'home/named-later');
    named(folder);
    expect(await start(folder)).toMatchObject({ ok: true, value: { place: { folder } } });
  });
  test('an inbox non-coding ask uses the same shared home', async () => {
    db.prepare('UPDATE neo_matters SET project_id = NULL WHERE id = ?').run('ask');
    expect(await start()).toMatchObject({
      ok: true,
      value: { place: { folder: join(root, 'workspace') } },
    });
  });
});

describe('read checkout placement', () => {
  const view = () => join(root, 'data', 'worktrees', 'synthetic', 'repo', 'neo-read');
  test('no session starts in the read mirror, even for a coding todo of that repository', async () => {
    execFileSync('git', ['init', '-q', view()]);
    execFileSync('git', ['-C', view(), 'read-tree', '--empty']);
    db.prepare('UPDATE neo_matters SET repo = ? WHERE id = ?').run('synthetic/repo', 'ask');
    expect(await start(view(), { createFolder: false })).toMatchObject({
      ok: false,
      reason: 'invalid_place',
      detail: expect.stringContaining('read mirror'),
    });
  });
  test('the owner checks forwarded starts against its own read mirror', async () => {
    const resolve = neoStartPlace({
      db,
      machine: 'local',
      policy: createCodingStartPlacePolicy(db),
    });
    const paired = { source: 'rpc', device: { kind: 'daemon', deviceId: 'peer' } } as const;
    const input = { adapter: 'synthetic', title: 'Task', message: 'Inspect' };
    const place = { machine: 'local', name: 'Project', folder: view() };
    expect(await resolve({ ...input, place }, paired)).toMatchObject({
      reason: { reason: 'invalid_place', detail: expect.stringContaining('read mirror') },
    });
    const project = { ...place, folder: join(root, 'project') };
    expect(await resolve({ ...input, place: project }, paired)).toEqual({
      value: { ...input, place: project },
    });
  });
  test('a ready local read checkout does not admit a remote or other-machine place', async () => {
    execFileSync('git', ['init', '-q', view()]);
    execFileSync('git', ['-C', view(), 'read-tree', '--empty']);
    for (const place of [
      { machine: 'local', daemon: 'remote', folder: view(), name: 'Folder' },
      { machine: 'elsewhere', folder: view(), name: 'Folder' },
    ])
      expect(await start(undefined, { place, createFolder: false })).toMatchObject({
        ok: false,
        reason: 'invalid_place',
      });
  });
  test('a symlinked or unready read checkout path is not admitted', async () => {
    const elsewhere = join(root, 'not-a-repository');
    mkdirSync(join(elsewhere, '.git'), { recursive: true });
    writeFileSync(join(elsewhere, '.git', 'index'), '');
    mkdirSync(dirname(view()), { recursive: true });
    symlinkSync(elsewhere, view());
    expect(await start(view(), { createFolder: false })).toMatchObject({
      ok: false,
      reason: 'invalid_place',
    });
    rmSync(view());
    mkdirSync(join(view(), '.git'), { recursive: true });
    expect(await start(view(), { createFolder: false })).toMatchObject({
      ok: false,
      reason: 'invalid_place',
    });
    writeFileSync(join(view(), '.git', 'index'), '');
    expect(await start(view(), { createFolder: false })).toMatchObject({
      ok: false,
      reason: 'invalid_place',
    });
  });
});

describe('pack-selected start placement', () => {
  const input = { todoId: 'todo', adapter: 'synthetic', title: 'Task', message: 'Synthetic work' };

  test('only an attached daemon can confirm an unnamed Git place for its folder', async () => {
    const folder = join(root, 'project');
    const project = {
      machine: 'peer',
      folder,
      name: 'Project',
      codeIdentity: `git:${'a'.repeat(40)}`,
    };
    const place = { ...project, daemon: 'attached' };
    const remote = {
      list: () => [{ daemonId: 'attached' }],
      invoke: vi.fn(
        async (): Promise<unknown> => ({
          places: [
            {
              place: project,
              lastActivityAt: 0,
              openCount: 0,
              archivedCount: 0,
              adapters: [],
              work: [],
            },
          ],
          unreachable: [],
        })
      ),
    };
    const deps = { db, machine: 'local', policy: createCodingStartPlacePolicy(db), remote };
    const resolve = neoStartPlace(deps);
    expect(await resolve({ ...input, place }, caller)).toMatchObject({ value: { place } });
    expect(remote.invoke).toHaveBeenCalledWith(
      place.daemon,
      'work.find',
      expect.objectContaining({ folder, localOnly: true })
    );
    for (const override of [
      { folder: join(root, 'invented') },
      { machine: 'other' },
      { daemon: 'unattached' },
      { codeIdentity: undefined, repoName: 'Project' },
    ]) {
      expect(await resolve({ ...input, place: { ...place, ...override } }, caller)).toMatchObject({
        reason: { reason: 'invalid_place' },
      });
    }
    expect(await resolve({ ...input, place, createFolder: true }, caller)).toMatchObject({
      reason: { reason: 'invalid_place' },
    });
    const changed = { ...place, codeIdentity: `git:${'b'.repeat(40)}` };
    const mismatch = await resolve({ ...input, place: changed }, caller);
    expect(mismatch).toMatchObject({
      reason: { reason: 'invalid_place', detail: expect.stringContaining('work.find') },
    });
    remote.invoke.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
    const offline = await resolve({ ...input, place }, caller);
    const unusable = await resolve({ ...input, place }, caller);
    for (const result of [offline, unusable]) {
      expect(result).toMatchObject({ reason: { reason: 'unreachable', notSent: true } });
    }
    for (const result of [mismatch, offline, unusable]) {
      if (!('reason' in result)) throw new Error('Expected a refused start');
      expect(result.reason.detail).toContain(folder);
      expect(result.reason.detail).toContain(place.daemon);
      expect(result.reason.detail).not.toContain('shared home');
    }
  });

  test('an explicit-place policy accepts a supplied place without human path intake', async () => {
    const place = { machine: 'local', folder: join(root, 'repository'), name: 'Repository' };
    const decide = vi.fn(() => 'explicit' as const);
    const resolve = neoStartPlace({ db, machine: 'local', policy: decide });
    expect(await resolve({ ...input, place }, caller)).toEqual({ value: { ...input, place } });
    expect(decide).toHaveBeenCalledWith(
      store.getTodo('todo'),
      store.getMatter('ask'),
      place.folder
    );
  });

  test('an explicit-place policy refuses an omitted place', async () => {
    const resolve = neoStartPlace({ db, machine: 'local', policy: () => 'explicit' });
    expect(await resolve(input, caller)).toMatchObject({ reason: { reason: 'invalid_place' } });
    expect(existsSync(join(root, 'home/HyperNeo'))).toBe(false);
  });

  test('a shared-home policy still refuses an invented override', async () => {
    const resolve = neoStartPlace({ db, machine: 'local', policy: () => 'shared-home' });
    expect(await resolve(input, caller)).toMatchObject({
      value: { place: { folder: join(root, 'home/HyperNeo') } },
    });
    expect(
      await resolve(
        { ...input, place: { machine: 'local', folder: join(root, 'invented'), name: 'Invented' } },
        caller
      )
    ).toMatchObject({ reason: { reason: 'invalid_place' } });
    expect(existsSync(join(root, 'invented'))).toBe(false);
  });
});
