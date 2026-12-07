import { Database } from 'bun:sqlite';
import { mkdir, writeFile } from 'node:fs/promises';

const [port, run] = process.argv.slice(2);
if (!port || !run || port === '8399') throw new Error('usage: goal-round-start.ts <test-port> <run-dir>');
const db = new Database(`${run}/data/daemon.db`, { readonly: true });
const evidence: Record<string, unknown> = {};
const save = async () => {
  await mkdir(`${run}/evidence`, { recursive: true });
  await writeFile(`${run}/evidence/goal-round-start.json`, JSON.stringify(evidence, null, 2));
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
type Round = { id: string; number: number; sessionId: string | null; endedAt: number | null; outcome: string | null };
const rounds = (goalId: string) => db.query('SELECT id, number, session_id AS sessionId, ended_at AS endedAt, outcome FROM goal_rounds WHERE goal_id = ? ORDER BY number').all(goalId) as Round[];
const session = (id: string) => db.query('SELECT id, title, status, config FROM sessions WHERE id = ?').get(id) as { id: string; title: string; status: string; config: string } | null;
const transcript = (sessionId: string) => (db.query('SELECT sdk_message AS content FROM sdk_messages WHERE session_id = ? ORDER BY rowid').all(sessionId) as { content: string }[]).map((row) => row.content);
const questions = (goalId: string) => db.query('SELECT id, text, answered_at AS answeredAt FROM goal_questions WHERE goal_id = ?').all(goalId) as { id: string; text: string }[];
const humanJobs = () => (db.query("SELECT payload FROM job_queue WHERE queue = 'goal.needs.human'").all() as { payload: string }[]).map((row) => JSON.parse(row.payload).questionId);
const roundSessions = (title: string) => (db.query('SELECT COUNT(*) AS n FROM sessions WHERE title = ?').get(title) as { n: number }).n;

try {
  const ownerSessionId = (await rpc('neo.open', {})).sessionId;
  const planner = { provider: 'anthropic', model: 'sonnet', effort: 'low' };
  const sink = { id: 'neo.todo', settings: {} };
  const asks = await rpc('goal.session.create', { ownerSessionId, title: 'Ten paying users', doneTest: 'Ten invoices paid', summary: 'Three users pay.', planner, sink });
  assert(asks.accepted, JSON.stringify(asks));
  const goalId = asks.goal.id;

  const [started] = await until(() => rounds(goalId)[0]?.sessionId && rounds(goalId), 'round 1 never got its session');
  assert(started.sessionId === started.id, 'the round session is not keyed by the round id');
  const roundSession = await until(() => session(started.id), 'the round session row is missing');
  evidence.roundSession = { ...roundSession, config: JSON.parse(roundSession.config) };
  assert(JSON.parse(roundSession.config).provider === 'anthropic', 'the round session does not use the planner provider');
  const prompt = await until(() => transcript(started.id).find((row) => row.includes('You are one round of a long-running goal.')), 'the round prompt never reached the round session');
  assert(prompt.includes(started.id) && prompt.includes('Goal: Ten paying users'), 'the round prompt lacks the round id or the brief');

  const ended = await until(() => rounds(goalId)[0]?.endedAt && rounds(goalId)[0], 'the round never ended when its session went idle');
  evidence.askRound = ended;
  assert(ended.outcome === 'ask', `the round ended with ${ended.outcome}, not ask`);
  const asked = questions(goalId);
  evidence.askQuestions = asked;
  assert(asked.length === 1 && asked[0].text === 'Which city do we sell in first?', 'the ask did not write exactly one question');
  await until(() => session(started.id)?.status === 'archived', 'the round session was not archived');
  assert(roundSessions('Goal round 1 · Ten paying users') === 1, 'round 1 started more than one session');
  await Bun.sleep(3000);
  assert(rounds(goalId).length === 1, 'a second round started while the human owes an answer');

  const undecided = await rpc('goal.session.create', { ownerSessionId, title: 'Undecided goal', doneTest: 'Done', planner, sink });
  assert(undecided.accepted, JSON.stringify(undecided));
  const none = await until(() => rounds(undecided.goal.id)[0]?.endedAt && rounds(undecided.goal.id)[0], 'the undecided round never ended');
  evidence.noneRound = none;
  assert(none.outcome === 'none', `the undecided round ended with ${none.outcome}`);
  const noneQuestions = questions(undecided.goal.id);
  evidence.noneQuestions = noneQuestions;
  assert(noneQuestions.map(({ text }) => text).join() === 'Round 1 ended without a decision.', 'the undecided round did not ask the human');
  await until(() => session(none.id)?.status === 'archived', 'the undecided round session was not archived');
  const jobs = humanJobs();
  evidence.needsHumanJobs = jobs;
  assert([asked[0].id, noneQuestions[0].id].every((id) => jobs.includes(id)), 'a question has no goal.needs.human job');
  await save();
  console.log(`PASS a planner goal's round started one session keyed by its round id with the round prompt and brief; its ask closed the round on idle and archived the session; a round that ended without an action asked the human; every question queued goal.needs.human. ${run}/evidence/goal-round-start.json`);
} catch (error) {
  await save();
  throw error;
}
