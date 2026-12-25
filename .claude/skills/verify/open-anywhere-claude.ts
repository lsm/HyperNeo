import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.HOME!;
const registrations = join(home, '.claude/sessions');
const args = process.argv.slice(2);
const inferenceOnly = !!process.env.CLAUDE_CODE_OAUTH_TOKEN;
const flag = (name: string) => args[args.indexOf(name) + 1];
const log = (entry: object) => appendFileSync(join(home, 'calls.jsonl'), `${JSON.stringify(entry)}\n`);
const registered = () =>
  readdirSync(registrations)
    .filter((name) => /^\d+\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(registrations, name), 'utf8')));
const register = (pid: number, id: string, fields: object) =>
  writeFileSync(
    join(registrations, `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId: id,
      procStart: execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        env: { LC_ALL: 'C', TZ: 'UTC' },
        encoding: 'utf8',
      }).trim(),
      version: '2.1.358',
      ...fields,
    })
  );
const bridge = (id: string) => ({ bridgeSessionId: `session_${id.replaceAll('-', '')}` });

if (args[0] === 'agents') {
  console.log(
    JSON.stringify(
      registered().map(({ pid, sessionId, status, background }) => ({
        pid,
        sessionId,
        status,
        name: sessionId,
        ...(background ? { id: sessionId.slice(0, 8), kind: 'background' } : {}),
      }))
    )
  );
} else if (args[0] === 'stop' || args[0] === 'rm') {
  for (const { pid, sessionId } of registered().filter((entry) => entry.sessionId.startsWith(args[1]))) {
    log({ kind: args[0], id: sessionId });
    rmSync(join(registrations, `${pid}.json`));
  }
} else if (args[0] === '--bg') {
  const id = flag('--resume');
  const keeper = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' });
  keeper.unref();
  appendFileSync(join(home, 'keepers'), `${keeper.pid}\n`);
  log({ kind: 'background', id, inferenceOnly });
  register(keeper.pid!, id, {
    entrypoint: 'cli',
    status: 'idle',
    background: true,
    ...(inferenceOnly || !args.includes('--remote-control') ? {} : bridge(id)),
  });
  console.log(`backgrounded · ${id.slice(0, 8)}`);
} else if (args[0] === '-p' && args.includes('--resume')) {
  const id = flag('--resume');
  const streamed = args.includes('--input-format');
  const transcript = readdirSync(join(home, '.claude/projects')).map((dir) =>
    join(home, '.claude/projects', dir, `${id}.jsonl`)
  );
  const hear = (content: string) =>
    appendFileSync(
      transcript.find(existsSync)!,
      `${JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), message: { role: 'user', content } })}\n`
    );
  const busy = { entrypoint: 'sdk-cli', status: 'busy' };
  register(process.pid, id, busy);
  log({ kind: 'turn', id, inferenceOnly });
  const stop = () => {
    writeFileSync(join(home, `ended-${id}`), '');
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  if (!streamed) hear(args.at(-1)!);
  else {
    let rest = '';
    process.stdin.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        const entry = JSON.parse(line);
        if (entry.type === 'user') hear(entry.message.content);
        if (entry.type !== 'control_request') continue;
        log({ kind: 'switch', id, inferenceOnly });
        if (!inferenceOnly) register(process.pid, id, { ...busy, ...bridge(id) });
        console.log(
          JSON.stringify({
            type: 'control_response',
            response: {
              request_id: entry.request_id,
              ...(inferenceOnly
                ? { subtype: 'error', error: 'Remote Control requires a full-scope login token.' }
                : { subtype: 'success', response: {} }),
            },
          })
        );
      }
    });
    process.stdin.on('end', stop);
  }
  setTimeout(() => process.exit(0), 240_000);
} else {
  log({ kind: 'other', id: '', args });
  process.exit(1);
}
