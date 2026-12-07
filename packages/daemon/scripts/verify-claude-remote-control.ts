import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type ClaudeDesktopAdapterDeps,
  claudeTranscriptPath,
} from '../src/lib/drivers/claude-desktop-adapter.ts';
import {
  awaitClaudeRemoteControlSwitch,
  probeClaudeRemoteControl,
} from '../src/lib/drivers/claude-remote-control-probe.ts';
import {
  desktopHelperTitle,
  nextClaudeRemoteControlStep,
  planClaudeRemoteControl,
  runClaudeRemoteControlEnsure,
} from '../src/lib/drivers/claude-remote-control.ts';
import reconnect from '../tests/fixtures/claude-remote-control-native/reconnect-records.json';
import turns from '../tests/fixtures/claude-remote-control-native/turns.json';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const sessionsDir = join(home, 'desktop-sessions');
const projectsDir = join(home, 'projects');
const scope = join(sessionsDir, 'probe-account', 'probe-scope');
const helper = {
  sessionId: 'local_helper',
  cliSessionId: turns.off.receipt.executionId,
  title: 'Probe helper',
  cwd: home,
  isArchived: false,
  lastActivityAt: 0,
  permissionMode: 'auto',
};
const live = [
  { sessionId: helper.cliSessionId, owner: 'desktop', status: 'idle', pid: 1 },
] as const;
const target = { sessionId: 'local_probe', title: 'Probe target' };
mkdirSync(scope, { recursive: true });
writeFileSync(join(scope, 'local_helper.json'), JSON.stringify(helper));
const transcript = claudeTranscriptPath(projectsDir, helper)!;
mkdirSync(dirname(transcript), { recursive: true });
const writeRows = (rows: readonly unknown[], flag = 'w') =>
  writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { flag });
let reads = 0;
let finishRead: (() => void) | undefined;
const deps: ClaudeDesktopAdapterDeps = {
  homeDir: home,
  sessionsDir,
  projectsDir,
  machine: 'probe',
  now: () => 0,
  sleep: async () => {
    assert(finishRead, 'Only the first read should await a tool result');
    finishRead();
    finishRead = undefined;
  },
  liveSessions: async () => live,
  spawn: () => {
    throw new Error('Unexpected process spawn');
  },
  folderExists: existsSync,
  makeFolder: (path) => {
    mkdirSync(path);
  },
  gitCheckout: async () => null,
  newId: () => 'unused',
  sendInbox: async (id, message) => {
    assert.equal(id, helper.cliSessionId);
    assert.equal(
      message,
      'Call only the native Desktop tool mcp__ccd_session_mgmt__get_session with this input: {"session_id":"local_probe"}'
    );
    const [input, call, , end] = turns.off.rows;
    const late = [input, call, turns.on.rows[2], end];
    const evidence = reads++ === 0 ? turns.on : turns.off;
    if (evidence === turns.on) {
      writeRows(evidence.rows.slice(0, 2));
      finishRead = () => writeRows(evidence.rows);
    } else {
      writeRows(late, 'a');
    }
    return { ok: true, value: { delivered: true, receipt: evidence.receipt } };
  },
};
const context = { from: 'session:probe', caller: { source: 'internal' as const } };

const on = await probeClaudeRemoteControl(helper, live, target.sessionId, deps, context);
assert.equal(on, 'on');
const late = await probeClaudeRemoteControl(helper, live, target.sessionId, deps, context);
assert.equal(late, 'unavailable');
assert.equal(reads, 2);

const switches = [];
for (const name of ['connecting', 'refused'] as const) {
  const captured = turns[name];
  writeRows(captured.rows);
  const receipt = { executionId: helper.cliSessionId, inputId: captured.inputId };
  switches.push(
    await awaitClaudeRemoteControlSwitch(
      { ok: true, value: { delivered: true, receipt } },
      helper,
      target.sessionId,
      deps
    )
  );
}
assert.deepEqual(switches, ['accepted', 'refused']);
const record = { ...target, cliSessionId: 'probe', isArchived: false, lastActivityAt: 0 };
const plan = planClaudeRemoteControl(target, [record], [], [], new Map(), new Map(), 0);
assert.deepEqual(plan, { freeSlots: [], wake: true });
assert.deepEqual(nextClaudeRemoteControlStep('off', 'accepted', 2), { state: 'connecting' });
console.log(
  JSON.stringify({ readRequests: reads, on, late, switches, plan, retryBudgetExhausted: true })
);

writeFileSync(
  join(scope, 'local_helper.json'),
  JSON.stringify({
    ...helper,
    title: desktopHelperTitle(helper.cliSessionId),
  })
);
const targetFile = join(scope, 'local_probe.json');
writeFileSync(targetFile, JSON.stringify({ ...record, ...reconnect['initial-on'] }));
writeRows([]);
const cases = ['on', 'off', 'connecting', 'reconnected'] as const;
let sent = 0;
const waits: number[] = [];
const ensureDeps: ClaudeDesktopAdapterDeps = {
  ...deps,
  liveSessions: async () => [
    ...live,
    { sessionId: record.cliSessionId, owner: 'desktop', status: 'idle', pid: 2 },
  ],
  sleep: async (ms) => {
    waits.push(ms);
  },
  sendInbox: async (id, message) => {
    assert.equal(id, helper.cliSessionId);
    const name = cases[sent++];
    assert(name, 'An ensure asked for an extra native tool call');
    assert.match(
      message,
      name === 'connecting' ? /set_remote_control/ : /mcp__ccd_session_mgmt__get_session/
    );
    if (name === 'reconnected') {
      writeFileSync(targetFile, JSON.stringify({ ...record, ...reconnect.reconnected }));
    }
    const capture = turns[name];
    writeRows(capture.rows, 'a');
    const receipt =
      'receipt' in capture ? capture.receipt : { executionId: id, inputId: capture.inputId };
    return { ok: true, value: { delivered: true, receipt } };
  },
};
const ensure = () => runClaudeRemoteControlEnsure(target, ensureDeps, new Map(), context);
const first = ensure();
assert.equal(ensure(), first);
assert.deepEqual(await first, {
  state: 'on',
  delivered: false,
  url: 'https://claude.ai/code/session_Probe1',
});
assert.deepEqual(await ensure(), {
  state: 'on',
  delivered: true,
  url: 'https://claude.ai/code/session_Probe2',
});
assert.equal(sent, 4);
assert.deepEqual(waits, [5_000]);
console.log(
  JSON.stringify({ nativeRequests: sent, retryWaits: waits, sameProcessReconnect: true })
);
