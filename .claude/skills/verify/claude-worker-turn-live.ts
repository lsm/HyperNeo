import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  sharedLiveSessions,
  type ClaudeDesktopAdapterDeps,
} from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { runClaudeRemoteControlEnsure } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { readClaudeRunningLink } from '../../../packages/daemon/src/lib/drivers/claude-running-link.ts';
import {
  CLAUDE_TURN_INPUT,
  driveClaudeTurn,
} from '../../../packages/daemon/src/lib/drivers/claude-worker-turn.ts';
import { spawnInWorker } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';

const run = resolve(process.argv.at(-1)!);
assert.deepEqual(Object.keys(process.env).filter((name) => /^(CLAUDE|ANTHROPIC)/.test(name)), []);
const folder = join(run, 'project');
const records = join(run, 'records/account/scope');
for (const path of [folder, records]) mkdirSync(path, { recursive: true });
const id = crypto.randomUUID();
const target = { sessionId: `local_${id}`, title: 'Throwaway HyperNeo check' };
writeFileSync(
  join(records, `${target.sessionId}.json`),
  JSON.stringify({ ...target, cliSessionId: id, cwd: folder, permissionMode: 'auto' })
);
const live = sharedLiveSessions(spawnInWorker);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const deps = {
  sessionsDir: join(run, 'records'),
  projectsDir: join(homedir(), '.claude/projects'),
  liveSessions: live.fresh,
  liveSessionsCurrent: live.current,
  runningLink: (session) =>
    readClaudeRunningLink(session, join(homedir(), '.claude/sessions'), spawnInWorker),
  folderExists: existsSync,
  now: Date.now,
  sleep,
  spawn: spawnInWorker,
} as Partial<ClaudeDesktopAdapterDeps> as ClaudeDesktopAdapterDeps;
const claude = async (...args: string[]) => {
  const child = spawnInWorker(['claude', ...args], { cwd: folder, stdout: 'pipe', stderr: 'pipe' });
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { output, error, code };
};
const transcript = () => {
  for (const project of readdirSync(deps.projectsDir)) {
    const path = join(deps.projectsDir, project, `${id}.jsonl`);
    if (existsSync(path)) return readFileSync(path, 'utf8');
  }
  return '';
};
const replies = () =>
  transcript()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter(({ type }) => type === 'assistant')
    .flatMap(({ message }) => message.content)
    .flatMap((part: { type: string; text?: string }) => (part.type === 'text' ? [part.text] : []));
const until = async (check: () => boolean, label: string) => {
  const deadline = Date.now() + 90_000;
  while (!check()) {
    assert(Date.now() < deadline, `timed out: ${label}`);
    await sleep(250);
  }
};
const turn = (message: string, keepOpenIdleMs?: number) => {
  const began = Date.now();
  const child = spawnInWorker(
    ['claude', '-p', '--resume', id, '--model', 'haiku', '--permission-mode', 'auto', '--allowedTools', 'Bash', ...CLAUDE_TURN_INPUT],
    { cwd: folder, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }
  );
  const since = () => Date.now() - began;
  return {
    finished: driveClaudeTurn(id, message, child, keepOpenIdleMs).then(since),
    exited: child.exited.then((code) => ({ code, afterMs: since() })),
    error: new Response(child.stderr).text(),
  };
};
const open = () => runClaudeRemoteControlEnsure(target, deps, new Map());
const isLink = (outcome: object) =>
  /^https:\/\/claude\.ai\/code\/session_/.test(String(Reflect.get(outcome, 'url')));
const hide = (outcome: object) => (isLink(outcome) ? { ...outcome, url: 'a session link' } : outcome);
const observed: Record<string, unknown> = {};
try {
  const first = await claude('-p', '--session-id', id, '--model', 'haiku', '--', 'Reply only: one');
  assert.equal(first.code, 0, first.error || first.output);

  const waiting = turn(
    'Use Bash with run_in_background true to run exactly: sleep 8; echo background-over. Then reply only: two. When that command finishes, reply only: background seen.'
  );
  await until(() => transcript().includes('sleep 8; echo background-over'), 'the message arrives');
  observed.backgroundCommand = { finishedMs: await waiting.finished, ...(await waiting.exited) };
  observed.backgroundReplies = replies();

  const working = turn('Use Bash to run exactly: sleep 25. Wait for it, then reply only: three', 5_000);
  await until(() => transcript().includes('"command":"sleep 25"'), 'the turn is working');
  const began = Date.now();
  const midTurn = await open();
  observed.midTurn = { ...hide(midTurn), afterMs: Date.now() - began, replied: replies().includes('three') };
  observed.midTurnExit = { finishedMs: await working.finished, ...(await working.exited), error: await working.error };
  assert(isLink(midTurn), JSON.stringify(midTurn));
  assert(replies().includes('three'), 'the turn kept running');

  const restarted = Date.now();
  const stopped = await open();
  observed.stopped = { ...hide(stopped), afterMs: Date.now() - restarted };
  assert(isLink(stopped), JSON.stringify(stopped));
  assert(!('ok' in stopped));
  observed.replies = replies();
  observed.passed = true;
} finally {
  const short = id.slice(0, 8);
  observed.removed = [(await claude('stop', short)).code, (await claude('rm', short)).code];
  observed.left = (await claude('agents', '--json', '--all')).output.includes(id);
  console.log(JSON.stringify({ id, ...observed }, null, 1));
}
process.exit(0);
