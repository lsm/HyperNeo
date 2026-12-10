import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  awaitClaudeReceiptTurn,
  claudeTranscriptPath,
  type ClaudeDesktopAdapterDeps,
  importClaudeDesktopSession,
  readClaudeDesktopRecords,
  runToExit,
  sendClaudeMessage,
  sharedLiveSessions,
} from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { HELPER_TOOLS } from '../../../packages/daemon/src/lib/drivers/claude-helper-permissions.ts';
import { probeClaudeRemoteControl } from '../../../packages/daemon/src/lib/drivers/claude-remote-control-probe.ts';
import {
  desktopHelperTitle,
  openCurrentDesktopHelper,
  runClaudeHelperArchive,
  runClaudeHelperUnarchive,
  runClaudeRemoteControlEnsure,
} from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';

const run = process.argv[2];
assert(run && !existsSync(run), 'Pass a fresh directory; the test folders live there.');
mkdirSync(run, { recursive: true });
const home = homedir();
const sessionsDir = join(home, 'Library/Application Support/Claude/claude-code-sessions');
const projectsDir = join(home, '.claude/projects');
const testTitle = (id: string) => `HyperNeo helper rule test ${id}`;
const helpers = new Set<string>();
const own = new Set<string>();
const prompts: string[] = [];
const live = sharedLiveSessions(spawnProcess);

const deps: ClaudeDesktopAdapterDeps = {
  sessionsDir,
  projectsDir,
  machine: 'test',
  readRecords: async () =>
    (await readClaudeDesktopRecords(sessionsDir, new Map()))
      .filter((record) => own.has(record.cliSessionId ?? ''))
      .map((record) =>
        helpers.has(record.cliSessionId!)
          ? { ...record, title: desktopHelperTitle(record.cliSessionId!) }
          : record
      ),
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
      if (args[named + 1] === desktopHelperTitle(id)) helpers.add(id);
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
  const opened = await openCurrentDesktopHelper(deps);
  assert('value' in opened, JSON.stringify(opened));
  const helper = opened.value.record;
  assert.equal(helper.cwd, deps.helperDir);
  const read = async () =>
    probeClaudeRemoteControl(helper, await deps.liveSessions(), target.sessionId, deps);
  const on = await step('remote control on', async () => {
    const { state } = await runClaudeRemoteControlEnsure(target, deps, new Map()).then(
      (value) => ('state' in value ? value : Promise.reject(new Error(value.detail)))
    );
    return state;
  });
  assert.equal(on, 'on');
  await step('remote control off', async () => {
    const sent = await sendClaudeMessage(
      helper,
      await deps.liveSessions(),
      `Please turn off Remote Control for the Claude Code session ${target.sessionId}. Call the native Desktop tool set_remote_control once with that session id and enabled false, then reply with its result.`,
      deps
    );
    assert(sent.ok, JSON.stringify(sent));
    await awaitClaudeReceiptTurn(helper, sent.value.receipt, deps);
    return sent.value.delivered;
  });
  assert.equal(await step('read', read), 'off');
  assert.deepEqual(await step('archive', () => runClaudeHelperArchive(target, deps)), {
    ok: true,
    value: { archived: true },
  });
  assert.deepEqual(await step('reopen', () => runClaudeHelperUnarchive(target, deps)), {
    ok: true,
    value: { unarchived: true },
  });

  const rows = readFileSync(claudeTranscriptPath(projectsDir, helper)!, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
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
