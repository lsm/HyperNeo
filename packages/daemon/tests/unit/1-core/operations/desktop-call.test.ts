import { DesktopTurn } from '../../../../src/lib/desktop/host-dispatch.ts';
import { fixtureEndpoint } from '../desktop/fixture-endpoint.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDesktopCallOperation,
  decideDesktopCall,
} from '../../../../src/lib/desktop/call-operation.ts';
import { dispatchAuditedDesktopCall } from '../../../../src/lib/desktop/call-audit.ts';
import { closeEndedDesktopTabs } from '../../../../src/lib/desktop/close-ended.ts';
import { desktopTodoEnds } from '../../../../src/lib/desktop/end-todos.ts';
import { desktopTodosRead } from '../../../../src/lib/desktop/opt-in.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { DB_OPS } from '../../../../src/storage/db-gateway/db-ops.ts';
import catalog from '../../../../src/lib/desktop/tool-catalog.json' with { type: 'json' };
import {
  createDiscoveryOperations,
  describeOperationDefinition,
} from '../../../../src/lib/operations/discovery.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { registerOperationMcpTools } from '../../../../src/lib/operations/mcp-server.ts';
import { createOperationMcpHandler } from '../../../../src/lib/operations/mcp-adapter.ts';
import {
  createOperationRegistry,
  defineOperation,
  type OperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { planSessionDoorCall } from '../../../../src/lib/messaging/session-door.ts';
import { z } from 'zod';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

let db: Database;
let root: string;
let server: Server;
let requests: Record<string, unknown>[];
let reason: string | null;
let dispatched: boolean;
let workspace: string | null;
let worktree: string | undefined;
let mismatchedReply: boolean;
let malformedReply: string | null;
let hostError: string | null;
let onPlan: (() => unknown) | undefined;
let workerB: 'active' | 'archived' | 'ended' | 'deleted';
let body: {
  occupied?: number;
  content?: Record<string, unknown>[];
  structuredContent?: unknown;
  bundle_id?: string;
  payment_seen?: true;
  commitment?: { card: string | null; label: string };
};
let features: string[] | null;
const caller: OperationCaller = {
  source: 'mcp',
  sessionId: 'worker-a',
  role: 'universal_read',
};
const input = { tool: 'click', args: { pid: 123, window_id: 7 } };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'desktop-call-'));
  workspace = root;
  worktree = undefined;
  mismatchedReply = false;
  malformedReply = null;
  hostError = null;
  workerB = 'active';
  body = {};
  features = [];
  await mkdir(join(root, 'desktop'));
  db = new Database(':memory:');
  db.exec(`CREATE TABLE neo_matters(id TEXT, status TEXT, desktop_apps TEXT, session_id TEXT);
    CREATE TABLE neo_todos(id TEXT, matter_id TEXT, title TEXT, state TEXT, approved_at INTEGER, named TEXT, desktop_apps TEXT DEFAULT '[{"bundleId":"org.example.app","name":"app"}]');
    CREATE TABLE neo_todo_sessions(todo_id TEXT, ref TEXT);
    CREATE TABLE mcp_audit_log(id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, agent_name TEXT, session_id TEXT, tool_name TEXT NOT NULL, params_summary TEXT, space_id TEXT, task_id TEXT, workflow_run_id TEXT);
    INSERT INTO neo_matters(id, status, desktop_apps) VALUES('ask','open','[{"bundleId":"org.example.app","name":"app","seen":"all"}]');
    INSERT INTO neo_todos(id, matter_id, title, state, approved_at, named) VALUES('todo','ask','Synthetic action','doing',1,'{"desktopControl":true}');
    INSERT INTO neo_todo_sessions VALUES('todo','{"adapter":"hyperneo","id":"worker-a"}');`);
  onPlan = undefined;
  requests = [];
  reason = null;
  dispatched = true;
  server = createServer((socket) => {
    let line = '';
    socket.on('data', (chunk) => {
      line += chunk;
      if (!line.includes('\n')) return;
      const request = JSON.parse(line);
      if (request.action === 'build') {
        if (features === null) return;
        const result = { version: '1', commit: '0'.repeat(40), features };
        socket.end(JSON.stringify({ ok: true, result }) + '\n');
        return;
      }
      requests.push(request);
      if (malformedReply !== null) {
        socket.end(`${malformedReply}\n`);
        return;
      }
      if (hostError !== null) {
        socket.end(JSON.stringify({ ok: false, error: hostError }) + '\n');
        return;
      }
      if (request.action === 'planForm') {
        socket.end(JSON.stringify({ ok: !!onPlan, result: onPlan?.() }) + '\n');
        return;
      }
      socket.end(
        JSON.stringify({
          ok: true,
          result: {
            call_id: mismatchedReply ? 'wrong-call' : request.callId,
            bundle_id: 'org.example.app',
            class: 'pointer',
            decision: reason ? 'refused' : 'allowed',
            reason,
            dispatched,
            ...body,
          },
        }) + '\n'
      );
    });
  });
  server.listen(fixtureEndpoint(root));
  await once(server, 'listening');
});
afterEach(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  db.close();
  await rm(root, { recursive: true, force: true });
});
function registry(onQueued?: (todoId: string, occupied: number) => Promise<void>) {
  return createOperationRegistry([
    createDesktopCallOperation(db, {
      dataDir: root,
      onQueued,
      getSession: (id) =>
        id === 'worker-b'
          ? workerB === 'deleted'
            ? null
            : { workspacePath: root, status: workerB }
          : id === 'worker-a'
            ? {
                workspacePath: workspace,
                status: 'active' as const,
                ...(worktree
                  ? {
                      worktree: {
                        isWorktree: true,
                        worktreePath: worktree,
                        mainRepoPath: root,
                        branch: 'fixture',
                      },
                    }
                  : {}),
              }
            : null,
    }),
  ]);
}
const call = (identity = caller, args: unknown = input) =>
  invokeOperation(registry(), 'desktop.call', args, identity);
const audit = () =>
  db.prepare("SELECT * FROM mcp_audit_log WHERE tool_name='desktop.call'").all() as Array<{
    session_id: string;
    params_summary: string;
    timestamp: number;
  }>;

test('only a counted desktop queue refusal notifies the bound todo', async () => {
  const notices: [string, number][] = [];
  const operations = registry(async (todo, occupied) => {
    notices.push([todo, occupied]);
  });
  dispatched = false;
  reason = 'desktop_queued';
  const dispatch = () => invokeOperation(operations, 'desktop.call', input, caller);
  await dispatch();
  body = { occupied: 4 };
  for (reason of ['desktop_busy', 'window_busy']) await dispatch();
  expect(notices).toEqual([]);
  reason = 'desktop_queued';
  expect(await dispatch()).toMatchObject({ value: { reason, occupied: 4, dispatched: false } });
  expect(notices).toEqual([['todo', 4]]);
});

