import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { discoverCredentials } from '../../../packages/daemon/src/lib/credential-discovery.ts';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const delayMs = 1_350;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
process.env.HYPERNEO_TEST_OWN_PROCESSES = '1';
for (const folder of [
  'data',
  'evidence',
  'home/Library/Application Support/Claude/claude-code-sessions/synthetic/account',
])
  mkdirSync(join(run, folder), { recursive: true });

const fixture = fileURLToPath(
  new URL('../../../packages/daemon/tests/fixtures/claude-b1-cli.ts', import.meta.url)
);
const inherited = join(run, 'evidence/claude-tokens');
writeFileSync(
  join(run, 'bin/claude'),
  `#!/usr/bin/env bun\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(inherited)}, (process.env.CLAUDE_CODE_OAUTH_TOKEN ?? 'none') + '\\n');\nawait import(${JSON.stringify(fixture)});\n`,
  { mode: 0o700 }
);
writeFileSync(
  join(run, 'bin/script'),
  `#!/usr/bin/env bun\nprocess.argv.push('--synthetic-desktop-import');\nawait import(${JSON.stringify(fixture)});\n`,
  { mode: 0o700 }
);
writeFileSync(join(run, 'bin/open'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o700);

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args],
    { cwd, stdio: 'pipe' }
  );
const remote = join(run, 'remote');
const source = join(run, 'source');
const plain = join(run, 'plain');
mkdirSync(remote);
mkdirSync(plain);
git(remote, 'init', '-q', '-b', 'dev');
writeFileSync(join(remote, 'AGENTS.md'), '## Verify\nUse the synthetic proof.\n');
git(remote, 'add', '.');
git(remote, 'commit', '-q', '-m', 'initial');
git(run, 'clone', '-q', remote, source);

const armed = join(run, 'hold-next');
const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `import { existsSync, readFileSync, rmSync } from 'node:fs';
const start = Bun.spawn;
Bun.spawn = (command, ...rest) => {
  const args = Array.isArray(command) ? command : (command?.cmd ?? []);
  if (existsSync(${JSON.stringify(armed)}) &&
      args.join(' ').includes(readFileSync(${JSON.stringify(armed)}, 'utf8'))) {
    rmSync(${JSON.stringify(armed)});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs});
  }
  return start(command, ...rest);
};
`
);
const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  constructor(address: string | URL, options?: WorkerOptions) {
    super(
      address,
      String(address).endsWith('spawn-worker.ts') ? { ...options, preload: [slowStart] } : options
    );
  }
} as typeof Worker;
await import(slowStart);

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.request('settings.global.update', { updates: { workerSandbox: 'off' } });
  await hub.request('customEndpoints.add', {
    endpoint: {
      id: 'synthetic',
      name: 'Synthetic',
      type: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:1',
      models: [{ id: 'synthetic', name: 'Synthetic' }],
    },
  });
  const { servers } = await hub.request<{ servers: { id: string }[] }>('mcp.registry.list', {});
  for (const { id } of servers)
    await hub.request('mcp.registry.setEnabled', { id, enabled: false });
  await hub.request('models.list', { forceRefresh: true });
  await new Promise((done) => setTimeout(done, 500));

  mkdirSync(join(run, 'home/.claude'), { recursive: true });
  writeFileSync(
    join(run, 'home/.claude/.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-copy' } })
  );
  discoverCredentials(join(run, 'home/.claude'), { platformName: 'linux' });
  assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, 'synthetic-copy');
  rmSync(inherited, { force: true });

  const worst: Record<string, number> = {};
  const start = async (name: string, held: string, input: Record<string, unknown>) => {
    writeFileSync(armed, held);
    let last = performance.now();
    let worstBlockMs = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worstBlockMs = Math.max(worstBlockMs, now - last - 5);
      last = now;
    }, 5);
    let settled = false;
    const began = performance.now();
    const pending = hub
      .request<Result<WorkStarted>>(
        'operation.invoke',
        {
          name: 'work.start',
          input: { title: name, message: 'Synthetic task only', ...input },
        },
        { timeout: 30_000 }
      )
      .finally(() => (settled = true));
    while (!settled) {
      await hub.request('system.health', {});
      await new Promise((done) => setTimeout(done, 20));
    }
    const started = await pending;
    await new Promise((done) => setTimeout(done, 50));
    clearInterval(timer);
    worst[name] = Math.round(worstBlockMs);
    assert.ok(started.ok, JSON.stringify(started));
    assert.equal(existsSync(armed), false, `${name} should have started the held program`);
    assert.ok(performance.now() - began >= delayMs, 'the program should have been started slowly');
    return started.value.ref;
  };

  const prepared = await start('prepare a checkout', 'git remote get-url origin', {
    adapter: 'hyperneo',
    place: { machine: hostname(), folder: source, name: 'Synthetic source' },
    provider: 'custom:synthetic',
    model: 'synthetic',
    effort: 'high',
    preparation: { pack: 'coding', parameters: { target: 'dev' } },
  });
  const workspace = app.db.getSession(prepared.id)!.workspacePath!;
  assert.notEqual(workspace, source);
  assert.ok(existsSync(join(workspace, 'AGENTS.md')));

  const claude = await start('start a Claude worker', 'claude -p', {
    adapter: 'claude-desktop',
    place: { machine: hostname(), folder: plain, name: 'Synthetic folder' },
    model: 'claude-opus-5-5',
    effort: 'medium',
    inPlace: true,
  });
  assert.match(claude.id, /^local_/);
  assert.match(
    readFileSync(join(run, 'evidence/native-sessions.json'), 'utf8'),
    new RegExp(claude.id.slice('local_'.length))
  );
  const claudeTokens = readFileSync(inherited, 'utf8').trim().split('\n');
  console.log(JSON.stringify({ startDelayMs: delayMs, worstBlockMs: worst, claudeTokens }));
  for (const [name, ms] of Object.entries(worst))
    assert.ok(ms < 250, `${name} blocked the event loop for ${ms} ms`);
  assert.deepEqual([...new Set(claudeTokens)], ['none'], 'claude inherited the copied login token');
} finally {
  await transport.close();
  await app.cleanup();
}
process.exit(0);
