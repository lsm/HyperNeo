import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
const log = readFileSync(join(run, 'daemon.log'), 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
const evidence = join(run, 'evidence');
const surfaces = JSON.parse(readFileSync(join(evidence, 'schedule-web-seed.json'), 'utf8'));
const base = `http://127.0.0.1:${port}`;
function rpc(name, input) {
  const output = execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port, HYPERNEO_DATA_DIR: join(run, 'data') },
    encoding: 'utf8',
  });
  const { reply } = JSON.parse(output);
  assert(!reply.error, name);
  return reply;
}

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.VERIFY_BROWSER || undefined,
});
const observed = [];
try {
  const session = surfaces.find((surface) => surface.name === 'session');
  const daemon = 'synthetic-schedule-daemon';
  const created = rpc('schedule.session.create', {
    target: { adapter: 'hyperneo', id: session.sessionId, daemon },
    cadence: { kind: 'every', everyMs: 3_600_000 },
    note: 'Daemon-qualified reminder',
  });
  assert(created.ok);
  session.scheduleId = created.schedule.id;

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  const name = 'Synthetic schedule activity browser';
  const pair = rpc('device.pair.create', { kind: 'human', name });
  assert(pair.ok);
  const paired = await context.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: pair.code, name },
  });
  assert.equal(paired.status(), 200);

  for (const surface of [...surfaces].reverse()) {
    const other = surfaces.find((candidate) => candidate !== surface);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.clock.install();
    const reads = [];
    const marks = [];
    const activity = new EventEmitter();
    let capabilities;
    page.on('websocket', (socket) => {
      socket.on('framesent', ({ payload }) => {
        const { data } = JSON.parse(String(payload));
        if (data?.name === 'schedule.session.list') reads.push(data.input.target);
      });
      socket.on('framereceived', ({ payload }) => {
        const { data } = JSON.parse(String(payload));
        if (data?.markKinds) {
          capabilities = data.markKinds;
          activity.emit('capabilities');
        }
        if (data?.marks) marks.push(...data.marks);
      });
    });
    await page.goto(`${base}${surface.name === 'neo' ? '/neo' : `/session/${surface.sessionId}`}`);
    if (surface.name === 'neo') {
      await page.getByRole('button', { name: 'Scheduled', exact: true }).click();
    } else {
      await page.getByTestId('chat-menu-btn').click();
      await page.getByRole('menu').getByTitle('Schedules', { exact: true }).click();
    }
    const strip = page.locator(`[data-session-schedules="${surface.sessionId}"]`);
    const row = strip.locator(`[data-schedule="${surface.scheduleId}"]`);
    await row.getByRole('button', { name: 'Pause', exact: true }).waitFor();
    if (!capabilities) await once(activity, 'capabilities', { signal: AbortSignal.timeout(10000) });
    assert(capabilities.includes('schedule'));

    const result = { surface: surface.name, capabilities, reads, marks };
    observed.push(result);
    const initialReads = reads.length;
    await page.clock.fastForward(31_000);
    await page.clock.runFor(250);
    await page.evaluate(() => {});
    result.timerReads = reads.length - initialReads;
    await page.screenshot({ path: join(evidence, `schedule-activity-${surface.name}-idle.png`) });
    assert.equal(result.timerReads, 0, `${surface.name} issued a schedule list read after 30 s`);

    const waitForMark = (scheduleId) => page.waitForEvent('console', {
      predicate: (message) => message.text() === `schedule mark observed: ${scheduleId}`,
    });
    await page.evaluate(() => {
      window.__messageHub.onEvent('work.activity', ({ marks: changes }) => {
        for (const mark of changes ?? []) console.info(`schedule mark observed: ${mark.scheduleId}`);
      });
    });
    const unrelated = waitForMark(other.scheduleId);
    assert(rpc('schedule.session.pause', { scheduleId: other.scheduleId }).ok);
    await unrelated;
    await page.clock.runFor(250);
    await page.evaluate(() => {});
    result.unrelatedReads = reads.length - initialReads;
    assert.equal(result.unrelatedReads, 0, `${surface.name} refreshed on another target's mark`);
    assert(await row.getByRole('button', { name: 'Pause', exact: true }).isVisible());

    const matching = waitForMark(surface.scheduleId);
    assert(rpc('schedule.session.pause', { scheduleId: surface.scheduleId }).ok);
    await matching;
    if (surface === session) {
      assert(marks.some((mark) => mark.scheduleId === surface.scheduleId && mark.target.daemon === daemon));
    }
    await row.getByRole('button', { name: 'Resume', exact: true }).waitFor();
    result.matchingReads = reads.length - initialReads;
    assert.equal(result.matchingReads, 1, `${surface.name} did not refresh exactly once`);
    result.visibleStatus = await row.innerText();
    await page.screenshot({ path: join(evidence, `schedule-activity-${surface.name}.png`) });

    const beforeControl = reads.length;
    await Promise.all([
      waitForMark(surface.scheduleId),
      row.getByRole('button', { name: 'Resume', exact: true }).click(),
    ]);
    await row.getByRole('button', { name: 'Pause', exact: true }).waitFor();
    await page.clock.runFor(250);
    await page.evaluate(() => {});
    result.controlReads = reads.length - beforeControl;
    assert.equal(result.controlReads, 1, `${surface.name} did not refresh exactly once after Resume`);
    await page.close();
    assert(rpc('schedule.session.resume', { scheduleId: other.scheduleId }).ok);
    console.log(`${surface.name}: timer=${result.timerReads} unrelated=${result.unrelatedReads} matching=${result.matchingReads} control=${result.controlReads}, Pause and Resume observed`);
  }
} finally {
  writeFileSync(join(evidence, 'schedule-activity-web.json'), JSON.stringify(observed, null, 2));
  await browser.close();
}
