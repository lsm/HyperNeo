import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert(process.env.VERIFY_BROWSER, 'set VERIFY_BROWSER to a Chrome executable');
for (const name of ['workspace', 'evidence', 'bin', 'data'])
  mkdirSync(join(run, name), { recursive: true });
writeFileSync(
  join(run, 'bin/gh'),
  `#!${process.execPath}
const args=process.argv.slice(2);if(args[0]!=='api')process.exit(2);
const path=args.find(a=>a.startsWith('/'));if(!path)process.exit(2);
if(args.includes('--include'))process.stdout.write('HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\nX-RateLimit-Remaining: 4900\\r\\nX-RateLimit-Limit: 5000\\r\\n\\r\\n');
process.stdout.write(JSON.stringify(path==='/user'?{login:'synthetic-self'}:[]));
`,
  { mode: 0o700 }
);

const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const { port } = probe;
probe.stop(true);
assert.notEqual(port, 8399);
const origin = `http://127.0.0.1:${port}`;
let log = '';
const child = spawn(
  process.execPath,
  [resolve('packages/cli/main.ts'), '--port', String(port), '--host', '127.0.0.1', '--db-path', join(run, 'data/daemon.db')],
  {
    env: {
      HOME: join(run, 'home'),
      TMPDIR: join(run, 'tmp'),
      PATH: `${join(run, 'bin')}:/usr/bin:/bin`,
      NODE_ENV: 'test',
      HYPERNEO_DATA_DIR: join(run, 'data'),
      HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'),
      HYPERNEO_SPACE: 'on',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);
const done = new Promise<number | null>((settle) => child.once('close', settle));
child.stdout.on('data', (data) => (log += data));
child.stderr.on('data', (data) => (log += data));

const evidence: Record<string, unknown> = {};
const credential = join(run, 'data/local-rpc.credential');
let transport: WebSocketClientTransport | null = null;
let browser: { close(): Promise<void> } | null = null;
try {
  const end = Date.now() + 30_000;
  while (!(await fetch(origin).then(() => true, () => false))) {
    assert(child.exitCode === null && Date.now() < end, `daemon did not start: ${log.slice(-1500)}`);
    await Bun.sleep(100);
  }
  const hub = new MessageHub({ defaultSessionId: 'global', timeout: 20_000 });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${port}/ws`,
    autoReconnect: false,
    createSocket: (address) => createLocalSocket(address, credential),
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const space = await hub.request<{ id: string; slug: string }>('space.create', {
    name: 'Synthetic GitHub',
    workspacePath: join(run, 'workspace'),
  });
  const saved = () =>
    hub.request<{ enabled: boolean; settings: { filterCurrentUser: boolean; watchedRepos: Record<string, unknown>[] } }>(
      'space.github.listConfig',
      { spaceId: space.id }
    );
  const until = async (what: string, test: () => Promise<boolean>) => {
    const limit = Date.now() + 10_000;
    while (!(await test())) {
      assert(Date.now() < limit, `timed out: ${what}`);
      await Bun.sleep(100);
    }
  };

  const { chromium } = createRequire(import.meta.url)('playwright');
  const chrome = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
  browser = chrome;
  const page = await chrome.newPage({ viewport: { width: 1280, height: 1400 }, locale: 'en-US' });
  const sent: string[] = [];
  const failed: string[] = [];
  page.on('websocket', (socket: any) => {
    const methods = new Map<string, string>();
    socket.on('framesent', ({ payload }: { payload: string }) => {
      const message = JSON.parse(String(payload));
      if (!message.method?.startsWith('space.github.')) return;
      methods.set(message.id, message.method);
      sent.push(message.method);
    });
    socket.on('framereceived', ({ payload }: { payload: string }) => {
      const message = JSON.parse(String(payload));
      const method = methods.get(message.requestId);
      if (method && message.error) failed.push(`${method}: ${JSON.stringify(message.error)}`);
    });
  });
  page.on('dialog', (dialog: any) => dialog.accept());
  await page.context().addCookies([
    { name: 'hyperneo_device', value: readFileSync(credential, 'utf8'), url: origin, httpOnly: true, sameSite: 'Strict' },
  ]);
  await page.goto(`${origin}/space/${space.slug}/configure/events`);
  const settings = page.getByTestId('space-external-events-settings');
  await settings.getByText('No repositories watched yet.').waitFor();

  await settings.getByPlaceholder('owner/repository').fill('synthetic/widgets');
  await settings.getByPlaceholder('Webhook secret (optional)').fill('synthetic-secret');
  await settings.getByRole('button', { name: 'Add watch' }).click();
  await settings.getByText('synthetic/widgets', { exact: true }).waitFor();
  await until('watch saved', async () => (await saved()).settings.watchedRepos.length === 1);
  const polling = settings.getByLabel('Enable GitHub polling for this space');
  await until('polling switch ready', () => polling.isEnabled());
  await polling.click();
  await until('polling switch saved', () => polling.isChecked());
  const watchPolling = settings.getByRole('checkbox', { name: 'Polling', exact: true });
  await until('watch polling ready', () => watchPolling.isEnabled());
  await watchPolling.click();
  await until('polling saved', async () => (await saved()).settings.watchedRepos[0].pollingEnabled === true);
  const pollNow = settings.getByRole('button', { name: 'Poll now' });
  await until('poll button ready', () => pollNow.isEnabled());
  await pollNow.click();
  await until('poll sent', async () => sent.includes('space.github.pollOnce'));
  await until('poll finished', () => pollNow.isEnabled());
  await page.screenshot({ path: join(run, 'evidence/watched.png'), fullPage: true, animations: 'disabled' });

  await settings.getByLabel('Filter events by current login user').click();
  await until('filter saved', async () => !(await saved()).settings.filterCurrentUser);
  const enabled = settings.getByTestId('github-space-enabled-toggle');
  await enabled.click();
  await until('Space turned off', async () => !(await saved()).enabled);
  await until('Space switch ready', () => enabled.isEnabled());
  await enabled.click();
  await until('Space turned on', async () => (await saved()).enabled);

  const source = settings.getByTestId('extension-toggle-github');
  await until('source switch ready', () => source.isEnabled());
  await source.click();
  await until('source turned off', () => saved().then(() => false, (error) => /capability is disabled/.test(String(error))));
  evidence.sourceOff = await saved().then(() => null, String);
  await until('source switch ready', () => source.isEnabled());
  await source.click();
  await until('source turned on', () => saved().then(() => true, () => false));
  await settings.getByText('synthetic/widgets', { exact: true }).waitFor();

  const remove = settings.getByRole('button', { name: 'Remove', exact: true });
  await until('remove ready', () => remove.isEnabled());
  await remove.click();
  await settings.getByText('No repositories watched yet.').waitFor();
  await until('watch removed', async () => (await saved()).settings.watchedRepos.length === 0);

  evidence.sent = [...new Set(sent)].sort();
  evidence.failed = failed;
  assert.deepEqual(failed, []);
  assert.deepEqual(evidence.sent, [
    'space.github.disable',
    'space.github.enable',
    'space.github.getTokenStatus',
    'space.github.health',
    'space.github.listConfig',
    'space.github.listWatchedRepos',
    'space.github.pollOnce',
    'space.github.setFilterCurrentUser',
    'space.github.setPollingEnabled',
    'space.github.unwatchRepo',
    'space.github.watchRepo',
  ]);
  evidence.pass = true;
} finally {
  await browser?.close();
  await transport?.close();
  child.kill('SIGTERM');
  await done;
  writeFileSync(join(run, 'evidence/daemon.log'), log);
  writeFileSync(join(run, 'evidence/space-github-settings.json'), JSON.stringify(evidence, null, 2));
}
