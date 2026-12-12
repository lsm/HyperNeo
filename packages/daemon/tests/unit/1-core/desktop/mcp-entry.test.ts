import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { readDesktopBinding, runDesktopMcp } from '../../../../../cli/src/desktop-mcp.ts';
import { isSessionCommand } from '../../../../../cli/src/session-cli-commands.ts';
import { createDesktopProxy } from '../../../../src/lib/desktop/mcp-proxy.ts';
import { createDesktopMcpServer } from '../../../../src/lib/desktop/mcp-server.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

let root: string;
let db: Database;
let directory: string;
const worker = '10000000-0000-4000-8000-000000000002';
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mc-'));
  directory = join(root, 'desktop/workers', worker);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('HYPERNEO_DATA_DIR', root);
  vi.stubEnv('DB_PATH', join(root, 'daemon.db'));
  db = new Database(join(root, 'daemon.db'));
  db.exec(`CREATE TABLE neo_matters(id TEXT, status TEXT, desktop_apps TEXT, session_id TEXT);
    CREATE TABLE neo_todos(id TEXT, matter_id TEXT, title TEXT, state TEXT, approved_at INTEGER, named TEXT, desktop_apps TEXT DEFAULT '[{"bundleId":"org.example.app","name":"app"}]');
    CREATE TABLE neo_todo_sessions(todo_id TEXT, ref TEXT);
    INSERT INTO neo_matters(id, status, desktop_apps) VALUES('ask', 'open', '[{"bundleId":"org.example.app","name":"app","seen":"all"}]');`);
  db.prepare(
    'INSERT INTO neo_todos (id, matter_id, state, approved_at, named) VALUES(?,?,?,?,?)'
  ).run('todo', 'ask', 'doing', 1, JSON.stringify({ desktopControl: true }));
  db.prepare('INSERT INTO neo_todo_sessions VALUES(?,?)').run(
    'todo',
    JSON.stringify({ adapter: 'hyperneo', id: worker })
  );
  await writeFile(
    join(directory, 'driver.json'),
    JSON.stringify({
      pid: 123,
      startedAt: { seconds: 456, microseconds: 789 },
    }),
    { mode: 0o600 }
  );
});
afterEach(async () => {
  db.close();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

test('binding uses readonly named opt-in and the recorded worker driver', async () => {
  const before = await readFile(join(root, 'daemon.db'));
  expect(await readDesktopBinding(worker)).toEqual({
    todo_id: 'todo',
    worker_id: worker,
    driver_instance_id: '123-456-789',
    target_app_id: null,
  });
  expect(await readFile(join(root, 'daemon.db'))).toEqual(before);
  db.prepare('UPDATE neo_todos SET named = ?').run('{"desktopControl":false}');
  expect(await readDesktopBinding(worker)).toBeNull();
});
test('ambiguous, unapproved, remote and finished bindings are refused', async () => {
  db.prepare('INSERT INTO neo_todo_sessions VALUES(?,?)').run(
    'todo',
    JSON.stringify({ adapter: 'hyperneo', id: worker })
  );
  expect(await readDesktopBinding(worker)).toBeNull();
  db.exec('DELETE FROM neo_todo_sessions WHERE rowid = 2');
  db.exec('UPDATE neo_todos SET approved_at = NULL');
  expect(await readDesktopBinding(worker)).toBeNull();
  db.exec('UPDATE neo_todos SET approved_at = 1');
  db.prepare('UPDATE neo_todo_sessions SET ref = ?').run(
    JSON.stringify({ adapter: 'hyperneo', id: worker, daemon: 'other' })
  );
  expect(await readDesktopBinding(worker)).toBeNull();
  db.prepare('UPDATE neo_todo_sessions SET ref = ?').run(
    JSON.stringify({ adapter: 'hyperneo', id: worker })
  );
  db.exec("UPDATE neo_todos SET state = 'done'");
  expect(await readDesktopBinding(worker)).toBeNull();
});
test('stop and incomplete-start markers retain refusal and the record stays protected', async () => {
  const stop = join(directory, 'stopped');
  await mkdir(stop);
  expect(await readDesktopBinding(worker)).toBeNull();
  await rm(stop, { recursive: true });
  await mkdir(join(directory, 'starting'));
  expect(await readDesktopBinding(worker)).toBeNull();
  await rm(join(directory, 'starting'), { recursive: true });
  await chmod(join(directory, 'driver.json'), 0o644);
  expect(await readDesktopBinding(worker)).toBeNull();
});
test('MCP registration publishes only the bounded list and routes refusals', async () => {
  const audit = vi.fn();
  const dispatch = vi.fn();
  const proxy = createDesktopProxy({ binding: () => readDesktopBinding(worker), dispatch, audit });
  const server = createDesktopMcpServer(proxy);
  const client = new Client({ name: 'synthetic-client', version: '1' });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(16);
    expect(tools.find((tool) => tool.name === 'zoom')?.inputSchema.required).toContain('pid');
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['clipboard_clear', 'clipboard_save'])
    );
    expect(await client.callTool({ name: 'run_script', arguments: {} })).toMatchObject({
      isError: true,
    });
    expect(
      await client.callTool({ name: 'type_text', arguments: { text: 'synthetic-secret' } })
    ).toMatchObject({ isError: true });
    expect(dispatch).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledTimes(2);
  } finally {
    await client.close();
    await server.close();
  }
});
test('CLI registration requires a single bounded worker identifier', async () => {
  for (const args of [[], ['--worker', '../escape'], ['--worker', worker, '--socket', '/other']])
    await expect(runDesktopMcp(args)).rejects.toThrow('Usage: hyperneo desktop-mcp --worker <id>');
});

