import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const [port, run, phase = 'after'] = process.argv.slice(2);
if (!port || !run || port === '8399') throw new Error('usage: neo-question-confirmation.ts <test-port> <run-dir> [before|after|boundaries]');
const log = await readFile(`${run}/daemon.log`, 'utf8');
if (!log.includes('HyperNeo Test Server') || !log.includes(`Database: ${run}/data/daemon.db`)) throw new Error('Not an isolated test daemon');
async function rpc(name: string, input: unknown = {}) {
  const child = Bun.spawn(['bun', '.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], { env: { ...process.env, VERIFY_PORT: port }, stdout: 'pipe', stderr: 'inherit' });
  const result = JSON.parse(await new Response(child.stdout).text());
  if (await child.exited) throw new Error(JSON.stringify(result));
  return result.reply.value ?? result.reply;
}
if (phase === 'restart') {
  const expected = JSON.parse(await readFile(`${run}/evidence/neo-question-confirmation-after.json`, 'utf8'));
  const observed = await rpc('neo.question.get', { questionId: expected.created.question.id });
  await writeFile(`${run}/evidence/neo-question-confirmation-restart.json`, JSON.stringify({ expected: expected.after, observed }, null, 2));
  if (!observed.answeredByHuman || observed.question.state !== 'answered' || JSON.stringify(observed.question.answer) !== JSON.stringify(['Use proposed text']) || JSON.stringify(observed.question.confirm) !== JSON.stringify(expected.confirm)) throw new Error('Binding or human answer did not survive restart');
  console.log('PASS: the real get RPC retains the exact binding and human confirmation across daemon restart.');
  process.exit(0);
}
const sessionId = (await rpc('neo.open')).sessionId;
if (!sessionId) throw new Error('Synthetic Neo session did not open');
function newAsk() {
  const id = crypto.randomUUID();
  const db = new Database(`${run}/data/daemon.db`);
  try {
    db.query("INSERT INTO neo_matters (id,session_id,title,request,status,created_at,updated_at) VALUES (?,?,'Synthetic home proposal','Review the proposed home text','open',?,?)").run(id, sessionId, Date.now(), Date.now());
  } finally { db.close(); }
  return id;
}
const askId = newAsk();
let legacy = JSON.parse(await readFile(`${run}/legacy-question.json`, 'utf8').catch(() => 'null'));
if (!legacy) {
  const asked = await rpc('neo.question.ask', { retireWhen: { pack: 'core', kind: 'evidence', params: { path: `${run}/question-no-longer-needed` } }, askId: newAsk(), kind: 'choice', text: 'Keep the original ordinary question?', options: ['Keep it'] });
  legacy = { id: asked.question.id, text: asked.question.text };
  await writeFile(`${run}/legacy-question.json`, JSON.stringify(legacy));
}
const legacyRead = await rpc('neo.question.get', { questionId: legacy.id });
const confirm = { path: 'projects/verify/mandate.md', sha256: createHash('sha256').update('Synthetic new mandate.\n').digest('hex') };
const input = { retireWhen: { pack: 'core', kind: 'evidence', params: { path: `${run}/question-no-longer-needed` } }, askId, kind: 'choice', text: `Old mandate: old text. New mandate: Synthetic new mandate.\nPath: ${confirm.path}\nSHA-256: ${confirm.sha256}`, options: ['Use proposed text'], confirm };
if (phase === 'boundaries') {
  const cases = [
    `${confirm.path}.bak ${confirm.sha256}`,
    `archive/${confirm.path} ${confirm.sha256}`,
    `other_${confirm.path} ${confirm.sha256}`,
    `${confirm.path}_backup ${confirm.sha256}`,
    `${confirm.path} ${confirm.sha256}a`,
    `${confirm.path} 0${confirm.sha256}`,
  ];
  const observed = [];
  for (const text of cases) observed.push({ text, result: await rpc('neo.question.ask', { ...input, text }) });
  const exact = [];
  for (const marker of ['`', '*', '**', '***', '_', '__', '~~']) exact.push({ marker, result: await rpc('neo.question.ask', { ...input, askId: newAsk(), text: `Approve ${marker}${confirm.path}${marker}? SHA-256: ${confirm.sha256}` }) });
  await writeFile(`${run}/evidence/neo-question-confirmation-boundaries.json`, JSON.stringify({ observed, exact }, null, 2));
  if (observed.some(({ result }) => result.ok || !result.reason?.includes('confirmation_body')) || exact.some(({ result }) => !result.ok)) throw new Error('Near-miss proposal tokens accepted or exact tokens refused');
  console.log('PASS: near-miss path/hash tokens refused; exact Markdown/prose tokens accepted.');
  process.exit(0);
}
const created = await rpc('neo.question.ask', input);
const read = await rpc('neo.question.get', { questionId: created.question?.id });
const evidence: Record<string, unknown> = { phase, legacy, legacyRead, confirm, created, read };
await writeFile(`${run}/evidence/neo-question-confirmation-${phase}.json`, JSON.stringify(evidence, null, 2));
if (phase === 'before') {
  if (created.question.confirm || read.question.confirm) throw new Error('Feature already present; this is not a failing baseline');
  throw new Error('Observed baseline: ask/get omit the proposed path/hash binding');
}
const badBody = await rpc('neo.question.ask', { ...input, text: 'Missing visible path/hash' });
const answered = await rpc('neo.question.answer', { questionId: created.question.id, answer: ['Use proposed text'] });
const after = await rpc('neo.question.get', { questionId: created.question.id });
const stillBlocked = await rpc('neo.home.save', { path: confirm.path, content: 'Synthetic new mandate.\n', message: 'Unconfirmed save' });
Object.assign(evidence, { badBody, answered, after, stillBlocked });
await writeFile(`${run}/evidence/neo-question-confirmation-after.json`, JSON.stringify(evidence, null, 2));
if (JSON.stringify(created.question.confirm) !== JSON.stringify(confirm) || JSON.stringify(read.question.confirm) !== JSON.stringify(confirm) || read.answeredByHuman || !answered.ok || !after.answeredByHuman || after.question.state !== 'answered' || JSON.stringify(after.question.answer) !== JSON.stringify(['Use proposed text']) || JSON.stringify(after.question.confirm) !== JSON.stringify(confirm) || badBody.ok || !badBody.reason?.includes('confirmation_body') || legacyRead.question.text !== legacy.text || legacyRead.question.confirm !== null || stillBlocked.ok || !stillBlocked.reason?.includes('confirmation_required')) throw new Error('Question binding contract failed');
console.log('PASS: real ask/get/answer RPC retains the exact path/hash, exposes only the human answer, preserves the legacy question, rejects an incomplete body, and leaves protected saves without a question blocked.');
