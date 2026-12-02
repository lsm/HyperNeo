import { expect, test } from 'bun:test';
import type { DriverHealth } from '@hyperneo/shared/types/settings';
import { assessLimitError } from '@hyperneo/shared/provider/limit-error';
import {
  createDriverLimitRecorder,
  planDriverLimit,
} from '../../../../src/lib/drivers/driver-limit.ts';
import {
  claudeCliFailure,
  claudeTranscriptState,
} from '../../../../src/lib/drivers/claude-desktop-adapter.ts';
import { createDriverHealthMonitor } from '../../../../src/lib/drivers/driver-health.ts';
import { readDriverOutcome } from '../../../../src/lib/neo/driver-work.ts';

const NOW = Date.UTC(2026, 11, 2, 18, 0);
const RESET = Date.UTC(2026, 11, 3, 13, 0);
const TEXT = "You've hit your weekly limit · resets 8am (America/New_York)";
const healthy: DriverHealth = {
  status: 'ok',
  reason: 'Client version and read-only discovery passed.',
  clientVersions: { cli: '2.1.0' },
  checkedAt: 1,
  unverifiedVersion: false,
  since: 1,
};
const limit = (text: string, at = NOW) => ({ ...assessLimitError({ rawText: text }, at), text });

test.each([
  ['a weekly limit until the zoned reset', healthy, limit(TEXT), RESET],
  ['no limit text', healthy, limit('API Error: Connection refused'), null],
  ['a limit whose reset has passed', healthy, limit(TEXT, NOW - 86_400_000), null],
  ['the limit already recorded', { ...healthy, limitedUntil: RESET }, limit(TEXT), null],
  [
    'an earlier reset than the recorded one',
    { ...healthy, limitedUntil: RESET + 1 },
    limit(TEXT),
    null,
  ],
] as const)('planDriverLimit: %s', (_name, health, assessment, until) => {
  const planned = planDriverLimit(health, assessment, NOW);
  if (until === null) return expect(planned).toBeNull();
  expect(planned).toMatchObject({
    status: 'unavailable',
    reason: TEXT,
    limitedUntil: until,
    clientVersions: { cli: '2.1.0' },
    since: NOW,
  });
});

test('a claude CLI refusal on the weekly limit is usage_limited with the reset as retryAt', () => {
  expect(claudeCliFailure({ stdout: TEXT }, 'claude -p exited with 1.', NOW)).toEqual({
    ok: false,
    reason: 'usage_limited',
    detail: TEXT,
    retryAt: RESET,
  });
  expect(claudeCliFailure({ stderr: 'boom' }, 'fallback', NOW)).toMatchObject({
    reason: 'not_delivered',
  });
});

test('a transcript whose last turn ended on a limit error reports that limit', () => {
  const line = (text: string, extra: object) =>
    JSON.stringify({
      type: 'assistant',
      uuid: text,
      timestamp: new Date(NOW).toISOString(),
      message: { stop_reason: 'stop_sequence', content: [{ type: 'text', text }] },
      ...extra,
    });
  const limited = line(TEXT, { isApiErrorMessage: true, error: 'rate_limit' });
  expect(claudeTranscriptState([limited]).limit).toEqual({ text: TEXT, at: NOW });
  expect(claudeTranscriptState([limited, line('Done.', {})]).limit).toBeUndefined();
  expect(claudeTranscriptState([line(TEXT, {})]).limit).toBeUndefined();
});

test('recording a limit marks every driver that shares the Claude login', async () => {
  const stored: Record<string, DriverHealth> = { 'claude-code': healthy };
  const writes: string[][] = [];
  const record = createDriverLimitRecorder({
    ids: ['claude-desktop', 'claude-code'],
    now: () => NOW,
    read: async () => structuredClone(stored),
    saveAll: async (health) => {
      writes.push(Object.keys(health));
      Object.assign(stored, health);
    },
  });
  await record({ text: TEXT, at: NOW });
  expect(writes).toEqual([['claude-desktop', 'claude-code']]);
  for (const id of ['claude-desktop', 'claude-code'])
    expect(stored[id]).toMatchObject({ status: 'unavailable', reason: TEXT, limitedUntil: RESET });
});

test('a health check keeps a driver unavailable until its limit resets, then clears it', async () => {
  let now = NOW;
  const stored: Record<string, DriverHealth> = {
    'claude-code': {
      ...healthy,
      checkedAt: NOW,
      status: 'unavailable',
      reason: TEXT,
      limitedUntil: RESET,
    },
  };
  const monitor = createDriverHealthMonitor({
    ids: ['claude-code'],
    now: () => now,
    read: async () => structuredClone(stored),
    save: async (id, health) => {
      stored[id] = health;
    },
    probe: async () => ({ status: 'ok', reason: 'Readable.', clientVersions: { cli: '2.1.0' } }),
  });
  expect(await monitor.nextCheckAt()).toBe(RESET);
  await monitor.check(true);
  expect(stored['claude-code']).toMatchObject({ status: 'unavailable', reason: TEXT });
  now = RESET;
  await monitor.check();
  expect(stored['claude-code']).toMatchObject({ status: 'ok', reason: 'Readable.' });
  expect(stored['claude-code'].limitedUntil).toBeUndefined();
});

test('a limit recorded while a health probe runs survives that check', async () => {
  const stored: Record<string, DriverHealth> = { 'claude-code': { ...healthy, checkedAt: NOW } };
  const store = {
    now: () => NOW,
    read: async () => structuredClone(stored),
    save: async (id: string, health: DriverHealth) => {
      stored[id] = health;
    },
  };
  let probed!: () => void;
  let release!: () => void;
  const probing = new Promise<void>((done) => (probed = done));
  const monitor = createDriverHealthMonitor({
    ...store,
    ids: ['claude-code'],
    probe: async () => {
      probed();
      await new Promise<void>((done) => (release = done));
      return { status: 'ok', reason: 'Readable.', clientVersions: { cli: '2.1.0' } };
    },
  });
  const record = createDriverLimitRecorder({
    ...store,
    ids: ['claude-code'],
    saveAll: async (health) => {
      Object.assign(stored, health);
    },
  });
  const checked = monitor.check(true);
  await probing;
  const recorded = monitor.exclusive(() => record({ text: TEXT, at: NOW }));
  release();
  await Promise.all([checked, recorded]);
  expect(stored['claude-code']).toMatchObject({
    status: 'unavailable',
    reason: TEXT,
    limitedUntil: RESET,
  });
});

test("Neo's reading of a usage_limited refusal keeps the reset", () => {
  expect(
    readDriverOutcome(
      { verb: 'send', ref: { adapter: 'claude-desktop', id: 'local_a' }, message: 'next' },
      {
        kind: 'completed',
        value: { ok: false, reason: 'usage_limited', detail: TEXT, retryAt: RESET },
      }
    )
  ).toEqual({ failure: `usage_limited: ${TEXT}`, reason: 'usage_limited', retryAt: RESET });
});