describe('desktop worker messages', () => {
  const target = {
    pid: 123,
    window_id: 7,
    element_token: 's00000001:2',
    ui_tree_revision: 3,
  };
  const openWorker = (
    reply: Record<string, unknown> = {},
    role: 'desktop' | 'worker' = 'desktop'
  ) => {
    const sent: Record<string, unknown>[] = [];
    const outcome = {
      ok: false,
      decision: 'refused',
      reason: 'action_needs_card',
      dispatched: false,
      bundle_id: 'org.example.app',
      class: 'pointer',
      commitment: { card: 'payment' },
      ...reply,
    };
    const tools = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const schemas = new Map<string, z.ZodRawShape>();
    registerOperationMcpTools(
      (name, _, shape, handler) => {
        schemas.set(name, shape);
        tools.set(name, handler as never);
      },
      createOperationRegistry([
        defineOperation({
          name: 'message.send',
          description: 'send',
          inputSchema: z.looseObject({}),
          resultSchema: z.object({ kind: z.literal('accepted') }),
          policy: { safetyClass: 'mutate', roles: ['direct_task_worker'] },
          execute: async (input) => {
            sent.push(input);
            return { kind: 'accepted' as const };
          },
        }),
        defineOperation({
          name: 'desktop.call',
          description: 'call',
          inputSchema: z.looseObject({}),
          resultSchema: z.looseObject({}),
          policy: { safetyClass: 'mutate', roles: ['direct_task_worker'] },
          execute: async () => outcome,
        }),
      ]),
      () => ({ sessionId: 'worker', role: 'direct_task_worker' }),
      undefined,
      role,
      () => ({ to: 'neo:owner', todoId: 'todo' })
    );
    return { sent, tools, schemas, outcome };
  };

  test('both tools take only text and lists of text', () => {
    const { schemas } = openWorker();
    for (const name of ['report', 'ask_permission']) {
      const { properties } = z.toJSONSchema(z.object(schemas.get(name)!)) as {
        properties: Record<string, { type: string; items?: { type: string } }>;
      };
      for (const { type, items } of Object.values(properties))
        expect(type === 'string' || (type === 'array' && items?.type === 'string')).toBe(true);
    }
  });

  test('ask_permission asks once for the call that was just refused', async () => {
    const { sent, tools, outcome } = openWorker();
    const ask = () => tools.get('ask_permission')!({ summary: 'Pay the\ninvoice' });
    expect(await ask()).toMatchObject({ isError: true });
    await tools.get('click')!({ ...target, copy_step: 'one', effect: 'payment' });
    Object.assign(outcome, { ok: true, reason: null, dispatched: true, class: 'observe' });
    await tools.get('get_window_state')!({ pid: 123, window_id: 7 });
    expect(await ask()).not.toHaveProperty('isError');
    expect(sent).toEqual([
      {
        to: 'neo:owner',
        kind: 'question',
        text: 'Pay the invoice',
        question: {
          todoId: 'todo',
          title: 'Pay the invoice',
          options: ['Approve', "Don't approve"],
          action: {
            kind: 'payment',
            app: 'org.example.app',
            summary: 'Pay the invoice',
            call: { tool: 'click', args: target },
          },
        },
      },
    ]);
    expect(await ask()).toMatchObject({ isError: true });
  });

  test('a worker that calls the desktop through invoke asks the same way', async () => {
    const { sent, tools } = openWorker({}, 'worker');
    const input = { tool: 'click', args: target, effect: 'payment' };
    await tools.get('invoke')!({ name: 'desktop.call', input });
    expect(await tools.get('ask_permission')!({ summary: 'Pay' })).not.toHaveProperty('isError');
    expect(sent[0]).toMatchObject({
      question: { action: { kind: 'payment', call: { tool: 'click', args: target } } },
    });
  });

  test('a later input that went through leaves nothing to approve', async () => {
    const { sent, tools, outcome } = openWorker();
    await tools.get('click')!(target);
    Object.assign(outcome, { ok: true, reason: null, dispatched: true });
    await tools.get('click')!(target);
    expect(await tools.get('ask_permission')!({ summary: 'Pay' })).toMatchObject({ isError: true });
    expect(sent).toEqual([]);
  });

  test('a press refused for its step sends no request and leaves the press to the human', async () => {
    const { sent, tools } = openWorker({ commitment: { card: 'step' } });
    await tools.get('click')!(target);
    expect(await tools.get('ask_permission')!({ summary: 'Open the form' })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('ask the human to press it') }],
    });
    expect(sent).toEqual([]);
  });

  test('a refused clipboard save asks for the clipboard', async () => {
    const { sent, tools } = openWorker({ commitment: undefined });
    const args = { pid: 123, filename: 'key.txt' };
    await tools.get('clipboard_save')!(args);
    await tools.get('ask_permission')!({ summary: 'Save the copied key' });
    expect(sent[0]).toMatchObject({
      question: { action: { kind: 'clipboard', call: { tool: 'clipboard_save', args } } },
    });
  });

  test('report sends a question with its options, and refuses one without the other', async () => {
    const { sent, tools } = openWorker();
    const question = { question: 'Which plan?', options: ['Basic', 'Plus'] };
    const base = { kind: 'question', text: 'Two plans fit.' };
    await tools.get('report')!({ ...base, ...question });
    expect(sent).toEqual([
      {
        to: 'neo:owner',
        ...base,
        question: { todoId: 'todo', title: 'Which plan?', options: ['Basic', 'Plus'] },
      },
    ]);
    for (const bad of [
      { ...base, question: 'Which plan?' },
      { ...base, ...question, kind: 'done' },
    ])
      expect(await tools.get('report')!(bad)).toMatchObject({ isError: true });
    expect(sent).toHaveLength(1);
  });
});

test('worker tools require an exact raise target and never strip a requested delivery mode', async () => {
  const schemas = new Map<string, z.ZodObject>();
  registerOperationMcpTools(
    (name, _, shape) => schemas.set(name, z.object(shape)),
    registry(),
    () => caller,
    undefined,
    'desktop'
  );
  const args = { pid: 123, window_id: 7 };
  expect(schemas.get('click')!.safeParse({ ...args, delivery_mode: 'foreground' }).success).toBe(
    false
  );
  const raise = schemas.get('bring_to_front')!;
  expect(raise.parse(args)).toEqual(args);
  for (const missing of [{ pid: 123 }, { window_id: 7 }]) {
    expect(raise.safeParse(missing).success).toBe(false);
  }
  expect(await call(caller, { tool: 'bring_to_front', args })).toMatchObject({
    kind: 'completed',
    value: { ok: true },
  });
  expect(requests).toMatchObject([
    { tool: 'bring_to_front', arguments: args, apps: ['org.example.app'] },
  ]);
});

test('a desktop worker tool carries the stated effect, or continue when none is stated', async () => {
  const tools = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  registerOperationMcpTools(
    (name, _, shape, handler) => tools.set(name, (args) => handler(z.object(shape).parse(args))),
    registry(),
    () => caller,
    undefined,
    'desktop'
  );
  features = ['commitmentGate', 'taskGrant'];
  const target = { pid: 123, window_id: 7 };
  await tools.get('press_key')!({ ...target, key: 'Return', effect: 'send' });
  await tools.get('press_key')!({ ...target, key: 'Return' });
  expect(requests[0]).toMatchObject({
    tool: 'press_key',
    arguments: { ...target, key: 'Return' },
    effect: 'send',
  });
  expect(requests[0].arguments).not.toHaveProperty('effect');
  expect(requests[1]).toMatchObject({ effect: 'continue' });
});

