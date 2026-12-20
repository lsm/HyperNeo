import { afterEach, beforeEach, expect, test } from 'vitest';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  desktopTodoEnds,
  endDesktopTodos,
  endedDesktopTodos,
  noteDesktopTodoSent,
  type DesktopTodoEnds,
} from '../../../../src/lib/desktop/end-todos.ts';
import { dispatchDesktopCall } from '../../../../src/lib/desktop/host-dispatch.ts';
import type { DesktopTodoRow } from '../../../../src/lib/desktop/opt-in.ts';

let root: string;
let server: Server;
let requests: Record<string, unknown>[];
let features: string[];
let onEnd: () => void;
let ends: DesktopTodoEnds;

const row = (id: string): DesktopTodoRow => ({
  worker: `worker-${id}`,
  id,
  title: id,
  named: '{}',
  apps: '[{"bundleId":"org.example.app","name":"app"}]',
  askApps: '[{"bundleId":"org.example.app","name":"app","seen":"all"}]',
  active: 1,
});
const end = (live: string[]) =>
  endDesktopTodos(
    ends,
    async () => live.map(row),
    () => ({ status: 'active' }),
    root
  );
const ended = () => requests.filter((request) => request.action === 'endTodos');

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'desktop-end-todos-'));
  await mkdir(join(root, 'desktop'));
  requests = [];
  features = ['endTodos'];
  onEnd = () => {};
  ends = { sent: new Map(), ended: new Set(), next: 0, synced: false };
  server = createServer((socket) => {
    socket.once('data', (chunk) => {
      const request = JSON.parse(chunk.toString());
      requests.push(request);
      if (request.action === 'endTodos') onEnd();
      const result =
        request.action === 'build'
          ? { version: '1.0.0', commit: 'a'.repeat(40), features }
          : request.action === 'endTodos'
            ? { ended: request.ended.length, stopped: 0 }
            : {
                call_id: request.callId,
                bundle_id: null,
                class: null,
                decision: 'refused',
                reason: 'turn_stopped',
                dispatched: false,
              };
      socket.end(`${JSON.stringify({ ok: true, result })}\n`);
    });
  });
  server.listen(join(root, 'desktop/control.sock'));
  await once(server, 'listening');
});

afterEach(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  await rm(root, { recursive: true, force: true });
});

test('endedDesktopTodos ends the sent todos that are no longer live', () => {
  expect(
    endedDesktopTodos(
      [
        ['a', 1],
        ['b', 2],
      ],
      [],
      true,
      ['a']
    )
  ).toEqual({
    ended: [['b', 2]],
    send: true,
    live: ['a'],
  });
  expect(endedDesktopTodos([['a', 1]], ['c'], true, ['a']).send).toBe(false);
  expect(endedDesktopTodos([], ['c'], true, ['c']).send).toBe(true);
  expect(endedDesktopTodos([], [], false, []).send).toBe(true);
});

test('the daemon tells the host which todos ended, once confirmed, and when one is live again', async () => {
  noteDesktopTodoSent('a', ends);
  noteDesktopTodoSent('b', ends);
  expect(await end(['a', 'b'])).toEqual([]);
  expect(await end(['a'])).toEqual(['b']);
  expect(await end(['a'])).toEqual([]);
  expect(await end(['a', 'b'])).toEqual([]);
  expect(await end(['a', 'b'])).toEqual([]);
  expect(ended().map(({ ended, todos }) => ({ ended, todos }))).toEqual([
    { ended: [], todos: ['a', 'b'] },
    { ended: ['b'], todos: ['a'] },
    { ended: [], todos: ['a', 'b'] },
  ]);
  expect([...ends.sent.keys()]).toEqual(['a']);
  expect([...ends.ended]).toEqual([]);
});

test('an unconfirmed end is sent again, and an older host is not asked', async () => {
  noteDesktopTodoSent('b', ends);
  features = [];
  expect(await end([])).toEqual([]);
  expect(ended()).toEqual([]);
  features = ['endTodos'];
  expect(await end([])).toEqual(['b']);
  expect(ended().map(({ ended }) => ended)).toEqual([['b']]);
});

test('a call sent while its end is on the way is ended again later', async () => {
  noteDesktopTodoSent('b', ends);
  onEnd = () => noteDesktopTodoSent('b', ends);
  expect(await end([])).toEqual(['b']);
  expect([...ends.sent.keys()]).toEqual(['b']);
  onEnd = () => {};
  expect(await end([])).toEqual(['b']);
  expect([...ends.sent.keys()]).toEqual([]);
});

test('the shared dispatch function records the todo of each call it sends', async () => {
  desktopTodoEnds.sent.clear();
  await dispatchDesktopCall(root, {
    worker: 'worker-a',
    workDir: root,
    apps: ['org.example.app'],
    todo: 'todo-a',
    todos: ['todo-a'],
    tool: 'click',
    arguments: {},
    callId: 'call',
  });
  expect([...desktopTodoEnds.sent.keys()]).toEqual(['todo-a']);
});
