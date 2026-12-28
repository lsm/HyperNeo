import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  antigravityDesktopControlAvailable,
  callAntigravityDesktop,
  readAntigravityDesktopEndpoint,
} from '../../../packages/daemon/src/lib/drivers/antigravity-desktop-channel.ts';
import {
  antigravityDesktopStatePath,
  createAntigravityDesktopDiscovery,
} from '../../../packages/daemon/src/lib/drivers/antigravity-desktop-discovery.ts';
import { createDesktopAvailability } from '../../../packages/daemon/src/lib/drivers/desktop-app-connection.ts';
import { readAntigravityDesktop } from '../../../packages/daemon/src/storage/antigravity-desktop-read.ts';

const [attended, id, evidence] = process.argv.slice(2);
assert(attended === '--attended' && id && evidence, 'Use --attended CONVERSATION_ID EVIDENCE_DIR for an App conversation.');
assert.notEqual(process.env.NODE_ENV, 'test', 'This proof reads the running App, not the isolated daemon.');
mkdirSync(evidence, { recursive: true });
const home = homedir();
const statePath = antigravityDesktopStatePath(home);
const availability = createDesktopAvailability(() => antigravityDesktopControlAvailable(home));
await availability.refresh();
const adapter = createAntigravityDesktopDiscovery(
  async (query) => readAntigravityDesktop({ statePath, query }).sessions,
  hostname(),
  { homeDir: home, available: availability.read }
);
type Step = { type: string; userInput?: { userResponse?: string }; plannerResponse?: { response?: string; modifiedResponse?: string } };
const Steps = { safeParse: (data: unknown) => ({ success: true, data: data as { steps: Step[] } }) } as never;
const endpoint = await readAntigravityDesktopEndpoint(home);
assert(endpoint, 'Open Antigravity Desktop first.');
const observed: Record<string, unknown> = { capabilities: adapter.capabilities };
try {
  const raw = await callAntigravityDesktop(endpoint, 'GetCascadeTrajectorySteps', { cascadeId: id }, Steps);
  assert(raw.ok, 'steps');
  const expected = (raw.value as { steps: Step[] }).steps.flatMap((step) => {
    const text = step.type.endsWith('USER_INPUT')
      ? step.userInput?.userResponse
      : step.type.endsWith('PLANNER_RESPONSE')
        ? step.plannerResponse?.modifiedResponse || step.plannerResponse?.response
        : undefined;
    return text ? [{ role: step.type.endsWith('USER_INPUT') ? 'user' : 'assistant', text }] : [];
  });
  const latest = await adapter.readTurns!(id, undefined, 1_000, 0);
  assert(latest, 'The conversation must be in the App catalog.');
  observed.availability = latest.availability;
  observed.turns = latest.turns.map((turn) => ({ messageId: turn.messageId, role: turn.role, length: turn.text.length, textComplete: turn.textComplete }));
  observed.expectedTurns = expected.length;
  assert.notEqual(latest.availability, 'reply_unavailable');
  assert(expected.length <= 1_000 && latest.turns.length > 0);
  latest.turns.forEach((turn, index) => {
    assert.equal(turn.messageId, `agd:${index + 1}`);
    assert.equal(turn.role, expected[index].role);
    assert(turn.textComplete ? turn.text === expected[index].text : expected[index].text.startsWith(turn.text));
  });
  const anchor = latest.turns.at(-1)!.messageId;
  const around = await adapter.readTurns!(id, anchor, 1, 0);
  observed.around = around?.turns.map((turn) => turn.messageId);
  assert.equal(around?.turns.at(-1)?.messageId, anchor);
  assert.equal((await adapter.readTurns!('not-a-desktop-conversation', undefined, 20, 0)), null);
  const ref = { adapter: 'antigravity-desktop', id };
  const inputs = (raw.value as { steps: Step[] }).steps.filter((step) => step.type.endsWith('USER_INPUT')).length;
  const all = await adapter.turns!(ref, undefined, 500);
  assert(all.ok, `turns: ${JSON.stringify(all)}`);
  observed.turnFacts = all.value.turns.map(({ id: turnId, ended, inputs: ids, urls, complete, startedAt, endedAt }) => ({ id: turnId, ended, inputs: ids.length, urls: urls.length, complete, startedAt, endedAt }));
  assert(all.value.turns.length > 0 && all.value.turns.length <= inputs);
  for (const turn of all.value.turns) assert(turn.startedAt > 0 && turn.endedAt >= turn.startedAt, `times: ${turn.id}`);
  const paged: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await adapter.turns!(ref, cursor, 1);
    assert(page.ok);
    if (!page.value.turns.length) break;
    paged.push(page.value.turns[0].id);
    cursor = page.value.turns[0].cursor;
  }
  assert.deepEqual(paged, all.value.turns.map((turn) => turn.id));
  const status = await adapter.status!(ref, 0, { executionId: id, inputId: 'never-sent-by-this-check' });
  assert(status.ok, `status: ${JSON.stringify(status)}`);
  observed.status = { status: status.value.status, lastReplyLength: status.value.lastReply?.length, turnEnds: status.value.turnEnds?.length, inputEvidence: status.value.inputEvidence?.state };
  assert.equal(status.value.inputEvidence?.state, 'pending');
  assert.equal(status.value.turnEnds?.length, all.value.turns.length);
  assert(expected.some((turn) => turn.role === 'assistant' && turn.text === status.value.lastReply));
  observed.passed = true;
  console.log(`PASS: read ${latest.turns.length} of ${expected.length} saved messages in step order (${latest.availability}); ${all.value.turns.length} finished turns of ${inputs} inputs, paged one at a time; status ${status.value.status}.`);
} finally {
  writeFileSync(join(evidence, 'antigravity-desktop-history-live.json'), JSON.stringify(observed, null, 2));
}
