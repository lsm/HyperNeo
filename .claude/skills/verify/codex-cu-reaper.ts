import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { mock, spyOn } from 'bun:test';
import type { DriverCheck } from '../../../packages/daemon/src/lib/drivers/types.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(homedir(), join(run, 'home'));
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/claude'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
const service = join(homedir(), '.codex/computer-use/Codex Computer Use.app/Contents/MacOS/SkyComputerUseService');
const pid = 987654;
const name = 'Codex Computer Use interaction';
let young = false, recent = false, failSignal = false, denyRead = false, auto = false;
let failNotice = false;
let becomeYoungAfterRead = false;
let hold: Promise<void> | undefined;
const commands: { file: string; args: string[] }[] = [];
const notices: string[] = [];
const signals: { pid: number; signal: string }[] = [];
const events: unknown[] = [];
let closeOnAction: (() => Promise<void>) | undefined;
const realChild = await import('node:child_process');
const fakeExecFile = Object.assign(() => { throw new Error('Use promisified fixture only'); }, {
  [promisify.custom]: async (file: string, args: string[], options: { timeout: number; maxBuffer: number }) => {
    assert.equal(options.timeout, 10_000);
    assert.equal(options.maxBuffer, 32 * 1024 * 1024);
    commands.push({ file, args });
    if (file === '/usr/bin/pmset' && args[1] === 'assertions') {
      if (denyRead) throw new Error('synthetic pmset refusal');
      await hold;
      const age = young ? '00:00:01' : '20:00:00';
      if (becomeYoungAfterRead) young = true;
      return { stdout: `Listed by owning process:\n pid ${pid}(SkyComputerUseService): [0x0000000500000001] ${age} PreventUserIdleDisplaySleep named: "${name}"\n`, stderr: '' };
    }
    if (file === '/usr/bin/pmset' && args[1] === 'log') {
      const at = new Date(Date.now() - (recent ? 1_000 : 600_000)).toISOString().slice(0, 19).replace('T', ' ');
      return { stdout: `${at} +0000 Assertions PID ${pid}(SkyComputerUseService) Created PreventUserIdleDisplaySleep "${name}" 00:00:00\n`, stderr: '' };
    }
    if (file === '/bin/ps') return { stdout: `${pid} ${process.getuid!()} Mon Nov  2 08:00:00 2026 ${service}\n`, stderr: '' };
    if (file === '/usr/bin/osascript') {
      assert.equal(args[0], '-e');
      assert(args[1].includes('display notification (item 1 of argv)'));
      notices.push(args[2]);
      if (failNotice) throw new Error('synthetic notification refusal');
      return { stdout: '', stderr: '' };
    }
    throw new Error(`Refused unexpected command ${file}`);
  },
});
mock.module('node:child_process', () => ({ ...realChild, execFile: fakeExecFile }));
const kill = spyOn(process, 'kill').mockImplementation((target, signal) => {
  assert.equal(target, pid);
  assert.equal(signal, 'SIGTERM');
  signals.push({ pid: target, signal: String(signal) });
  if (failSignal) throw new Error('synthetic signal refusal');
  return true;
});
const interval = spyOn(globalThis, 'setInterval');
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
Object.defineProperty(process, 'platform', { value: 'darwin' });
const { subscribeToStructuredLogs } = await import('../../../packages/daemon/src/lib/logger.ts');
const unsubscribe = subscribeToStructuredLogs((event) => {
  if (event.module.includes('codex-cu')) {
    events.push(event);
    if (event.message.includes('action: kill -TERM')) void closeOnAction?.();
  }
});
const { cuChecks } = await import('../../../packages/daemon/src/lib/drivers/codex-cu-reaper.ts');
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
const closeAll: (() => Promise<void>)[] = [];
const add = (automatic: () => boolean) => {
  const [checker, ...rest] = cuChecks(automatic);
  assert(checker?.close); assert.equal(rest.length, 0);
  closeAll.push(checker.close);
  return { tick: () => void checker.check(), close: checker.close };
};
try {
  assert.deepEqual(cuChecks(() => true), [], 'NODE_ENV=test must not add the host checker');
  process.env.NODE_ENV = 'production';
  const { tick, close } = add(() => auto);
  tick(); await settle();
  assert.equal(notices.length, 1);
  assert.equal(notices[0], `Computer Use display-sleep assertion leak; action: kill -TERM ${pid} (SkyComputerUseService only).`);
  assert.equal(signals.length, 0);
  tick(); await settle();
  assert.equal(notices.length, 1);
  auto = true;
  const before = commands.filter((entry) => entry.args[1] === 'assertions').length;
  tick(); await settle();
  assert.equal(commands.filter((entry) => entry.args[1] === 'assertions').length - before, 2);
  assert.deepEqual(signals, [{ pid, signal: 'SIGTERM' }]);
  tick(); await settle();
  assert.equal(signals.length, 1);
  await close();
  const afterClose = commands.length;
  tick(); await settle();
  assert.equal(commands.length, afterClose);

  for (const scenario of ['young', 'recent', 'read-failure', 'signal-failure'] as const) {
    young = scenario === 'young'; recent = scenario === 'recent'; denyRead = scenario === 'read-failure'; failSignal = scenario === 'signal-failure';
    const { tick, close: end } = add(() => true);
    const beforeSignals = signals.length;
    tick(); await settle(); tick(); await settle();
    assert.equal(signals.length - beforeSignals, scenario === 'signal-failure' ? 1 : 0);
    await end();
  }
  young = recent = denyRead = failSignal = false;
  failNotice = true;
  const failedNotice = add(() => false);
  const beforeFailedNotices = notices.length;
  failedNotice.tick(); await settle(); failedNotice.tick(); await settle();
  assert.equal(notices.length - beforeFailedNotices, 1, 'A failed notification must not retry');
  await failedNotice.close();
  failNotice = false;
  becomeYoungAfterRead = true;
  const cancelled = add(() => true);
  const beforeCancelledSignals = signals.length, beforeCancelledEvents = events.length;
  cancelled.tick(); await settle();
  assert.equal(signals.length, beforeCancelledSignals);
  assert.equal(events.slice(beforeCancelledEvents).filter((event) => JSON.stringify(event).includes('action: kill -TERM')).length, 0,
    'A cancelled final recheck must not log a kill attempt');
  await cancelled.close();
  becomeYoungAfterRead = young = false;
  for (const automatic of [false, true]) {
    const { tick, close: closeDuringLog } = add(() => automatic);
    closeOnAction = closeDuringLog;
    const beforeClosedNotices = notices.length, beforeClosedSignals = signals.length;
    try {
      tick(); await settle();
      assert.equal(notices.length, beforeClosedNotices, 'Close must suppress the pending notification');
      assert.equal(signals.length, beforeClosedSignals, 'Close must suppress the pending signal');
    } finally {
      closeOnAction = undefined;
      await closeDuringLog();
    }
  }
  const beforeIndependentNotices = notices.length, beforeIndependentSignals = signals.length;
  for (let instance = 0; instance < 2; instance++) {
    const independent = add(() => false);
    independent.tick(); await settle(); independent.tick(); await settle();
    await independent.close();
  }
  assert.equal(notices.length - beforeIndependentNotices, 2, 'Deduplication belongs to each checker');
  assert.equal(signals.length, beforeIndependentSignals);
  let release!: () => void;
  hold = new Promise<void>((resolve) => { release = resolve; });
  const held = add(() => false);
  const beforeHeld = commands.length;
  held.tick(); held.tick(); await settle();
  assert.equal(commands.length - beforeHeld, 1, 'Only one check may be in flight');
  let closedDuringRead = false;
  const closingDuringRead = held.close().then(() => { closedDuringRead = true; });
  const beforeHeldNotices = notices.length, beforeHeldSignals = signals.length;
  try {
    await settle();
    assert(closedDuringRead, 'Closing must not wait for the held OS command');
  } finally {
    release(); await settle(); await closingDuringRead;
    hold = undefined;
  }
  assert.equal(notices.length, beforeHeldNotices);
  assert.equal(signals.length, beforeHeldSignals);
  assert.equal(interval.mock.calls.length, 0, 'The checker must not start a timer of its own');
  const { collectFamilyOperations } = await import('../../../packages/daemon/src/lib/rpc-handlers/family-operations/index.ts');
  const { registerDriverOperations } = await import('../../../packages/daemon/src/lib/rpc-handlers/family-operations/drivers.ts');
  const { createTestDb } = await import('../../../packages/daemon/tests/helpers/database.ts');
  process.env.NODE_ENV = 'test';
  const db = await createTestDb();
  closeAll.push(async () => db.close());
  type Context = Parameters<typeof collectFamilyOperations>[0];
  const context = {
    deps: { db,
      externalEventStore: {}, config: { dbPath: join(run, 'synthetic.db') },
      jobQueue: { enqueue: ({ queue }: { queue: string }) => assert.equal(queue, 'work.driver.health') },
      jobProcessor: { register: () => {} }, reactiveDb: { on: () => {}, off: () => {} },
      messageHub: { event: () => {} } },
    spaceGoalService: {}, longHorizonAgentRepo: {}, nodeExecutionRepo: {}, spaceTaskRepo: {},
    sessionScheduler: { registerSource: () => {} }, neoPacks: () => [], driverCleanup: closeAll,
  } as unknown as Context;
  const register = async (value?: boolean) => {
    if (value !== undefined) db.updateGlobalSettings({ codexCuAutoReap: value });
    const checks: DriverCheck[] = [];
    registerDriverOperations({ ...context, driverChecks: checks } as Context);
    closeAll.push(async () => { for (const check of checks) await check.close?.(); });
    const before = { signals: signals.length, notices: notices.length };
    for (const check of checks) void check.check();
    await settle();
    return { checks: checks.length, signals: signals.length - before.signals, notices: notices.length - before.notices };
  };
  const registered = { test: await register(), unset: {}, optedOut: {}, on: {} };
  process.env.NODE_ENV = 'production';
  registered.unset = await register(); registered.optedOut = await register(false); registered.on = await register(true);
  assert.deepEqual(registered, {
    test: { checks: 1, signals: 0, notices: 0 },
    unset: { checks: 4, signals: 1, notices: 0 },
    optedOut: { checks: 4, signals: 0, notices: 1 },
    on: { checks: 4, signals: 1, notices: 0 },
  }, 'Test mode keeps only the folder watch; only an explicit false opts out');
  Object.defineProperty(process, 'platform', { value: 'linux' });
  assert.deepEqual(cuChecks(() => true), []);
  assert(events.length > 0, 'Automatic actions, opt-out alerts and refusals must be logged');
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ pass: true, registered, notices, signals, commands, events, realMachineProof: 'not covered by this synthetic helper' }, null, 2));
  process.stdout.write('PASS: synthetic macOS command adapter, automatic default, opt-out alert, reread, failures, overlap, registration and cleanup\n');
} finally {
  process.env.NODE_ENV = 'test';
  for (const close of closeAll) await close();
  unsubscribe(); kill.mockRestore(); interval.mockRestore();
  Object.defineProperty(process, 'platform', platform);
  mock.restore();
}
