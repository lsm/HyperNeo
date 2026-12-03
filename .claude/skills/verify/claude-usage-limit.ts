import { strict as assert } from 'node:assert';
import { createConnection, createServer } from 'node:net';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { usageLimitReset } from '../../../packages/daemon/src/lib/drivers/driver-limit.ts';

const [portText, runText] = process.argv.slice(-2);
const port = Number(portText), run = resolve(runText);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert(Number.isInteger(port) && port >= 0 && port < 65536 && port !== 8399);
assert(!existsSync(join(run, 'data')));
const home = join(run, 'home'), evidence = join(run, 'evidence'), cwd = join(run, 'workspace');
const records = join(home, 'Library/Application Support/Claude/claude-code-sessions/synthetic/account');
const registrations = join(home, '.claude/sessions');
const projects = join(home, '.claude/projects', cwd.replace(/[/.]/g, '-'));
for (const folder of [evidence, cwd, records, registrations, projects, join(run, 'bin')]) mkdirSync(folder, { recursive: true });
chmodSync(registrations, 0o700);
const id = crypto.randomUUID(), pid = 9001, title = 'Synthetic limited receiver';
writeFileSync(join(records, `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id, cwd, title, permissionMode: 'auto' }));
writeFileSync(join(evidence, 'native-sessions.json'), JSON.stringify([{ id, title, cwd, permissionMode: 'auto', pid, status: 'idle' }]));
const clockIn = (zone: string, hoursAhead: number) => {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(Date.now() + hoursAhead * 3_600_000));
  return `${hour % 12 || 12}${hour < 12 ? 'am' : 'pm'}`;
};
const weekly = `You've hit your weekly limit · resets ${clockIn('America/New_York', 2)} (America/New_York)`;
const session = `You've hit your session limit · resets ${clockIn('Asia/Kolkata', 6)} (Asia/Kolkata)`;
writeFileSync(join(evidence, 'fault'), 'usage-limit');
writeFileSync(join(evidence, 'limit-text'), weekly);
const transcript = join(projects, `${id}.jsonl`);
writeFileSync(transcript, '');
const socketPath = join(registrations, `${pid}.sock`);
writeFileSync(join(registrations, `${pid}.json`), JSON.stringify({ sessionId: id, pid, procStart: 1, entrypoint: 'claude-desktop', version: '2.1.302', peerProtocol: 1, peerFeatures: ['notify_idle'], messagingSocketPath: socketPath }));
const fixture = fileURLToPath(new URL('../../../packages/daemon/tests/fixtures/claude-b1-cli.ts', import.meta.url));
writeFileSync(join(run, 'bin/claude'), `#!/usr/bin/env bun\nawait import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/ps'), `#!/bin/sh\nprintf '%s\\n' '${pid} 1 ${pid} 00:20 claude --resume ${id} --permission-mode=auto'\n`, { mode: 0o700 });
const observed: unknown[] = [];
const peer = createServer(socket => {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    if (!buffer.endsWith('\n')) return;
    const frame = JSON.parse(buffer);
    const reply = createConnection(frame.from.slice(4));
    reply.on('error', error => observed.push({ receiptError: String(error) }));
    reply.once('connect', () => reply.end(JSON.stringify({ type: 'control', action: 'peer_message_status', from: `uds:${socketPath}`, orig_msg_id: frame.msg_id, status: 'held' }) + '\n'));
    socket.end();
  });
});
await new Promise<void>(done => peer.listen(socketPath, done));
chmodSync(socketPath, 0o600);
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
try {
  app = await createDaemonApp({ config: getConfig({ port, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  await app.db.createSession({ id: 'synthetic-origin', title: 'Synthetic origin', workspacePath: cwd, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  assert.notEqual(app.server.port, 8399);
  ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('connection failed')); });
  const invoke = <T,>(name: string, input: unknown) => new Promise<T>((done, fail) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => { ws!.removeEventListener('message', receive); fail(new Error(`${name} timed out`)); }, 120000);
    const receive = (event: MessageEvent) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== requestId && reply.requestId !== requestId) return;
      clearTimeout(timer); ws!.removeEventListener('message', receive); observed.push({ name, input, reply });
      if (reply.error) fail(new Error(JSON.stringify(reply.error))); else done(reply.data);
    };
    ws!.addEventListener('message', receive);
    ws!.send(JSON.stringify({ id: requestId, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  type Health = { status: string; reason: string; limitedUntil?: number };
  const health = async () => {
    const listed = await invoke<{ ok: true; value: { id: string; health?: Health }[] }>('work.adapters', {});
    return Object.fromEntries(listed.value.map(adapter => [adapter.id, adapter.health]));
  };
  const before = await health();
  assert(!before['claude-desktop']?.limitedUntil && !before['claude-code']?.limitedUntil, 'No limit before the refusal');
  const sentAt = Date.now();
  const refused = await invoke<{ ok: false; reason: string; detail: string; retryAt?: number }>('work.send', { ref: { adapter: 'claude-desktop', id: `local_${id}` }, from: 'session:synthetic-origin', message: 'LIMITED_SEND_MARKER' });
  const weeklyReset = usageLimitReset(weekly, sentAt)!;
  assert(!refused.ok && refused.reason === 'usage_limited', JSON.stringify(refused));
  assert.equal(refused.detail, weekly);
  assert(refused.retryAt && Math.abs(refused.retryAt - weeklyReset) < 1000, 'retryAt is the next named hour in New York');
  const afterRefusal = await health();
  for (const driver of ['claude-desktop', 'claude-code'])
    assert.deepEqual(
      { status: afterRefusal[driver]?.status, reason: afterRefusal[driver]?.reason, limitedUntil: afterRefusal[driver]?.limitedUntil },
      { status: 'unavailable', reason: weekly, limitedUntil: refused.retryAt },
      `${driver} is limited until the reset`
    );
  appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), sessionId: id, timestamp: new Date().toISOString(), isApiErrorMessage: true, error: 'rate_limit', message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: session }] } }) + '\n');
  const status = await invoke<{ ok: boolean }>('work.status', { ref: { adapter: 'claude-desktop', id: `local_${id}` } });
  assert(status.ok, JSON.stringify(status));
  const sessionReset = usageLimitReset(session, Date.now())!;
  assert(sessionReset > refused.retryAt!, 'The session reset is later than the weekly reset');
  const afterStatus = await health();
  for (const driver of ['claude-desktop', 'claude-code'])
    assert.deepEqual(
      { status: afterStatus[driver]?.status, reason: afterStatus[driver]?.reason, limitedUntil: afterStatus[driver]?.limitedUntil },
      { status: 'unavailable', reason: session, limitedUntil: sessionReset },
      `${driver} follows the limit the last turn ended on`
    );
  const events = join(evidence, 'native-events.jsonl');
  const relays = () => (existsSync(events) ? readFileSync(events, 'utf8') : '').split('\n').filter(line => line.includes('"kind":"relay"')).length;
  const relaysBefore = relays();
  assert(relaysBefore > 0, 'The first send started a relay');
  const gated = { ok: false, reason: 'usage_limited', detail: session, retryAt: sessionReset };
  const resend = await invoke<unknown>('work.send', { ref: { adapter: 'claude-desktop', id: `local_${id}` }, from: 'session:synthetic-origin', message: 'GATED_SEND_MARKER' });
  assert.deepEqual(resend, gated, 'A send while limited is refused');
  const archive = await invoke<{ ok: boolean; reason?: string; detail?: string }>('neo.session.archive', { ref: { adapter: 'claude-desktop', id: `local_${id}` } });
  assert(!archive.ok && JSON.stringify(archive).includes('usage_limited'), `An archive while limited is refused: ${JSON.stringify(archive)}`);
  assert.equal(relays(), relaysBefore, 'No claude process was started while limited');
  const result = { result: 'pass', retryAt: new Date(refused.retryAt).toISOString(), statusLimitedUntil: new Date(sessionReset).toISOString(), relays: relaysBefore, gatedSend: resend, gatedArchive: archive, health: afterStatus };
  observed.push(result);
  console.log(`PASS: ${JSON.stringify(result)}`);
} finally {
  ws?.close();
  await app?.cleanup();
  await new Promise<void>(done => peer.close(() => done()));
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify({ observed, resourcesClosed: true }, null, 2));
}
