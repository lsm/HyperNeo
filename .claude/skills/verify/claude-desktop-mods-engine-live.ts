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
  onError: (error) => console.error('bridge error', error),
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
    enabledPlugins: { 'hyperneo-desktop-bridge@hyperneo-desktop-acceptance': false },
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
const observed: Record<string, unknown> = { sessionId: sid };
try {
  await until('plugin session.start', () => state() !== undefined);
  const registration = JSON.parse(
    readFileSync(join(sessionsDir, `${runtime.outbox.journal.active(sid)!.ownerPid}.json`), 'utf8')
  );
  observed.registration = { entrypoint: registration.entrypoint, version: registration.version };
  await until('first turn to finish', () => state()?.phase === 'idle');
  const token = `PONG-${randomUUID().slice(0, 8)}`;
  observed.queue = await control.queue(sid, `Reply with exactly ${token}. Do not use tools.`, context);
  await until('queued reply in transcript', () => transcript().includes(`"text":"${token}`));
  observed.queueReplyInTranscript = true;
  await until('queued turn to finish', () => state()?.phase === 'idle');
  await control.queue(
    sid,
    'Write the numbers from 1 to 3000 in words, one per line. Do not use tools.',
    context
  );
  await until('long turn to start', () => state()?.phase === 'busy' && !!state()?.turnId);
  await Bun.sleep(1500);
  observed.stop = await control.stop(sid, context);
  observed.lastTurnComplete = events().filter((event) => event.kind === 'turn.complete').at(-1);
} finally {
  proc.kill('SIGTERM');
  await runtime.close();
  db.close();
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
  console.log(JSON.stringify(observed, null, 2));
}
assert.deepEqual(observed.registration, {
  entrypoint: 'claude-desktop',
  version: engine.split('/claude-code/')[1]?.split('/')[0],
});
assert.equal(observed.queueReplyInTranscript, true);
assert.deepEqual(observed.stop, { ok: true, value: { stopped: true } });
assert.equal((observed.lastTurnComplete as { reason?: string } | undefined)?.reason, 'aborted');
console.log('PASS');
