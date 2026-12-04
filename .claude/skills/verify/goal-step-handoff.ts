import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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

async function confirmInBrowser(questionId: string) {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.VERIFY_BROWSER,
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    const name = 'Synthetic goal confirmation browser';
    const pair = await rpc<{ code: string }>('device.pair.create', { kind: 'human', name });
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, locale: 'en-US' });
    const paired = await context.request.post(`${base}/pair`, {
      headers: { origin: base }, data: { code: pair.code, name },
    });
    assert.equal(paired.status(), 200);
    const page = await context.newPage();
    await page.goto(`${base}/neo`);
    await page.getByRole('navigation', { name: 'Work views' })
      .getByRole('button', { name: 'Goals', exact: true }).click();
    const goals = page.getByRole('region', { name: 'Goals', exact: true });
    const card = goals.locator(`[data-ask-question="${questionId}"]`);
    await card.getByText(handoff, { exact: false }).waitFor();
    await card.getByRole('button', { name: 'Cancel', exact: true }).waitFor();
    await page.screenshot({ path: join(run, 'evidence/goal-confirm.png'), fullPage: true });
    const text = await card.innerText();
    await card.getByRole('button', { name: 'Confirm', exact: true }).click();
    await card.waitFor({ state: 'hidden' });
    return text;
  } finally {
    await browser.close();
  }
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
  type Question = { id: string; purpose: string; roundId: string; cardId: string | null; answer: string | null };
  const state = () => rpc<{ steps: Step[]; rounds: Round[]; questions: Question[]; place: string | null }>('goal.state.get', { goalId });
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
  evidence.nextRound = second;
  evidence.nextPrompt = prompt;
  assert.equal(second.outcome, 'ask');
  assert(prompt?.sdk_message.includes('Ask the human to confirm the reading'));
  assert.deepEqual(second.measure, { observed: handoff, verdict: 'met', from: [Number(seq)] });
  const question = await until(async () =>
    (await state()).questions.find((item) => item.cardId && item.roundId === second.id),
  'The met reading did not open a confirm card');
  assert.equal(question.purpose, 'confirm');
  assert.equal(question.answer, null);
  const questionId = question.cardId;
  assert(questionId);
  type Card = { kind: string; state: string; text: string };
  const card = async () => (await rpc<{ question: Card }>('neo.question.get', { questionId })).question;
  const open = await card();
  assert.equal(open.kind, 'yesno');
  assert.equal(open.state, 'open');
  assert(open.text.includes(handoff));
  assert.equal((await state()).place, 'human');
  const direct = await rpc<{ accepted: boolean; reason: string }>('goal.answer', {
    goalId, questionId: question.id, answer: 'yes', answeredBy: 'button',
  });
  assert.equal(direct.accepted, false);
  assert.match(direct.reason, /^human_only:/);
  const directComplete = await rpc<{ accepted: boolean; reason: string }>('goal.session.update', {
    ownerSessionId: sessionId, goalId, status: 'completed',
  });
  assert.equal(directComplete.accepted, false);
  assert.match(directComplete.reason, /^complete_via_round:/);
  const chat = [];
  for (const content of ['yes, the invoice was paid', 'no, it still lacks a receipt']) {
    const sent = await rpc<{ ok: boolean }>('neo.message.send', {
      sessionId, requestId: crypto.randomUUID(), content, replyTo: { kind: 'question', id: questionId },
    });
    assert.equal(sent.ok, true);
    assert.equal((await card()).state, 'open');
    assert.equal((await state()).questions.find((item) => item.id === question.id)?.answer, null);
    chat.push({ content, sent });
  }
  const goalRead = () => rpc<{ goal: { status: string } }>('goal.session.get', { ownerSessionId: sessionId, goalId });
  assert.equal((await goalRead()).goal.status, 'active');
  if (process.env.VERIFY_BROWSER) evidence.browserCard = await confirmInBrowser(questionId);
  else await rpc('neo.question.answer', { questionId, answer: 'yes' });
  const button = await until(async () => {
    const current = await card();
    return current.state === 'answered' ? current : undefined;
  }, 'The card did not record the button answer');
  const third = await until(async () =>
    (await state()).rounds.find((round) => round.number === 3 && round.endedAt),
  'No third round after the button answer');
  const event = db.query("SELECT seq, detail FROM goal_events WHERE goal_id = ? AND kind = 'answer'").get(goalId) as { seq: number; detail: string } | null;
  assert(event);
  assert.deepEqual(
    JSON.parse(event.detail),
    { questionId: question.id, question: 'Can you confirm the invoice receipt?', answer: 'yes', answeredBy: 'button' },
  );
  assert.equal(third.outcome, 'complete');
  assert.deepEqual(third.measure, { observed: handoff, verdict: 'met', from: [Number(seq), event.seq] });
  const goal = await goalRead();
  assert.equal(goal.goal.status, 'completed');
  evidence.confirmation = { question, open, direct, directComplete, chat, button, event, third };
  evidence.completed = goal.goal;
  console.log('PASS steps settled=1; confirm cards opened=1; direct yes rejected=1; quoted messages left open=2; button yes recorded=1; goals completed with cited yes=1');
} finally {
  db.close();
  writeFileSync(join(run, 'evidence/goal-step-handoff.json'), JSON.stringify(evidence, null, 2));
}
