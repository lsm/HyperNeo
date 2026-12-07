import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type {
  Result,
  WorkDelivery,
  WorkDetail,
  WorkStarted,
} from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const [portText, run] = process.argv.slice(2);
const port = Number(portText);
assert(run && Number.isInteger(port) && port > 0 && port !== 8399);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspace = join(run, 'workspace');
mkdirSync(join(run, 'bin'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(workspace, { recursive: true });

const fakeCli = (name: string, journal: string, antigravity: boolean) => {
  writeFileSync(journal, '');
  writeFileSync(
    join(run, 'bin', name),
    `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv[2] !== 'acp') process.exit(2);
const antigravity = ${antigravity};
let mode = 'default';
let asked = 0;
const waiting = new Map();
const log = (entry) => appendFileSync(${JSON.stringify(journal)}, JSON.stringify(entry) + '\\n');
const emit = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
const select = (id, currentValue, values) => ({ id, category: id, type: 'select', currentValue,
  options: values.map((value) => ({ value, name: value })) });
const configOptions = () => [
  select('model', 'fake-model', ['fake-model']),
  select('thought_level', 'high', ['high']),
  ...(antigravity ? [select('mode', mode, ['default', 'accept-edits', 'auto', 'plan'])] : []),
];
const ask = (sessionId, kind) => new Promise((resolve) => {
  const id = 'ask-' + ++asked;
  waiting.set(id, resolve);
  emit({ id, method: 'session/request_permission', params: { sessionId,
    toolCall: { toolCallId: id, kind, rawInput: { CommandLine: 'touch made-by-' + kind } },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
});
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.id !== undefined && !frame.method) {
    log({ answer: frame.result?.outcome?.optionId ?? frame.result?.outcome?.outcome });
    waiting.get(frame.id)?.(frame.result);
    continue;
  }
  log({ method: frame.method, ...(frame.params?.configId ? { value: frame.params.value } : {}) });
  const { id, method, params } = frame;
  if (method === 'initialize')
    emit({ id, result: { protocolVersion: 1, agentCapabilities: antigravity
      ? { sessionCapabilities: { close: {}, resume: {} } } : { loadSession: true } } });
  else if (method === 'session/new')
    emit({ id, result: { sessionId: '${name}-' + Date.now(), configOptions: configOptions() } });
  else if (method === 'session/resume' || method === 'session/load')
    emit({ id, result: { configOptions: configOptions() } });
  else if (method === 'session/set_config_option') {
    if (params.configId === 'mode') mode = params.value;
    emit({ id, result: { configOptions: configOptions() } });
  } else if (method === 'session/close') emit({ id, result: {} });
  else if (method === 'session/prompt') {
    log({ promptMode: mode });
    void ask(params.sessionId, 'edit')
      .then(() => ask(params.sessionId, 'execute'))
      .then(() => emit({ id, result: { stopReason: 'end_turn' } }));
  } else emit({ id, error: { code: -32601, message: 'Method not found' } });
}
`,
    { mode: 0o700 }
  );
};
const journals = {
  'cursor-cli': join(run, 'evidence/cursor-acp.jsonl'),
  'antigravity-cli': join(run, 'evidence/antigravity-acp.jsonl'),
};
fakeCli('cursor-agent', journals['cursor-cli'], false);
fakeCli('agy', journals['antigravity-cli'], true);
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
process.chdir(run);
const app = await createDaemonApp({
  config: getConfig({ port, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
let socket: WebSocket | undefined;
const checks: [string, boolean, unknown][] = [];
try {
  const ws = createLocalSocket(`ws://127.0.0.1:${port}/ws`);
  socket = ws;
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('Isolated RPC connection failed'));
  });
  const rpc = <T>(name: string, input: object): Promise<T> => {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name} timed out`)), 20_000);
      const receive = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.id !== id && reply.requestId !== id) return;
        clearTimeout(timer);
        ws.removeEventListener('message', receive);
        if (reply.error) reject(new Error(JSON.stringify(reply.error)));
        else resolve(reply.data);
      };
      ws.addEventListener('message', receive);
      ws.send(
        JSON.stringify({
          id, type: 'REQ', sessionId: 'global', method: 'operation.invoke',
          data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0',
        })
      );
    });
  };
  type Adapter = keyof typeof journals;
  const take = (adapter: Adapter) => {
    const lines = readFileSync(journals[adapter], 'utf8').trim().split('\n').filter(Boolean);
    writeFileSync(journals[adapter], '');
    return lines.map((line) => JSON.parse(line) as Record<string, string>);
  };
  const settle = async (ref: WorkStarted['ref']) => {
    let detail = await rpc<Result<WorkDetail>>('work.status', { ref });
    for (let tries = 0; detail.ok && detail.value.status === 'running' && tries < 200; tries++) {
      await Bun.sleep(25);
      detail = await rpc<Result<WorkDetail>>('work.status', { ref });
    }
    return detail;
  };
  const start = (adapter: Adapter, permissionMode: string) =>
    rpc<Result<WorkStarted>>('work.start', {
      adapter,
      place: { machine: hostname(), folder: workspace, name: 'Fixture workspace' },
      title: `${adapter} ${permissionMode}`,
      message: 'Edit a file, then run a command.',
      model: 'fake-model',
      effort: 'high',
      permissionMode,
    });
  const check = (name: string, pass: boolean, seen: unknown) => checks.push([name, pass, seen]);
  const answers = (frames: Record<string, string>[]) =>
    frames.filter((frame) => 'answer' in frame).map((frame) => frame.answer);
  const answer = async (ref: WorkStarted['ref'], message: string) => {
    const sent = await rpc<Result<WorkDelivery>>('work.send', { ref, message });
    return { sent, settled: await settle(ref) };
  };
  const asked = (detail: Result<WorkDetail>) =>
    detail.ok && detail.value.status === 'needs_you' ? detail.value.turnQuestion : undefined;
  const run = async (adapter: Adapter, permissionMode: string) => {
    const started = await start(adapter, permissionMode);
    const settled = started.ok ? await settle(started.value.ref) : started;
    return { started, settled, frames: take(adapter) };
  };

  const cursorBypass = await run('cursor-cli', 'bypassPermissions');
  check(
    'Cursor bypassPermissions allows the edit and the command',
    cursorBypass.started.ok &&
      cursorBypass.started.value.permissionMode === 'bypassPermissions' &&
      JSON.stringify(answers(cursorBypass.frames)) === '["allow","allow"]',
    cursorBypass
  );
  const cursorEdits = await run('cursor-cli', 'acceptEdits');
  const commandQuestion = asked(cursorEdits.settled);
  const wake = cursorEdits.started.ok
    ? await answer(
        cursorEdits.started.value.ref,
        '<daemon-note kind="scheduled_wake">\nCheck in.\n</daemon-note>'
      )
    : undefined;
  check(
    'Cursor keeps the command held when a scheduled wake arrives',
    wake?.sent.ok === false &&
      wake.sent.reason === 'busy' &&
      asked(wake.settled)?.id === commandQuestion?.id &&
      answers(take('cursor-cli')).length === 0,
    wake
  );
  const cursorDenied = cursorEdits.started.ok
    ? await answer(cursorEdits.started.value.ref, 'deny')
    : undefined;
  const cursorDeniedFrames = take('cursor-cli');
  check(
    'Cursor acceptEdits allows the edit and asks Neo about the command',
    cursorEdits.started.ok &&
      JSON.stringify(answers(cursorEdits.frames)) === '["allow"]' &&
      !!commandQuestion?.text.includes('touch made-by-execute') &&
      JSON.stringify(commandQuestion.actions) === '["approve","deny"]',
    cursorEdits
  );
  check(
    'Cursor cancels the held command when the answer is deny, and the turn ends',
    cursorDenied?.sent.ok === true &&
      cursorDenied.sent.value.delivered &&
      JSON.stringify(answers(cursorDeniedFrames)) === '["cancelled"]' &&
      cursorDenied.settled.ok &&
      cursorDenied.settled.value.status === 'done',
    { cursorDenied, cursorDeniedFrames }
  );
  for (const mode of ['auto', 'default']) {
    const refused = await run('cursor-cli', mode);
    check(
      `Cursor refuses ${mode} before starting the CLI`,
      !refused.started.ok &&
        refused.started.reason === 'unsupported' &&
        refused.started.notSent === true &&
        refused.frames.length === 0,
      refused
    );
  }

  const agyEdits = await run('antigravity-cli', 'acceptEdits');
  check(
    'Antigravity acceptEdits sets mode accept-edits before the first prompt',
    agyEdits.started.ok &&
      agyEdits.started.value.permissionMode === 'acceptEdits' &&
      agyEdits.frames.find((frame) => frame.method === 'session/set_config_option')?.value ===
        'accept-edits' &&
      agyEdits.frames.find((frame) => 'promptMode' in frame)?.promptMode === 'accept-edits',
    agyEdits
  );
  if (agyEdits.started.ok) {
    const edit = await answer(agyEdits.started.value.ref, 'approve');
    const command = await answer(agyEdits.started.value.ref, 'deny');
    const held = take('antigravity-cli');
    check(
      'Antigravity holds both requests for Neo, allows on approve and cancels on deny',
      !!asked(agyEdits.settled)?.text.includes('edit') &&
        !!asked(edit.settled)?.text.includes('touch made-by-execute') &&
        JSON.stringify(answers(held)) === '["allow","cancelled"]' &&
        command.settled.ok &&
        command.settled.value.status === 'done',
      { agyEdits, edit, command, held }
    );
    const sent = await rpc<Result<WorkDelivery>>('work.send', {
      ref: agyEdits.started.value.ref,
      message: 'Next step.',
    });
    await settle(agyEdits.started.value.ref);
    const frames = take('antigravity-cli');
    check(
      'Antigravity sets accept-edits again when the session is resumed',
      sent.ok &&
        frames.some((frame) => frame.method === 'session/resume') &&
        frames.find((frame) => 'promptMode' in frame)?.promptMode === 'accept-edits',
      { sent, frames }
    );
  }
  const agyBypass = await run('antigravity-cli', 'bypassPermissions');
  check(
    'Antigravity bypassPermissions allows the edit and the command',
    agyBypass.started.ok &&
      JSON.stringify(answers(agyBypass.frames)) === '["allow","allow"]',
    agyBypass
  );
} finally {
  socket?.close();
  await app.cleanup();
}
writeFileSync(join(run, 'evidence/acp-permission-level.json'), JSON.stringify(checks, null, 2));
let failed = 0;
for (const [name, pass, seen] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`);
  if (!pass) {
    failed++;
    console.log(JSON.stringify(seen));
  }
}
console.log(`${checks.length - failed}/${checks.length} passed`);
process.exit(failed ? 1 : 0);
