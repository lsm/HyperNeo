import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';

const run = resolve(process.argv[2]);
const on = process.env.HYPERNEO_SPACE === 'on';
assert(['on', 'off'].includes(process.env.HYPERNEO_SPACE ?? ''));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'evidence', 'data']) mkdirSync(join(run, name), { recursive: true });
execFileSync('git', ['-C', join(run, 'workspace'), 'init', '-q', '-b', 'main']);
writeFileSync(
  join(run, 'data/config.json'),
  JSON.stringify({ flags: { workflowConnectors: false }, spaceEvents: { externalEventDigestCountCap: 7 } })
);

const { loadExtensionSettings } = await import('../../../packages/daemon/src/lib/space-module-loader.ts');
await loadExtensionSettings();
const { configFileCatalog } = await import('../../../packages/daemon/src/lib/config-file.ts');
const { workAdapterTraits } = await import('../../../packages/daemon/src/storage/schema/extensions.ts');
const { KNOWN_SOURCES } = await import('../../../packages/daemon/src/lib/external-events/topic-validator.ts');
const { repliesByCommand } = await import('../../../packages/daemon/src/lib/messaging/session-reply.ts');
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { createLocalSocket } = await import('../../../packages/daemon/src/lib/pairing/local-credential.ts');
const { MessageHub, WebSocketClientTransport } = await import('../../../packages/shared/src/mod.ts');

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
const evidence: Record<string, unknown> = { space: on ? 'on' : 'off' };
type Found = { places: { place: { location?: string; folder?: string; name: string }; work: { ref: { adapter: string; id: string }; title: string }[] }[] };
try {
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.joinChannel('global');
  const door = async <T = Record<string, unknown>>(name: string, input: unknown) =>
    (await hub.request('operation.invoke', { name, input })) as T;
  const find = (input: object) => door<Found>('work.find', { localOnly: true, ...input });

  const settings = configFileCatalog().filter(({ family, key }) => family === 'spaceEvents' || key === 'workflowConnectors').map(({ key }) => key);
  assert.equal(settings.length, on ? 5 : 0);
  evidence.settings = settings;

  assert.equal(workAdapterTraits('space').directInput, true);
  assert.equal(repliesByCommand('space'), false);
  assert.equal(repliesByCommand('claude-desktop'), true);

  const notes: Record<string, boolean> = {};
  for (const name of ['work.find', 'work.start', 'work.send', 'work.status', 'message.send', 'session.parent.set', 'daemon.session.inspect'])
    notes[name] = /\bSpace/.test((await door<{ description: string }>('operations.describe', { name })).description);
  assert.deepEqual(Object.values(notes), Array(7).fill(on));
  evidence.toolTextNamesSpace = notes;

  assert.deepEqual([...KNOWN_SOURCES], on ? ['github', 'space'] : ['github']);
  evidence.eventSources = [...KNOWN_SOURCES];
  await assert.rejects(hub.request('session.create', { workspacePath: join(run, 'workspace'), spaceId: 'left-over' }), /inside a scope/);
  const scopedSkills = app.db.skills.findAll().filter(({ config }) => config.type === 'builtin' && config.spaceOnly).map(({ name }) => name);
  assert.deepEqual(scopedSkills, on ? ['space-coordination'] : []);
  evidence.scopedSkills = scopedSkills;

  const { sessionId: chat } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath: join(run, 'workspace'),
    config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
  });
  const ownership = async (sessionId: string) =>
    (await door<{ settings: { ownership: string } }>('session.runtimeSettings.read', { sessionId })).settings.ownership;
  assert.equal(await ownership(chat), 'ordinary');
  assert.equal((await find({ folder: join(run, 'workspace') })).places[0]?.work[0]?.ref.id, chat);
  assert.deepEqual((await find({ location: 'space:unknown' })).places, []);

  const jobs = app.db.getDatabase();
  const hours = (count: number) => Date.now() - count * 3_600_000;
  const addJob = jobs.prepare("INSERT INTO job_queue (id, queue, status, payload, created_at, run_at, completed_at) VALUES (?, ?, 'completed', '{}', ?, ?, ?)");
  addJob.run('old-reminder', 'longHorizonAgentReminder.fire', hours(2), hours(2), hours(2));
  addJob.run('old-other', 'synthetic.other', hours(2), hours(2), hours(2));
  addJob.run('week-old', 'synthetic.other', hours(200), hours(200), hours(200));
  const left = () => (jobs.prepare("SELECT id FROM job_queue WHERE id IN ('old-reminder', 'old-other', 'week-old') ORDER BY id").all() as { id: string }[]).map(({ id }) => id);
  jobs.prepare("UPDATE job_queue SET run_at = 0 WHERE queue = 'job_queue.cleanup' AND status = 'pending'").run();
  for (let tries = 0; tries < 400 && left().includes('week-old'); tries++) await Bun.sleep(25);
  await Bun.sleep(300);
  assert.deepEqual(left(), on ? ['old-other'] : ['old-other', 'old-reminder']);
  evidence.jobsAfterCleanup = left();

  if (on) {
    const { id: spaceId } = await hub.request<{ id: string }>('space.create', { name: 'Workshop', workspacePath: join(run, 'workspace'), seedAgentTemplateKeys: [] });
    const other = await hub.request<{ id: string }>('space.create', { name: 'Elsewhere', workspacePath: join(run, 'home'), seedAgentTemplateKeys: [] });
    const location = `space:${spaceId}`;
    const { places } = await find({ location });
    assert.deepEqual(places.map(({ place }) => [place.name, place.location, place.folder]), [['Workshop', location, undefined]]);
    assert.equal((await find({ adapters: ['space'] })).places.length, 2);
    assert.equal((await find({ location: `space:${other.id}` })).places[0].place.name, 'Elsewhere');
    const started = await door<{ ok: boolean; value: { ref: { adapter: string; id: string } } }>('work.start', { adapter: 'space', place: places[0].place, title: 'Read the file', message: 'Synthetic' });
    assert(started.ok, JSON.stringify(started));
    assert.match((await find({ location })).places[0].work.map(({ title }) => title).join(), /Read the file/);
    evidence.started = started.value.ref.adapter;

    const { agent } = await door<{ agent: { id: string } }>('agent.create', { spaceId, name: 'Helper' });
    const { sessionId } = await door<{ sessionId: string }>('agent.session.ensure', { spaceId, agentId: agent.id });
    assert.equal(await ownership(sessionId), 'space-agent');
    const live = await app.sessionManager.getSessionAsync(sessionId);
    const server = await live!.getOperationMcpServer();
    const [left, right] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'proof', version: '1' });
    await Promise.all([server.instance.connect(left), client.connect(right)]);
    const call = async (name: string, input: object) =>
      ((await client.callTool({ name: 'invoke', arguments: { name, input } })) as { content: { text: string }[] }).content[0].text;
    const own = await call('session.runtimeSettings.read', { sessionId });
    assert.match(own, /space-agent/);
    evidence.agentRead = JSON.parse(own);
    const listed = await call('operations.list', { all: true, prefix: 'daemon.session' });
    assert.match(listed, /daemon\.session\.inspect/);
    await client.close();
  } else {
    assert.match(JSON.stringify(await door('work.start', { adapter: 'space', place: { machine: 'm', location: 'space:x', name: 'x' }, title: 'T', message: 'Synthetic' })), /unknown_adapter/);
  }
  evidence.pass = true;
  console.log(`PASS: what Space registers is present only with Space on (${evidence.space})`);
} finally {
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/space-registrations.json'), JSON.stringify(evidence, null, 2));
}
