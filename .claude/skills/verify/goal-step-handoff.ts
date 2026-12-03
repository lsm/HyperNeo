import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [port, run] = process.argv.slice(2);
assert(port && port !== '8399' && run && process.env.HYPERNEO_DATA_DIR === join(run, 'data'));
const path = join(run, 'data/daemon.db');
const db = new Database(path, { readonly: true });
const evidence: Record<string, unknown> = {};
const handoff = 'Invoice fixture recorded receipt R-42.';

async function rpc<T>(name: string, input: unknown = {}) {
  const child = Bun.spawn(['bun', '.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, stdout: 'pipe', stderr: 'inherit',
  });
  const { reply } = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(!reply.error, JSON.stringify(reply));
  return reply as T;
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>, message: string) {
  const deadline = Date.now() + 85_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(1000);
  }
  throw new Error(message);
}

try {
  const catalog = await rpc<{ models: { id: string; provider: string }[] }>('rpc:models.list', { forceRefresh: true });
  assert(catalog.models.some(({ id, provider }) => id === 'claude-opus-5-5' && provider === 'anthropic'), 'The fixture worker model is unavailable');
  const { sessionId } = await rpc<{ sessionId: string }>('neo.open');
  const fixtureDb = new Database(path);
  fixtureDb.exec("PRAGMA busy_timeout = 5000");
  const title = 'Verify invoice handoff';
  const ask = seedHistoricalAsk(new NeoAskTodoRepository(fixtureDb), sessionId, { title, request: title });
  fixtureDb.close();
  const planner = { provider: 'anthropic', model: 'sonnet', effort: 'low' };
  const sink = { id: 'neo.todo', settings: { target: { verb: 'start', adapter: 'hyperneo', ...planner, model: 'claude-opus-5-5' } } };
  const result = await rpc<{ accepted: boolean; goal: { id: string } }>('goal.session.create', {
    ownerSessionId: sessionId, askId: ask.id, title, doneTest: 'Confirm the invoice was paid', planner, sink,
  });
  assert(result.accepted, JSON.stringify(result));
  const goalId = result.goal.id;

  type Step = { id: string; sinkRef: string | null; status: string; outcome: string | null; handoff: string | null };
  type Round = { id: string; number: number; sessionId: string | null; endedAt: number | null; outcome: string; measure: unknown };
  type Question = { text: string; purpose: string; roundId: string; answer: string | null };
  const state = () => rpc<{ steps: Step[]; rounds: Round[]; questions: Question[]; place: string }>('goal.state.get', { goalId });
  const settled = await until(async () => {
    const current = await state();
    evidence.state = current;
    const [step] = current.steps;
    return step?.status === 'settled' ? step : undefined;
  }, 'Worker handoff never settled the goal step');
  assert.equal(settled.outcome, 'done', JSON.stringify(settled));
  assert.equal(settled.handoff, handoff);
  const read = await rpc<{ todo: { state: string; evidence: string } }>('neo.todo.read', { todoId: settled.sinkRef });
  assert.equal(read.todo.state, 'done');
  assert.equal(read.todo.evidence, handoff);
  evidence.todo = read.todo;
  const second = await until(async () => (await state()).rounds.find((round) => round.number === 2 && round.endedAt), 'No second round');
  const transcript = db.query('SELECT sdk_message FROM sdk_messages WHERE session_id = ?').all(second.sessionId) as { sdk_message: string }[];
  const prompt = transcript.find(({ sdk_message }) => sdk_message.includes('You are one round of a long-running goal.'));
  const seq = prompt?.sdk_message.match(/#(\d+) Check the invoice \(done\):/)?.[1];
  assert(seq && prompt?.sdk_message.includes(handoff), 'Round 2 did not read the sequenced handoff');
  assert.equal(second.outcome, 'ask');
  assert.deepEqual(second.measure, { observed: handoff, verdict: 'met', from: [Number(seq)] });
  const current = await state();
  assert.equal(current.place, 'human');
  assert.equal(current.questions.length, 1);
  assert.deepEqual(
    current.questions.map(({ text, purpose, roundId, answer }) => ({ text, purpose, roundId, answer })),
    [{ text: 'Can you confirm that receipt R-42 shows the invoice was paid?', purpose: 'confirm', roundId: second.id, answer: null }],
  );
  evidence.nextRound = second;
  evidence.nextPrompt = prompt;
  evidence.confirmation = current.questions[0];
  console.log('PASS steps settled done=1; todos done=1; next-round prompts with sequenced handoff=1; measured confirmation requests=1');
} finally {
  db.close();
  writeFileSync(join(run, 'evidence/goal-step-handoff.json'), JSON.stringify(evidence, null, 2));
}
