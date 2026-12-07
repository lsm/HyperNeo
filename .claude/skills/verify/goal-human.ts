import { Database } from 'bun:sqlite';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const [port, run, phase] = process.argv.slice(2);
if (!port || !run || port === '8399' || !['cards', 'after-ui'].includes(phase ?? ''))
  throw new Error('usage: goal-human.ts <test-port> <run-dir> cards|after-ui');
const db = new Database(`${run}/data/daemon.db`, { readonly: true });
const file = `${run}/evidence/goal-human.json`;
const evidence: Record<string, unknown> =
  phase === 'cards' ? {} : JSON.parse(await readFile(file, 'utf8'));
const save = async () => {
  await mkdir(`${run}/evidence`, { recursive: true });
  await writeFile(file, JSON.stringify(evidence, null, 2));
};
async function rpc(name: string, input: unknown) {
  const child = Bun.spawn(['bun', '.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, stdout: 'pipe', stderr: 'inherit',
  });
  const output = JSON.parse(await new Response(child.stdout).text());
  if (await child.exited || output.reply?.error) throw new Error(JSON.stringify(output));
  return output.reply;
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function until<T>(read: () => T | null | undefined | false, message: string, timeout = 120000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const found = read();
    if (found) return found;
    await Bun.sleep(500);
  }
  await save();
  throw new Error(message);
}
type Question = { id: string; text: string; answeredAt: number | null; answer: string | null };
const questions = (goalId: string) => db.query('SELECT id, text, answered_at AS answeredAt, answer FROM goal_questions WHERE goal_id = ? ORDER BY asked_at').all(goalId) as Question[];
const card = (id: string) => db.query('SELECT id, matter_id AS askId, text, kind, state FROM neo_questions WHERE id = ?').get(id) as { id: string; askId: string; text: string; kind: string; state: string } | null;
const rounds = (goalId: string) => db.query('SELECT id, number, ended_at AS endedAt, outcome FROM goal_rounds WHERE goal_id = ? ORDER BY number').all(goalId) as { id: string; number: number; endedAt: number | null; outcome: string | null }[];
const answers = (goalId: string) => (db.query("SELECT by, detail FROM goal_events WHERE goal_id = ? AND kind = 'answer' ORDER BY seq").all(goalId) as { by: string; detail: string }[]).map((row) => ({ by: row.by, ...JSON.parse(row.detail) }));
const transcript = (sessionId: string) => (db.query('SELECT sdk_message AS content FROM sdk_messages WHERE session_id = ? ORDER BY rowid').all(sessionId) as { content: string }[]).map((row) => row.content).join('\n');

try {
  if (phase === 'cards') {
    const ownerSessionId = (await rpc('neo.open', {})).sessionId;
    const planner = { provider: 'anthropic', model: 'sonnet', effort: 'low' };
    const sink = { id: 'neo.todo', settings: {} };
    const city = await rpc('goal.session.create', { ownerSessionId, title: 'Ten paying users', doneTest: 'Ten invoices paid', summary: 'Three users pay.', planner, sink });
    assert(city.accepted, JSON.stringify(city));
    const asked = await until(() => questions(city.goal.id)[0], 'the city round never asked the human');
    const cityCard = await until(() => card(asked.id), 'Neo opened no card for the city question');
    evidence.cityCard = cityCard;
    assert(cityCard.kind === 'reply' && cityCard.state === 'open' && cityCard.text === 'Ten paying users: Which city do we sell in first?', `wrong city card: ${JSON.stringify(cityCard)}`);
    const state = await rpc('goal.state.get', { goalId: city.goal.id });
    evidence.cityState = state;
    assert(state.place === 'human' && state.questions.length === 1 && state.rounds[0]?.outcome === 'ask', `wrong city state: ${JSON.stringify(state)}`);

    const undecided = await rpc('goal.session.create', { ownerSessionId, title: 'Undecided goal', doneTest: 'Done', planner, sink });
    assert(undecided.accepted, JSON.stringify(undecided));
    const none = await until(() => questions(undecided.goal.id)[0], 'the undecided round never asked the human');
    const noneCard = await until(() => card(none.id)?.state === 'open' && card(none.id), 'Neo opened no card for the undecided question');
    evidence.noneCard = noneCard;
    const reply = await rpc('neo.question.answer', { questionId: noneCard.id, answer: 'Pick the cheapest next step.' });
    evidence.noneReply = reply;
    const answered = await until(() => questions(undecided.goal.id)[0]?.answeredAt && questions(undecided.goal.id)[0], 'answering the card did not answer the goal question');
    assert(answered.answer === 'Pick the cheapest next step.', `wrong stored answer: ${answered.answer}`);
    const second = await until(() => rounds(undecided.goal.id)[1], 'the answer did not start round 2');
    evidence.noneAnswer = { answered, events: answers(undecided.goal.id), round2: second };
    evidence.city = { goalId: city.goal.id, questionId: asked.id, ownerSessionId };
    await save();
    console.log(`PASS cards: each goal question opened one Neo reply card; answering a card answered the goal question and started round 2. ${file}`);
  } else {
    const { goalId, questionId } = evidence.city as { goalId: string; questionId: string };
    const answered = await until(() => questions(goalId).find((row) => row.id === questionId && row.answeredAt), 'the card reply never reached the goal');
    assert(answered.answer === 'Berlin', `wrong card answer: ${answered.answer}`);
    const answeredCard = await until(() => card(questionId)?.state === 'answered' && card(questionId), 'the Neo card was not answered');
    const round2 = await until(() => rounds(goalId)[1], 'the card reply did not start round 2');
    const brief = await until(() => transcript(round2.id).includes('The human answered') && transcript(round2.id), 'round 2 never received its brief');
    assert(brief.includes('The human answered \\"Which city do we sell in first?\\": Berlin') || brief.includes('The human answered "Which city do we sell in first?": Berlin'), 'round 2 brief lacks the answer');
    evidence.cardReply = { answered, card: answeredCard, round2, events: answers(goalId) };
    await save();
    console.log(`PASS after-ui: the reply on Neo's card answered the card and the goal question, and round 2's brief carries it. ${file}`);
  }
} catch (error) {
  await save();
  throw error;
}
