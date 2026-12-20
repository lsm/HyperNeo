import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  prepareWorkerAction,
  readWorkerActionSnapshot,
} from '../../../packages/daemon/src/lib/desktop/worker-action.ts';

const [dataDir, pid, windowId] = process.argv.slice(2);
assert.equal(dataDir, process.env.HOME);
assert.match(dataDir, /\/dh-[^/]+$/);
assert.equal(process.env.NODE_ENV, 'test');
const workDir = join(dataDir, 'work');
const app = 'com.apple.finder';
const apps = JSON.stringify([{ bundleId: app, seen: 'all' }]);
const todo = { id: 'todo', worker: 'worker-a', title: 'Fixture', named: null, apps, askApps: apps, active: 1 };
const scope = { dataDir, workDir, todo, liveTodos: [todo.id], humanPays: false, recordAudit: async () => {}, recordPaymentSeen: async () => {} };
writeFileSync(join(dataDir, 'runtime.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));

for (const target of [{ element_token: 's00000001:0' }, { x: 60, y: 60 }]) {
  for (const change of ['target', 'context', '']) {
    writeFileSync(join(workDir, 'click-revision'), change);
    const args = { pid: Number(pid), window_id: Number(windowId), ui_tree_revision: 1, ...target };
    const action = { kind: 'send', app, summary: 'Confirm fixture', call: { tool: 'click', args } } as const;
    const initial = await readWorkerActionSnapshot(action, scope);
    assert(typeof initial !== 'string' && 'token' in initial, JSON.stringify(initial));
    const approved = await prepareWorkerAction({ ...action, snapshot: initial.snapshot }, 'card', Date.now() + 600000, async () => scope);
    assert(approved.perform, JSON.stringify(approved));
    const result = await approved.perform();
    assert.equal(result.reason, change ? 'stale_revision' : null);
    assert.equal(result.dispatched, !change);
    if (!change) assert.equal((result.structuredContent as { effect: string }).effect, 'confirmed');
  }
}
console.log('approved=2 refused=4');