test('a host without window raising reports it without suggesting an unavailable tool', async () => {
  reason = 'tool_not_allowed';
  dispatched = false;
  body = { structuredContent: { hint: 'Try bring_to_front.' } };
  const outcome = await call(caller, { tool: 'bring_to_front', args: { pid: 123, window_id: 7 } });
  expect(outcome).toMatchObject({
    kind: 'completed',
    value: { ok: false, reason: 'bring_to_front_unavailable', dispatched: false },
  });
  expect(JSON.stringify(outcome)).not.toContain('Try bring_to_front.');
});

test('desktop results include a timestamp and elapsed milliseconds even when refused', async () => {
  const handler = createOperationMcpHandler(registry(), () => caller);
  const callDesktop = async () =>
    JSON.parse((await handler({ name: 'desktop.call', input })).content[0].text);
  const start = Date.now();
  const allowed = await callDesktop();
  db.prepare("UPDATE neo_matters SET desktop_apps = '[]'").run();
  const refused = await callDesktop();
  expect(allowed).toMatchObject({ ok: true, dispatched: true });
  expect(refused).toMatchObject({ ok: false, dispatched: false, reason: 'desktop_not_enabled' });
  for (const { at, ms } of [allowed, refused]) {
    expect(Date.parse(at)).toBeGreaterThanOrEqual(start);
    expect(Date.parse(at)).toBeLessThanOrEqual(Date.now());
    expect(Number.isInteger(ms)).toBe(true);
    expect(ms).toBeGreaterThanOrEqual(0);
  }
  expect(requests).toHaveLength(1);
});

test('desktop.call drops the screenshot and accessibility text containing a token', async () => {
  const token = 'ghp_' + 'SyntheticToken012345678901234567890123';
  body = {
    content: [
      { type: 'text', text: `Window contents: ${token}` },
      { type: 'image', data: 'ZmFrZQ==', mimeType: 'image/png' },
    ],
    structuredContent: { accessibilityTree: token },
  };
  const handler = createOperationMcpHandler(registry(), () => caller);
  const response = await handler({ name: 'desktop.call', input });
  expect(response.content.slice(1)).toEqual([
    { type: 'text', text: expect.stringContaining('redacted') },
  ]);
  expect(JSON.stringify(response)).not.toContain(token);
});

test('desktop.call does not dispatch for an app absent from the ask card', async () => {
  db.prepare("UPDATE neo_matters SET desktop_apps = '[]'").run();
  expect(await call()).toMatchObject({ value: { ok: false, dispatched: false } });
  expect(requests).toHaveLength(0);
});

test.each([1, null])(
  'desktop.call refuses a legacy card with approved_at=%s',
  async (approvedAt) => {
    db.prepare('UPDATE neo_matters SET desktop_apps = ?').run(
      '[{"bundleId":"org.example.app","name":"app"}]'
    );
    db.prepare('UPDATE neo_todos SET approved_at = ?').run(approvedAt);
    expect(await call()).toMatchObject({
      value: { ok: false, reason: 'desktop_consent_outdated', dispatched: false },
    });
    expect(requests).toHaveLength(0);
  }
);

test('desktop.call accepts an app the todo itself lists as approved when the matter lists none', async () => {
  db.prepare('UPDATE neo_matters SET desktop_apps = NULL').run();
  db.prepare('UPDATE neo_todos SET desktop_apps = ?').run(
    '[{"bundleId":"org.example.app","name":"app","seen":"all"}]'
  );
  expect(await call()).toMatchObject({ value: { ok: true, dispatched: true } });
  expect(requests).toHaveLength(1);
});

test('desktop.call prefers an approval on the todo itself over an outdated matter entry', async () => {
  db.prepare('UPDATE neo_matters SET desktop_apps = ?').run(
    '[{"bundleId":"org.example.app","name":"app"}]'
  );
  db.prepare('UPDATE neo_todos SET desktop_apps = ?').run(
    '[{"bundleId":"org.example.app","name":"app","seen":"all"}]'
  );
  expect(await call()).toMatchObject({ value: { ok: true, dispatched: true } });
  expect(requests).toHaveLength(1);
});

test('a desktop worker cannot invoke operation discovery or unrelated operations', async () => {
  let operations: OperationRegistry;
  const trivial = (name: 'message.send' | 'work.read') =>
    defineOperation({
      name,
      description: name,
      inputSchema: z.object({}),
      resultSchema: z.literal(true),
      execute: async (): Promise<true> => true,
    });
  operations = createOperationRegistry([
    ...registry().entries,
    ...createDiscoveryOperations(() => operations),
    trivial('message.send'),
    trivial('work.read'),
  ]);
  const desktop = { ...caller, profile: 'desktop' as const };
  const invoke = (name: string, args: unknown) => invokeOperation(operations, name, args, desktop);
  for (const name of ['operations.list', 'operations.describe', 'work.read', 'unregistered.read'])
    expect(await invoke(name, {})).toMatchObject({ kind: 'failed', code: 'forbidden' });
  expect(await invoke('message.send', {})).toMatchObject({ kind: 'completed' });
});

test('desktop.call reports when the Desktop app is not connected', async () => {
  await new Promise<void>((done) => server.close(() => done()));
  const outcome = await call();
  expect(outcome).toMatchObject({
    value: { ok: false, reason: 'desktop_app_not_connected', dispatched: false },
  });
});

test('desktop.call reports a saturated Desktop host as busy', async () => {
  hostError = 'desktop_busy';
  expect(await call()).toMatchObject({
    value: { ok: false, reason: 'desktop_busy', dispatched: false },
  });
});

test('desktop.call names a worker stopped by a person instead of an invalid reply', async () => {
  hostError = 'Desktop worker is stopped';
  expect(await call()).toMatchObject({
    kind: 'completed',
    value: { ok: false, reason: 'desktop_worker_stopped', dispatched: false },
  });
  expect(JSON.parse(audit()[0].params_summary)).toMatchObject({
    decision: 'refused',
    reason: 'desktop_worker_stopped',
    dispatched: false,
  });
});

test.each(['universal_read', 'direct_task_worker'] as const)(
  'in-process MCP dispatch from a %s todo worker uses only its session and workspace',
  async (role) => {
    const handler = createOperationMcpHandler(registry(), () => ({ sessionId: 'worker-a', role }));
    const response = await handler({ name: 'desktop.call', input });
    expect(JSON.parse(response.content[0].text)).toMatchObject({
      dispatched: true,
      decision: 'allowed',
      clipboard: 'unverifiable',
    });
    expect(requests).toEqual([
      expect.objectContaining({
        action: 'dispatch',
        worker: 'worker-a',
        workDir: root,
        tool: 'click',
        arguments: { pid: 123, window_id: 7 },
      }),
    ]);
    expect(audit()).toHaveLength(1);
    expect(JSON.parse(audit()[0].params_summary)).toEqual({
      todo: 'todo',
      session: 'worker-a',
      tool: 'click',
      callId: requests[0].callId,
      app: 'org.example.app',
      class: 'pointer',
      decision: 'allowed',
      reason: null,
      dispatched: true,
      clipboard: 'unverifiable',
    });
    expect(audit()[0].timestamp).toBeGreaterThan(0);
  }
);

