import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverCredentials } from '../../src/lib/credential-discovery.ts';
import { spawnInWorker } from '../../src/lib/runtime-spawn/index.ts';

const text = (stream: ReadableStream<Uint8Array> | null) => new Response(stream).text();
let startsOnCaller = 0;
const start = Bun.spawn;
Object.assign(Bun, {
  spawn: (...args: Parameters<typeof start>) => {
    startsOnCaller++;
    return start(...args);
  },
});

const both = spawnInWorker(['sh', '-c', 'echo out; echo err >&2; exit 3'], {
  stdout: 'pipe',
  stderr: 'pipe',
});
const [stdout, stderr, code] = await Promise.all([
  text(both.stdout),
  text(both.stderr),
  both.exited,
]);

const lines = (await text(spawnInWorker(['sh', '-c', 'seq 1 200000'], { stdout: 'pipe' }).stdout))
  .trimEnd()
  .split('\n');

process.env.SPAWN_WORKER_TEST = 'set-later';
const later = spawnInWorker(['sh', '-c', 'echo "$SPAWN_WORKER_TEST"; pwd'], {
  cwd: '/',
  stdout: 'pipe',
});

const login = mkdtempSync(join(tmpdir(), 'copied-login-'));
writeFileSync(
  join(login, '.credentials.json'),
  JSON.stringify({ claudeAiOauth: { accessToken: 'copied-login' } })
);
for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])
  delete process.env[name];
discoverCredentials(login, { platformName: 'linux' });
rmSync(login, { recursive: true });
const readToken = () =>
  text(spawnInWorker(['sh', '-c', 'echo "[$CLAUDE_CODE_OAUTH_TOKEN]"'], { stdout: 'pipe' }).stdout);
const copiedLogin = { daemon: process.env.CLAUDE_CODE_OAUTH_TOKEN, child: await readToken() };
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'set-by-the-user';
const ownToken = await readToken();

const echo = spawnInWorker(['cat'], { stdin: 'pipe', stdout: 'pipe' });
echo.stdin?.write('first ');
echo.stdin?.write('second');
echo.stdin?.end();

const missing = spawnInWorker(['hyperneo-definitely-missing-binary'], { stdout: 'pipe' });
const missingOutput = await text(missing.stdout);

const sleeping = spawnInWorker(['sleep', '30'], { stdout: 'ignore' });
sleeping.kill('SIGKILL');

const endless = spawnInWorker(['sh', '-c', 'trap "" PIPE; while echo x; do :; done 2>/dev/null'], {
  stdout: 'pipe',
});
const reader = endless.stdout!.getReader();
await reader.read();
await reader.cancel();

const direct = start(['sh', '-c', 'echo direct-error >&2']);
const unset = spawnInWorker(['sh', '-c', 'echo worker-error >&2']);
await Promise.all([direct.exited, unset.exited]);

console.log(
  JSON.stringify({
    unsetErrorStreams: { direct: direct.stderr ?? null, worker: unset.stderr },
    both: { stdout, stderr, code, exitCode: both.exitCode, hasPid: (both.pid ?? 0) > 0 },
    largeOutputInOrder: lines.length === 200_000 && lines.every((line, n) => line === `${n + 1}`),
    environmentAndFolder: await text(later.stdout),
    copiedLogin,
    ownToken,
    typedInput: await text(echo.stdout),
    missing: {
      output: missingOutput,
      reason: await missing.exited.catch((error: Error) => error.message),
      exitCode: missing.exitCode,
    },
    killed: { output: sleeping.stdout, failed: (await sleeping.exited) !== 0 },
    cancelledOutputEndsProgram: await endless.exited,
    startsOnCaller,
  })
);
