import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../../../packages/daemon/src/lib/drivers/claude-code-adapter.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';

const [flag, folder, evidence] = process.argv.slice(2);
assert.equal(flag, '--attended', 'This check starts a real Claude Code session; pass --attended.');
assert(folder?.startsWith('/') && evidence?.startsWith('/'), 'Usage: --attended TRUSTED_FOLDER /absolute/evidence');
const context = { from: 'verify', caller: { source: 'rpc', role: 'user' } } as never;
const adapter = createClaudeCodeAdapter({
  machine: hostname(),
  spawn: spawnProcess,
  searchChats: async () => [],
  desktopSessions: async () => new Set(),
});
const listed = async (id: string) => {
  const proc = spawnProcess(['claude', 'agents', '--json', '--all'], { stdout: 'pipe', stderr: 'ignore' });
  const sessions = JSON.parse(await new Response(proc.stdout).text()) as { sessionId: string; state?: string }[];
  return sessions.find((session) => session.sessionId === id) ?? null;
};
const started = await adapter.start!(
  {
    place: { machine: hostname(), folder, name: 'verify' },
    title: 'verify-claude-bg',
    model: 'haiku',
    message: 'Reply with the single word pong. Do not use tools.',
  },
  context
);
assert(started.ok, JSON.stringify(started));
const ref = started.value.ref;
assert.match(ref.id, /^[0-9a-f-]{36}$/);
const afterStart = await listed(ref.id);
assert(afterStart, 'claude agents does not list the started session');
const stopped = await adapter.stop!(ref, context);
assert(stopped.ok, JSON.stringify(stopped));
const afterStop = await listed(ref.id);
assert.equal(afterStop?.state, 'stopped');
const archived = await adapter.archive!(ref, () => null);
assert(archived.ok && archived.value.archived, JSON.stringify(archived));
const afterArchive = await listed(ref.id);
assert.equal(afterArchive, null);
const again = await adapter.archive!(ref, () => null);
assert(!again.ok && again.reason === 'unsupported', JSON.stringify(again));
const proof = {
  passed: true,
  sessionIdShape: 'uuid',
  started: { status: started.value.status, listedState: afterStart.state },
  stopped: stopped.value,
  listedAfterStop: afterStop?.state,
  archived: archived.value,
  listedAfterArchive: afterArchive,
  archiveAgain: again.ok ? null : again.reason,
};
mkdirSync(evidence, { recursive: true });
writeFileSync(join(evidence, 'claude-code-background-live.json'), JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof, null, 2));
