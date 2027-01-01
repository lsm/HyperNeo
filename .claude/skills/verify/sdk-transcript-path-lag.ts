import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { mock, spyOn } from 'bun:test';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/factory.ts';
import { GlmProvider } from '../../../packages/daemon/src/lib/providers/glm-provider.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { observeSlowFile } from './slow-file.ts';

const [action, run] = process.argv.slice(2);
assert(
  action === 'switch' || action === 'delete' || action === 'switch-delete' || action === 'switch-resume'
);
const home = join(run, 'home');
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, data);

const workspace = join(run, 'workspace');
const alias = join(run, 'alias');
mkdirSync(workspace);
symlinkSync(workspace, alias);
const project = join(home, '.claude', 'projects', workspace.replace(/[/.]/g, '-'));
mkdirSync(project, { recursive: true });
const sdkId = crypto.randomUUID();
const otherId = crypto.randomUUID();
const transcript = join(project, `${sdkId}.jsonl`);
const other = join(project, `${otherId}.jsonl`);
const timestamp = new Date().toISOString();
const userLine = (sessionId: string) =>
  JSON.stringify({
    type: 'user',
    uuid: crypto.randomUUID(),
    sessionId,
    timestamp,
    message: { role: 'user', content: [{ type: 'text', text: 'Synthetic transcript' }] },
  }) + '\n';
const ownHistory = userLine(sdkId);
const otherHistory = userLine(otherId);
writeFileSync(other, otherHistory);
const assistant = {
  type: 'assistant',
  uuid: crypto.randomUUID(),
  sessionId: sdkId,
  timestamp,
  message: {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'Synthetic thinking', signature: 'fixture' },
      { type: 'text', text: 'Visible response' },
    ],
  },
};
writeFileSync(transcript, ownHistory + JSON.stringify(assistant) + '\n', { mode: 0o600 });

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(data, 'local-rpc.credential')),
});
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const registry = getProviderRegistry();
  registry.unregister('glm');
  const glm = new GlmProvider();
  glm.isAvailable = async () => true;
  registry.register(glm);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const sessionId = crypto.randomUUID();
  await app.db.createSession({
    id: sessionId,
    sdkSessionId: sdkId,
    sdkOriginPath: alias,
    title: 'Synthetic transcript session',
    workspacePath: alias,
    createdAt: timestamp,
    lastActiveAt: timestamp,
    status: 'active',
    config: { provider: 'anthropic', model: 'haiku', queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  const switchProvider = () =>
    hub.request<{ success: boolean; error?: string }>('session.model.switch', {
      sessionId,
      provider: 'glm',
      model: 'glm-5',
    });
  const deleteSession = () => hub.request('session.delete', { sessionId });
  if (action === 'switch-delete' || action === 'switch-resume') {
    const realpath = fsp.realpath;
    const lookup = Promise.withResolvers<void>();
    let lookups = 0;
    let lookupFinished = false;
    mock.module('node:fs/promises', () => ({
      ...fsp,
      async realpath(path: Parameters<typeof realpath>[0]) {
        if (path === alias && ++lookups === 1) {
          lookup.resolve();
          await Bun.sleep(1200);
          lookupFinished = true;
        }
        return realpath(path);
      },
    }));
    try {
      const agent = await app.sessionManager.getSessionAsync(sessionId, { startQuery: false }, false);
      assert(agent);
      const replay = spyOn(agent, 'startStreamingQuery').mockImplementation(async () => {
        const saved = readFileSync(transcript, 'utf8');
        assert(saved.includes('Visible response'));
        assert(!saved.includes('Synthetic thinking'), 'Resume reached the SDK before the rewrite');
      });
      const switching = switchProvider();
      await Promise.race([
        lookup.promise,
        switching.then(() => assert.fail('Provider switch did not enter async lookup')),
      ]);
      if (action === 'switch-resume') {
        const resuming = hub.request('session.sdkResumeChoice', {
          sessionId,
          choice: 'leave_as_is',
          messageUuid: crypto.randomUUID(),
        });
        const [switched, resumed] = await Promise.allSettled([switching, resuming]);
        assert.equal(switched.status, 'fulfilled');
        assert.equal(switched.value.success, true, switched.value.error);
        if (resumed.status === 'rejected') throw resumed.reason;
        assert.deepEqual(resumed.value, { success: true });
        assert.equal(replay.mock.calls.length, 1);
      } else {
        const deleting = deleteSession().then((reply) => ({ reply, lookupFinished }));
        const [switched, deleted] = await Promise.all([switching, deleting]);
        assert.equal(switched.success, true, switched.error);
        assert.deepEqual(deleted.reply, { success: true });
        assert(deleted.lookupFinished, 'Deletion overtook the pending provider switch');
        assert.equal(existsSync(transcript), false);
      }
      assert.equal(
        readdirSync(join(project, 'backups')).filter((name) => name.startsWith(`${sdkId}.jsonl.`))
          .length,
        1
      );
    } finally {
      mock.restore();
    }
  } else await observeSlowFile(run, alias, 'realpath', async () => {
    if (action === 'switch') {
      const reply = await switchProvider();
      assert.equal(reply.success, true, reply.error);
      assert.equal(app.db.getSession(sessionId)?.config.provider, 'glm');
      const saved = readFileSync(transcript, 'utf8');
      assert(saved.startsWith(ownHistory));
      assert(saved.includes('Visible response'));
      assert(!saved.includes('Synthetic thinking'));
    } else {
      assert.deepEqual(await deleteSession(), { success: true });
      assert.equal(app.db.getSession(sessionId), null);
      assert.equal(existsSync(transcript), false);
    }
  });
  assert.equal(readFileSync(other, 'utf8'), otherHistory);
  assert.equal((await hub.request<{ status: string }>('system.health', {})).status, 'ok');
  console.log(`PASS: ${action} through a symlinked workspace, with the sibling transcript unchanged`);
} finally {
  await transport.close();
  await app.cleanup();
}
