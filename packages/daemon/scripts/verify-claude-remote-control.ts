import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type ClaudeDesktopAdapterDeps,
  claudeTranscriptPath,
  createClaudeDesktopAdapter,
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
  withCheckedClaudeRemoteControl,
} from '../src/lib/drivers/claude-remote-control.ts';
import {
  createWorkVerbOperations,
  RemoteControlWorkResultSchema,
  WorkStatusResultSchema,
} from '../src/lib/drivers/work-operations.ts';
import { invokeOperation } from '../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../src/lib/operations/registry.ts';
import { SessionLinkRetry } from '../src/lib/neo/session-link-retry.ts';
import { readNeoSessionSource } from '../src/lib/neo/session-open-source.ts';
import { readClaudeRunningLink } from '../src/lib/drivers/claude-running-link.ts';
import { spawnProcess } from '../src/lib/runtime-spawn/index.ts';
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
const questions = new Set<string>();
let finishRead: (() => void) | undefined;
const deps: ClaudeDesktopAdapterDeps = {
  homeDir: home,
  helperDir: join(home, 'claude-desktop-helper'),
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
    assert(
      message.startsWith(
        'Call only the native Desktop tool mcp__ccd_session_mgmt__get_session with this input: {"session_id":"local_probe"}\n'
      )
    );
    assert(!questions.has(message), 'Claude drops a message that repeats the previous one');
    questions.add(message);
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

const on = await probeClaudeRemoteControl(helper, live, target.sessionId, deps);
assert.equal(on, 'on');
const late = await probeClaudeRemoteControl(helper, live, target.sessionId, deps);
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
const plan = planClaudeRemoteControl(target, [record], [], [], new Map(), 0);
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
    const receipt =
      'receipt' in capture ? capture.receipt : { executionId: id, inputId: capture.inputId };
    const [input, ...rest] = capture.rows;
    const origin = { kind: 'peer', msg_id: receipt.inputId, body: message };
    const peerInput =
      name === 'off'
        ? {
            type: 'attachment',
            uuid: `desktop-${receipt.inputId}`,
            attachment: { type: 'queued_command', isMeta: true, origin },
          }
        : {
            ...input,
            uuid: `desktop-${receipt.inputId}`,
            isMeta: true,
            turnOrigin: 'peer',
            origin,
          };
    writeRows(
      [{ type: 'queue-operation', operation: 'enqueue', content: message }, peerInput, ...rest],
      'a'
    );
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
const ref = { adapter: 'claude-desktop', id: target.sessionId };
const driver = withCheckedClaudeRemoteControl(
  createClaudeDesktopAdapter(ensureDeps),
  ensureDeps,
  async () => ({ ok: true, value: { delivered: true, remoteControl: false } })
);
const owner = createOperationRegistry(
  createWorkVerbOperations({
    adapters: () => [driver],
    daemonName: 'probe-owner',
    remote: {
      list: () => [],
      invoke: async () => {
        throw new Error('Unexpected owner forwarding');
      },
    },
  })
);
const invoke = async (registry: typeof owner, name: string, input: unknown) => {
  const outcome = await invokeOperation(registry, name, input, context.caller);
  assert.equal(outcome.kind, 'completed');
  return outcome.value;
};
const cold = WorkStatusResultSchema.parse(await invoke(owner, 'work.status', { ref }));
assert(cold.ok);
assert.equal(cold.value.remoteControl, undefined);
assert.equal(cold.value.remoteLink, undefined);
const attached = createOperationRegistry(
  createWorkVerbOperations({
    adapters: () => [],
    daemonName: 'probe-attached',
    remote: {
      list: () => [{ daemonId: 'probe-owner' }],
      invoke: (peer, name, input) => {
        assert.equal(peer, 'probe-owner');
        assert.deepEqual(input, { ref });
        return invoke(owner, name, input);
      },
    },
  })
);
const routed = await invoke(attached, 'work.remoteControl', {
  ref: { ...ref, daemon: 'probe-owner' },
});
assert.deepEqual(routed, {
  ok: true,
  value: {
    state: 'on',
    delivered: true,
    url: 'https://claude.ai/code/session_Probe2',
  },
});
assert.equal(
  RemoteControlWorkResultSchema.safeParse({ ok: true, value: { delivered: false } }).success,
  true
);
assert.equal(
  RemoteControlWorkResultSchema.safeParse({
    ok: true,
    value: { delivered: false, state: 'connecting', url: 'https://claude.ai/code/session_Probe1' },
  }).success,
  false
);
const known = WorkStatusResultSchema.parse(await invoke(owner, 'work.status', { ref }));
assert(known.ok);
assert.equal(known.value.remoteControl, 'on');
assert.equal(known.value.remoteLink, undefined);
assert.deepEqual(await driver.send!(ref, 'A synthetic work message', context), {
  ok: true,
  value: { delivered: true, remoteControl: 'on' },
});
assert.equal(sent, 4);
assert.deepEqual(waits, [5_000]);
console.log(
  JSON.stringify({
    nativeRequests: sent,
    retryWaits: waits,
    sameProcessReconnect: true,
    startStateUnknown: true,
    statusContainsBridge: false,
    routedBridge: true,
    deliveryState: 'on',
  })
);

const holder = {
  sessionId: 'local_slot-holder',
  cliSessionId: 'slot-holder',
  title: 'Worker with an open Remote Control link',
  cwd: home,
  bridgeSessionIds: ['session_ProbeSlotHolder'],
  lastActivityAt: 0,
  isArchived: false,
};
writeFileSync(join(scope, `${holder.sessionId}.json`), JSON.stringify(holder));
writeFileSync(
  claudeTranscriptPath(projectsDir, holder)!,
  JSON.stringify({ type: 'user', timestamp: new Date(1).toISOString(), entrypoint: 'sdk-cli' }) +
    '\n'
);

for (const viaPeer of [false, true]) {
  for (const blocker of ['outside-turn', 'no-slot', 'archive-pending']) {
    const work = {
      sessionId: record.cliSessionId,
      status: 'idle',
      pid: 2,
      name: target.title,
    } as const;
    const held = {
      sessionId: holder.cliSessionId,
      owner: 'desktop',
      status: 'idle',
      pid: 3,
    } as const;
    const localDeps: ClaudeDesktopAdapterDeps = {
      ...ensureDeps,
      processCap: 2,
      now: () => 60 * 60_000,
      slotWorkers: async () => [
        { id: holder.sessionId, released: blocker === 'archive-pending', named: false },
      ],
      liveSessions: async () => [
        ...live,
        ...(outside ? [{ ...work, owner: 'cli' as const }] : []),
        ...(blocked ? [held] : []),
        ...(woke ? [{ ...work, owner: 'desktop' as const }] : []),
      ],
      sendInbox: async (id, message) => {
        assert.equal(id, helper.cliSessionId);
        if (message.startsWith('Please archive')) {
          assert.equal(blocker, 'archive-pending');
          const inputId = crypto.randomUUID();
          writeRows([{ type: 'user', uuid: inputId }], 'a');
          calls.push('archive');
          return { ok: true, value: { delivered: true, receipt: { executionId: id, inputId } } };
        }
        assert(!blocked, 'A full Desktop must leave the existing Remote Control link alone');
        if (message.includes('<native_forward_request>')) {
          assert(!outside && !blocked && !woke);
          woke = true;
          calls.push('wake');
          return { ok: true, value: { delivered: true } };
        }
        assert(woke);
        assert.match(message, /mcp__ccd_session_mgmt__get_session/);
        calls.push('read');
        writeRows(turns.on.rows, 'a');
        return { ok: true, value: { delivered: true, receipt: turns.on.receipt } };
      },
    };
    let outside = blocker === 'outside-turn';
    let blocked = blocker !== 'outside-turn';
    let woke = false;
    const calls: string[] = [];
    const adapter = withCheckedClaudeRemoteControl(
      createClaudeDesktopAdapter(localDeps),
      localDeps
    );
    const ownerDeps = {
      adapters: () => [adapter],
      daemonName: 'probe-owner',
      remote: {
        list: () => [],
        invoke: async () => {
          throw new Error('Unexpected owner forwarding');
        },
      },
    };
    const registry = createOperationRegistry(createWorkVerbOperations(ownerDeps));
    const client = viaPeer
      ? createOperationRegistry(
          createWorkVerbOperations({
            ...ownerDeps,
            adapters: () => [],
            daemonName: 'probe-attached',
            remote: {
              list: () => [{ daemonId: 'probe-owner' }],
              invoke: (_peer, name, input) => invoke(registry, name, input),
            },
          })
        )
      : registry;
    const worker = viaPeer ? { ...ref, daemon: 'probe-owner' } : ref;
    const read: Parameters<typeof readNeoSessionSource>[2] = (name, input) =>
      invokeOperation(client, name, input, context.caller);
    const follow = () => readNeoSessionSource(worker, () => null, read, true, undefined, true);
    writeRows([]);
    const initial = await follow();
    assert(initial.status === 'unavailable' && initial.source === null);
    assert.match(
      initial.detail ?? '',
      /no free slot|running a turn outside Claude Desktop|Desktop has not done it yet/
    );
    assert.deepEqual(initial.retryRef, worker);
    const beforeRetry = blocker === 'archive-pending' ? ['archive'] : [];
    assert.deepEqual(calls, beforeRetry);
    outside = false;
    blocked = false;
    const recovered = Promise.withResolvers<Awaited<ReturnType<typeof follow>>['source']>();
    const watchdog = setTimeout(() => recovered.reject(new Error('Retry did not run')), 3_000);
    const retry = new SessionLinkRetry(
      async () => true,
      async () => {
        const { source: result } = await follow();
        recovered.resolve(result);
        return result?.remoteControl === 'on' ? 'on' : 'connecting';
      },
      recovered.reject,
      () => 20
    );
    try {
      retry.observe(worker, 'connecting');
      const result = await recovered.promise;
      assert.equal(
        result?.remoteControl,
        'on',
        JSON.stringify({ viaPeer, blocker, calls, result })
      );
      assert.equal(result.link, 'https://claude.ai/code/session_Probe2');
      assert.deepEqual(calls, [...beforeRetry, 'wake', 'read']);
      console.log(
        JSON.stringify({
          route: viaPeer ? 'attached' : 'local',
          blocker,
          before: initial.detail,
          after: 'on',
          calls,
        })
      );
    } finally {
      clearTimeout(watchdog);
      retry.dispose();
    }
  }
}

const registrationsDir = join(home, 'registrations');
mkdirSync(registrationsDir);
const worker = spawnProcess(['/bin/sleep', '60']);
const started = spawnProcess(['/bin/ps', '-o', 'lstart=', '-p', String(worker.pid)], {
  env: { LC_ALL: 'C', TZ: 'UTC' },
  stdout: 'pipe',
});
const registrationFile = join(registrationsDir, `${worker.pid}.json`);
const registration = {
  pid: worker.pid,
  sessionId: record.cliSessionId,
  procStart: (await new Response(started.stdout).text()).trim(),
  entrypoint: 'claude-desktop',
  version: 'probe',
  bridgeSessionId: 'session_ProbeRunning',
};
let helperRequests = 0;
const runningSessions: ClaudeDesktopAdapterDeps['liveSessions'] = async () => [
  ...live,
  { sessionId: record.cliSessionId, owner: 'desktop', status: 'idle', pid: worker.pid },
];
const runningDeps: ClaudeDesktopAdapterDeps = {
  ...ensureDeps,
  liveSessions: runningSessions,
  liveSessionsCurrent: runningSessions,
  runningLink: (session) => readClaudeRunningLink(session, registrationsDir, spawnProcess),
  sendInbox: async () => {
    helperRequests++;
    return { ok: false, reason: 'not_delivered', detail: 'Synthetic helper stop' };
  },
};
const running = withCheckedClaudeRemoteControl(
  createClaudeDesktopAdapter(runningDeps),
  runningDeps
);
const runningOwner = createOperationRegistry(
  createWorkVerbOperations({
    adapters: () => [running],
    daemonName: 'probe-running',
    remote: {
      list: () => [],
      invoke: async () => {
        throw new Error('Unexpected owner forwarding');
      },
    },
  })
);
const tap = async () => {
  helperRequests = 0;
  const { source } = await readNeoSessionSource(
    ref,
    () => null,
    (name, input) => invokeOperation(runningOwner, name, input, context.caller),
    true,
    undefined,
    true
  );
  return { link: source?.link ?? null, helperRequests };
};
try {
  writeFileSync(registrationFile, JSON.stringify(registration));
  const recorded = await tap();
  assert.deepEqual(recorded, {
    link: 'https://claude.ai/code/session_ProbeRunning',
    helperRequests: 0,
  });
  writeFileSync(registrationFile, JSON.stringify({ ...registration, bridgeSessionId: undefined }));
  const recordOff = await tap();
  rmSync(registrationFile);
  const recordMissing = await tap();
  writeFileSync(registrationFile, JSON.stringify(registration));
  worker.kill('SIGKILL');
  await worker.exited;
  const processGone = await tap();
  for (const full of [recordOff, recordMissing, processGone])
    assert.deepEqual(full, { link: null, helperRequests: 1 });
  console.log(JSON.stringify({ recorded, recordOff, recordMissing, processGone }));
} finally {
  worker.kill('SIGKILL');
}
