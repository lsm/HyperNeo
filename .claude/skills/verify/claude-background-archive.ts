import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import type { Result, WorkArchived } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
process.chdir(run);
const cwd = join(run, 'workspace');
const project = join(run, 'home/.claude/projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-'));
const jobs = join(run, 'jobs.json');
const evidence = join(run, 'evidence');
for (const dir of [cwd, project, evidence]) mkdirSync(dir, { recursive: true });
const id = crypto.randomUUID();
const retryId = crypto.randomUUID();
const unrelatedId = crypto.randomUUID();
const ref = { adapter: 'claude-code', id };
const transcript = (sessionId: string) => join(project, `${sessionId}.jsonl`);
const marker = (sessionId: string) => join(project, sessionId, 'archived.json');
const original = new Map(
  [id, retryId, unrelatedId].map((sessionId) => [
    sessionId,
    JSON.stringify({
      type: 'user',
      uuid: crypto.randomUUID(),
      sessionId,
      parentUuid: null,
      cwd,
      isSidechain: false,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'Keep this saved transcript.' },
    }) + '\n',
  ])
);
for (const [sessionId, content] of original) writeFileSync(transcript(sessionId), content);
const backgroundJob = { id: id.slice(0, 8), sessionId: id, cwd, kind: 'background', state: 'stopped' };
writeFileSync(jobs, JSON.stringify([backgroundJob]));
writeFileSync(join(run, 'bin/claude'), `#!/bin/sh
set -eu
base=$(dirname "$0")/..
case "$1" in
  agents) cat "$base/jobs.json";;
  rm) [ "$2" = "${id.slice(0, 8)}" ]; printf '[]\\n' > "$base/jobs.json";;
  --version) echo 2.1.302;;
  *) exit 19;;
esac
`, { mode: 0o700 });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
hub.registerTransport(transport);
try {
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.jobProcessor.stop();
  recordWorkerStarted(app.db.getDatabase(), { ...ref, id: retryId }, {
    startedBy: 'neo', machine: hostname(), folder: cwd, harness: 'claude-code',
  });
  await transport.initialize();
  const archive = (sessionId: string) =>
    hub.request<Result<WorkArchived>>('operation.invoke', {
      name: 'neo.session.archive',
      input: { ref: { ...ref, id: sessionId } },
    });
  mkdirSync(marker(id), { recursive: true });
  const failedWrite = await archive(id);
  const retainedJobs = JSON.parse(readFileSync(jobs, 'utf8'));
  writeFileSync(join(evidence, 'archive.json'), JSON.stringify({ failedWrite, retainedJobs }));
  assert.equal(failedWrite.ok, false);
  assert.deepEqual(retainedJobs, [backgroundJob]);
  rmdirSync(marker(id));
  rmdirSync(cwd);
  const first = await archive(id);
  const firstMarker = existsSync(marker(id));
  writeFileSync(join(evidence, 'archive.json'), JSON.stringify({ first, firstMarker }));
  assert.deepEqual(first, { ok: true, value: { archived: true } });
  assert.equal(firstMarker, true, 'the saved transcript must have an archive marker');
  assert.deepEqual(JSON.parse(readFileSync(jobs, 'utf8')), []);
  writeFileSync(jobs, JSON.stringify([{ kind: 'interactive', sessionId: retryId }]));
  const resumed = await archive(retryId);
  assert.equal(resumed.ok, false);
  assert.equal(existsSync(marker(retryId)), false);
  writeFileSync(jobs, '[]');
  const retry = await archive(retryId);
  assert.deepEqual(retry, { ok: true, value: { archived: true } });
  for (const sessionId of [id, retryId]) {
    assert.equal(JSON.parse(readFileSync(marker(sessionId), 'utf8')).archived, true);
  }
  const unrelated = await archive(unrelatedId);
  assert.equal(unrelated.ok, false);
  assert.equal(existsSync(marker(unrelatedId)), false);
  for (const [sessionId, content] of original) {
    assert.equal(readFileSync(transcript(sessionId), 'utf8'), content);
  }
  assert.equal(existsSync(cwd), false);
  writeFileSync(join(evidence, 'archive.json'), JSON.stringify({ first, firstMarker, resumed, failedWrite, retainedJobs, retry, unrelated, preserved: original.size, workspaceExists: false }));
  console.log('Archived 2 transcripts, preserved all 3, and refused 3 unsafe or incomplete attempts.');
} finally {
  await transport.close();
  hub.cleanup();
  await app.cleanup();
}
