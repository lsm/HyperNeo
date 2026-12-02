import { describe, expect, it } from 'bun:test';
import { assessLimitError } from '../src/provider/limit-error';

const at = (iso: string) => new Date(iso).getTime();

describe('assessLimitError: Claude CLI usage limit', () => {
  const cases: Array<[string, string, string, string]> = [
    [
      'weekly limit, reset later today in New York',
      "You've hit your weekly limit · resets 8am (America/New_York)",
      '2026-12-02T10:00:00Z',
      '2026-12-02T13:00:00Z',
    ],
    [
      'reset already passed today, so it falls tomorrow',
      "You've hit your weekly limit · resets 8am (America/New_York)",
      '2026-12-02T14:00:00Z',
      '2026-12-03T13:00:00Z',
    ],
    [
      'minutes, pm and another zone',
      "You've hit your session limit · resets 8:30pm (Asia/Shanghai)",
      '2026-12-02T10:00:00Z',
      '2026-12-02T12:30:00Z',
    ],
    [
      'next day crosses the spring-forward change',
      "You've hit your weekly limit · resets 8am (America/New_York)",
      '2026-03-07T20:00:00Z',
      '2026-03-08T12:00:00Z',
    ],
    [
      'older "will reset at" wording',
      'Claude usage limit reached. Your limit will reset at 5pm (Europe/London).',
      '2026-12-02T10:00:00Z',
      '2026-12-02T17:00:00Z',
    ],
  ];

  for (const [name, text, now, reset] of cases) {
    it(name, () => {
      const result = assessLimitError({ rawText: text }, at(now));
      expect(result.isLimit).toBe(true);
      expect(result.kind).toBe('usage_limit');
      expect(result.resetAtMs).toBe(at(reset));
      expect(result.source).toBe('parsed:clock-zone');
    });
  }

  it('still a usage limit when the zone is unknown, without a reset time', () => {
    const result = assessLimitError(
      { rawText: "You've hit your weekly limit · resets 8am (Mars/Olympus)" },
      at('2026-12-02T10:00:00Z')
    );
    expect(result.isLimit).toBe(true);
    expect(result.kind).toBe('usage_limit');
    expect(result.resetAtMs).toBeNull();
  });

  it('a clock time alone is not a limit', () => {
    const result = assessLimitError(
      { rawText: 'Backup resets 8am (America/New_York)' },
      at('2026-12-02T10:00:00Z')
    );
    expect(result.isLimit).toBe(false);
  });
});