test('desktop reads preserve window identity and revisions across overlapping field labels', async () => {
  const handler = createOperationMcpHandler(registry(), () => caller);
  const read = async (windowId: number, snapshotId: string, revision: number, since?: string) => {
    const args = { pid: 42, window_id: windowId, capture_mode: 'ax', ...(since ? { since } : {}) };
    const state = {
      pid: args.pid,
      window_id: windowId,
      snapshot_id: snapshotId,
      ui_tree_revision: revision,
    };
    const tree = '- [3] AXTextField "Reference" = "Sample entry" [actions=[confirm]]\n';
    const text = `window_id=${windowId} pid=42 elements=1 snapshot_id=${snapshotId}\n\n${tree}`;
    body = {
      content: [{ type: 'text', text }],
      structuredContent: { ...state, tree_markdown: tree },
    };
    const reply = await handler({
      name: 'desktop.call',
      input: { tool: 'get_window_state', args },
    });
    expect(JSON.parse(reply.content[0].text)).toMatchObject({ ok: true, structuredContent: state });
    expect(reply.content.slice(1)).toEqual(body.content);
    expect(requests.at(-1)).toMatchObject({
      worker: 'worker-a',
      apps: ['org.example.app'],
      tool: 'get_window_state',
      arguments: args,
    });
  };

  await read(7, 's00000001', 101);
  await read(8, 's00000002', 102);
  await read(7, 's00000003', 103, 's00000001');
  expect(requests).toHaveLength(3);
  expect(audit()).toHaveLength(3);
  for (const entry of audit()) {
    expect(entry.params_summary).not.toContain('Sample entry');
    expect(entry.params_summary).not.toContain('Reference');
  }
});

test('a prior window snapshot does not authorize another read after consent is withdrawn', async () => {
  const args = { pid: 42, window_id: 7, capture_mode: 'ax' };
  const snapshot = { ...args, snapshot_id: 's00000001', ui_tree_revision: 101 };
  body = { structuredContent: snapshot };
  const tool = 'get_window_state';
  expect(await call(caller, { tool, args })).toMatchObject({
    value: { ok: true, structuredContent: snapshot },
  });
  db.prepare("UPDATE neo_matters SET desktop_apps = '[]'").run();
  const next = await call(caller, { tool, args: { ...args, since: snapshot.snapshot_id } });
  expect(next).toMatchObject({ value: { ok: false, dispatched: false } });
  expect(next).not.toHaveProperty('value.structuredContent');
  expect(requests).toHaveLength(1);
});

test('a window read without a revision tells the worker how to restore approval cards', async () => {
  const handler = createOperationMcpHandler(registry(), () => caller);
  const args = { pid: 42, window_id: 7 };
  const read = () => handler({ name: 'desktop.call', input: { tool: 'get_window_state', args } });
  const window = { ...args, snapshot_id: 's00000001', tree_markdown: '- [1] AXButton "SAVE"' };
  body = { structuredContent: window };
  const legacy = await read();
  expect(JSON.parse(legacy.content[0].text)).toMatchObject({ ok: true, structuredContent: window });
  expect(legacy.content[1]).toMatchObject({
    type: 'text',
    text: expect.stringMatching(/ui_tree_revision.*HyperNeo Desktop 0\.68\.0/),
  });

  body = { structuredContent: { ...window, ui_tree_revision: 1797349504770123 } };
  const current = await read();
  expect(current.content).toHaveLength(1);
  expect(JSON.parse(current.content[0].text).structuredContent).toEqual(body.structuredContent);
});

test('a driver error reaches the session with the driver message and screenshot', async () => {
  reason = 'driver_error';
  body = {
    content: [
      { type: 'text', text: 'Call get_window_state first' },
      { type: 'image', data: 'aW1n', mimeType: 'image/png' },
    ],
    structuredContent: { code: 'no_screenshot' },
  };
  const handler = createOperationMcpHandler(registry(), () => ({
    sessionId: 'worker-a',
    role: 'direct_task_worker',
  }));
  const response = await handler({ name: 'desktop.call', input });
  expect(JSON.parse(response.content[0].text)).toMatchObject({
    ok: false,
    reason: 'driver_error',
    structuredContent: { code: 'no_screenshot' },
  });
  expect(response.content.slice(1)).toEqual(body.content);
  expect(response.isError).toBe(true);
});

test('a full-window screenshot larger than 2 MiB reaches the session', async () => {
  body = { content: [{ type: 'image', data: 'A'.repeat(3 << 20), mimeType: 'image/png' }] };
  const handler = createOperationMcpHandler(registry(), () => ({
    sessionId: 'worker-a',
    role: 'direct_task_worker',
  }));
  const response = await handler({ name: 'desktop.call', input });
  expect(JSON.parse(response.content[0].text)).toMatchObject({ ok: true });
  expect(response.content[1]).toEqual(body.content?.[0]);
  expect(response.isError).toBeFalsy();
});

test('a screenshot over the model image limit is replaced by a note', async () => {
  body = { content: [{ type: 'image', data: 'A'.repeat(6 << 20), mimeType: 'image/png' }] };
  const handler = createOperationMcpHandler(registry(), () => ({
    sessionId: 'worker-a',
    role: 'direct_task_worker',
  }));
  const response = await handler({ name: 'desktop.call', input });
  expect(response.content).toHaveLength(2);
  expect(response.content[1]).toMatchObject({
    type: 'text',
    text: expect.stringContaining('max_image_dimension'),
  });
});

test('a malformed driver image block still returns the reply', async () => {
  body = { content: [{ type: 'image' }] };
  const handler = createOperationMcpHandler(registry(), () => ({
    sessionId: 'worker-a',
    role: 'direct_task_worker',
  }));
  const response = await handler({ name: 'desktop.call', input });
  expect(JSON.parse(response.content[0].text)).toMatchObject({ ok: true, dispatched: true });
});

test('driver content that is not a list is dropped and the call is still audited', async () => {
  body = { content: 'not-a-list' } as unknown as typeof body;
  expect(await call()).toMatchObject({ kind: 'completed', value: { ok: true, dispatched: true } });
  expect(audit()).toHaveLength(1);
});

test.each([
  { source: 'rpc', principal: 'local', sessionId: 'worker-a', role: 'direct_task_worker' },
  { source: 'internal', sessionId: 'worker-a', role: 'direct_task_worker' },
  { source: 'mcp', principal: 'session-door', sessionId: 'worker-a', role: 'direct_task_worker' },
  { source: 'mcp', principal: 'session-door', sessionId: 'worker-a', role: 'universal_read' },
  { source: 'rpc', principal: 'local', sessionId: 'worker-a', role: 'universal_read' },
  { source: 'mcp', sessionId: 'worker-a' },
  { source: 'mcp', role: 'direct_task_worker' },
  { source: 'mcp', sessionId: 'neo:coordinator', role: 'neo' },
] as OperationCaller[])(
  'refuses caller $source/$role/$principal before contacting the host',
  async (identity) => {
    expect(await call(identity)).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: 'desktop_worker_only', dispatched: false },
    });
    expect(requests).toHaveLength(0);
    expect(audit()).toHaveLength(0);
  }
);

