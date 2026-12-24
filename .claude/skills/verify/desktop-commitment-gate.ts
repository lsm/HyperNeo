import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NeoQuestionAction } from '../../../packages/shared/src/types/neo-ask.ts';
import { readDesktopAppBuild } from '../../../packages/daemon/src/lib/desktop/app-build.ts';
import { dispatchAuditedDesktopCall } from '../../../packages/daemon/src/lib/desktop/call-audit.ts';
import { desktopPayment } from '../../../packages/daemon/src/lib/desktop/opt-in.ts';
import {
  prepareWorkerAction,
  readWorkerActionSnapshot,
} from '../../../packages/daemon/src/lib/desktop/worker-action.ts';

const [dataDir, pid, windowId] = process.argv.slice(2);
assert.equal(dataDir, process.env.HOME);
assert.match(dataDir, /\/dh-[^/]+$/);
assert.equal(process.env.NODE_ENV, 'test');
writeFileSync(
  join(dataDir, 'runtime.json'),
  JSON.stringify({ pid: process.pid, startedAt: Date.now() })
);

const app = 'com.apple.finder';
const work = join(dataDir, 'work');
const window = { pid: Number(pid), window_id: Number(windowId) };
const page = (change: string) => writeFileSync(join(work, 'click-revision'), change);
const apps = JSON.stringify([{ bundleId: app, name: 'Finder', seen: 'all' }]);
const audits: string[] = [];
const recordAudit = async (entry: { paramsSummary?: string | null }) => {
  audits.push(entry.paramsSummary ?? '');
};
const scope = {
  todo: { id: 'todo', worker: 'worker-a', title: 'Fixture', named: null, active: 1, matter: 'm1', apps, askApps: apps },
  workDir: work,
  liveTodos: ['todo'],
  dataDir,
  humanPays: false,
  recordAudit,
  recordPaymentSeen: async () => {},
};
const plan = {
  site: 'https://example.org',
  steps: [{ tool: 'click', label: 'Confirm', page: 'Fixture', leadsTo: 'Details' }],
};
const fakeKey = 'not-a-real-key-0000';
let sent = 0;
let refused = 0;

const build = await readDesktopAppBuild(dataDir);
assert(build?.features.includes('commitmentGate'), JSON.stringify(build));

async function press(name: string, effect: 'continue' | 'payment' | undefined, card: string | null) {
  const reply = await dispatchAuditedDesktopCall(
    dataDir,
    {
      worker: 'worker-a',
      workDir: work,
      apps: [app],
      todo: 'todo',
      todos: ['todo'],
      tool: 'click',
      arguments: { ...window, element_token: 's00000001:0', session: 'worker' },
      effect,
      payment: desktopPayment(scope.todo, scope.recordPaymentSeen),
    },
    recordAudit
  );
  assert.equal(reply.dispatched, false, `${name}: ${JSON.stringify(reply)}`);
  assert.equal(reply.reason, 'action_needs_card', name);
  assert.equal(reply.commitment?.card, card, `${name}: ${JSON.stringify(reply.commitment)}`);
  const audit = JSON.parse(audits.at(-1) ?? '{}');
  assert.equal(audit.effect, effect, name);
  assert.equal(audit.commitment.card, card, name);
  refused++;
  assert(!`${audits.at(-1)}${JSON.stringify(reply)}`.toLowerCase().includes(fakeKey), `${name}: label kept`);
  console.log(`${name}: needs ${card}`);
}

async function approve(name: string, kind: 'unclear' | 'account' | 'step', change: string, reason: string | null) {
  page('');
  const tree = { ui_tree_revision: 1, element_token: 's00000001:0' };
  const action = {
    kind,
    app,
    summary: 'Confirm the booking',
    call: { tool: 'click', args: { ...window, ...tree } },
    ...(kind === 'step' && { plan }),
  } as NeoQuestionAction;
  const read = await readWorkerActionSnapshot(action, scope);
  assert(typeof read !== 'string' && 'token' in read, `${name}: ${JSON.stringify(read)}`);
  page(change);
  const prepared = await prepareWorkerAction(
    { ...action, snapshot: read.snapshot },
    `card-${name}`,
    Date.now() + 60000,
    async () => scope
  );
  const outcome = JSON.stringify((await prepared.perform?.()) ?? prepared);
  if (reason) assert(outcome.includes(reason) && !outcome.includes('"dispatched":true'), `${name}: ${outcome}`);
  else assert(outcome.includes('"dispatched":true') && outcome.includes('"effect":"confirmed"'), `${name}: ${outcome}`);
  if (reason) refused++;
  else sent++;
  console.log(`${name}: ${reason ? `not sent (${reason})` : 'sent'}`);
}

page('');
writeFileSync(join(work, 'button-label'), `Confirm ${fakeKey.toUpperCase()}`);
await press('a button that shows a key', 'continue', 'step');
rmSync(join(work, 'button-label'));
await press('Confirm without a stated effect', undefined, 'step');
await press('Confirm before a payment method', 'continue', 'step');
await press('Confirm stated as payment', 'payment', 'payment');
writeFileSync(join(work, 'payment-page'), '');
writeFileSync(join(work, 'payment-choices'), '');
await press('Confirm beside a saved card', 'continue', 'unclear');
await approve('an approved unclear card', 'unclear', '', null);
await approve('other text changed after approval', 'unclear', 'context', null);
await approve('the amount changed after approval', 'unclear', 'amount', 'payment_changed');
await approve('a step card on that button', 'step', '', 'action_needs_card');
await approve('an account card states its effect', 'account', '', null);
const left = await readWorkerActionSnapshot(
  { kind: 'unclear', app, summary: 'x', call: { tool: 'click', args: window } } as NeoQuestionAction,
  { ...scope, humanPays: true }
);
assert.equal(left, 'payment_left_to_human: the human presses this button');
console.log('the human pays: no card');
for (const name of ['payment-page', 'payment-choices']) rmSync(join(work, name));
await press('a later page without the saved card', 'continue', 'unclear');
console.log(`sent=${sent} refused=${refused}`);
