import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkDetail, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const [run] = process.argv.slice(2);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
const workspace = join(run, 'workspace');
const peer = join(run, 'bin/copilot');
const fixture = new URL('../../../packages/daemon/tests/fixtures/copilot-sdk.ts', import.meta.url).pathname;
mkdirSync(workspace);
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(peer, `#!/usr/bin/env bun\nprocess.argv.push('--production-version'); await import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
process.env.COPILOT_CLI_PATH = peer;
process.chdir(run);
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true }, verbose: false });
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false,
});
hub.registerTransport(transport);
const observations: unknown[] = [];
const rpc = async <T>(name: string, input: object) => {
  const response = await hub.request<T>('operation.invoke', { name, input });
  observations.push({ name, response });
  return response;
};
try {
  await transport.initialize();
  const started = await rpc<Result<WorkStarted>>('work.start', {
    adapter: 'copilot-cli', place: { machine: hostname(), folder: workspace, name: 'Synthetic project' },
    title: 'Pending CLI questions', model: 'synthetic-effort-model', effort: 'medium', message: 'hold',
  });
  assert(started.ok, JSON.stringify(started));
  const { ref, receipt } = started.value;
  const events = (...entries: { type: string; data: object }[]) =>
    writeFileSync(join(workspace, 'question-events.json'), JSON.stringify(entries));
  const status = async () => {
    const result = await rpc<Result<WorkDetail>>('work.status', { ref, receipt });
    assert(result.ok, JSON.stringify(result));
    return result.value;
  };

  for (const { kind, text, actions, data } of [
    { kind: 'permission', text: 'Copilot approval requested: inspect the release plan', actions: ['Approve once', 'Deny'],
      data: { permissionRequest: { kind: 'read', path: '/fixture/plan' }, promptRequest: { intention: 'inspect the release plan' } } },
    { kind: 'user_input', text: 'Which target?', actions: ['Staging', 'Production'],
      data: { question: 'Which target?', choices: ['Staging', 'Production'], allowFreeform: false } },
    { kind: 'elicitation', text: 'Choose a rollout tier.', actions: ['Preview', 'General'],
      data: { message: 'Choose a rollout tier.', mode: 'form', requestedSchema: {
        type: 'object', properties: { tier: { type: 'string', enum: ['Preview', 'General'] } }, required: ['tier'],
      } } },
  ]) {
    const requestId = `fixture-${kind}`;
    events(
      { type: `${kind}.requested`, data: { requestId, ...data } },
      { type: `${kind}.completed`, data: { requestId: 'another-request' } },
      { type: 'session.idle', data: {} },
    );
    const pending = await status();
    assert.equal(pending.status, 'needs_you');
    assert.deepEqual(pending.turnQuestion && {
      id: pending.turnQuestion.id, text: pending.turnQuestion.text, actions: pending.turnQuestion.actions,
    }, { id: `${kind}:${requestId}`, text, actions });
    const accepted = await rpc<Result<unknown>>('work.send', { ref, message: 'queued' });
    assert(accepted.ok, JSON.stringify(accepted));
    events({ type: `${kind}.completed`, data: { requestId } });
    const recovered = await status();
    assert.equal(recovered.status, 'running');
    assert.equal(recovered.turnQuestion, undefined);
  }
  events(
    { type: 'user_input.requested', data: { requestId: 'aborted', question: 'Still there?' } },
    { type: 'session.idle', data: { aborted: true } },
  );
  const aborted = await status();
  assert.equal(aborted.status, 'stopped');
  assert.equal(aborted.turnQuestion, undefined);
} finally {
  await transport.close();
  await app.cleanup();
  const trace = join(workspace, 'calls.jsonl');
  const calls = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ rpcCount: observations.length, observations, calls }, null, 2));
  assert(calls.every((call) => !call.secretPresent));
  for (const pid of new Set<number>(calls.map((call) => call.pid)))
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  if (observations.length > 3)
    assert.equal(calls.filter((call) => call.method === 'session.permissions.handlePendingPermissionRequest').length, 0);
}
console.log(`Observed ${observations.length} RPC replies across three prompt lifecycles and abort.`);
