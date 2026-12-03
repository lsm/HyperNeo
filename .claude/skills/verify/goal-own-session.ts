import { Database } from 'bun:sqlite';
import { mkdir, writeFile } from 'node:fs/promises';

const [port, run] = process.argv.slice(2);
if (!port || !run || port === '8399') throw new Error('usage: goal-own-session.ts <test-port> <run-dir>');
const db = new Database(`${run}/data/daemon.db`, { readonly: true });
const evidence: Record<string, unknown> = {};
const save = async () => {
  await mkdir(`${run}/evidence`, { recursive: true });
  await writeFile(`${run}/evidence/goal-own-session.json`, JSON.stringify(evidence, null, 2));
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
const root = (await rpc('neo.open', {})).sessionId;
const created = await rpc('goal.session.create', {
  planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' }, sink: { id: 'neo.todo', settings: {} },
  ownerSessionId: root, title: 'Market the adapter guide', doneTest: 'Ten readers a week', ownSession: true,
});
evidence.created = created;
assert(created.accepted, JSON.stringify(created));
const goalId = created.goal.id;
const owner = created.goal.ownerSessionId;
const session = db.query('SELECT id, title, status, parent_id AS parent_session_id FROM sessions WHERE id = ?').get(owner) as Record<string, string> | null;
evidence.session = session;
assert(owner !== root && session?.parent_session_id === root && session.title === 'Goal: Market the adapter guide', 'Goal did not start its own session under Neo');
const listed = await rpc('goal.session.list', { ownerSessionId: root });
assert(listed.goals.some((goal: { id: string }) => goal.id === goalId), "Neo's goal list lacks the goal in its child session");
const schedules = db.query("SELECT COUNT(*) AS n FROM session_schedules WHERE source_id = ?").get(goalId) as { n: number };
evidence.schedules = schedules.n;
assert(schedules.n === 0, 'Creating the goal made a schedule');
const closed = await rpc('goal.session.update', { ownerSessionId: owner, goalId, status: 'completed' });
evidence.closed = closed;
assert(closed.goal?.status === 'completed', 'The goal session could not close its goal');
const released = db.query('SELECT id, status FROM sessions WHERE id = ?').get(owner) as Record<string, string> | null;
evidence.released = released;
assert(released?.status === 'active', 'Closing the goal removed its session');
await save();
console.log(`PASS: ownSession started ${owner} under Neo with no schedule, Neo lists the goal, and closing it from that session kept the session. ${run}/evidence/goal-own-session.json`);
db.close();
