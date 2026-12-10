import { describe, expect, test } from 'vitest';
import {
  buildNightlyReport,
  nightlyReviewWindow,
  selectNightlyModel,
} from '../../../../src/lib/neo/nightly-review-builders.ts';

const claude = { id: 'claude-sonnet', alias: 'sonnet', provider: 'anthropic', available: true };
const haiku = { id: 'claude-haiku', alias: 'haiku', provider: 'anthropic', available: true };
const other = { id: 'alternate-chat', alias: 'alternate', provider: 'alternate', available: true };
const root = { provider: claude.provider, model: 'sonnet[1m]' };
const now = Date.parse('2026-03-08T07:20:00Z');
const healthy = { healthy: true };
const exhausted = {
  healthy: true,
  usage: {
    supported: true as const,
    provider: other.provider,
    windows: [{ label: 'weekly', used: 100, limit: 100, resetAt: null }],
  },
};

describe('selectNightlyModel', () => {
  test('prefers a healthy configured model from a different provider', () => {
    const facts = new Map([
      [claude.provider, healthy],
      [other.provider, healthy],
    ]);
    expect(selectNightlyModel(root, [claude, haiku, other], facts, now)).toEqual({
      model: other.id,
      provider: other.provider,
      reason: 'different_provider',
    });
  });

  test.each([
    ['exhausted', exhausted],
    ['unhealthy', { healthy: false }],
    ['limited', { healthy: true, limitedUntil: now + 1 }],
    ['unconfigured', undefined],
  ])('uses another model on the same provider when the alternative is %s', (_label, status) => {
    const facts = new Map([
      [claude.provider, healthy],
      [other.provider, status],
    ]);
    expect(selectNightlyModel(root, [claude, haiku, other], facts, now)).toEqual({
      model: haiku.id,
      provider: claude.provider,
      reason: 'different_model',
    });
  });

  test('accepts a provider after its usage window resets', () => {
    const usage = {
      ...exhausted.usage,
      windows: [{ ...exhausted.usage.windows[0], resetAt: new Date(now).toISOString() }],
    };
    const resetProvider = { ...exhausted, usage, limitedUntil: now };
    expect(
      selectNightlyModel(
        root,
        [claude, other],
        new Map([
          [claude.provider, healthy],
          [other.provider, resetProvider],
        ]),
        now
      )?.reason
    ).toBe('different_provider');
  });

  test('uses Neo’s model when it is the only eligible one and never runs it while limited', () => {
    expect(
      selectNightlyModel(
        root,
        [claude, { ...other, available: false }],
        new Map([
          [claude.provider, healthy],
          [other.provider, healthy],
        ]),
        now
      )
    ).toEqual({ model: claude.id, provider: claude.provider, reason: 'same_model' });
    expect(
      selectNightlyModel(
        root,
        [claude],
        new Map([[claude.provider, { healthy: true, limitedUntil: now + 1 }]]),
        now
      )
    ).toBeNull();
  });
});

describe('nightlyReviewWindow', () => {
  test.each([
    ['2026-03-08T07:20:00Z', '2026-03-07T08:00:00Z', '2026-03-08T07:00:00Z'],
    ['2026-11-01T08:05:00Z', '2026-10-31T07:00:00Z', '2026-11-01T08:00:00Z'],
    ['2027-01-01T08:15:00Z', '2026-12-31T08:00:00Z', '2027-01-01T08:00:00Z'],
  ])('covers consecutive 03:00 Eastern boundaries on %s', (run, from, until) => {
    expect(nightlyReviewWindow(new Date(run))).toEqual({
      date: until.slice(0, 10),
      from: Date.parse(from),
      until: Date.parse(until),
    });
  });
});

describe('buildNightlyReport', () => {
  test('shows each category on an empty day and records the model and date', () => {
    const window = nightlyReviewWindow(new Date(now));
    const selection = {
      model: haiku.id,
      provider: haiku.provider,
      reason: 'different_model',
    } as const;
    const conversation = '9ef4372e-b9b3-47e2-aa4e-d6a618be53b2';
    const report = buildNightlyReport(conversation, window, selection, {}, '');
    expect(report.filename).toBe('2026-03-08.md');
    expect(report.publication.shortText).toContain('Morning review · 2026-03-08');
    expect(report.publication.shortText).toContain(
      'anthropic / claude-haiku (different model from Neo)'
    );
    for (const label of [
      'Done',
      'Stuck, then moved',
      'Couldn’t move',
      'Still stuck',
      'Suspicious actions',
    ]) {
      expect(report.publication.shortText).toContain(`- ${label} — None`);
    }
    const retry = buildNightlyReport(
      conversation,
      nightlyReviewWindow(new Date(now + 900_000)),
      selection,
      { done: 'Closed the tracked item' },
      'Receipt ABC'
    );
    expect(retry.publication.publicationId).toBe(report.publication.publicationId);
    expect(retry.markdown).toContain('Receipt ABC');
    expect(retry.markdown).toContain('Closed the tracked item');
    const tomorrow = nightlyReviewWindow(new Date('2026-03-09T07:20:00Z'));
    expect(
      buildNightlyReport(conversation, tomorrow, selection, {}, '').publication.publicationId
    ).not.toBe(report.publication.publicationId);
  });
});