test.each([
  `UPDATE neo_todos SET named='{"desktopControl":false}'`,
  'UPDATE neo_todos SET approved_at=NULL',
  "UPDATE neo_matters SET status='closed'",
  'UPDATE neo_todos SET desktop_apps=NULL',
  "UPDATE neo_todos SET desktop_apps='[]'",
  `INSERT INTO neo_todos(id, matter_id, title, state, approved_at, named) VALUES('second','ask','Other','doing',1,'{"desktopControl":true}'); INSERT INTO neo_todo_sessions VALUES('second','{"adapter":"hyperneo","id":"worker-a"}')`,
  `UPDATE neo_todo_sessions SET ref='{"adapter":"hyperneo","id":"worker-a","daemon":"remote"}'`,
])('refuses an uncovered or ambiguous binding before any host request', async (sql) => {
  db.exec(sql);
  expect(await call()).toMatchObject({
    kind: 'completed',
    value: { reason: 'desktop_not_enabled', dispatched: false },
  });
  expect(requests).toHaveLength(0);
});

test('an archived, ended or deleted worker’s todo is no longer live for the desktop line', async () => {
  db.exec(`INSERT INTO neo_todos(id, matter_id, title, state, approved_at, named) VALUES('other','ask','Other','blocked',1,'{"desktopControl":true}');
    INSERT INTO neo_todo_sessions VALUES('other','{"adapter":"hyperneo","id":"worker-b"}')`);
  await call();
  for (const status of ['archived', 'ended', 'deleted'] as const) {
    workerB = status;
    await call();
  }
  expect(requests.map((request) => request.todos)).toEqual([
    ['todo', 'other'],
    ['todo'],
    ['todo'],
    ['todo'],
  ]);
});

test('the tab sweep sends closeEnded with the live list desktop.call sends', async () => {
  db.exec(`INSERT INTO neo_todos(id, matter_id, title, state, approved_at, named) VALUES('other','ask','Other','blocked',1,'{"desktopControl":true}');
    INSERT INTO neo_todos(id, matter_id, title, state, approved_at, named) VALUES('gone','ask','Gone','done',1,'{"desktopControl":true}');
    INSERT INTO neo_todo_sessions VALUES('other','{"adapter":"hyperneo","id":"worker-b"}');
    INSERT INTO neo_todo_sessions VALUES('gone','{"adapter":"hyperneo","id":"worker-a"}')`);
  const getSession = (id: string) => ({ status: id === 'worker-b' ? workerB : 'active' });
  expect(DB_OPS.get(desktopTodosRead.name)).toBe(desktopTodosRead);
  const gateway = new DbGateway(':memory:', db);
  const readTodos = () => gateway.run(desktopTodosRead, {});
  for (const status of ['active', 'archived'] as const) {
    workerB = status;
    await call();
    await closeEndedDesktopTabs(readTodos, getSession, root);
  }
  expect(requests.map(({ action, todos }) => ({ action, todos }))).toEqual([
    { action: 'dispatch', todos: ['todo', 'other'] },
    { action: 'closeEnded', todos: ['todo', 'other'] },
    { action: 'dispatch', todos: ['todo'] },
    { action: 'closeEnded', todos: ['todo'] },
  ]);
  await new Promise<void>((done) => server.close(() => done()));
  await expect(closeEndedDesktopTabs(readTodos, getSession, root)).resolves.toEqual({
    ok: false,
    error: 'desktop_app_not_connected',
  });
  server = createServer();
  server.listen(fixtureEndpoint(root));
  await once(server, 'listening');
});

test('desktop.call records its todo before reading the live list it sends', async () => {
  desktopTodoEnds.sent.clear();
  const operations = createOperationRegistry([
    createDesktopCallOperation(db, {
      dataDir: root,
      getSession: (id) => {
        if (id === 'worker-a') db.exec("UPDATE neo_todos SET state = 'done' WHERE id = 'todo'");
        return { workspacePath: root, status: 'active' };
      },
    }),
  ]);
  await invokeOperation(operations, 'desktop.call', input, caller);
  expect(requests.map(({ todo, todos }) => ({ todo, todos }))).toEqual([
    { todo: 'todo', todos: [] },
  ]);
  expect([...desktopTodoEnds.sent.keys()]).toEqual(['todo']);
});

test('dispatches only the apps approved for the todo', async () => {
  db.exec("UPDATE neo_todos SET named='{}'");
  expect(await call()).toMatchObject({ kind: 'completed', value: { dispatched: true } });
  expect(requests).toEqual([expect.objectContaining({ apps: ['org.example.app'] })]);
});

test.each([
  ['org.mozilla.firefox', ['org.mozilla.firefox', 'com.1password.1password']],
  ['com.google.Chrome', ['com.google.Chrome', 'com.1password.1password']],
  ['com.apple.calculator', ['com.apple.calculator']],
])('a %s todo may also use the 1Password helper only for a browser', async (bundleId, apps) => {
  const approved = JSON.stringify([{ bundleId, name: 'app', seen: 'all' }]);
  db.prepare('UPDATE neo_matters SET desktop_apps = ?').run(approved);
  db.prepare("UPDATE neo_todos SET desktop_apps = ?, named='{}'").run(approved);
  expect(await call()).toMatchObject({ kind: 'completed', value: { dispatched: true } });
  expect(requests).toEqual([expect.objectContaining({ apps })]);
});

test.each(['todo', 'blocked'])('dispatches for an approved opted-in %s todo', async (state) => {
  db.prepare('UPDATE neo_todos SET state=?').run(state);
  expect(await call()).toMatchObject({
    kind: 'completed',
    value: { reason: null, dispatched: true },
  });
  expect(requests).toHaveLength(1);
  expect(JSON.parse(audit()[0].params_summary)).toMatchObject({ todo: 'todo' });
});

test('missing workspace and unlisted tools cannot reach resolve or a grant dialog', async () => {
  workspace = null;
  expect(await call()).toMatchObject({
    kind: 'completed',
    value: { reason: 'desktop_not_enabled' },
  });
  workspace = root;
  for (const args of [
    { tool: 'kill_app', args: {} },
    { tool: 'click', args: { pid: 'not-a-pid' } },
    { tool: 'press_key', args: { pid: 123, key: 'Return' } },
    { tool: 'type_text', args: {} },
  ]) {
    expect(await call(caller, args)).toMatchObject({ kind: 'failed', code: 'invalid_input' });
  }
  expect(requests).toHaveLength(0);
});

test('operations.describe lists every catalog tool with its arguments', () => {
  const operation = registry().get('desktop.call')!;
  const described = JSON.stringify(describeOperationDefinition(operation));
  for (const tool of catalog) {
    expect(described).toContain(`"const":"${tool.name}"`);
    expect(described).toContain(tool.description);
  }
  expect(described).toContain('"window_id"');
  expect(described).toContain('"filename"');
  expect(described).toContain('shift+8');
  expect(described).toMatch(/Unknown keys? (?:names? )?return driver_error/);
});

test('input cannot impersonate a different worker or choose a workspace', async () => {
  for (const field of [{ worker: 'other' }, { sessionId: 'other' }, { workDir: '/tmp/other' }]) {
    expect(await call(caller, { ...input, ...field })).toMatchObject({
      kind: 'failed',
      code: 'invalid_input',
    });
  }
  expect(requests).toHaveLength(0);
  expect(planSessionDoorCall({ sender: 'worker-a', name: 'desktop.call', input })).toHaveProperty(
    'reason'
  );
});

