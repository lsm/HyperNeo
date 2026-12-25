import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NeoQuestionAction } from '../../../packages/shared/src/types/neo-ask.ts';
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
const scope = { dataDir, workDir, todo, liveTodos: [todo.id], humanPays: false, recordAudit: async () => {} };
const plan = { site: 'https://example.org', steps: [{ tool: 'click', label: 'Confirm', page: 'Fixture', leadsTo: 'Done' }] };
writeFileSync(join(dataDir, 'runtime.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
const button = { role: 'AXButton', label: 'Confirm', walk_order: 1, element_token: 's00000001:0', frame: { x: 110, y: 70, w: 80, h: 30 } };
const guardRead = { window_title: 'Fixture', pid: Number(pid), window_id: Number(windowId), located: 1, elements: [button] };
writeFileSync(join(workDir, 'approval.json'), JSON.stringify(guardRead));

type Snapshot = Extract<NonNullable<NeoQuestionAction['snapshot']>, { window: string }>;
const earlier = (from: string, to: string) => (snapshot: Snapshot) =>
  JSON.parse(JSON.stringify(snapshot).replaceAll(from, to)) as Snapshot;
const cases = [
  ['text elsewhere differed when the card was made', earlier('Original', 'Earlier'), '', true, true],
  ['text elsewhere changes before the press', undefined, 'context', true, true],
  ['a field value changes before the press', undefined, 'value', true, false],
  ['the booking time differed when the card was made', earlier('Tue 10:00', 'Mon 08:00'), '', false, false],
  ['the booking time changes before the press', undefined, 'section', false, false],
] as const;

let sent = 0;
let refused = 0;
for (const twins of [false, true]) {
  if (twins) writeFileSync(join(workDir, 'twin-button'), '');
  for (const kind of ['step', 'account', 'delete'] as const) {
    for (const [name, card, change, stepSends, valueSends] of cases) {
      writeFileSync(join(workDir, 'click-revision'), '');
      const args = { pid: Number(pid), window_id: Number(windowId), ui_tree_revision: 1, element_token: 's00000001:0' };
      const action = {
        kind,
        app,
        summary: 'Confirm fixture',
        call: { tool: 'click', args },
        ...(kind === 'step' && { plan }),
      } as NeoQuestionAction;
      const initial = await readWorkerActionSnapshot(action, scope);
      assert(typeof initial !== 'string' && 'token' in initial, JSON.stringify(initial));
      const snapshot = card ? card(initial.snapshot) : initial.snapshot;
      writeFileSync(join(workDir, 'click-revision'), change);
      const approved = await prepareWorkerAction({ ...action, snapshot }, 'card', Date.now() + 600000, async () => scope);
      const result = approved.perform ? await approved.perform() : { dispatched: false, reason: approved.refused };
      const expected = kind === 'step' ? stepSends : valueSends;
      assert.equal(result.dispatched, expected, `${kind}: ${name}: ${JSON.stringify(result)}`);
      console.log(`${twins ? 'two buttons, ' : ''}${kind}: ${name}: ${expected ? 'sent' : `not sent (${result.reason})`}`);
      if (expected) sent++;
      else refused++;
    }
  }
}
console.log(`sent=${sent} refused=${refused}`);
