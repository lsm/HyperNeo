import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { sharedLiveSessions } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { createClaudeDesktopModsControl } from '../../../packages/daemon/src/lib/drivers/claude-desktop-mods-control.ts';
import { createClaudeDesktopModsRuntime } from '../../../packages/daemon/src/lib/drivers/claude-desktop-mods-runtime.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import { createTables } from '../../../packages/daemon/src/storage/schema/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [flag, engine, folder, evidence] = process.argv.slice(2);
assert.equal(flag, '--attended', 'This check starts a real throwaway Claude session; pass --attended.');
assert(
  engine?.startsWith('/') && folder?.startsWith('/') && evidence?.startsWith('/'),
  'Usage: --attended DESKTOP_ENGINE_BINARY TRUSTED_FOLDER /absolute/evidence'
);
mkdirSync(evidence, { recursive: true, mode: 0o700 });
const sid = randomUUID();
const sessionsDir = join(homedir(), '.claude', 'sessions');
const db = new Database(join(evidence, 'db.sqlite'));
createTables(db);
const live = sharedLiveSessions(spawnProcess).listed;
let control: ReturnType<typeof createClaudeDesktopModsControl> | undefined;
const refusals: string[] = [];
const runtime = (await createClaudeDesktopModsRuntime({
  db,
  env: {
    HYPERNEO_CLAUDE_DESKTOP_MODS: '1',
    HYPERNEO_CLAUDE_DESKTOP_MODS_CONNECTION_FILE: join(evidence, 'connection.json'),
  },
  socketDirectory: evidence,
  registrationsDir: sessionsDir,
  liveSessions: live,
  onExchange: async (id) => control?.report(id),
  onError: (error) => void refusals.push(String(error)),
}))!;
control = createClaudeDesktopModsControl({
  runtime,
  registrationsDir: sessionsDir,
  liveSessions: live,
  hasSession: (id) => id === 'verify',
  stopTimeoutMs: 60_000,
});
const settings = join(evidence, 'settings.json');
writeFileSync(
  settings,
  JSON.stringify({
    enabledPlugins: {
      'hyperneo-desktop-bridge@hyperneo-desktop': false,
      'hyperneo-desktop-bridge@hyperneo-desktop-acceptance': false,
    },
    pluginConfigs: {
      'hyperneo-desktop-bridge@inline': {
        options: { enabled: true, connectionFile: runtime.connectionFile },
      },
    },
  })
);
const plugin = resolve(import.meta.dir, '../../../packages/daemon/claude-desktop-bridge');
const proc = Bun.spawn(
  [
    engine,
    '--print', '--verbose',
    '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--session-id', sid, '--model', 'haiku',
    '--plugin-dir', plugin, '--settings', settings,
  ],
  {
    cwd: folder,
    env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
    stdin: 'pipe',
    stdout: Bun.file(join(evidence, 'engine.jsonl')),
    stderr: Bun.file(join(evidence, 'engine.err')),
  }
);
proc.stdin.write(
  `${JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'Reply with the single word ready. Do not use tools.' },
  })}\n`
);
proc.stdin.flush();
const context = { from: 'session:verify', caller: { source: 'mcp' as const } };
const until = async (what: string, check: () => boolean, ms = 90_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(250)) if (check()) return;
  throw new Error(`timed out waiting for ${what}`);
};
const state = () => runtime.outbox.journal.active(sid)?.state;
const events = () => {
  const active = runtime.outbox.journal.active(sid);
  return active ? runtime.outbox.journal.events(sid, active.instanceId) : [];
};
const transcript = () => {
  try {
    return readFileSync(
      join(homedir(), '.claude', 'projects', folder.replace(/[/.]/g, '-'), `${sid}.jsonl`),
      'utf8'
    );
  } catch {
    return '';
  }
};
const headlessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(CLAUDE|ANTHROPIC)/.test(name))
);
const instances = () =>
  db
    .prepare('SELECT owner_pid, retired FROM claude_desktop_bridge_instances WHERE session_id = ?')
    .all(sid);
