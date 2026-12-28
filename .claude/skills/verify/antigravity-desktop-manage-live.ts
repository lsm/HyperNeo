import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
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

const [attended, evidence] = process.argv.slice(2);
assert(attended === '--attended' && evidence, 'Use --attended EVIDENCE_DIR with Antigravity Desktop open.');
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
const endpoint = await readAntigravityDesktopEndpoint(home);
assert(endpoint, 'Open Antigravity Desktop first.');
type Summaries = { trajectorySummaries: Record<string, { annotations?: Record<string, unknown> }> };
const raw = <T>() => ({ safeParse: (data: unknown) => ({ success: true, data: data as T }) }) as never;
const annotationsOf = async (id: string) => {
  const all = await callAntigravityDesktop<Summaries>(endpoint, 'GetAllCascadeTrajectories', {}, raw<Summaries>());
  assert(all.ok, 'summaries');
  return all.value.trajectorySummaries[id]?.annotations;
};
const folder = realpathSync(mkdtempSync(join(tmpdir(), 'hyperneo-agd-manage-')));
const observed: Record<string, unknown> = { capabilities: adapter.capabilities };
let id: string | undefined;
try {
  assert.deepEqual(adapter.capabilities, ['find', 'start', 'rename', 'send', 'stop', 'status', 'turns', 'archive']);
  const started = await adapter.start!(
    { place: { machine: hostname(), folder, name: 'manage proof' }, title: 'HyperNeo throwaway proof', message: 'Reply with the single word OK.' },
    context
  );
  observed.start = started.ok ? { ref: started.value.ref, title: started.value.title, folder: started.value.place.folder, delivery: started.value.delivery } : started;
  assert(started.ok, `start: ${JSON.stringify(started)}`);
  id = started.value.ref.id;
  assert.equal(started.value.place.folder, folder);
  assert.equal((await annotationsOf(id))?.title, 'HyperNeo throwaway proof');
  let found;
  const deadline = Date.now() + 20_000;
  do {
    found = (await adapter.find({ id, includeClosed: true, limit: 1 }))[0]?.work[0];
    if (!found) await Bun.sleep(250);
  } while (!found && Date.now() < deadline);
  observed.found = found ? { id: found.ref.id, folder: found.place.folder } : null;
  assert.equal(found?.ref.id, id, 'The new conversation must appear in the App catalog.');
  const settle = async () => {
    const deadline = Date.now() + 90_000;
    let status = await adapter.status!(started.value.ref);
    while (Date.now() < deadline && !(status.ok && status.value.status !== 'running')) {
      await Bun.sleep(500);
      status = await adapter.status!(started.value.ref);
    }
    assert(status.ok, `status: ${JSON.stringify(status)}`);
    return { status: status.value.status, lastReply: status.value.lastReply?.slice(0, 80) };
  };
  observed.firstTurn = await settle();
  assert.equal((observed.firstTurn as { status: string }).status, 'done', 'The first turn must get a reply.');
  const again = await adapter.send!(started.value.ref, 'Reply with the single word AGAIN.', context);
  assert(again.ok && again.value.delivered, `second send: ${JSON.stringify(again)}`);
  observed.secondTurn = await settle();
  assert.equal((observed.secondTurn as { status: string }).status, 'done', 'A later plain send must get a reply.');
  const renamed = await adapter.rename!(started.value.ref, 'HyperNeo throwaway renamed', context);
  observed.rename = renamed;
  assert(renamed.ok && renamed.value.renamed, `rename: ${JSON.stringify(renamed)}`);
  assert.equal((await annotationsOf(id))?.title, 'HyperNeo throwaway renamed');
  const titleDeadline = Date.now() + 20_000;
  let listedTitle: string | undefined;
  do {
    listedTitle = (await adapter.find({ id, includeClosed: true, limit: 1 }))[0]?.work[0]?.title;
    if (listedTitle !== 'HyperNeo throwaway renamed') await Bun.sleep(500);
  } while (listedTitle !== 'HyperNeo throwaway renamed' && Date.now() < titleDeadline);
  observed.listedTitle = listedTitle;
  assert.equal(listedTitle, 'HyperNeo throwaway renamed', 'find must show the new title.');
  const archived = await adapter.archive!(started.value.ref, () => null);
  observed.archive = archived;
  assert(archived.ok && archived.value.archived, `archive: ${JSON.stringify(archived)}`);
  assert.equal((await annotationsOf(id))?.archived, true);
  const listed = async (includeClosed: boolean) =>
    (await adapter.find({ id, includeClosed, limit: 1 })).flatMap((place) => place.work);
  observed.afterArchive = { open: (await listed(false)).length, closed: (await listed(true)).map((work) => work.archived) };
  assert.deepEqual(observed.afterArchive, { open: 0, closed: [true] });
  const refusedSend = await adapter.send!(started.value.ref, 'This must not arrive.', context);
  observed.sendAfterArchive = refusedSend;
  assert(!refusedSend.ok && refusedSend.reason === 'not_open', `send after archive: ${JSON.stringify(refusedSend)}`);
  observed.passed = true;
  console.log('PASS: started, renamed and archived a throwaway App conversation.');
} finally {
  if (id) observed.deleted = (await callAntigravityDesktop(endpoint, 'DeleteCascadeTrajectory', { cascadeId: id }, raw<object>())).ok;
  rmSync(folder, { recursive: true, force: true });
  writeFileSync(join(evidence, 'antigravity-desktop-manage-live.json'), JSON.stringify(observed, null, 2));
}
