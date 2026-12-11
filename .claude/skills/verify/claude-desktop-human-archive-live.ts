import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  type ClaudeDesktopAdapterDeps,
  createClaudeDesktopAdapter,
  importClaudeDesktopSession,
  runToExit,
  sharedLiveSessions,
} from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { claudeInboxName } from '../../../packages/daemon/src/lib/drivers/claude-inbox.ts';
import { createClaudeInboxDriver } from '../../../packages/daemon/src/lib/drivers/claude-inbox-driver.ts';
import {
  runClaudeDesktopWake,
  runClaudeHelperArchive,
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
const testTitle = (id: string) => `HyperNeo human archive test ${id}`;
const titles = new Map<string, string>();
const own = new Set<string>();
const prompts: string[] = [];
const live = sharedLiveSessions(spawnProcess);

const ownRecords = join(run, 'records');
const ownScope = join(ownRecords, 'account', 'scope');
mkdirSync(ownScope, { recursive: true });
function ownRecordsDir(): string {
  for (const name of readdirSync(sessionsDir, {
    recursive: true,
    encoding: 'utf8',
  })) {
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
  handoff: async () => ({
    kind: 'rejected',
    reason: 'The live test keeps no replies.',
  }),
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
deps.archiveInApp = (archived, checkInput) => runClaudeHelperArchive(archived, deps, checkInput);
const driver = createClaudeDesktopAdapter(deps);
const ref = { adapter: 'claude-desktop', id: target.sessionId };
try {
  const made = await runToExit(
    deps,
    [
      'claude',
      '-p',
      '--session-id',
      targetId,
      '-n',
      target.title,
      '--permission-mode',
      'auto',
      '--model',
      'haiku',
      '--max-turns',
      '1',
      '--tools',
      '',
      '--',
      'Reply only: ready.',
    ],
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
  const sent = await step('message', () =>
    runClaudeDesktopWake(target, 'Reply only: ready.', deps, context)
  );
  assert.equal((sent as { value?: { delivered?: boolean } }).value?.delivered, true);
  const outsideTurn = async () =>
    (await deps.liveSessions()).some(
      (session) => session.sessionId === targetId && session.pid && session.owner !== 'desktop'
    );
  const turnDeadline = Date.now() + 180_000;
  while (await outsideTurn()) {
    assert(Date.now() < turnDeadline, 'The test session turn did not end within 3 minutes');
    await Bun.sleep(2_000);
  }
  const on = await step('remote control on', async () => {
    const value = await runClaudeRemoteControlEnsure(target, deps, new Map());
    return 'state' in value ? value.state : value;
  });
  assert.equal(on, 'on');
  const neo = await step('archive as Neo', () => driver.archive!(ref, () => null));
  assert.equal((neo as { reason?: string }).reason, 'remote_control_on');
  const human = await step('archive as the human', () =>
    driver.archive!(ref, () => null, undefined, undefined, undefined, true)
  );
  assert.deepEqual(human, { ok: true, value: { archived: true } });
  console.log('pass: Neo is refused, the human archives');
} finally {
  console.log('test sessions to delete', JSON.stringify([...own]));
}
process.exit(0);