test('host refusal and a sent driver error each produce one truthful audit row', async () => {
  reason = 'app_action_not_authorized';
  dispatched = false;
  expect(await call()).toMatchObject({ kind: 'completed', value: { reason, dispatched: false } });
  reason = 'driver call timed out';
  dispatched = true;
  expect(await call()).toMatchObject({ kind: 'completed', value: { reason, dispatched: true } });
  expect(audit().map((row) => JSON.parse(row.params_summary))).toEqual([
    expect.objectContaining({ reason: 'app_action_not_authorized', dispatched: false }),
    expect.objectContaining({ reason: 'driver call timed out', dispatched: true }),
  ]);
  for (const row of audit()) expect(JSON.parse(row.params_summary)).not.toHaveProperty('arguments');
});

test('the pure decision refuses a missing binding or workspace', () => {
  const apps = '[{"bundleId":"org.example.app","name":"app"}]';
  const todo = { id: 'todo', worker: 'worker-a', title: 'Synthetic', named: '{}', apps, active: 1 };
  const facts = { todo, worker: 'worker-a', workDir: root };
  expect(decideDesktopCall(facts)).toEqual({
    value: { todo: 'todo', worker: 'worker-a', workDir: root, apps: ['org.example.app'] },
  });
  expect(decideDesktopCall({ ...facts, todo: null })).toHaveProperty(
    'reason.reason',
    'desktop_not_enabled'
  );
  expect(decideDesktopCall({ ...facts, workDir: null })).toHaveProperty(
    'reason.reason',
    'desktop_not_enabled'
  );
});

test('a session worktree is the dispatch working directory', async () => {
  worktree = join(root, 'worktree');
  expect(await call()).toMatchObject({ kind: 'completed', value: { dispatched: true } });
  expect(requests[0].workDir).toBe(worktree);
});

test('an uncorrelated host reply audits one unknown dispatch with the original call ID', async () => {
  mismatchedReply = true;
  expect(await call()).toMatchObject({ kind: 'failed', code: 'execution_failed' });
  expect(requests).toHaveLength(1);
  expect(audit()).toHaveLength(1);
  expect(JSON.parse(audit()[0].params_summary)).toEqual({
    todo: 'todo',
    session: 'worker-a',
    tool: 'click',
    callId: requests[0].callId,
    app: null,
    class: null,
    decision: 'unknown',
    reason: 'desktop_host_error',
    dispatched: 'unknown',
    error: 'Desktop host reply does not match this call.',
  });
});

const matterApps = () =>
  JSON.parse(
    (
      db.prepare("SELECT desktop_apps FROM neo_matters WHERE id='ask'").get() as {
        desktop_apps: string;
      }
    ).desktop_apps
  );

test('a host that looks for payment methods gets the matter and records a sighting once', async () => {
  features = ['paymentSeen'];
  await call();
  expect(requests[0]).toMatchObject({ matter: 'ask', paymentSeen: [] });
  expect(matterApps()[0].paymentSeen).toBeUndefined();
  body = { bundle_id: 'ORG.EXAMPLE.APP', payment_seen: true };
  await call();
  expect(matterApps()).toEqual([
    { bundleId: 'org.example.app', name: 'app', seen: 'all', paymentSeen: true },
  ]);
  await call();
  expect(requests[2]).toMatchObject({ matter: 'ask', paymentSeen: ['org.example.app'] });
});

test('a host that does not look for payment methods gets no new fields and records nothing', async () => {
  body = { payment_seen: true };
  await call();
  expect(requests[0]).not.toHaveProperty('matter');
  expect(requests[0]).not.toHaveProperty('paymentSeen');
  expect(matterApps()[0].paymentSeen).toBeUndefined();
});

test('a failed sighting write still returns the dispatched input and its audit', async () => {
  features = ['paymentSeen'];
  body = { payment_seen: true };
  const entries: unknown[] = [];
  const reply = await dispatchAuditedDesktopCall(
    root,
    {
      worker: 'worker-a',
      workDir: root,
      apps: ['org.example.app'],
      todo: 'todo',
      todos: ['todo'],
      tool: 'click',
      arguments: { pid: 123, window_id: 7 },
      payment: {
        matter: 'ask',
        seen: [],
        record: () => Promise.reject(new Error('write lane closed')),
      },
    },
    (entry) => {
      entries.push(entry);
    }
  );
  expect(reply).toMatchObject({ dispatched: true, payment_seen: true });
  expect(entries).toHaveLength(1);
});

test('a call that reached the host counts as a sighting when its features cannot be read', async () => {
  features = null;
  await call();
  expect(requests[0]).not.toHaveProperty('matter');
  expect(matterApps()[0].paymentSeen).toBe(true);
});

test('a lost reply after the call reached the host counts as a sighting', async () => {
  features = ['paymentSeen'];
  malformedReply = 'lost';
  expect(await call()).toMatchObject({ kind: 'failed' });
  expect(matterApps()[0].paymentSeen).toBe(true);
});

test('a malformed host reply does not leak reply bytes into the audit or tool error', async () => {
  malformedReply = 'synthetic private window text';
  const response = await call();
  expect(response).toEqual({
    kind: 'failed',
    code: 'execution_failed',
    message: 'Invalid desktop host reply.',
  });
  expect(audit()).toHaveLength(1);
  expect(JSON.parse(audit()[0].params_summary)).toMatchObject({
    callId: requests[0].callId,
    dispatched: 'unknown',
    error: 'Invalid desktop host reply.',
  });
});

test.each(['clipboard_status', 'clipboard_clear', 'clipboard_save'])(
  'a refused %s keeps the host message for the worker',
  async (tool) => {
    reason = 'locked_use_paused';
    dispatched = false;
    body = { content: [{ type: 'text', text: 'Locked Use is paused for 3 more minutes.' }] };
    const reply = await dispatchAuditedDesktopCall(
      root,
      {
        worker: 'worker-a',
        workDir: root,
        apps: ['org.example.app'],
        todo: 'todo',
        todos: ['todo'],
        tool,
        arguments: { pid: 123 },
      },
      () => {}
    );
    expect(reply).toMatchObject({ reason: 'locked_use_paused', content: body.content });
  }
);

test('a host with the commitment gate gets the stated effect and the audit keeps the card without the label', async () => {
  features = ['commitmentGate'];
  reason = 'action_needs_card';
  dispatched = false;
  body = { commitment: { card: 'unclear', label: 'confirm not-a-real-key-0000' } };
  const result = await call(caller, { ...input, effect: 'continue' });
  expect(result).toMatchObject({ kind: 'completed', value: { reason } });
  expect(result).toHaveProperty('value.commitment', { card: 'unclear' });
  expect(requests[0]).toMatchObject({ effect: 'continue' });
  const entry = JSON.parse(audit()[0].params_summary);
  expect(entry.effect).toBe('continue');
  expect(entry.commitment).toEqual({ card: 'unclear' });
  features = [];
  await call(caller, { ...input, effect: 'continue' });
  expect(requests[1]).not.toHaveProperty('effect');
});

