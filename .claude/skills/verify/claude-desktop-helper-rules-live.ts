import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  claudeTranscriptPath,
  type ClaudeDesktopAdapterDeps,
  importClaudeDesktopSession,
  runToExit,
  sharedLiveSessions,
} from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { HELPER_TOOLS } from '../../../packages/daemon/src/lib/drivers/claude-helper-permissions.ts';
import { claudeInboxName } from '../../../packages/daemon/src/lib/drivers/claude-inbox.ts';
import { createClaudeInboxDriver } from '../../../packages/daemon/src/lib/drivers/claude-inbox-driver.ts';
import { probeClaudeRemoteControl } from '../../../packages/daemon/src/lib/drivers/claude-remote-control-probe.ts';
import {
  openCurrentDesktopHelper,
  runClaudeDesktopWake,
  runClaudeHelperArchive,
  runClaudeHelperUnarchive,
  runClaudeRemoteControlEnsure,
} from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { createClaudeSessionStarter } from '../../../packages/daemon/src/lib/drivers/claude-session-starter.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';

const run = process.argv[2];
assert(run && !existsSync(run), 'Pass a fresh directory; the test folders live there.');
mkdirSync(run, { recursive: true });
const home = homedir();
const sessionsDir = join(home, 'Library/Application Support/Claude/claude-code-sessions');
const projectsDir = join(home, '.claude/projects');
const testTitle = (id: string) => `HyperNeo helper rule test ${id}`;
const titles = new Map<string, string>();
const own = new Set<string>();
const prompts: string[] = [];
const live = sharedLiveSessions(spawnProcess);

const ownRecords = join(run, 'records');
const ownScope = join(ownRecords, 'account', 'scope');
mkdirSync(ownScope, { recursive: true });
function ownRecordsDir(): string {
  for (const name of readdirSync(sessionsDir, { recursive: true, encoding: 'utf8' })) {
    const id = basename(name).match(/^local_(.+)\.json$/)?.[1];
    if (!id || !own.has(id)) continue;
    const record = JSON.parse(readFileSync(join(sessionsDir, name), 'utf8'));
    record.title = titles.get(id) ?? record.title;
    writeFileSync(join(ownScope, basename(name)), JSON.stringify(record));
  }
  return ownRecords;
}

const deps: ClaudeDesktopAdapterDeps = {
  get sessionsDir() {
    return ownRecordsDir();
  },
  projectsDir,
  machine: 'test',
  liveSessions: async () => {
    const sessions = (await live.fresh()).filter((session) => own.has(session.sessionId));
    for (const session of sessions)
      if (session.status === 'waiting') prompts.push(`${session.name}: ${session.waitingFor}`);
    return sessions;
  },
  spawn: (args, options) => {
    const named = args.indexOf('-n');
    if (args.includes('--session-id') && named > 0) {
      const id = args[args.indexOf('--session-id') + 1];
      own.add(id);
      titles.set(id, args[named + 1]);
      args = args.with(named + 1, testTitle(id));
    }
    return spawnProcess(args, options);
  },
  folderExists: existsSync,
  makeFolder: (folder) => mkdirSync(folder),
  homeDir: home,
  helperDir: join(run, 'claude-desktop-helper'),
  gitCheckout: async () => null,
  newId: () => crypto.randomUUID(),
  sleep: (ms) => Bun.sleep(ms),
  now: Date.now,
  helperBlocked: async (_id, detail) => void prompts.push(detail),
};

deps.startSession = createClaudeSessionStarter(deps);
const routes = new Map<string, { returnTo: string; inboxDir: string }>();
const inbox = createClaudeInboxDriver({
  name: claudeInboxName(run),
  routes: {
    record: async (id, returnTo, inboxDir) => void routes.set(id, { returnTo, inboxDir }),
    returnTo: (id) => routes.get(id)?.returnTo ?? null,
    inboxDirs: () => [...new Set([...routes.values()].map((route) => route.inboxDir))],
  },
  registrationsDir: join(home, '.claude', 'sessions'),
  liveSessions: deps.liveSessions,
  hasSession: () => true,
  hasRemoteDaemon: () => false,
  handoff: async () => ({ kind: 'rejected', reason: 'The live test keeps no replies.' }),
  forwardRemote: () => Promise.reject(new Error('The live test has no other daemon.')),
  onError: () => {},
});
deps.sendInbox = inbox.send;
deps.admitInbox = inbox.admit;
const context = {
  from: `session:${crypto.randomUUID()}`,
  caller: { source: 'internal' as const },
};