test('malformed tool-call arguments still produce one sanitized audit line', async () => {
  const audit = vi.fn();
  const dispatch = vi.fn();
  const server = createDesktopMcpServer(
    createDesktopProxy({
      binding: () => readDesktopBinding(worker),
      dispatch,
      audit,
    })
  );
  const client = new Client({ name: 'synthetic-client', version: '1' });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    await expect(
      client.request(
        {
          method: 'tools/call',
          params: {
            name: 'list_windows',
            arguments: null,
          },
        },
        CallToolResultSchema
      )
    ).rejects.toThrow();
    expect(audit).toHaveBeenCalledTimes(1);
    expect(JSON.parse(audit.mock.calls[0][0])).toMatchObject({
      decision: 'refused',
      reason_code: 'invalid_arguments',
      upstream_dispatched: false,
    });
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});

test('source and packaged entry points recognize the desktop MCP command', () => {
  expect(isSessionCommand('desktop-mcp')).toBe(true);
});

test.each(['open', 'query'])('database %s faults audit an infrastructure error', async (fault) => {
  if (fault === 'open') vi.stubEnv('DB_PATH', join(root, 'missing.db'));
  else db.exec('DROP TABLE neo_todo_sessions');
  const audit = vi.fn();
  const dispatch = vi.fn();
  const proxy = createDesktopProxy({ binding: () => readDesktopBinding(worker), dispatch, audit });
  await expect(readDesktopBinding(worker)).rejects.toThrow();
  expect(await proxy.call('list_windows', { pid: 42 })).toEqual({
    isError: true,
    content: [{ type: 'text', text: 'driver_unavailable' }],
    structuredContent: expect.objectContaining({
      reason: 'driver_unavailable',
      input_issued: 'none',
    }),
  });
  expect(audit).toHaveBeenCalledTimes(1);
  expect(JSON.parse(audit.mock.calls[0][0])).toMatchObject({
    decision: 'error',
    reason_code: 'driver_unavailable',
    upstream_dispatched: false,
  });
  expect(audit.mock.calls[0][0]).not.toContain(root);
  expect(dispatch).not.toHaveBeenCalled();
});

test('a genuine absent opt-in remains a domain refusal', async () => {
  db.exec('DELETE FROM neo_todos');
  const audit = vi.fn();
  const dispatch = vi.fn();
  const proxy = createDesktopProxy({ binding: () => readDesktopBinding(worker), dispatch, audit });
  expect(await proxy.call('list_windows', { pid: 42 })).toEqual({
    isError: true,
    content: [{ type: 'text', text: 'desktop_not_opted_in' }],
    structuredContent: expect.objectContaining({
      reason: 'desktop_not_opted_in',
      input_issued: 'none',
    }),
  });
  expect(JSON.parse(audit.mock.calls[0][0])).toMatchObject({
    decision: 'refused',
    reason_code: 'desktop_not_opted_in',
    upstream_dispatched: false,
  });
  expect(dispatch).not.toHaveBeenCalled();
});

test('importing the desktop entry does not discover human credentials', async () => {
  const discoverCredentials = vi.fn();
  vi.resetModules();
  vi.doMock('../../../../src/lib/credential-discovery.ts', () => ({
    usesHumanLogin: () => true,
    discoverCredentials,
  }));
  try {
    const entry = await import('../../../../../cli/src/desktop-mcp.ts');
    expect((await entry.readDesktopBinding(worker))?.todo_id).toBe('todo');
    expect(discoverCredentials).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('../../../../src/lib/credential-discovery.ts');
    vi.resetModules();
  }
});
