import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const { RUN, VERIFY_PORT, VERIFY_BROWSER } = process.env;
assert(RUN && VERIFY_PORT && VERIFY_PORT !== '8399');
const base = `http://127.0.0.1:${VERIFY_PORT}`;
const evidence = join(RUN, 'evidence');
const rpc = (method, input) => {
  const output = execFileSync('bun', ['.claude/skills/verify/rpc.ts', method, JSON.stringify(input)], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: join(RUN, 'home'),
      NODE_ENV: 'test',
      HYPERNEO_DATA_DIR: join(RUN, 'data'),
      VERIFY_PORT,
    },
  });
  const { reply } = JSON.parse(output);
  assert(!reply.error, JSON.stringify(reply.error));
  return reply;
};
const { sessionId } = rpc('neo.open', {});
assert(sessionId);
const pairing = rpc('device.pair.create', { kind: 'human', name: 'Synthetic draft recovery' });
assert(pairing.ok);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: VERIFY_BROWSER });
try {
  const context = await browser.newContext();
  const pair = await context.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: pairing.code, name: 'Synthetic draft recovery' },
  });
  assert.equal(pair.status(), 200);

  const draft = '  Check the train timetable  ';
  const page = await context.newPage();
  const recoveries = [];
  const replies = new EventEmitter();
  let reloading = false;
  await page.routeWebSocket('**/ws', (route) => {
    const server = route.connectToServer();
    let recoveryId;
    route.onMessage((message) => {
      const { id, method, data } = JSON.parse(String(message));
      if (!reloading && method === 'session.update' && data?.metadata?.inputDraft !== undefined)
        return;
      if (method === 'operation.invoke' && data?.name === 'neo.draft.recover') {
        recoveryId = id;
        recoveries.push(data.input);
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const reply = JSON.parse(String(message));
      if (recoveryId && reply.requestId === recoveryId) replies.emit('recovered', reply);
      route.send(message);
    });
  });
  await page.goto(`${base}/neo`);
  const composer = page.getByRole('textbox', { name: 'Message Neo', exact: true });
  await composer.fill(draft);
  assert.equal(await composer.inputValue(), draft);
  assert.equal(recoveries.length, 0);
  const savedDraft = () => rpc('rpc:session.get', { sessionId }).session.metadata.inputDraft ?? '';
  assert.equal(savedDraft(), '');

  reloading = true;
  const [[reply]] = await Promise.all([
    once(replies, 'recovered', { signal: AbortSignal.timeout(10000) }),
    page.reload(),
  ]);
  assert.equal(reply.data?.ok, true, JSON.stringify(reply));
  await page.waitForFunction(
    (value) => document.querySelector('form.neo-composer-input textarea')?.value === value,
    draft
  );
  assert.deepEqual(recoveries.map(({ sessionId, text }) => [sessionId, text]), [[sessionId, draft]]);
  assert.equal(savedDraft(), draft.trim());
  await composer.screenshot({ path: join(evidence, 'recovered-draft.png') });
  const result = { recovered: await composer.inputValue(), saved: savedDraft(), recoveryCalls: 1 };
  writeFileSync(join(evidence, 'neo-draft-reload-recovery.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