test('a whole-task matter sends its browser sites as the task grant only to a host that lists it', async () => {
  const chrome = { bundleId: 'com.google.Chrome', name: 'Chrome', seen: 'all' };
  const app = { bundleId: 'org.example.app', name: 'app', seen: 'all' };
  const setApps = (apps: object[]) =>
    db.prepare("UPDATE neo_matters SET desktop_apps = ? WHERE id='ask'").run(JSON.stringify(apps));
  features = ['taskGrant'];
  await call();
  expect(requests[0]).not.toHaveProperty('taskGrant');
  setApps([app, { ...chrome, sites: ['https://shop.example'] }]);
  await call();
  expect(requests[1]).not.toHaveProperty('taskGrant');
  setApps([
    { ...app, inputs: 'task' },
    { ...chrome, inputs: 'task', sites: ['https://shop.example'] },
  ]);
  await call();
  expect(requests[2].taskGrant).toEqual({ 'com.google.Chrome': ['https://shop.example'] });
  setApps([{ ...app, inputs: 'task' }]);
  await call();
  expect(requests[3].taskGrant).toEqual({});
  features = [];
  await call();
  expect(requests[4]).not.toHaveProperty('taskGrant');
});

test('a host that does not know card kinds is told nothing was sent', async () => {
  hostError = 'unknown field `cardKind`, expected one of `action`, `worker`';
  expect(await call()).toMatchObject({
    kind: 'completed',
    value: { reason: 'desktop_update_required', dispatched: false },
  });
});

const windows = process.platform === 'win32';
const field = {
  role: windows ? 'Edit' : 'AXTextField',
  label: 'Reference',
  enabled: true,
  value: '',
  element_token: 's00000001:1',
  is_password: false,
};
const target = { pid: 123, window_id: 7, ui_tree_revision: 5, element_token: field.element_token };
function observeForm(overrides: Record<string, unknown> = {}) {
  const turn = new DesktopTurn({ worker: 'worker-a', todo: 'todo' });
  body = {
    structuredContent: {
      pid: 123,
      window_id: 7,
      ui_tree_revision: 5,
      ...(windows && { tree_markdown: 'field', elements_complete: true }),
      elements: [field],
      ...overrides,
    },
  };
  return {
    turn,
    element_token: field.element_token,
    view: turn.formView(registry(), { ...caller, desktopTurn: turn }, 123, 7),
  };
}

test('one field edit consumes a window observation and keeps the original revision', async () => {
  const { view, element_token } = observeForm();
  const v = await view;
  expect(v).not.toBeNull();
  expect(requests[0]).toMatchObject({
    tool: 'get_window_state',
    arguments: { tree_format: windows ? 'both' : 'elements', include_screenshot: false },
  });
  expect(await v!.propose(element_token, 'X1')).toMatchObject({ dispatched: true });
  expect(await v!.propose(element_token, 'X1')).toBeNull();
  expect(requests[1]).toMatchObject({
    tool: windows ? 'type_text' : 'set_value',
    arguments: { ...target, [windows ? 'text' : 'value']: 'X1' },
  });
  expect(audit()).toHaveLength(2);
});

test('worker reads on a form turn keep their original capture options', async () => {
  const { turn, view } = observeForm();
  expect(await view).not.toBeNull();
  const args = { pid: 123, window_id: 7, capture_mode: 'ax' };
  await call({ ...caller, desktopTurn: turn }, { tool: 'get_window_state', args });
  expect(requests[1].arguments).toMatchObject(args);
  expect(requests[1].arguments).not.toHaveProperty('tree_format');
  expect(requests[1].arguments).not.toHaveProperty('include_screenshot');
});

test('form input cannot follow a worker into a different todo', async () => {
  const { view, element_token } = observeForm();
  const v = await view;
  db.exec("UPDATE neo_todos SET id='other';UPDATE neo_todo_sessions SET todo_id='other'");
  expect(await v!.propose(element_token, 'X1')).toBeNull();
  expect(requests).toHaveLength(1);
});

test('a cancelled form turn never dispatches its proposed edit', async () => {
  const { view, turn, element_token } = observeForm();
  const v = await view;
  turn.stopped = true;
  expect(await v!.propose(element_token, 'X1')).toBeNull();
  expect(requests).toHaveLength(1);
});

test.each([
  { pid: 124 },
  { window_id: 8 },
  { truncated: true },
  { ui_tree_revision: undefined },
  { depth_truncated: true },
  { observations_truncated: true },
  { degraded_reason: 'partial' },
  { degraded: true },
  { nodes_pending: 1 },
  ...(windows ? [{ tree_markdown: undefined }, { elements_complete: false }] : []),
])('rejects unusable form observation %j', async (patch) => {
  expect(await observeForm(patch).view).toBeNull();
});

test('missing, occupied, ambiguous and secure values are ineligible', async () => {
  for (const patch of [
    { value: undefined },
    { value: 'old' },
    ...(windows
      ? [{ is_password: true }, { is_password: undefined }, { in_web_content: true }]
      : []),
    { subrole: 'AXSecureTextField' },
    { enabled: false },
    {},
  ]) {
    const elements = Object.keys(patch).length ? [{ ...field, ...patch }] : [field, field];
    const { view, element_token } = observeForm({ elements });
    expect(await (await view)!.propose(element_token, 'X1')).toBeNull();
  }
  expect(requests.every((r) => r.tool === 'get_window_state')).toBe(true);
});

test('focus spends the token before the edit can use it', async () => {
  const { view, element_token } = observeForm();
  const v = await view;
  expect(await v!.focus(element_token)).toMatchObject({ dispatched: true });
  expect(await v!.propose(element_token, 'X1')).toBeNull();
  expect(requests[1]).toMatchObject({
    tool: 'click',
    arguments: target,
  });
  expect(requests).toHaveLength(2);
});

const planner = { provider: 'local', model: 'small' };
const view = {
  reads: [['source', 'Reference', 'sample']],
  targets: [JSON.stringify(['form', field.label, null])],
  completed: [],
  reason: 'start',
};
const planned = { kind: 'plan', model: planner, view };
const edit = { element_token: field.element_token, value: 'X1' };
const proposal = { kind: 'propose', window: 'form', name: 'set_value', arguments: edit };
const planningInput = {
  primary: planner,
  windows: [
    { id: 'source', elements: [{ role: 'AXCell', label: 'Reference', value: 'sample' }] },
    { id: 'form', writable: true, elements: [{ ...field, role: 'AXTextField' }] },
  ],
  plan: { writes: [{ target: JSON.stringify(['form', field.label, null]), value: 'X1' }] },
};
function planningTurn() {
  const turn = new DesktopTurn({ worker: 'worker-a', todo: 'todo' });
  const identity = { ...caller, desktopTurn: turn };
  const plan = (args: Record<string, unknown>) => turn.planForm(root, identity, args);
  return { turn, identity, plan };
}

test('only the host can ask the bound worker for a plan without dispatching input', async () => {
  const { plan } = planningTurn();
  for (const result of [planned, proposal]) {
    malformedReply = JSON.stringify({ ok: true, result });
    expect(await plan(planningInput)).toEqual(result);
  }
  const verified = { kind: 'readback_ok', count: 1 };
  malformedReply = JSON.stringify({ ok: true, result: verified });
  const filled = { ...field, role: 'AXTextField', value: 'X1' };
  const windows = [{ id: 'form', writable: true, elements: [filled] }];
  const completed = planningInput.plan.writes;
  expect(await plan({ windows, failure: 'verify', completed })).toEqual(verified);
  expect(requests).toHaveLength(3);
  expect(requests[0]).toEqual({ action: 'planForm', worker: 'worker-a', arguments: planningInput });
  expect(requests.every((r) => r.action === 'planForm')).toBe(true);
});

