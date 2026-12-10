import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
const pairing = rpc('device.pair.create', { kind: 'human', name: 'Synthetic voice recovery' });
assert(pairing.ok);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: VERIFY_BROWSER });
try {
  const context = await browser.newContext();
  const pair = await context.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: pairing.code, name: 'Synthetic voice recovery' },
  });
  assert.equal(pair.status(), 200);

  const page = await context.newPage();
  const connected = page.waitForEvent('websocket');
  await page.goto(`${base}/neo`);
  const ws = await connected;
  const composer = page.getByRole('textbox', { name: 'Message Neo', exact: true });
  await composer.waitFor();
  assert.equal(await composer.inputValue(), '');

  const staged = 'buy oat milk';
  const append = (text) => rpc('rpc:session.appendVoiceDraft', { sessionId, text });
  assert.equal(append(` ${staged} `).success, true);
  await page.waitForFunction(
    (value) => document.querySelector('form.neo-composer-input textarea')?.value === value,
    staged
  );
  await composer.screenshot({ path: join(evidence, 'adopted-draft.png') });

  const clearing = ws.waitForEvent('framesent', {
    predicate: ({ payload }) => String(payload).includes('session.clearInputDraftIf'),
    timeout: 10000,
  });
  const cleared = ws.waitForEvent('framereceived', {
    predicate: ({ payload }) => JSON.parse(String(payload)).data?.cleared === true,
    timeout: 10000,
  });
  await composer.fill('');
  const clear = JSON.parse(String((await clearing).payload));
  assert.deepEqual(clear.data, { sessionId, expected: staged });
  await cleared;
  const reconnected = page.waitForEvent('websocket');
  await page.reload();
  await composer.waitFor();
  assert.equal(await composer.inputValue(), '');
  const { session } = rpc('rpc:session.get', { sessionId });
  assert.equal(session.metadata.inputDraft ?? '', '');

  const typed = 'Keep this typed draft';
  const next = 'another voice draft';
  await composer.fill(typed);
  const voiceResponse = (await reconnected).waitForEvent('framereceived', {
    predicate: ({ payload }) =>
      JSON.parse(String(payload)).data?.session?.metadata?.inputDraft?.includes(next),
    timeout: 10000,
  });
  assert.equal(append(next).success, true);
  await voiceResponse;
  assert.equal(await composer.inputValue(), typed);
  await composer.screenshot({ path: join(evidence, 'typed-draft.png') });
  const result = { adopted: staged, compareAndCleared: true, typedDraftPreserved: true };
  writeFileSync(join(evidence, 'neo-voice-adoption.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
