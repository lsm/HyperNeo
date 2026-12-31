import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import {
  connectCodexAppServer,
  startCodexBootstrapServer,
  type CodexAppServer,
} from '../../../packages/daemon/src/lib/drivers/codex-app-server.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const [executable, target] = process.argv.slice(2);
const run = resolve(target);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(existsSync(executable), 'pass an absolute Codex executable');
process.env.CODEX_CLI_PATH = executable;
const codex = join(run, 'home/.codex');
const control = join(codex, 'app-server-control/app-server-control.sock');
for (const dir of ['data', 'bin', 'evidence', 'workspace', 'home/.codex/app-server-control'])
  mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/ps'), '#!/bin/sh\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/open'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

let hang = false;
const model = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  idleTimeout: 0,
  async fetch() {
    if (hang) await new Promise(() => {});
    return new Response('synthetic model', { status: 500 });
  },
});
const configure = (unloadSeconds: number) =>
  writeFileSync(
    join(codex, 'config.toml'),
    `thread_unload_delay_secs = ${unloadSeconds}
model_provider = "synthetic"
[model_providers.synthetic]
name = "Synthetic"
base_url = "http://127.0.0.1:${model.port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`
  );

const began = Date.now();
const events: { ms: number; event: string; detail?: unknown }[] = [];
const note = (event: string, detail?: unknown) =>
  events.push({ ms: Date.now() - began, event, detail });
let failed = 0;
const check = (label: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
  note(label, ok);
  if (!ok) failed++;
};

let shared: ChildProcess | undefined;
let bystander: CodexAppServer | undefined;
let statuses: string[] = [];
async function connect() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const server = existsSync(control) && (await connectCodexAppServer(control).catch(() => null));
    if (server) return server;
    await Bun.sleep(100);
  }
  throw new Error('shared app-server did not listen');
}
async function startShared() {
  shared = spawn(executable, ['app-server', '--listen', `unix://${control}`], { stdio: 'ignore' });
  bystander = await connect();
  statuses = [];
  bystander.onNotification?.(({ method, params }) => {
    if (method !== 'thread/status/changed') return;
    const { type } = (params as { status: { type: string } }).status;
    note('shared status', type);
    statuses.push(type);
  });
}
async function stopShared() {
  if (!shared) return;
  const exited = new Promise((done) => shared!.once('exit', done));
  shared.kill('SIGKILL');
  await exited;
  shared = undefined;
  rmSync(control, { force: true });
}

type Daemon = Awaited<ReturnType<typeof createDaemonApp>>;
let app: Daemon | undefined;
const startDaemon = async () => {
  app = await createDaemonApp({
    config: {
      ...getConfig({
        port: 0,
        host: '127.0.0.1',
        dbPath: join(run, 'data/daemon.db'),
        workspaceRoot: run,
      }),
      disableGoalProcessing: true,
      disableWorktrees: true,
    },
    verbose: false,
  });
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => createLocalSocket(url),
  });
  hub.registerTransport(transport);
  await transport.connect();
  return { hub, transport };
};

async function until(what: string, ok: () => boolean | Promise<boolean>, ms: number) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await ok()) return true;
    await Bun.sleep(50);
  }
  note(`timed out waiting for ${what}`);
  return false;
}
const start = (server: CodexAppServer, threadId: string) =>
  server.call('turn/start', { threadId, input: [{ type: 'text', text: 'Hello.' }] });
const opens = async (desktop: CodexAppServer, threadId: string) => {
  try {
    await desktop.call('thread/resume', { threadId, excludeTurns: true });
    return true;
  } catch (error) {
    note('app refused', String(error));
    return false;
  }
};

const desktops: CodexAppServer[] = [];
const openDesktop = async () => {
  const server = await startCodexBootstrapServer(executable);
  desktops.push(server);
  return server;
};

try {
  configure(2);
  await startShared();
  let door = await startDaemon();
  const sender = await connect();
  const { thread } = (await sender.call('thread/start', {
    cwd: join(run, 'workspace'),
    model: 'synthetic',
    approvalPolicy: 'never',
  })) as { thread: { id: string } };
  const id = thread.id;
  await start(sender, id);
  await sender.close();
  assert(await until('the idle unload', () => statuses.includes('notLoaded'), 15_000));
  await Bun.sleep(3_000);
  check(
    'HyperNeo leaves a conversation unloaded once Codex releases it',
    statuses.slice(statuses.indexOf('notLoaded') + 1).length === 0
  );
  let desktop = await openDesktop();
  check('the app opens it after the turn', await opens(desktop, id));

  hang = true;
  await start(desktop, id);
  await Bun.sleep(1_000);
  const ref = { adapter: 'codex-desktop', id };
  type Detail = { ok: boolean; reason?: string; value?: { status: string } };
  const status = async () => {
    const detail = await door.hub.request<Detail>('operation.invoke', {
      name: 'work.status',
      input: { ref },
    });
    note('work.status', detail.ok ? detail.value?.status : detail.reason);
    return detail;
  };
  await status();
  await Bun.sleep(500);
  const owned = await status();
  check('a turn the app runs is never reported as ended', !owned.ok && owned.reason === 'busy');

  await door.transport.close();
  await app!.cleanup();
  app = undefined;
  await desktop.close();
  await bystander!.call('thread/resume', { threadId: id, excludeTurns: true });
  await start(bystander!, id);
  await Bun.sleep(1_000);
  await stopShared();
  hang = false;
  configure(60);
  await startShared();
  door = await startDaemon();
  check(
    'after a restart the cut-off turn settles',
    await until('a settled status', async () => (await status()).ok, 10_000)
  );
  check('settling it needed a load', statuses.includes('idle'));
  desktop = await openDesktop();
  check(
    'the app opens it within five seconds of that check',
    await until('the app to open it', () => opens(desktop, id), 5_000)
  );
  await door.transport.close();
} finally {
  writeFileSync(
    join(run, 'evidence/codex-writer-release.json'),
    JSON.stringify({ failed, events }, null, 2)
  );
  await app?.cleanup();
  for (const server of desktops) await server.close();
  await stopShared();
  model.stop(true);
}
console.log(`failed=${failed}`);
process.exit(failed ? 1 : 0);
