import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDesktopAppBuild } from '../../../packages/daemon/src/lib/desktop/app-build.ts';
import {
  desktopTodoEnds,
  endDesktopTodos,
  noteDesktopTodoSent,
} from '../../../packages/daemon/src/lib/desktop/end-todos.ts';
import { dispatchDesktopCall } from '../../../packages/daemon/src/lib/desktop/host-dispatch.ts';

const [dataDir, pid, windowId] = process.argv.slice(2);
assert.equal(dataDir, process.env.HOME);
assert.match(dataDir, /\/dh-[^/]+$/);
assert.equal(process.env.NODE_ENV, 'test');
writeFileSync(join(dataDir, 'runtime.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
const work = join(dataDir, 'work');
const todos = ['todo-worker-a', 'todo-worker-b', 'todo-worker-c'];

const build = await readDesktopAppBuild(dataDir);
assert(build?.features.includes('endTodos'), JSON.stringify(build));
console.log(`host features: ${build.features.join(',')}`);

const dispatch = (worker: string, callId: string, tool: string, args: object, extra: object = {}) => {
  noteDesktopTodoSent(`todo-${worker}`);
  return dispatchDesktopCall(dataDir, {
    worker,
    workDir: worker === 'worker-a' ? work : join(work, worker),
    apps: ['com.apple.finder', 'com.apple.dock'],
    todo: `todo-${worker}`,
    todos,
    tool,
    arguments: args,
    callId,
    ...extra,
  });
};
const press = (callId: string, extra: object = {}) =>
  dispatch('worker-b', callId, 'click', { pid: Number(pid), window_id: Number(windowId), x: 10, y: 10 }, extra);
const row = (id: string) => ({
  worker: id.replace('todo-', ''),
  id,
  title: id,
  named: '{}',
  apps: JSON.stringify([{ bundleId: 'com.apple.finder' }]),
  askApps: JSON.stringify([{ bundleId: 'com.apple.finder', seen: 'all' }]),
  active: 1,
});
const end = (live: string[]) =>
  endDesktopTodos(desktopTodoEnds, async () => live.map(row), () => ({ status: 'active' }), dataDir);
let stopped = 0;
const expectStopped = (name: string, reply: Awaited<ReturnType<typeof press>>) => {
  assert.equal(reply.reason, 'turn_stopped', `${name}: ${JSON.stringify(reply)}`);
  assert.equal(reply.dispatched, false, name);
  console.log(`${name}: not sent (${reply.reason})`);
  stopped++;
};

assert.equal((await dispatch('worker-a', 'hold', 'list_windows', {})).dispatched, true);
assert.equal((await press('queue')).reason, 'desktop_queued');
console.log('worker-a holds the only slot; worker-b waits in the host');

const waiting = press('waiting');
await new Promise((done) => setTimeout(done, 500));
assert.deepEqual(await end(['todo-worker-a', 'todo-worker-c']), ['todo-worker-b']);
console.log('the daemon ended todo-worker-b in the host');
expectStopped('the press that was waiting', await waiting);
expectStopped('a press sent with the live list from before the end', await press('late'));

assert.deepEqual(await end(todos), []);
assert.equal((await press('again')).reason, 'desktop_queued');
console.log('todo-worker-b live again: its press queues as before');

await assert.rejects(press('gave-up', { deadline: performance.now() + 500 }), /timed out/);
await new Promise((done) => setTimeout(done, 300));
const next = await dispatch('worker-c', 'next', 'list_windows', {}, { todos: todos.slice(1) });
assert.equal(next.dispatched, true, JSON.stringify(next));
console.log('a press whose daemon connection closed left the queue: worker-c took the slot');
stopped++;
assert.deepEqual(await end(['todo-worker-a', 'todo-worker-c']), ['todo-worker-b']);
console.log('todo-worker-b ended again before the host restarts');
console.log(`stopped=${stopped}`);
