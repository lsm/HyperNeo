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
import type { WorkCallContext } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { readAntigravityDesktop } from '../../../packages/daemon/src/storage/antigravity-desktop-read.ts';

const [attended, id, evidence] = process.argv.slice(2);
assert(attended === '--attended' && id && evidence, 'Use --attended CONVERSATION_ID EVIDENCE_DIR for a disposable App conversation.');
assert.notEqual(process.env.NODE_ENV, 'test', 'This proof drives the running App, not the isolated daemon.');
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
const context: WorkCallContext = { caller: { source: 'rpc' }, from: 'chat' };
const ref = { adapter: 'antigravity-desktop', id };
const observed: Record<string, unknown> = { id, capabilities: adapter.capabilities };
type Step = { type: string; status: string; userInput?: { userResponse?: string }; plannerResponse?: { response?: string } };
const Steps = { safeParse: (data: unknown) => ({ success: true, data: data as { steps: Step[] } }) } as never;
const endpoint = await readAntigravityDesktopEndpoint(home);
assert(endpoint, 'Open Antigravity Desktop first.');
const steps = async () => {
  const result = await callAntigravityDesktop(endpoint, 'GetCascadeTrajectorySteps', { cascadeId: id }, Steps);
  assert(result.ok, 'steps');
  return (result.value as { steps: Step[] }).steps.map((step) => ({
    type: step.type.replace('CORTEX_STEP_TYPE_', ''),
    status: step.status.replace('CORTEX_STEP_STATUS_', ''),
    text: (step.userInput?.userResponse ?? step.plannerResponse?.response ?? '').slice(0, 80),
  }));
};
try {
  assert.deepEqual(adapter.capabilities, ['find', 'start', 'rename', 'send', 'stop', 'status', 'turns', 'archive']);
  const [found] = (await adapter.find({ id, includeClosed: true, limit: 1 }))[0]?.work ?? [];
  assert.equal(found?.ref.id, id, 'The conversation must be in the App catalog.');
  const idleBefore = await adapter.stop!(ref, context);
  observed.idleBefore = idleBefore;
  assert(!idleBefore.ok && idleBefore.reason === 'unreachable' && idleBefore.notSent, `idle stop: ${JSON.stringify(idleBefore)}`);
  const before = (await steps()).length;
  const sent = await adapter.send!(ref, 'Write a 900 word essay about lighthouses, then list 40 lighthouse names.', context);
  assert(sent.ok && sent.value.delivered, `send: ${JSON.stringify(sent)}`);
  const deadline = Date.now() + 60_000;
  let current = await steps();
  while (Date.now() < deadline && !(current.length > before && current.at(-1)?.type === 'PLANNER_RESPONSE' && current.at(-1)?.status === 'GENERATING')) {
    await Bun.sleep(200);
    current = await steps();
  }
  observed.running = current.slice(before);
  const stopped = await adapter.stop!(ref, context);
  observed.stop = stopped;
  const after = await steps();
  observed.after = after.slice(before);
  assert(stopped.ok && stopped.value.stopped, `stop: ${JSON.stringify(stopped)}`);
  assert.equal(after.at(-1)?.status, 'CANCELED');
  const again = await adapter.stop!(ref, context);
  observed.again = again;
  assert(!again.ok && again.reason === 'unreachable' && again.notSent, `second stop: ${JSON.stringify(again)}`);
  observed.passed = true;
  console.log('PASS: stopped the running App reply and refused the idle stops.');
} finally {
  writeFileSync(join(evidence, 'antigravity-desktop-stop-live.json'), JSON.stringify(observed, null, 2));
}
