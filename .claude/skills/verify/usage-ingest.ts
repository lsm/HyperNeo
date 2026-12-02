import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { callKey, parseClaudeUsage, parseCodexUsage } from '../../../packages/daemon/src/lib/usage/index.ts';
import type { CodexParseState } from '../../../packages/daemon/src/lib/usage/index.ts';

// A real daemon reads synthetic Claude and Codex stores in its fresh HOME. The Codex
// rollout ends mid-line; after a restart the rest is appended. The ledger must then
// equal one full read of both files: every call once, same keys, nothing dropped.
const run = resolve(process.argv.at(-1)!);
process.env.HYPERNEO_TEST_USAGE_INGEST = '1'; // test daemons skip ingest unless they opt in
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const evidence = join(run, 'evidence');
mkdirSync(evidence, { recursive: true });

const at = (m: number) => `2026-12-01T10:${String(m).padStart(2, '0')}:00.000Z`;
const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const claude = (id: string, m: number) =>
  line({ type: 'assistant', timestamp: at(m), sessionId: 's-claude', requestId: `r-${id}`,
    message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 50 } } });
const tokens = (m: number, total: number, input: number) =>
  line({ timestamp: at(m), type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: input, cached_input_tokens: 10, output_tokens: 5 } } } });
const codexFile = join(run, 'home/.codex/sessions/2026/12/01/rollout-fixture.jsonl');
const claudeFile = join(run, 'home/.claude/projects/-fixture/s-claude.jsonl');
const codex = [
  line({ timestamp: at(0), type: 'session_meta', payload: { id: 'rollout-fixture' } }),
  line({ timestamp: at(0), type: 'turn_context', payload: { model: 'gpt-6.1' } }),
  tokens(1, 100, 80), tokens(2, 300, 150),
  line({ timestamp: at(3), type: 'compacted', payload: {} }),
  tokens(4, 60, 40), tokens(5, 120, 50),
].join('');
const claudeText = claude('msg_1', 1) + claude('msg_1', 1) + claude('msg_2', 2);
const split = codex.indexOf('"compacted"') + 5; // before the reset: resumes need the saved resets count
mkdirSync(join(codexFile, '..'), { recursive: true });
mkdirSync(join(claudeFile, '..'), { recursive: true });
writeFileSync(codexFile, codex.slice(0, split));
writeFileSync(claudeFile, claudeText);

const expectedKeys = new Set<string>();
for (const text of claudeText.split('\n').filter(Boolean)) {
  const event = parseClaudeUsage(text);
  if (event?.kind === 'call') expectedKeys.add(callKey('claude', event.call));
}
let state: CodexParseState = {};
for (const text of codex.split('\n').filter(Boolean)) {
  const parsed = parseCodexUsage(text, state);
  state = parsed.state;
  if (parsed.event?.kind === 'call') expectedKeys.add(callKey('codex', parsed.event.call));
}

const config = { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true };
async function pass(label: string) {
  const since = Date.now();
  const app = await createDaemonApp({ config, standalone: true, verbose: false });
  try {
    assert.notEqual(app.server.port, 8399);
    const db = app.db.getDatabase();
    const done = () => db.prepare("SELECT COUNT(*) AS n FROM job_queue WHERE queue = 'usage.ingest' AND status = 'completed' AND completed_at >= ?").get(since) as { n: number };
    for (let i = 0; i < 180 && done().n === 0; i++) await Bun.sleep(500); // a pending pass keeps its 60 s slot
    assert.ok(done().n > 0, `${label}: usage.ingest did not complete`);
    const snapshot = {
      calls: db.prepare('SELECT key, source, session_id, model, uncached_input, cache_read, output FROM usage_calls ORDER BY key').all() as { key: string }[],
      compactions: db.prepare('SELECT source, session_id, at, pre_tokens FROM usage_compactions ORDER BY at').all(),
      cursors: db.prepare('SELECT source, path, offset, state FROM usage_cursors ORDER BY path').all(),
      nextRun: db.prepare("SELECT status, run_at FROM job_queue WHERE queue = 'usage.ingest' AND status = 'pending'").all(),
    };
    writeFileSync(join(evidence, `${label}.json`), JSON.stringify(snapshot, null, 2));
    return snapshot;
  } finally {
    await app.cleanup();
  }
}

const first = await pass('1-before-restart');
assert.equal(first.calls.length, 4, 'two Claude calls (one stored twice) and two Codex calls before the cut');
assert.equal(first.nextRun.length, 1, 'the job schedules its next pass');
appendFileSync(codexFile, codex.slice(split));
const second = await pass('2-after-restart');
const third = await pass('3-rerun');
const keys = second.calls.map((row) => row.key);
assert.deepEqual(new Set(keys), expectedKeys, 'resumed ledger equals one full read');
assert.equal(keys.length, expectedKeys.size, 'no duplicate rows');
assert.equal(second.compactions.length, 1);
assert.deepEqual(third.calls, second.calls, 'a rerun adds no rows');
console.log(`PASS: ${keys.length} calls (${[...expectedKeys].filter((k) => k.includes('codex')).length} Codex across a restart mid-line, resets kept), 1 compaction; rerun unchanged.`);
