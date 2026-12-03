import { expect, test } from 'bun:test';
import type { DriverHealth } from '@hyperneo/shared/types/settings';
import {
  admitDriverLimit,
  gateLimitedDriver,
} from '../../../../src/lib/drivers/driver-limit-gate.ts';
import type { WorkAdapter } from '../../../../src/lib/drivers/types.ts';

const NOW = Date.UTC(2026, 11, 2, 18, 0);
const RESET = Date.UTC(2026, 11, 3, 13, 0);
const TEXT = "You've hit your weekly limit · resets 8am (America/New_York)";
const health = (limitedUntil?: number): DriverHealth => ({
  status: limitedUntil ? 'unavailable' : 'ok',
  reason: limitedUntil ? TEXT : 'ok',
  clientVersions: {},
  checkedAt: 1,
  unverifiedVersion: false,
  ...(limitedUntil ? { limitedUntil } : {}),
});

test.each([
  ['no health recorded', undefined, true],
  ['a healthy driver', health(), true],
  ['a limit that has reset', health(NOW), true],
  ['a limit still in force', health(RESET), false],
] as const)('admitDriverLimit: %s', (_name, recorded, admitted) => {
  const refused = admitDriverLimit(recorded, NOW);
  expect(refused === null).toBe(admitted);
  if (refused)
    expect(refused).toEqual({ ok: false, reason: 'usage_limited', detail: TEXT, retryAt: RESET });
});

function fakeAdapter(calls: string[]): WorkAdapter {
  const ok = (verb: string) => async () => {
    calls.push(verb);
    return { ok: true as const, value: {} as never };
  };
  return {
    id: 'claude-desktop',
    capabilities: ['start', 'send', 'steer', 'archive', 'status'],
    find: () => [],
    start: ok('start'),
    send: ok('send'),
    steer: ok('steer'),
    archive: ok('archive'),
    status: ok('status'),
  };
}

const ref = { adapter: 'claude-desktop', id: 'local_1' };
const context = { from: 'session:origin' } as never;
const drive = (adapter: WorkAdapter) => [
  adapter.start!({} as never, context),
  adapter.send!(ref, 'hello', context),
  adapter.steer!(ref, 'hello', context),
  adapter.archive!(ref, () => null),
];

test('a limited driver starts no model call or relay and says when it resets', async () => {
  const calls: string[] = [];
  const gated = gateLimitedDriver(fakeAdapter(calls), {
    read: async () => ({ 'claude-desktop': health(RESET) }),
    now: () => NOW,
  });
  for (const outcome of await Promise.all(drive(gated)))
    expect(outcome).toEqual({ ok: false, reason: 'usage_limited', detail: TEXT, retryAt: RESET });
  expect((await gated.status!(ref)).ok).toBe(true);
  expect(calls).toEqual(['status']);
});

test('after the reset the same driver runs again', async () => {
  const calls: string[] = [];
  const gated = gateLimitedDriver(fakeAdapter(calls), {
    read: async () => ({ 'claude-desktop': health(RESET) }),
    now: () => RESET,
  });
  for (const outcome of await Promise.all(drive(gated))) expect(outcome.ok).toBe(true);
  expect(calls).toEqual(['start', 'send', 'steer', 'archive']);
});