const observed: Record<string, unknown> = { sessionId: sid };
try {
  await until('plugin session.start', () => state() !== undefined);
  const registration = JSON.parse(
    readFileSync(join(sessionsDir, `${runtime.outbox.journal.active(sid)!.ownerPid}.json`), 'utf8')
  );
  observed.registration = {
    entrypoint: registration.entrypoint,
    version: registration.version,
    pid: registration.pid,
  };
  await until('first turn to finish', () => state()?.phase === 'idle');
  const desktop = runtime.outbox.journal.active(sid)!.instanceId;
  const headless = Bun.spawnSync(
    [
      'claude', '-p', '--resume', sid,
      '--model', 'haiku', '--max-turns', '1', '--tools', '',
      '--plugin-dir', plugin, '--settings', settings,
      '--', 'Reply only: second.',
    ],
    { cwd: folder, env: headlessEnv }
  );
  assert.equal(headless.exitCode, 0, headless.stderr.toString());
  const before = refusals.length;
  await Bun.sleep(5_000);
  observed.headlessTurn = {
    instances: instances(),
    sameInstance: runtime.outbox.journal.active(sid)?.instanceId === desktop,
    refusalsIn5s: refusals.length - before,
  };
  await until('the bridge to report idle again', () => state()?.phase === 'idle', 15_000);
  const [keep, drop] = [`KEEP-${randomUUID().slice(0, 8)}`, `DROP-${randomUUID().slice(0, 8)}`];
  await control.queue(
    sid,
    'Write the numbers from 1 to 3000 in words, one per line. Do not use tools.',
    context
  );
  await until('long turn to start', () => state()?.phase === 'busy' && !!state()?.turnId);
  observed.queue = await control.queue(sid, `Reply with exactly ${keep}. Do not use tools.`, context);
  const dropped = await control.queue(sid, `Reply with exactly ${drop}. Do not use tools.`, context);
  assert(dropped.ok, JSON.stringify(dropped));
  observed.withdraw = await control.withdraw(sid, dropped.value.queuedSubmissionId!, context);
  await Bun.sleep(1500);
  observed.stop = await control.stop(sid, context);
  observed.lastTurnComplete = events().filter((event) => event.kind === 'turn.complete').at(-1);
  await until('queued reply in transcript', () => transcript().includes(`"text":"${keep}`));
  observed.queueReplyInTranscript = true;
  await until('queued turn to finish', () => state()?.phase === 'idle');
  await Bun.sleep(2_000);
  observed.withdrawnReplyInTranscript = transcript().includes(drop);
} finally {
  proc.kill('SIGTERM');
  await runtime.close();
  db.close();
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
  console.log(JSON.stringify(observed, null, 2));
}
const registration = observed.registration as { pid: number };
assert.deepEqual(
  { ...registration, pid: undefined },
  {
    entrypoint: 'claude-desktop',
    version: engine.split('/claude-code/')[1]?.split('/')[0],
    pid: undefined,
  }
);
assert.deepEqual(observed.headlessTurn, {
  instances: [{ owner_pid: registration.pid, retired: 0 }],
  sameInstance: true,
  refusalsIn5s: 0,
});
assert.equal(observed.queueReplyInTranscript, true);
const withdrawn = observed.withdraw as { value: { queuedSubmissionId: string } };
assert.deepEqual(observed.withdraw, {
  ok: true,
  value: { queuedSubmissionId: withdrawn.value.queuedSubmissionId, withdrawn: true },
});
assert.equal(observed.withdrawnReplyInTranscript, false);
assert.deepEqual(observed.stop, { ok: true, value: { stopped: true } });
assert.equal((observed.lastTurnComplete as { reason?: string } | undefined)?.reason, 'aborted');
console.log('PASS');
