import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
const records = join(
  home,
  'Library/Application Support/Claude/claude-code-sessions/synthetic/account'
);
const registrations = join(home, '.claude/sessions');
const evidence = join(run, 'evidence');
for (const dir of [records, registrations, evidence])
  mkdirSync(dir, { recursive: true, mode: 0o700 });
const id = crypto.randomUUID();
const session = { adapter: 'claude-desktop', id: 'local_' + id };
const pid = process.pid;
const procStart = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
  encoding: 'utf8',
  env: { LC_ALL: 'C', TZ: 'UTC' },
}).trim();
const registration = join(registrations, pid + '.json');
const base = { pid, sessionId: id, procStart, version: '2.1.302', entrypoint: 'claude-desktop' };
writeFileSync(
  join(records, session.id + '.json'),
  JSON.stringify({
    sessionId: session.id,
    cliSessionId: id,
    cwd: home,
    title: 'Phone Open',
    remoteControlUserEnabled: true,
    bridgeSessionIds: ['session_01Stale'],
  })
);
writeFileSync(registration, JSON.stringify(base), { mode: 0o600 });
writeFileSync(
  join(home, 'linked'),
  JSON.stringify({ ...base, entrypoint: 'cli', bridgeSessionId: 'session_01Fresh' })
);
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(
  join(run, 'bin/claude'),
  `#!/bin/sh
echo "$*" >> "$HOME/calls"
case "$1" in
  agents) echo '[{"sessionId":"${id}","pid":${pid},"status":"idle"}]' ;;
  --bg) cat "$HOME/linked" > "${registration}"; echo 'backgrounded · ${id}' ;;
  *) exit 1 ;;
esac
`,
  { mode: 0o700 }
);
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
try {
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('RPC connection failed')), {
      once: true,
    });
  });
  const follow = () =>
    new Promise<{ detail?: string; link?: string }>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => reject(new Error('Open timed out')), 30000);
      const receive = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.requestId !== id && reply.id !== id) return;
        clearTimeout(timer);
        socket.removeEventListener('message', receive);
        if (reply.error) reject(new Error(JSON.stringify(reply.error)));
        else resolve(reply.data);
      };
      socket.addEventListener('message', receive);
      socket.send(
        JSON.stringify({
          id,
          type: 'REQ',
          method: 'operation.invoke',
          sessionId: 'global',
          version: '1.0.0',
          timestamp: new Date().toISOString(),
          data: { name: 'neo.session.follow', input: { session } },
        })
      );
    });
  const active = await follow();
  assert.match(active.detail ?? '', /Could not create desktop-helper/);
  assert(!active.link);
  writeFileSync(registration, JSON.stringify({ ...base, spare: true }));
  const resumed = await follow();
  assert.equal(resumed.link, 'https://claude.ai/code/session_01Fresh');
  assert.equal((await follow()).link, resumed.link);
  const calls = readFileSync(join(home, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.startsWith('--bg '));
  assert.equal(calls.length, 1);
  assert(calls[0].startsWith('--bg --resume ' + id + ' --remote-control'));
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify({ active, resumed, calls }));
} finally {
  socket.close();
  await app.cleanup();
}
