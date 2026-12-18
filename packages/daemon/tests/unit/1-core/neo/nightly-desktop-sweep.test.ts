import { expect, test } from 'bun:test';
import { nightlySweep } from '../../../../src/lib/desktop/sweep-report';

const reply = {
  ok: true,
  result: {
    closed: 2,
    seen: 5,
    browsers: {
      chrome: { running: 1, seen: 3, skipped: 1 },
      safari: { running: 1, seen: 2, skipped: 2 },
    },
  },
};

test('the nightly line carries counts only', async () => {
  const line = await nightlySweep(async () => reply, 1000);
  expect(line).toBe(
    'Desktop window cleanup: 5 windows open, 2 recorded tabs closed; chrome 3 open, 1 left alone; safari 2 open, 2 left alone.'
  );
});

test('a busy or offline Desktop is reported as a skip', async () => {
  expect(await nightlySweep(async () => ({ ok: false, error: 'desktop_busy' }), 1000)).toContain(
    'skipped: Desktop was busy.'
  );
  expect(
    await nightlySweep(async () => ({ ok: false, error: 'desktop_app_not_connected' }), 1000)
  ).toContain('skipped: Desktop was offline.');
});

test('a sweep that outlasts the wait is reported as unknown', async () => {
  const line = await nightlySweep(() => new Promise(() => {}), 20);
  expect(line).toBe(
    'Desktop window cleanup outcome is unknown: Desktop had not finished in time and may still complete it.'
  );
});
