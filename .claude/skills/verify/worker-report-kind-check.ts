import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [port, run] = process.argv.slice(2);
assert(port && port !== '8399' && run, 'usage: bun worker-report-kind-check.ts <port> <fresh-run-dir>');
const probe = createServer();
await new Promise<void>((done, fail) =>
  probe.listen(Number(port), '127.0.0.1', done).once('error', fail)
);
await new Promise<void>((done) => probe.close(() => done()));
const root = resolve(import.meta.dirname, '../../..');
const home = join(run, 'home');
const data = join(run, 'data');
const sockets = join(run, 'sockets');
for (const path of [join(home, '.claude/sessions'), join(run, 'bin'), data, sockets])
  mkdirSync(path, { recursive: true });
chmodSync(sockets, 0o700);
const peer = { sessionId: crypto.randomUUID(), pid: process.pid, status: 'busy' };
const socketPath = join(sockets, `${peer.pid}.sock`);
writeFileSync(join(run, 'peer.json'), JSON.stringify([peer]));
writeFileSync(
  join(run, 'bin/claude'),
  `#!/bin/sh\n[ "$1 $2" = 'agents --json' ] || exit 1\ncat '${join(run, 'peer.json')}'\n`,
  { mode: 0o700 }
);
writeFileSync(
  join(home, `.claude/sessions/${peer.pid}.json`),
  JSON.stringify({
    ...peer,
    procStart: Date.now(),
    entrypoint: 'cli',
    version: '2.1.295',
    messagingSocketPath: socketPath,
  })
);
const server = createServer(() => {});
await new Promise<void>((done, fail) => server.listen(socketPath, done).once('error', fail));
chmodSync(socketPath, 0o600);
const env = {
  HOME: home,
  PATH: `${join(run, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
  NODE_ENV: 'test',
  HYPERNEO_DATA_DIR: data,
};
const log = openSync(join(run, 'daemon.log'), 'wx');
const daemon = spawn(
  process.execPath,
  ['packages/cli/main.ts', '--host', '127.0.0.1', '--port', port, '--db-path', join(data, 'daemon.db')],
  { cwd: root, env, stdio: ['ignore', log, log] }
);
const pause = () => new Promise((done) => setTimeout(done, 250));
async function rpc(name: string, input: unknown) {
  const ws = createLocalSocket(`ws://127.0.0.1:${port}/ws`, join(data, 'local-rpc.credential'));
  const id = crypto.randomUUID();
  try {
    return await new Promise<Record<string, unknown>>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${name} timed out`)), 15000);
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            id,
            type: 'REQ',
            sessionId: 'global',
            method: 'operation.invoke',
            data: { name, input },
            timestamp: new Date().toISOString(),
            version: '1.0.0',
          })
        );
      ws.onerror = () => {
        clearTimeout(timer);
        fail(new Error(`${name} connection failed`));
      };
      ws.onmessage = (event) => {
        const message = JSON.parse(String(event.data));
        if (message.requestId !== id && message.id !== id) return;
        clearTimeout(timer);
        if (message.error) fail(new Error(JSON.stringify(message.error)));
        else done(message.data);
      };
    });
  } finally {
    ws.close();
  }
}
const send = (neo: string, args: string[]) => {
  const result = spawnSync(process.execPath, ['packages/cli/main.ts', 'send', neo, ...args], {
    cwd: root,
    env: { ...env, CLAUDE_CODE_SESSION_ID: peer.sessionId, HYPERNEO_SESSION_DOOR: join(data, 'session-door.sock') },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as { kind: string };
};
try {
  let ready = false;
  for (let i = 0; !ready && i < 240; i++) {
    if (daemon.exitCode !== null) throw new Error('Isolated daemon exited; inspect daemon.log');
    ready = await rpc('operations.list', {}).then(() => true, () => false);
    if (!ready) await pause();
  }
  assert(ready, 'isolated daemon did not become ready');
  const neo = String((await rpc('neo.open', {})).sessionId);
  assert(neo.startsWith('neo:'), neo);
  const replies = [
    send(neo, ['--kind', 'done', 'PR #1 opened.']),
    send(neo, ['A plain note without a kind.']),
  ];
  assert.deepEqual(replies.map((reply) => reply.kind), ['accepted', 'accepted']);
  const db = new Database(join(data, 'daemon.db'), { readonly: true });
  let rows: { text: string; reportKind: string | null }[] = [];
  try {
    for (let i = 0; rows.length < 2 && i < 40; i++) {
      rows = db
        .prepare(
          'SELECT text, report_kind AS reportKind FROM neo_session_messages WHERE from_session = ? AND to_session = ? ORDER BY sequence'
        )
        .all(`claude-code:${peer.sessionId}`, neo) as typeof rows;
      if (rows.length < 2) await pause();
    }
  } finally {
    db.close();
  }
  const evidence = { neo, replies, rows, transport: 'real daemon RPC and CLI session door; synthetic peer, no model or GUI' };
  writeFileSync(join(run, 'observed.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
  assert.deepEqual(
    rows.map((row) => row.reportKind),
    ['done', null],
    'Neo session messages must keep the worker report kind'
  );
} finally {
  daemon.kill('SIGTERM');
  for (let i = 0; daemon.exitCode === null && i < 60; i++) await pause();
  if (daemon.exitCode === null) daemon.kill('SIGKILL');
  await new Promise<void>((done) => server.close(() => done()));
}