const targetId = crypto.randomUUID();
const targetDir = join(run, 'target');
mkdirSync(targetDir);
const target = { sessionId: `local_${targetId}`, title: testTitle(targetId) };
try {
  const made = await runToExit(
    deps,
    ['claude', '-p', '--session-id', targetId, '-n', target.title, '--permission-mode', 'auto',
      '--model', 'haiku', '--max-turns', '1', '--tools', '', '--', 'Reply only: ready.'],
    targetDir
  );
  assert.equal(made.code, 0, made.stderr || made.stdout);
  const imported = await importClaudeDesktopSession(targetId, targetDir, deps);
  assert(imported.ok, JSON.stringify(imported));

  const step = async (name: string, act: () => Promise<unknown>) => {
    const value = await act();
    console.log(name, JSON.stringify(value));
    assert.deepEqual(prompts, [], `${name} stopped on a prompt`);
    return value;
  };
  const unstarted = (await deps.liveSessions()).some(
    (session) => session.sessionId === targetId && session.spare
  );
  console.log('Desktop opened the session without starting it:', unstarted);
  const marker = `LIVE-${targetId.slice(0, 8)}`;
  const sent = await step('message', () =>
    runClaudeDesktopWake(target, `Reply only: GOT-${marker}`, deps, context)
  );
  assert.equal((sent as { value?: { delivered?: boolean } }).value?.delivered, true);
  const opened = await openCurrentDesktopHelper(deps);
  assert('value' in opened, JSON.stringify(opened));
  const helper = opened.value.record;
  assert.equal(helper.cwd, deps.helperDir);
  assert.deepEqual(await step('archive', () => runClaudeHelperArchive(target, deps)), {
    ok: true,
    value: { archived: true },
  });
  assert.deepEqual(await step('reopen', () => runClaudeHelperUnarchive(target, deps)), {
    ok: true,
    value: { unarchived: true },
  });
  const on = await step('remote control on', async () => {
    const { state } = await runClaudeRemoteControlEnsure(target, deps, new Map()).then(
      (value) => ('state' in value ? value : Promise.reject(new Error(value.detail)))
    );
    return state;
  });
  assert.equal(on, 'on');
  const read = async () =>
    probeClaudeRemoteControl(helper, await deps.liveSessions(), target.sessionId, deps);
  assert.equal(await step('read', read), 'on');

  const readRows = (record: Parameters<typeof claudeTranscriptPath>[1]) =>
    readFileSync(claudeTranscriptPath(projectsDir, record)!, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const turns = readRows({ cliSessionId: targetId, cwd: targetDir }).filter(
    (row) => JSON.stringify(row.message?.content ?? '').includes(`GOT-${marker}`)
  );
  const count = (type: string) => turns.filter((row) => row.type === type).length;
  console.log('message turns', JSON.stringify({ user: count('user'), reply: count('assistant') }));
  assert.deepEqual([count('user'), count('assistant')], [1, 1], 'The message ran once');
  const rows = readRows(helper);
  const parts = rows.flatMap((row) => (Array.isArray(row.message?.content) ? row.message.content : []));
  const calls = parts.filter((part) => part.type === 'tool_use' && part.name.startsWith('mcp__'));
  const errors = parts.filter((part) => part.type === 'tool_result' && part.is_error);
  writeFileSync(join(run, 'calls.json'), JSON.stringify({ calls, errors }, null, 2));
  console.log('tools called', JSON.stringify(calls.map((call) => call.name)));
  console.log('tool errors', JSON.stringify(errors.map((error) => error.content)));
  assert.deepEqual([...new Set(calls.map((call) => call.name))].sort(), [...HELPER_TOOLS].sort());
  assert(!JSON.stringify(errors).includes('auto mode classifier'), 'Auto mode refused a call');
  console.log('pass: no prompt and no auto mode refusal');
} finally {
  console.log('test sessions to delete', JSON.stringify([...own]));
}
process.exit(0);
