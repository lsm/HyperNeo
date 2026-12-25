import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { CLIENT_EVENT_SCHEMAS } from '../../../packages/daemon/src/lib/operations/client-event-schemas.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { markActivity } from '../../../packages/daemon/src/storage/repositories/activity-marks-worker.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

type Event = { kind: string; ref: { adapter: string; id: string }; text?: string; reportKind?: string; archived?: boolean; status?: string };
type Published = Omit<ReturnType<(typeof CLIENT_EVENT_SCHEMAS)['work.activity']['parse']>, 'events'> & {
  events: Event[];
};
type Page = Omit<Published, 'from'> & {
  next?: string; snapshot?: true; markKinds?: string[];
};

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true }, verbose: false });
const neo = 'neo:10000000-0000-4000-8000-000000012118';
const worker = '10000000-0000-4000-8000-000000012119';
const missing = '10000000-0000-4000-8000-00000000dead';
const db = () => app.db.getDatabase();
const until = async (check: () => boolean, label: string) => {
  const deadline = Date.now() + 15000;
  while (!check() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
  assert(check(), label);
};
const clients: WebSocketClientTransport[] = [];
const connect = async () => {
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const authorization = `Bearer ${await readLocalCredential()}`;
  const transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: (url) => new WebSocket(url, { headers: { authorization } } as unknown as string[]) });
  clients.push(transport);
  hub.registerTransport(transport);
  await transport.initialize();
  return hub;
};
const read = (hub: MessageHub, input: object) => hub.request<Page>('operation.invoke', { name: 'work.activity.read', input });
const published: Published[] = [];
const all = () => published.flatMap((page) => page.events);
try {
  assert(![8399, 8499].includes(app.server.port));
  await app.spaceRuntimeService.ready();
  const at = new Date().toISOString();
  for (const id of [neo, worker]) await app.db.createSession({ id, title: id === neo ? 'Activity Neo' : 'Activity worker', type: 'worker', workspacePath: run, createdAt: at, lastActiveAt: at, status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(db()).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  await until(() => !!db().prepare("SELECT 1 FROM work_sessions WHERE adapter = 'hyperneo' AND id = ?").get(worker), 'the worker session reaches work_sessions');
  await until(() => !!db().prepare('SELECT 1 FROM activity_marks WHERE kind = ? AND owner LIKE ?').get('schedule', `%${neo}%`), "Neo's memory review schedule is marked before the snapshot");

  const hub = await connect();
  hub.onEvent('work.activity', (data) => published.push(CLIENT_EVENT_SCHEMAS['work.activity'].parse(data)));
  await hub.request('channel.join', { channel: 'work.activity' });
  const snapshotPages: Page[] = [await read(hub, { limit: 1 })];
  const baseline = snapshotPages[0].cursor;

  const registry = app.sessionManager.getOperationRegistry();
  const report = await invokeOperation(registry, 'message.send', { to: neo, kind: 'done', text: 'Worker finished the activity proof' }, { source: 'internal', sessionId: worker });
  await until(() => all().some((event) => event.text === 'Worker finished the activity proof'), `message.send arrives on the channel: ${JSON.stringify(report)}`);
  const oldCursor = published.at(-1)!.cursor;

  const caller = { source: 'internal', role: 'neo', sessionId: neo } as const;
  const send = (id: string, message: string) => invokeOperation(registry, 'work.send', { ref: { adapter: 'hyperneo', id }, notice: true, message }, caller);
  const sends = { failed: await send(missing, 'Instruction to a missing worker'), delivered: await send(worker, 'Delivered activity instruction') };
  await until(() => all().some((event) => event.text === 'Delivered activity instruction'), `successful work.send arrives: ${JSON.stringify(sends)}`);
  await until(() => (db().prepare("SELECT count(*) AS n FROM work_delivery_inputs WHERE outcome IS NOT NULL").get() as { n: number }).n === 2, 'both sends settle');

  const archived = await hub.request<{ success: boolean }>('session.archive', { sessionId: worker });
  await until(() => all().some((event) => event.kind === 'work.state' && event.ref.id === worker && event.archived === true), `archive arrives: ${JSON.stringify(archived)}`);

  while (snapshotPages.at(-1)!.next) snapshotPages.push(await read(hub, { cursor: snapshotPages.at(-1)!.next, limit: 1 }));
  assert(snapshotPages.every((page) => page.snapshot && page.cursor === baseline), 'every snapshot page holds the baseline');
  const replay = await read(hub, { cursor: baseline, limit: 100 });
  assert(replay.events.some((event) => event.ref.id === worker && event.archived === true), 'resume after the snapshot replays the row archived between pages');

  const reconnected = await connect();
  const gap = await read(reconnected, { cursor: oldCursor, limit: 100 });

  const markBaseline = await read(hub, { marks: true });
  assert.deepEqual(markBaseline.marks, []);
  assert.deepEqual(markBaseline.markKinds, ['desktop', 'schedule']);
  assert.equal(markBaseline.more, false);
  const publishFrom = published.at(-1)!.cursor;
  const target = { adapter: 'hyperneo', id: worker };
  db().transaction(() => {
    markActivity(db(), { kind: 'desktop', key: worker, at: 1 });
    markActivity(db(), { kind: 'desktop', key: worker, at: 2 });
    markActivity(db(), { kind: 'schedule', key: 'schedule', at: 3, schedule: { target, sourceKind: 'reminder', createdBySession: null } });
    for (let i = 0; i < 99; i++) markActivity(db(), { kind: 'desktop', key: `worker-${i}`, at: 4 + i });
  })();
  app.reactiveDb.notifyChange('activity_marks');
  const markPages = () => published.filter((page) => page.marks?.length);
  await until(() => markPages().length === 2, 'mark-only pages drain without a second notification');
  const first = await read(reconnected, { cursor: publishFrom, marks: true, limit: 2 });
  assert.deepEqual(first.events, []);
  assert.deepEqual(first.marks, [
    { kind: 'desktop.changed', worker, at: 2 },
    { kind: 'schedule.changed', scheduleId: 'schedule', target, at: 3 },
  ]);
  assert.equal(first.more, true);
  const rest = await read(reconnected, { cursor: first.cursor, marks: true });
  assert.equal(rest.marks?.length, 99);
  assert.equal(rest.marks?.[98]?.kind, 'desktop.changed');
  assert.equal(rest.more, false);
  const legacy = await read(reconnected, { cursor: publishFrom });
  assert.deepEqual(legacy, { events: [], cursor: publishFrom });
  const mixed = await read(reconnected, { cursor: oldCursor, marks: true, limit: 102 });
  assert.equal(mixed.marks?.length, 101);
  assert.equal(mixed.events.length, 1);
  assert.equal(mixed.more, true);
  const mixedRest = await read(reconnected, { cursor: mixed.cursor, marks: true });
  assert.equal(mixedRest.events.length, 1);
  assert.deepEqual(mixedRest.marks, []);
  assert.equal(mixedRest.more, false);
  const livePages = markPages();
  assert.deepEqual(livePages.map((page) => [page.events.length, page.marks?.length, page.more]), [
    [0, 100, true], [0, 1, false],
  ]);
  assert.equal(livePages[0].from, publishFrom);
  assert.equal(livePages[1].cursor, rest.cursor);

  const texts = all().flatMap((event) => (event.text ? [event.text] : []));
  const chained = published.every((page, index) => index === 0 || page.from === published[index - 1].cursor);
  const checks = {
    messageSend: all().some((event) => event.kind === 'work.message' && event.text === 'Worker finished the activity proof' && event.reportKind === 'done'),
    deliveredSend: all().some((event) => event.kind === 'work.message' && event.text === 'Delivered activity instruction' && event.ref.id === worker),
    failedSendSilent: !texts.includes('Instruction to a missing worker'),
    archive: all().some((event) => event.kind === 'work.state' && event.ref.id === worker && event.archived === true),
    chained,
    gap: gap.events.some((event) => event.text === 'Delivered activity instruction') && gap.events.some((event) => event.ref.id === worker && event.archived === true) && !gap.events.some((event) => event.text === 'Instruction to a missing worker'),
  };
  writeFileSync(join(run, 'evidence/observed.json'), `${JSON.stringify({ checks, published, snapshotPages: snapshotPages.length, replay: replay.events, gap: gap.events, markBaseline, first, rest, legacy, mixed, mixedRest }, null, 2)}\n`);
  console.log(JSON.stringify({ checks, publishedPages: published.length, events: all().map((event) => [event.kind, event.ref.id, event.text ?? event.status, event.archived ?? event.reportKind]) }));
  for (const [name, ok] of Object.entries(checks)) assert(ok, name);
  console.log(`PASS: ${first.marks?.length} + ${rest.marks?.length} marks read over RPC; ${livePages.length} mark-only pages published; legacy reply unchanged`);
  console.log(`PASS: shared limit returned ${mixed.marks?.length} marks and ${mixed.events.length} event, with ${mixedRest.events.length} event on the next page`);
  console.log('PASS: channel carried message.send, the successful work.send and the archive, not the failed send; snapshot resume and old-cursor gap replayed them');
} finally {
  for (const client of clients) await client.close();
  await app.cleanup();
}
