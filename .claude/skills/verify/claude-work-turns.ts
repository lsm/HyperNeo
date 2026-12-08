import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import type { Result, WorkRef, WorkTurnFact } from '../../../packages/daemon/src/lib/drivers/types.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });

const session = '10000000-0000-4000-8000-000000009805';
const folder = join(run, 'home/.claude/projects/-synthetic');
const desktop = join(run, 'home/Library/Application Support/Claude/claude-code-sessions/fixture/account');
const desktopCli = '10000000-0000-4000-8000-000000009806';
mkdirSync(folder, { recursive: true });
mkdirSync(desktop, { recursive: true });
writeFileSync(join(desktop, 'local_fixture.json'), JSON.stringify({
  sessionId: 'local_fixture', cliSessionId: desktopCli, cwd: '/synthetic', title: 'Fixture',
}));
const pr = 'https://github.com/synthetic/proof/pull/1';
const time = (second: number) => `2026-11-06T04:00:0${second}.000Z`;
const usage = (input: number, output: number) => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: 5, cache_creation_input_tokens: 2,
});
const text = (id: string, second: number, value: string, output: number) => ({ type: 'assistant', uuid: id, timestamp: time(second), message: { id: 'final', model: 'claude-main', usage: usage(10, output), stop_reason: 'end_turn', content: [{ type: 'text', text: value }] } });
const rows = [
  { type: 'user', uuid: 'first-input', timestamp: time(1), message: { content: 'Open the PR' } },
  { type: 'attachment', uuid: 'row', timestamp: time(2), attachment: { type: 'queued_command', source_uuid: 'queued-receipt', origin: { kind: 'peer', body: 'Also this' } } },
  { type: 'system', subtype: 'compact_boundary', timestamp: time(3) },
  { type: 'user', uuid: 'summary', isCompactSummary: true, timestamp: time(4), message: { content: 'Summary' } },
  { type: 'assistant', uuid: 'agent', timestamp: time(4), message: { id: 'launch', model: 'claude-other', usage: usage(30, 8), stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Agent', id: 'agent-call', input: {} }] } },
  { ...text('child', 5, 'Child answer', 99), isSidechain: true },
  { type: 'user', uuid: 'tool', timestamp: time(5), message: { content: [{ type: 'tool_result', content: pr }] } },
  text('part-1', 6, 'Opened it.', 1),
  text('part-2', 7, 'See `https://example.com/report`.', 6),
];
const transcript = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
for (const id of [session, desktopCli]) writeFileSync(join(folder, `${id}.jsonl`), transcript);

const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
const evidence: unknown[] = [{ daemonPort: app.server.port }];
try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  const registry = app.sessionManager.getOperationRegistry();
  const read = async (ref: WorkRef, cursor?: string) => {
    const outcome = await invokeOperation(registry, 'work.turns', { ref, ...(cursor ? { cursor } : {}) }, { source: 'rpc' });
    evidence.push(outcome);
    assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
    const reply = (outcome as { value: Result<{ turns: WorkTurnFact[] }> }).value;
    assert(reply.ok, JSON.stringify(reply));
    return reply.value.turns;
  };
  const refs = [
    { adapter: 'claude-code', id: session },
    { adapter: 'claude-desktop', id: 'local_fixture' },
  ];
  for (const ref of refs) {
    const turns = await read(ref);
    assert.equal(turns.length, 1, JSON.stringify(turns));
    assert.equal(turns[0].id, 'part-2');
    assert.deepEqual(turns[0].inputs, ['first-input', 'queued-receipt']);
    assert.deepEqual(turns[0].urls.toSorted(), ['https://example.com/report', pr]);
    assert.deepEqual(turns[0].usage, {
      models: [
        { model: 'claude-other', rounds: 1, input: 30, cacheRead: 5, cacheWrite: 2, output: 8 },
        { model: 'claude-main', rounds: 1, input: 10, cacheRead: 5, cacheWrite: 2, output: 6 },
      ],
      context: { first: 37, peak: 37 },
      usageComplete: false,
    });
    assert.deepEqual(await read(ref, turns[0].cursor), []);
  }
  console.log('PASS (2 turns): work.turns counts each Claude message once, separates its models and flags omitted subagent cost.');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
