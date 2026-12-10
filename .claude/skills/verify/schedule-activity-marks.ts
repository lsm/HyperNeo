import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { CLIENT_EVENT_SCHEMAS } from '../../../packages/daemon/src/lib/operations/client-event-schemas.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

type Published = ReturnType<(typeof CLIENT_EVENT_SCHEMAS)['work.activity']['parse']>;
type Page = { cursor: string; marks?: Published['marks']; markKinds?: string[] };

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true }, verbose: false });
const target = { adapter: 'hyperneo', id: '10000000-0000-4000-8000-000000012801' };
const published: Published[] = [];
const until = async (check: () => boolean, label: string) => {
  const deadline = Date.now() + 15000;
  while (!check() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
  assert(check(), label);
};
const authorization = `Bearer ${await readLocalCredential()}`;
const transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: (url) => new WebSocket(url, { headers: { authorization } } as unknown as string[]) });
try {
  assert(![8399, 8499].includes(app.server.port));
  await app.spaceRuntimeService.ready();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  hub.onEvent('work.activity', (data) => published.push(CLIENT_EVENT_SCHEMAS['work.activity'].parse(data)));
  await hub.request('channel.join', { channel: 'work.activity' });
  const invoke = <T>(name: string, input: object) => hub.request<T>('operation.invoke', { name, input });
  const baseline = await invoke<Page>('work.activity.read', { marks: true });
  assert.deepEqual(baseline.markKinds, ['desktop', 'goal', 'schedule']);

  let cursor = baseline.cursor;
  const steps: { action: string; marks: Published['marks'] }[] = [];
  const step = async (action: string, input: object) => {
    const result = await invoke<{ ok: boolean; schedule: { id: string } }>(`schedule.session.${action}`, input);
    assert.equal(result.ok, true, `${action}: ${JSON.stringify(result)}`);
    const id = result.schedule.id;
    const live = () => published.flatMap((page) => page.marks ?? []).filter((mark) => mark.kind === 'schedule.changed' && mark.scheduleId === id);
    await until(() => live().length > steps.length, `${action} publishes schedule.changed`);
    const page = await invoke<Page>('work.activity.read', { cursor, marks: true });
    cursor = page.cursor;
    assert.deepEqual(page.marks?.map((mark) => ({ ...mark, at: 0 })), [{ kind: 'schedule.changed', at: 0, scheduleId: id, target }], action);
    steps.push({ action, marks: page.marks });
    return id;
  };
  const scheduleId = await step('create', { target, cadence: { kind: 'every', everyMs: 3_600_000 }, note: 'Schedule mark proof' });
  for (const action of ['pause', 'resume', 'delete']) await step(action, { scheduleId });
  const left = await invoke<{ schedules: unknown[] }>('schedule.session.list', { target });
  assert.deepEqual(left.schedules, []);
  writeFileSync(join(run, 'evidence/observed.json'), `${JSON.stringify({ baseline, steps, published }, null, 2)}\n`);
  console.log(`PASS: ${steps.map((s) => s.action).join(', ')} each published and read back one schedule.changed mark; markKinds ${JSON.stringify(baseline.markKinds)}`);
} finally {
  await transport.close();
  await app.cleanup();
}