test('planning refuses changed callers and oversized frames before contacting the host', async () => {
  const { identity, plan } = planningTurn();
  expect(await plan({ text: 'x'.repeat(1 << 20) })).toHaveProperty('error');
  identity.sessionId = 'worker-b';
  expect(await plan(planningInput)).toHaveProperty('error');
  expect(requests).toHaveLength(0);
});

test('a stopped turn discards a pending plan', async () => {
  const { turn, plan } = planningTurn();
  malformedReply = JSON.stringify({ ok: true, result: planned });
  const answer = plan(planningInput);
  turn.stopped = true;
  expect(await answer).toEqual({ error: 'turn_stopped' });
});

test('planning fails closed on mismatched proposals and unsupported drivers', async () => {
  const { plan } = planningTurn();
  for (const result of [
    { ...planned, view: { ...planned.view, reads: [] } },
    { ...planned, view: { ...planned.view, targets: ['unknown'] } },
    { ...planned, view: { ...planned.view, completed: planningInput.plan.writes } },
    { ...planned, model: { ...planner, provider: 'other' } },
    { ...proposal, name: 'click' },
    { ...proposal, window: 'other' },
    { ...proposal, arguments: { ...proposal.arguments, value: 'Y2' } },
    { ...proposal, arguments: { ...proposal.arguments, element_token: 's00000001:2' } },
    { kind: 'readback_ok', count: 1 },
  ]) {
    malformedReply = JSON.stringify({ ok: true, result });
    expect(await plan(planningInput)).toHaveProperty('error');
  }
  malformedReply = JSON.stringify({ ok: true, result: proposal });
  for (const windows of [undefined, {}, [null], [{ id: 'form', writable: true, elements: {} }]]) {
    expect(await plan({ ...planningInput, windows })).toEqual({ error: 'planner_mismatch' });
  }
  expect(await plan({ primary: planner })).toEqual({ error: 'planner_mismatch' });
  const windows = [{ id: 'form', writable: true, elements: [{ role: 'AXTextField', label: 42 }] }];
  expect(await plan({ ...planningInput, windows })).toEqual({ error: 'planner_mismatch' });
  malformedReply = 'invalid';
  expect(await plan(planningInput)).toEqual({ error: 'planner_rejected' });
  malformedReply = null;
  hostError = 'Unknown Desktop control action';
  expect(await plan(planningInput)).toHaveProperty('error');
});

test('ordinary desktop turns cannot send form data to the planner', async () => {
  const turn = new DesktopTurn();
  const identity = { ...caller, desktopTurn: turn };
  expect(await turn.planForm(root, identity, planningInput)).toEqual({ error: 'turn_stopped' });
  expect(requests).toHaveLength(0);
});

const scopedTest = test.skipIf(windows);
function scopedForm(patch = {}) {
  const args = { pid: 123, window_id: 7, capture_mode: 'ax' };
  const grant = JSON.stringify({
    worker: 'worker-a',
    todo: 'todo',
    bundle: 'org.example.app',
    pid: 123,
    window_id: 7,
    ...patch,
  });
  const turn = DesktopTurn.forSession('worker-a', 'desktop', planner, grant);
  const input = { tool: 'get_window_state', args };
  const elements = [field, { ...field, element_token: 's00000001:2', value: 'occupied' }];
  body = { structuredContent: { ...args, ui_tree_revision: 5, elements, tree_markdown: 'form' } };
  const handler = createOperationMcpHandler(registry(), () => ({ ...caller, desktopTurn: turn }));
  return { turn, read: () => handler({ name: 'desktop.call', input }) };
}
const formPlan = {
  ...planned,
  view: { ...view, reads: [], targets: [JSON.stringify(['7', field.label, null])] },
};
scopedTest(
  'granted observations yield hints without sending input or occupied values',
  async () => {
    const { read } = scopedForm();
    onPlan = () => formPlan;
    const result = await read();
    expect(result.content).toContainEqual({
      type: 'text',
      text: 'Empty fields in this revision: ' + field.element_token,
    });
    expect(requests.map((r) => r.action)).toEqual(['dispatch', 'planForm']);
    expect(requests[0].arguments).toMatchObject({ tree_format: 'both' });
    expect(JSON.stringify(requests[1])).not.toContain('occupied');
    expect(audit()).toHaveLength(1);
  }
);
scopedTest('other tasks and windows keep ordinary reads', async () => {
  for (const patch of [{ worker: 'other' }, { todo: 'other' }, { pid: 456 }, { window_id: 9 }]) {
    await scopedForm(patch).read();
  }
  expect(requests).toHaveLength(4);
  for (const r of requests) expect(r.arguments).not.toHaveProperty('tree_format');
});
scopedTest('wrong bundle, refused or incomplete observations never reach planning', async () => {
  await scopedForm({ bundle: 'other' }).read();
  const { read } = scopedForm();
  body.structuredContent = { ...(body.structuredContent as object), truncated: true };
  await read();
  reason = 'turn_stopped';
  await scopedForm().read();
  expect(requests.map((r) => r.action)).toEqual(['dispatch', 'dispatch', 'dispatch']);
});
scopedTest('unavailable planner and cancelled or ended tasks cannot offer hints', async () => {
  const { turn, read } = scopedForm();
  const unavailable = await read();
  expect(unavailable.content).toHaveLength(1);
  expect(JSON.parse(unavailable.content[0].text)).toMatchObject({
    ok: true,
    structuredContent: { tree_markdown: 'form' },
  });
  onPlan = () => {
    turn.stopped = true;
    return formPlan;
  };
  expect((await read()).content).toHaveLength(1);
  onPlan = () => {
    db.exec("UPDATE neo_todos SET state='done'");
    return formPlan;
  };
  expect((await scopedForm().read()).content).toHaveLength(1);
  expect(requests.filter((r) => r.action === 'planForm')).toHaveLength(3);
});

test('a desktop worker says what remains of its own todo through report', async () => {
  const sent: unknown[] = [];
  const tools = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>();
  registerOperationMcpTools(
    (name, _description, _schema, call) => tools.set(name, call as never),
    createOperationRegistry([
      defineOperation({
        name: 'message.send',
        description: 'send',
        inputSchema: z.looseObject({}),
        resultSchema: z.object({ kind: z.literal('accepted') }),
        policy: { safetyClass: 'mutate', roles: ['direct_task_worker'] },
        execute: async (input) => {
          sent.push(input);
          return { kind: 'accepted' as const };
        },
      }),
    ]),
    () => ({ sessionId: 'worker', role: 'direct_task_worker' }),
    undefined,
    'desktop',
    () => ({ to: 'neo:owner', todoId: 'todo' })
  );
  await tools.get('report')!({ kind: 'done', text: 'Signed in', remaining: [] });
  expect(sent).toEqual([
    {
      to: 'neo:owner',
      kind: 'done',
      text: 'Signed in',
      remaining: { todoId: 'todo', items: [] },
    },
  ]);
});
