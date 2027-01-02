import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { workerWorkEnvironment } from '../../../packages/daemon/src/lib/work-locations.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
const evidence = join(run, 'evidence');
const workspace = join(run, 'workspace');
mkdirSync(evidence, { recursive: true });
mkdirSync(workspace, { recursive: true });
const log = join(evidence, 'claude.log');
const shellOutput = join(evidence, 'cargo-build-dir.txt');
const state = join(run, 'claude-bg.state');
const session = 'ea644d62-5fc4-4cd2-a449-601ab634fd49';
const todoId = process.argv.includes('--unassigned') ? undefined : 'background-cargo';
writeFileSync(join(run, 'bin', 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(
  join(run, 'worker-shell.ts'),
  `import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const flags = args.slice(0, args.indexOf('--'));
const index = flags.indexOf('--settings');
const env = index === -1 ? {} : JSON.parse(flags[index + 1]).env;
execFileSync('/bin/sh', ['-c', 'printenv CARGO_BUILD_BUILD_DIR || true'], {
  env,
  stdio: 'inherit',
});
`
);
writeFileSync(
  join(run, 'bin', 'claude'),
  `#!/bin/sh
printf '%s\\t%s\\n' "$PWD" "$(printf '%s' "$*" | tr '\\n' ' ')" >> '${log}'
case "$1" in
  --version) echo '2.1.330 (Claude Code)' ;;
  --bg)
    bun '${join(run, 'worker-shell.ts')}' "$@" > '${shellOutput}' || exit 1
    echo blocked > '${state}'; echo 'Starting background service…'; echo "backgrounded · ea644d62 · $3" ;;
  agents)
    if [ -f '${state}' ]; then
      printf '[{"id":"ea644d62","kind":"background","sessionId":"${session}","name":"x","state":"%s"}]\\n' "$(cat '${state}')"
    else echo '[]'; fi ;;
  stop) [ -f '${state}' ] && [ "$2" = ea644d62 ] || { echo "No session matching '$2'" >&2; exit 1; }
    echo stopped > '${state}'; echo "stopped $2" ;;
  rm) [ -f '${state}' ] && [ "$2" = ea644d62 ] || { echo "No session matching '$2'" >&2; exit 1; }
    rm '${state}'; echo "removed $2" ;;
  *) exit 1 ;;
esac
`,
  { mode: 0o700 }
);

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
let closed = Promise.resolve();
const socket = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket(url) {
    const connection = createLocalSocket(url);
    closed = new Promise<void>((resolve) =>
      connection.addEventListener('close', () => resolve(), { once: true })
    );
    return connection;
  },
});
hub.registerTransport(socket);
const invoke = <T>(name: string, input: object) =>
  hub.request<T>('operation.invoke', { name, input });
const background = () =>
  readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([, args]) => !/^(agents|--version)/.test(args));
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await socket.connect();
  const adapters = await invoke<Result<{ id: string; capabilities: string[] }[]>>(
    'work.adapters',
    {}
  );
  assert(adapters.ok, JSON.stringify(adapters));
  const capabilities = adapters.value.find((entry) => entry.id === 'claude-code')?.capabilities;
  for (const verb of ['start', 'stop', 'archive'])
    assert(capabilities?.includes(verb), JSON.stringify(capabilities));
  const started = await invoke<Result<WorkStarted>>('work.start', {
    adapter: 'claude-code',
    todoId,
    place: { machine: hostname(), folder: workspace, name: 'Synthetic workspace' },
    title: 'TEST background worker',
    model: 'claude-opus-5-5',
    effort: 'medium',
    message: 'Synthetic first message',
  });
  assert(started.ok, JSON.stringify(started));
  assert.deepEqual(started.value.ref, { adapter: 'claude-code', id: session });
  const [launch] = background();
  assert.equal(launch[0], workspace);
  assert.match(
    launch[1],
    /^--bg -n TEST background worker --remote-control TEST background worker --model claude-opus-5-5 --effort medium\b/
  );
  assert(launch[1].endsWith('Synthetic first message'));
  const project = join(home, '.claude', 'projects', workspace.replace(/[^a-zA-Z0-9-]/g, '-'));
  const transcript = join(project, `${session}.jsonl`);
  const saved = JSON.stringify({
    type: 'user',
    uuid: crypto.randomUUID(),
    sessionId: session,
    parentUuid: null,
    cwd: workspace,
    isSidechain: false,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'Synthetic first message' },
  }) + '\n';
  mkdirSync(project, { recursive: true });
  writeFileSync(transcript, saved);
  const cargoBuildDir = workerWorkEnvironment(workspace, todoId).CARGO_BUILD_BUILD_DIR;
  assert.equal(
    readFileSync(shellOutput, 'utf8').trim(),
    cargoBuildDir,
    'Background shell Cargo build directory'
  );
  const ref = started.value.ref;
  const stop = () => invoke<Result<{ stopped: boolean }>>('work.stop', { ref });
  const stopped = await stop();
  assert.deepEqual(stopped, { ok: true, value: { stopped: true } });
  const again = await stop();
  assert.deepEqual(again, { ok: true, value: { stopped: false } });
  const archived = await invoke<Result<{ archived: boolean }>>('neo.session.archive', { ref });
  assert(archived.ok && archived.value.archived, JSON.stringify(archived));
  const marker = JSON.parse(readFileSync(join(project, session, 'archived.json'), 'utf8'));
  assert.equal(marker.archived, true);
  assert.equal(readFileSync(transcript, 'utf8'), saved);
  assert(!existsSync(state), 'claude rm did not remove the background session');
  const gone = await stop();
  assert(!gone.ok && gone.reason === 'unsupported', JSON.stringify(gone));
  const commands = background().map(([, args]) => args.split(' ').slice(0, 2).join(' '));
  assert.deepEqual(commands.slice(1), ['stop ea644d62', 'rm ea644d62']);
  const proof = {
    passed: true,
    capabilities,
    started: { ref, status: started.value.status, folderMatches: true, cargoBuildDirMatches: true },
    stopped: stopped.value,
    stoppedAgain: again.value,
    archived: archived.value,
    transcriptPreserved: true,
    afterArchive: { reason: gone.ok ? null : gone.reason, detail: gone.ok ? null : gone.detail },
    commands,
  };
  writeFileSync(join(evidence, 'claude-code-background.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
} finally {
  await socket.close();
  await closed;
  hub.cleanup();
  await app.cleanup();
}
