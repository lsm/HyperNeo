import { describe, expect, test } from 'bun:test';
import { resolveCompactionPolicy } from '../../../../src/lib/neo/session-policy';

describe('resolveCompactionPolicy', () => {
  test.each([
    ['neo', 250_000],
    ['todoWorker', 300_000],
  ] as const)('starts %s at 150k turn end and %i hard limit', (role, hardLimitTokens) => {
    expect(resolveCompactionPolicy(role, 1_000_000)).toEqual({
      ok: true,
      value: { turnEndTokens: 150_000, hardLimitTokens },
    });
  });

  test('changing one limit leaves the other alone', () => {
    expect(resolveCompactionPolicy('neo', 1_000_000, { turnEndTokens: 120_000 })).toEqual({
      ok: true,
      value: { turnEndTokens: 120_000, hardLimitTokens: 250_000 },
    });
    expect(resolveCompactionPolicy('todoWorker', 1_000_000, { hardLimitTokens: 500_000 })).toEqual({
      ok: true,
      value: { turnEndTokens: 150_000, hardLimitTokens: 500_000 },
    });
  });

  test.each([
    ['turn end equal to hard limit', { turnEndTokens: 300_000 }],
    ['turn end above hard limit', { hardLimitTokens: 100_000 }],
    ['zero', { turnEndTokens: 0 }],
    ['negative', { hardLimitTokens: -1 }],
    ['fraction', { turnEndTokens: 1.5 }],
    ['not a number', { hardLimitTokens: Number.NaN }],
  ])('rejects %s', (_case, overrides) => {
    expect(resolveCompactionPolicy('neo', 1_000_000, overrides)).toEqual({
      ok: false,
      reason: 'invalid_compaction_limits',
    });
  });

  test('a smaller native window caps the hard limit and keeps a safe turn end', () => {
    expect(resolveCompactionPolicy('neo', 200_000)).toEqual({
      ok: true,
      value: { turnEndTokens: 150_000, hardLimitTokens: 167_000 },
    });
  });

  test.each([
    [180_000, 132_300],
    [150_000, 105_300],
    [128_000, 85_500],
  ])('a %i window compacts at turn end above %i', (window, turnEndTokens) => {
    expect(resolveCompactionPolicy('todoWorker', window)).toEqual({
      ok: true,
      value: { turnEndTokens, hardLimitTokens: window - 33_000 },
    });
  });

  test('recomputes from the active model window after a switch or fallback', () => {
    const before = resolveCompactionPolicy('neo', 1_000_000);
    const fallback = resolveCompactionPolicy('neo', 128_000);
    expect(before).toEqual({
      ok: true,
      value: { turnEndTokens: 150_000, hardLimitTokens: 250_000 },
    });
    expect(fallback).toEqual({
      ok: true,
      value: { turnEndTokens: 85_500, hardLimitTokens: 95_000 },
    });
  });

  test('an unknown or invalid window keeps the configured hard limit', () => {
    for (const window of [undefined, 0, -5])
      expect(resolveCompactionPolicy('neo', window)).toEqual({
        ok: true,
        value: { turnEndTokens: 150_000, hardLimitTokens: 250_000 },
      });
  });
});
