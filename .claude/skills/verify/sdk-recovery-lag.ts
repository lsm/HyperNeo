import assert from 'node:assert/strict';
import fs from 'node:fs';
import promises from 'node:fs/promises';
import { mock, spyOn } from 'bun:test';
import { dirname, join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.TEST_SDK_SESSION_DIR = join(run, 'sdk');
const projects = join(run, 'sdk', 'projects');
const workspacePath = join(run, 'workspace');
fs.mkdirSync(workspacePath);
fs.mkdirSync(projects, { recursive: true });
for (let i = 0; i < 10000; i++) fs.mkdirSync(join(projects, 'project-' + i));
const sdkSessionId = 'synthetic-history';
const source = join(projects, fs.readdirSync(projects).at(-1)!, sdkSessionId + '.jsonl');
const text =
  JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'resume' } }) + '\n';
fs.writeFileSync(source, text);
const validation = process.argv.includes('--validation');
let metadataReads = 0;
function delayMetadata(path: unknown) {
  if (!validation || typeof path !== 'string' || !path.endsWith('/' + sdkSessionId + '.jsonl')) return false;
  if (metadataReads++) return false;
  announce();
  return true;
}
const sync = fs.readdirSync;
const asyncRead = promises.readdir;
let scans = 0;
let reading = 0;
let announce!: () => void;
const scanning = new Promise<void>((resolve) => {
  announce = () => {
    reading = performance.now();
    resolve();
  };
});
const waitMs = process.argv.includes('--control') ? 0 : 1250;
const syncScan = new Proxy(sync, {
  apply(target, self, args) {
    if (args[0] === projects) {
      scans++;
      if (validation) return Reflect.apply(target, self, args);
      announce();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
    return Reflect.apply(target, self, args);
  },
});
const asyncScan = new Proxy(asyncRead, {
  async apply(target, self, args) {
    if (args[0] === projects) {
      scans++;
      if (validation) return Reflect.apply(target, self, args);
      announce();
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    return Reflect.apply(target, self, args);
  },
});
mock.module('node:fs', () => ({ ...fs, default: fs, readdirSync: syncScan,
  statSync: new Proxy(fs.statSync, {
    apply(target, self, args) {
      if (delayMetadata(args[0])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
      return Reflect.apply(target, self, args);
    },
  }),
}));
const noLinks = process.argv.includes('--no-links');
let refusedLinks = 0;
mock.module('node:fs/promises', () => ({
  ...promises,
  default: promises,
  readdir: asyncScan,
  open: new Proxy(promises.open, {
    async apply(target, self, args) {
      const handle = await Reflect.apply(target, self, args);
      if (validation && String(args[0]).endsWith('/' + sdkSessionId + '.jsonl')) {
        const stat = handle.stat.bind(handle);
        handle.stat = async (...options: unknown[]) => {
          if (delayMetadata(args[0])) await new Promise((resolve) => setTimeout(resolve, waitMs));
          return stat(...options);
        };
      }
      return handle;
    },
  }),
  link: noLinks
    ? async (from: string, to: string) => {
        if (!to.startsWith(projects + '/')) return promises.link(from, to);
        refusedLinks++;
        throw Object.assign(new Error('Hard links unavailable'), { code: 'ENOTSUP' });
      }
    : promises.link,
}));
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getSDKSessionFilePath } = await import(
  '../../../packages/daemon/src/lib/sdk-session-file-manager.ts'
);
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);
try {
  assert.notEqual(app.server.port, 8399);
  await transport.initialize();
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    workspacePath,
    title: 'Recovery',
    config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
  });
  const agent = await app.sessionManager.getSessionAsync(sessionId, { startQuery: false }, false);
  assert(agent);
  const startQuery = spyOn(agent, 'startStreamingQuery').mockResolvedValue(undefined);
  await app.db.updateSession(sessionId, { sdkSessionId });
  Object.assign(agent.getSessionData(), { sdkSessionId, sdkOriginPath: undefined });
  const start = performance.now();
  const resume = hub.request<{ success: boolean }>('session.sdkResumeChoice', {
    sessionId,
    choice: 'leave_as_is',
    messageUuid: crypto.randomUUID(),
  });
  await Promise.race([scanning, resume]);
  const read = await hub.request<{ session: { id: string } }>('session.get', { sessionId });
  const readMs = performance.now() - reading;
  assert.equal(read.session.id, sessionId);
  assert.equal((await resume).success, true);
  const resumeMs = performance.now() - start;
  const target = await getSDKSessionFilePath(workspacePath, sdkSessionId);
  assert.notEqual(dirname(target), dirname(source));
  assert.equal(fs.readFileSync(target, 'utf8'), text);
  assert.equal(fs.readFileSync(source, 'utf8'), text);
  console.log(JSON.stringify({ readMs, resumeMs, scans, waitMs, refusedLinks, metadataReads }));
  assert.equal(refusedLinks, noLinks ? 1 : 0);
  assert.deepEqual(fs.readdirSync(dirname(target)), [sdkSessionId + '.jsonl']);
  assert.equal(scans, 1);
  if (validation) assert(metadataReads >= 1);
  assert.equal(startQuery.mock.calls.length, 1);
  assert(readMs < 250);
} finally {
  mock.restore();
  await transport.close();
  await app.cleanup();
}
