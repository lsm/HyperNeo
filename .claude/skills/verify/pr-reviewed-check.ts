import { Database } from 'bun:sqlite';
import { writeFile } from 'node:fs/promises';
const [port, run] = process.argv.slice(2);
if (!port || !run || port === '8399') throw new Error('usage: pr-reviewed-check.ts <test-port> <run-dir>');
async function rpc(name: string, input: unknown) {
  const child = Bun.spawn(['bun', '.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], { env: { ...process.env, VERIFY_PORT: port }, stdout: 'pipe', stderr: 'inherit' });
  const output = JSON.parse(await new Response(child.stdout).text());
  if (await child.exited || output.reply.error) throw new Error(JSON.stringify(output));
  return output.reply.value ?? output.reply;
}
await rpc('rpc:providers.create', { params: { providerId: 'anthropic', displayName: 'Local verify mock', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'sk-devproxy-test-key' } });
const opened = await rpc('neo.open', {});
const url = 'https://github.com/verify-test/demo/pull/21';
const head = 'e'.repeat(40);
const other = 'f'.repeat(40);
const now = Date.now();
const db = new Database(`${run}/data/daemon.db`);
db.query(`INSERT INTO neo_matters (id,session_id,title,request,status,created_at,updated_at) VALUES ('review-ask',?,'Cross-model review','Wait for a review on one head','open',?,?)`).run(opened.sessionId, now, now);
const todo = (id: string, position: number, reviewHead: string) =>
  db.query(`INSERT INTO neo_todos (id,matter_id,position,title,done_when,check_json,instruction,state,created_at,updated_at,started_at) VALUES (?,'review-ask',?,?,'Reviewed',?,'Review it','doing',?,?,?)`)
    .run(id, position, id, JSON.stringify({ pack: 'coding', kind: 'pr_reviewed', params: { url, head: reviewHead, by: 'Codex-Reviewer' } }), now, now, now);
todo('review-current', 0, head);
todo('review-stale', 1, other);
await writeFile(`${run}/reviews.json`, JSON.stringify([[{ state: 'COMMENTED', commit_id: head, html_url: `${url}#pullrequestreview-5`, user: { login: 'codex-reviewer[bot]', type: 'Bot' } }]]));
const deadline = Date.now() + 210000;
const read = (id: string) => db.query('SELECT state,evidence FROM neo_todos WHERE id = ?').get(id) as { state: string; evidence: string | null };
while (Date.now() < deadline && read('review-current').state !== 'done') await Bun.sleep(1000);
const evidence = { current: read('review-current'), stale: read('review-stale') };
await writeFile(`${run}/evidence/pr-reviewed-check.json`, JSON.stringify(evidence, null, 2));
db.close();
if (evidence.current.state !== 'done' || !evidence.current.evidence?.includes(head)) throw new Error('Review on the exact head did not finish its todo');
if (evidence.stale.state === 'done') throw new Error('A review on another head finished the stale todo');
console.log('PASS: a GitHub review by the named login on the exact head finishes its todo; a todo naming another head stays open.');
