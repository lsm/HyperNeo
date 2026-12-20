import { strict as assert } from 'node:assert';
import { createConnection, createServer } from 'node:net';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const repo = resolve(import.meta.dir, '../../..');
const worker = process.argv[2] === 'worker';
const installed = worker || process.argv[2] === 'desktop';
const { createDaemonApp } = await import(join(repo, 'packages/daemon/src/app.ts'));
const { getConfig } = await import(join(repo, 'packages/daemon/src/config.ts'));
const { createLocalSocket } = await import(join(repo, 'packages/daemon/src/lib/pairing/local-credential.ts'));
const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.NODE_ENV, 'test');
assert(!existsSync(join(run, 'data')));
const evidence = join(run, 'evidence'), cwd = join(run, 'workspace');
const records = join(run, 'home/Library/Application Support/Claude/claude-code-sessions/synthetic/account');
const registrations = join(run, 'home/.claude/sessions');
const projects = join(run, 'home/.claude/projects', cwd.replace(/[/.]/g, '-'));
for (const dir of [evidence, cwd, registrations]) mkdirSync(dir, { recursive: true });
chmodSync(registrations, 0o700);
const id = crypto.randomUUID(), pid = 9001;
const state = { id, title: 'Synthetic target', cwd, permissionMode: 'auto', pid, status: 'idle' };
let mode = 'prompting';
const stateFile = join(evidence, 'native-sessions.json');
const saveState = (rows = [state]) => writeFileSync(stateFile, JSON.stringify(rows));
saveState();
const registrationFile = join(registrations, `${pid}.json`), socketPath = join(registrations, `${pid}.sock`);
const registration = { sessionId: id, pid, procStart: 1, entrypoint: installed ? 'claude-desktop' : 'sdk-cli', version: '2.1.302', peerProtocol: 1, peerFeatures: ['notify_idle'], messagingSocketPath: socketPath };
const saveRegistration = (value: unknown = registration) => writeFileSync(registrationFile, JSON.stringify(value));
saveRegistration();
const transcript = join(projects, `${id}.jsonl`);
const fixture = join(repo, 'packages/daemon/tests/fixtures/claude-b1-cli.ts');
writeFileSync(join(run, 'bin/claude'), `#!/usr/bin/env bun\nawait import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
writeFileSync(join(run, 'bin/script'), `#!/usr/bin/env bun\nprocess.argv.push('--synthetic-desktop-import');\nawait import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
for (const name of ['gh', 'open']) writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(join(evidence, 'process-mode'), 'auto');
writeFileSync(join(run, 'bin/ps'), `#!/bin/sh\nprintf '%s\\n' '${pid} 1 ${pid} 00:20 claude --resume ${id} --permission-mode '$(cat '${join(evidence, 'process-mode')}')\n`, { mode: 0o700 });
let policy = 'accept';
type PeerFrame = { msg_id: string; uuid: string; from: string; message: { content: string } };
const observed: unknown[] = [], frames: (PeerFrame & { receiverStatus: string; receiverMode: string })[] = [], receipts: { at: number; inputId: string; status: string }[] = [], pending = new Map<string, PeerFrame>();
const timers = new Set<ReturnType<typeof setTimeout>>();
function receipt(frame: PeerFrame, status: string) {
  receipts.push({ at: Date.now(), inputId: frame.msg_id, status });
  const reply = createConnection(frame.from.slice(4));
  reply.on('error', error => observed.push({ receiptError: String(error) }));
  reply.once('connect', () => reply.end(JSON.stringify({ type: 'control', action: 'peer_message_status', from: `uds:${socketPath}`, orig_msg_id: frame.msg_id, status }) + '\n'));
}
function accept(frame: PeerFrame) {
  appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: frame.uuid, timestamp: new Date().toISOString(), message: { role: 'user', content: frame.message.content } }) + '\n');
}
const peer = createServer(socket => {
  let buffer = ''; socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk; if (!buffer.endsWith('\n')) return;
    const frame = JSON.parse(buffer); frames.push({ ...frame, receiverStatus: state.status, receiverMode: mode });
    const sender = /from-mode="([^"]+)"/.exec(frame.message.content)?.[1];
    if (policy === 'accept' && sender === mode) accept(frame);
    else if (policy === 'refuse') receipt(frame, 'refused');
    else {
      pending.set(frame.msg_id, frame); receipt(frame, 'held');
      const timer = setTimeout(() => { timers.delete(timer); if (pending.delete(frame.msg_id)) receipt(frame, 'expired'); }, 250);
      timers.add(timer);
    }
    socket.end();
  });
});
await new Promise<void>(done => peer.listen(socketPath, done)); chmodSync(socketPath, 0o600);
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, ws: WebSocket | undefined;
const delay = (ms: number) => new Promise(done => setTimeout(done, ms));
try {
  assert(!existsSync(projects) && !existsSync(join(run, 'home/Library/Application Support/Claude/claude-code-sessions')));
  if (!installed) writeFileSync(stateFile, 'invalid discovery output');
  app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  assert.notEqual(app.server.port, 8399);
  mkdirSync(projects, { recursive: true }); writeFileSync(transcript, ''); if (installed) { mkdirSync(records, { recursive: true }); writeFileSync(join(records, `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id, cwd, title: 'Synthetic target', permissionMode: 'auto' })); }
  await app.jobProcessor.stop();
  await app.db.createSession({ id: 'synthetic-origin', title: 'Synthetic origin', workspacePath: cwd, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('RPC connection failed')); });
  const send = (label: string, adapter = 'claude-code', target = id, timeoutMs = 45_000) => new Promise<import('../../../packages/daemon/src/lib/drivers/types.ts').Result<import('../../../packages/daemon/src/lib/drivers/types.ts').WorkDelivery>>((done, fail) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error('RPC timeout')), timeoutMs);
    const receive = (event: MessageEvent) => {
      const reply = JSON.parse(String(event.data)); if (reply.id !== requestId && reply.requestId !== requestId) return;
      clearTimeout(timer); ws!.removeEventListener('message', receive); observed.push({ label, reply });
      if (reply.error) fail(new Error(JSON.stringify(reply.error))); else done(reply.data);
    };
    ws!.addEventListener('message', receive);
    ws!.send(JSON.stringify({ id: requestId, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name: 'work.send', input: { ref: { adapter, id: target }, from: 'session:synthetic-origin', message: label } }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  if (worker) {
    app.db.getDatabase().prepare("INSERT INTO work_started_sessions (adapter, id, started_at, kind) VALUES ('claude-desktop', ?, ?, 'worker')").run(`local_${id}`, Date.now());
    const deliver = (label: string) => send(label, 'claude-desktop', `local_${id}`);
    for (const status of ['idle', 'busy']) {
      state.status = status; saveState();
      const active = await deliver(`ACTIVE_${status}`);
      assert(active.ok && active.value.delivered, JSON.stringify(active));
    }
    assert.equal(frames.length, 2);
    state.status = 'idle'; saveState(); saveRegistration({ ...registration, spare: true });
    writeFileSync(join(run, 'home', '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['mcp__ccd_session_mgmt__send_message'] } }));
    const result = await deliver('CONTINUE_WORKER');
    assert(result.ok && result.value.delivered, JSON.stringify(result));
    assert.equal(frames.length, 2);
    const turns = readFileSync(join(evidence, 'native-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(event => event.kind === 'headless-turn');
    assert.deepEqual(turns.map(turn => turn.target), [id]);
    assert.equal(readFileSync(transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.type === 'user' && row.message.content === 'CONTINUE_WORKER').length, 1);
    appendFileSync(transcript, JSON.stringify({ type: 'permission-mode', sessionId: id, permissionMode: 'auto' }) + '\n');
    writeFileSync(join(registrations, '9002.json'), JSON.stringify({ ...registration, pid: 9002, spare: true }));
    saveRegistration({ ...registration, entrypoint: 'sdk-cli' });
    saveState([{ ...state, pid: 9002 }, { ...state, status: 'busy' }]);
    const follow = await deliver('FOLLOW_RUNNING_TURN');
    assert(follow.ok && follow.value.delivered, JSON.stringify(follow));
    assert.equal(frames.length, 3);
    assert(frames.at(-1)?.message.content.includes('FOLLOW_RUNNING_TURN'));
    writeFileSync(join(registrations, '9002.json'), JSON.stringify({ ...registration, pid: 9002 }));
    const conflict = await deliver('TWO_OWNERS');
    assert(!conflict.ok && conflict.reason === 'unreachable', JSON.stringify(conflict));
    assert.equal(frames.length, 3);
    console.log('PASS: two Desktop frames, one standby resume, one CLI frame alongside a spare, two owners refused');
  } else {
  if (!installed) {
    const failedProbe = await send('LIVE_PROBE_FAILURE'); assert(!failedProbe.ok && failedProbe.reason === 'unreachable', JSON.stringify(failedProbe)); assert.equal(frames.length, 0); saveState();
  }
  const modes = installed ? ['auto'] : ['default', 'auto', 'plan', 'bypassPermissions'];
  for (const receiverMode of modes) {
    mode = receiverMode === 'bypassPermissions' ? 'bypass' : 'prompting';
    appendFileSync(transcript, JSON.stringify({ type: 'user', sessionId: id, permissionMode: receiverMode, message: { role: 'user', content: 'Earlier turn' } }) + '\n');
    if (!installed) appendFileSync(transcript, JSON.stringify({ type: 'user', sessionId: id, isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_synthetic', content: 'ok' }] } }) + '\n');
    for (const status of ['idle', 'busy']) {
      state.status = status; saveState();
      const marker = `ACCEPT_${receiverMode}_${status}`;
      const result = await send(marker);
      assert(result.ok, JSON.stringify(result));
      assert(readFileSync(transcript, 'utf8').includes(marker));
      assert.equal(receipts.filter(r => r.inputId === result.value.receipt.inputId).length, 0);
      if (installed) assert(result.value.delivered, 'Desktop alias must confirm transcript delivery');
      else assert(result.value.unconfirmed, 'CLI socket writes remain explicitly unconfirmed');
    }
  }
  if (installed) {
    const beforeSpare = frames.length;
    const transcriptBefore = readFileSync(transcript, 'utf8');
    state.status = 'idle'; saveState(); saveRegistration({ ...registration, spare: true });
    const userSettings = join(run, 'home', '.claude', 'settings.json');
    const settingsBefore = existsSync(userSettings) ? readFileSync(userSettings, 'utf8') : '{}';
    writeFileSync(userSettings, JSON.stringify({ ...JSON.parse(settingsBefore), permissions: { deny: ['mcp__ccd_session_mgmt__send_message'] } }));
    const spare = await send('UNSTARTED_DESKTOP_SESSION');
    writeFileSync(userSettings, settingsBefore);
    assert(!spare.ok && spare.reason === 'not_delivered' && spare.notSent && spare.detail.includes('deny rule'), JSON.stringify(spare));
    assert.equal(frames.length, beforeSpare, 'An unstarted session gets no queued copy');
    assert.equal(readFileSync(transcript, 'utf8'), transcriptBefore);
    const starterFolder = join(run, 'data/claude-desktop-starter');
    const deadStarter = { ...state, id: crypto.randomUUID(), cwd: starterFolder, pid: 0 };
    deadStarter.title = `desktop-starter-${deadStarter.id}`;
    mkdirSync(starterFolder, { recursive: true });
    writeFileSync(join(records, `local_${deadStarter.id}.json`), JSON.stringify({ sessionId: `local_${deadStarter.id}`, cliSessionId: deadStarter.id, cwd: starterFolder, title: deadStarter.title, permissionMode: 'auto', lastActivityAt: 1 }));
    writeFileSync(join(evidence, 'blocked-imports.json'), JSON.stringify([deadStarter.id]));
    saveState([state, deadStarter]);
    const trigger = join(starterFolder, 'start-request');
    let fired = '';
    const desktopHook = setInterval(() => {
      const request = existsSync(trigger) ? readFileSync(trigger, 'utf8') : '';
      if (request === fired) return;
      fired = request;
      const hook = JSON.parse(readFileSync(join(starterFolder, '.claude/settings.local.json'), 'utf8')).hooks.FileChanged[0].hooks[0];
      observed.push({ desktopHook: hook });
      if (hook.type === 'mcp_tool' && hook.input.session_id === `local_${id}`) saveRegistration({ ...registration, spare: false });
    }, 100);
    try {
      for (const label of ['DEAD_STARTER_REPLACED', 'REPLACEMENT_REUSED']) {
        saveRegistration({ ...registration, spare: true });
        const replaced = await send(label, 'claude-code', id, 150_000);
        assert(replaced.ok && replaced.value.delivered, JSON.stringify(replaced));
        assert.equal(readFileSync(transcript, 'utf8').split(label).length, 2, 'Delivered exactly once');
      }
    } finally {
      clearInterval(desktopHook);
    }
    const starterEvents = readFileSync(join(evidence, 'native-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const madeStarters = starterEvents.filter(e => e.kind === 'prepare').map(e => e.id);
    assert.equal(madeStarters.length, 1, 'One new starter serves both sends');
    assert.deepEqual(starterEvents.filter(e => e.kind === 'import').map(e => e.id), [deadStarter.id, ...madeStarters]);
    saveState();
    saveRegistration({ ...registration, spare: false });
    const claimed = await send('STARTED_DESKTOP_SESSION');
    assert(claimed.ok && claimed.value.delivered, JSON.stringify(claimed));
    state.pid = 0; saveState();
    const stopped = await send('STOPPED_DESKTOP_ALIAS');
    assert(stopped.ok && stopped.value.delivered, JSON.stringify(stopped));
    const events = readFileSync(join(evidence, 'native-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.filter(e => e.kind === 'headless-turn').length, 1);
    assert(!events.some(e => e.kind === 'relay'));
    state.pid = pid; saveState();
    saveRegistration({ ...registration, entrypoint: 'sdk-cli' });
    mode = 'prompting'; writeFileSync(join(evidence, 'process-mode'), 'auto');
    const registeredCli = await send('REGISTERED_DESKTOP_CLI_OWNER');
    assert(registeredCli.ok && registeredCli.value.delivered, JSON.stringify(registeredCli));
  } else {
    mode = 'prompting'; writeFileSync(join(evidence, 'process-mode'), 'auto');
    for (const receiverPolicy of ['hold', 'refuse']) {
      policy = receiverPolicy;
      const before = frames.length;
      const result = await send(`POLICY_${policy}`);
      assert(result.ok && result.value.unconfirmed, JSON.stringify(result));
      await delay(450);
      assert.equal(frames.length, before + 1, 'Never auto-resend a held or refused input');
      assert(!readFileSync(transcript, 'utf8').includes(`POLICY_${policy}`));
      assert(receipts.some(r => r.inputId === result.value.receipt.inputId && r.status === (policy === 'hold' ? 'held' : 'refused')));
    }
    policy = 'accept';
    appendFileSync(transcript, JSON.stringify({ type: 'user', sessionId: id, permissionMode: 'future-mode', message: { role: 'user', content: 'Earlier turn' } }) + '\n');
    const before = frames.length;
    const unknownMode = await send('UNKNOWN_MODE');
    assert(!unknownMode.ok && unknownMode.reason === 'unsupported', JSON.stringify(unknownMode));
    assert.match(unknownMode.detail, /receiver.*mode.*unknown/i);
    assert.equal(frames.length, before);
    appendFileSync(transcript, JSON.stringify({ type: 'user', sessionId: id, permissionMode: 'auto', message: { role: 'user', content: 'Earlier turn' } }) + '\n');
  }
  saveRegistration({ ...registration, entrypoint: 'unknown-host' });
  const beforeRejected = frames.length;
  const unknown = await send('UNKNOWN_REGISTRATION'); assert(!unknown.ok && unknown.reason === 'unreachable');
  saveRegistration(); saveState([state, { ...state, pid: 9002 }]);
  const ambiguous = await send('DUPLICATE_UUID'); assert(!ambiguous.ok && ambiguous.reason === 'unreachable');
  if (!installed) {
    saveState([]); const stopped = await send('STOPPED_TARGET'); assert(!stopped.ok && stopped.reason === 'unreachable');
  }
  saveState(); const wrongId = await send('DESKTOP_ID_ON_CODE_ROUTE', 'claude-code', `local_${id}`); assert(!wrongId.ok && wrongId.reason === 'unreachable');
  assert.equal(frames.length, beforeRejected, 'Ownership rejections never write');
  await delay(400);
  const raw = app.db.getDatabase();
  const receiptJobs = raw.query("SELECT queue, status, payload FROM job_queue WHERE payload LIKE '%Claude inbox transport fact%'").all();
  observed.push({ result: 'pass', installed, syntheticPeer: true, expiryMs: 250, port: app.server.port, receiptJobs });
  console.log(`PASS: isolated daemon ${installed ? 'registered Desktop live/unstarted/dead starter replaced/stopped/CLI-owned' : 'Desktop absent; CLI default/auto/plan/bypass; unknown mode; hold/refuse without resend'}; owner uniqueness and wrong-id refusal.`);
  }
} finally {
  for (const timer of timers) clearTimeout(timer);
  ws?.close(); await app?.cleanup(); await new Promise<void>(done => peer.close(() => done()));
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify({ observed, frames, receipts, resourcesClosed: true }, null, 2));
}
