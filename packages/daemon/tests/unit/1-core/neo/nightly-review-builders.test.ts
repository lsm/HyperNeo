import { describe, expect, test } from 'vitest';
import { admitNeoPublication } from '../../../../src/lib/neo/publication.ts';
import {
  buildNightlyReport,
  nightlyLines,
  nightlyReviewWindow,
  selectNightlyModel,
} from '../../../../src/lib/neo/nightly-review-builders.ts';

const claude = { id: 'claude-sonnet', alias: 'sonnet', provider: 'anthropic', available: true };
const haiku = { id: 'claude-haiku', alias: 'haiku', provider: 'anthropic', available: true };
const other = { id: 'alternate-chat', alias: 'alternate', provider: 'alternate', available: true };
const root = { provider: claude.provider, model: 'sonnet[1m]' };
type Route = Parameters<typeof nightlyLines>[4];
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
    expect(
      selectNightlyModel(root, nightlyLines(root, [claude, haiku, other], facts, now, []))
    ).toEqual({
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
    expect(
      selectNightlyModel(root, nightlyLines(root, [claude, haiku, other], facts, now, []))
    ).toEqual({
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
        nightlyLines(
          root,
          [claude, other],
          new Map([
            [claude.provider, healthy],
            [other.provider, resetProvider],
          ]),
          now,
          []
        )
      )?.reason
    ).toBe('different_provider');
  });

  test('uses Neo’s model when it is the only eligible one and never runs it while limited', () => {
    expect(
      selectNightlyModel(
        root,
        nightlyLines(
          root,
          [claude, { ...other, available: false }],
          new Map([
            [claude.provider, healthy],
            [other.provider, healthy],
          ]),
          now,
          []
        )
      )
    ).toEqual({ model: claude.id, provider: claude.provider, reason: 'same_model' });
    expect(
      selectNightlyModel(
        root,
        nightlyLines(
          root,
          [claude],
          new Map([[claude.provider, { healthy: true, limitedUntil: now + 1 }]]),
          now,
          []
        )
      )
    ).toBeNull();
  });

  const local = (size: string) => ({
    id: `qwen-${size}`,
    alias: `qwen-${size}`,
    provider: 'custom:local',
    available: true,
  });
  const [tiny, small, qwen4] = [local('4b'), local('9b'), local('35b')];
  const opus = { id: 'claude-opus-5-5', alias: 'opus', provider: 'anthropic', available: true };
  const glm = { id: 'glm-5', alias: 'glm-5', provider: 'glm', available: true };
  const neoOnGlm = { provider: glm.provider, model: glm.id };
  const route: Route = [
    { provider: qwen4.provider, model: qwen4.id, effort: 'max' },
    { provider: opus.provider, model: opus.id, effort: 'medium' },
  ];
  const ready = (...ids: string[]) => new Map(ids.map((id) => [id, healthy]));

  test('uses the saved nightly-review route with its thinking level', () => {
    expect(
      selectNightlyModel(
        neoOnGlm,
        nightlyLines(
          neoOnGlm,
          [tiny, small, qwen4, opus, glm],
          ready('custom:local', 'anthropic', 'glm'),
          now,
          route
        )
      )
    ).toEqual({
      model: qwen4.id,
      provider: qwen4.provider,
      reason: 'saved_route',
      thinkingLevel: 'max',
    });
  });

  test('moves to the next route entry and its effort when the first cannot run', () => {
    expect(
      selectNightlyModel(
        neoOnGlm,
        nightlyLines(
          neoOnGlm,
          [tiny, small, qwen4, opus, glm],
          new Map([
            ['custom:local', { healthy: false }],
            ['anthropic', healthy],
            ['glm', healthy],
          ]),
          now,
          route
        )
      )
    ).toEqual({
      model: opus.id,
      provider: opus.provider,
      reason: 'saved_route',
      thinkingLevel: 'medium',
    });
  });

  test('retries a review that failed on a route entry with the next entry', () => {
    const facts = ready('custom:local', 'anthropic', 'glm');
    const failed = { provider: qwen4.provider, model: qwen4.id };
    expect(
      selectNightlyModel(
        neoOnGlm,
        nightlyLines(neoOnGlm, [tiny, small, qwen4, opus, glm], facts, now, route, failed)
      )
    ).toEqual({
      model: opus.id,
      provider: opus.provider,
      reason: 'saved_route',
      thinkingLevel: 'medium',
    });
  });

  test('never falls to an unnamed local model when no saved route entry can run', () => {
    const facts = new Map([
      ['custom:local', healthy],
      ['anthropic', { healthy: false }],
      ['glm', healthy],
    ]);
    expect(
      selectNightlyModel(
        neoOnGlm,
        nightlyLines(neoOnGlm, [tiny, small, qwen4, opus, glm], facts, now, route.slice(1))
      )
    ).toEqual({
      model: glm.id,
      provider: glm.provider,
      reason: 'same_model',
    });
  });

  test('prefers a signed-in hosted provider over local models listed first', () => {
    const facts = new Map([
      ['custom:local', healthy],
      ['anthropic', healthy],
      ['glm', { healthy: false }],
    ]);
    expect(
      selectNightlyModel(
        neoOnGlm,
        nightlyLines(neoOnGlm, [tiny, small, qwen4, opus, glm], facts, now, [])
      )
    ).toEqual({
      model: opus.id,
      provider: opus.provider,
      reason: 'different_provider',
    });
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
  const conversation = '9ef4372e-b9b3-47e2-aa4e-d6a618be53b2';

  test('names the saved route and its thinking level in the model line', () => {
    const routed = {
      window: nightlyReviewWindow(new Date(now)),
      selection: {
        model: 'qwen-35b',
        provider: 'custom:local',
        reason: 'saved_route',
        thinkingLevel: 'max',
      } as const,
    };
    expect(buildNightlyReport(conversation, routed, {}, '', 'en').publication.shortText).toContain(
      'Model: custom:local / qwen-35b, thinking max (your saved route for the nightly review)'
    );
    expect(
      buildNightlyReport(conversation, routed, {}, '', 'zh-Hans').publication.shortText
    ).toContain('模型：custom:local / qwen-35b，思考 max（按你为夜间回顾保存的线路）');
  });
  const selection = {
    model: haiku.id,
    provider: haiku.provider,
    reason: 'different_model',
  } as const;
  const attempt = { window: nightlyReviewWindow(new Date(now)), selection };

  test.each([
    [
      'en',
      [
        'Morning review · 2026-03-08',
        '- Done: Login works again.\n- Suspicious: One check ran on the wrong page.\n- Nothing for: Was stuck, now moving; Could not move; Still stuck',
        'Model: anthropic / claude-haiku (a different model from Neo)',
      ],
    ],
    [
      'zh-Hans',
      [
        '早间回顾 · 2026-03-08',
        '- 做完了：Login works again.\n- 可疑：One check ran on the wrong page.\n- 这些没有内容：卡住后推进了、没能推进、还卡着',
        '模型：anthropic / claude-haiku（和 Neo 用的不是同一个模型）',
      ],
    ],
  ] as const)('writes the title, headings and model line in %s', (locale, blocks) => {
    const { publication } = buildNightlyReport(
      conversation,
      attempt,
      { done: 'Login works\nagain.', suspicious: 'One check ran on the wrong page.', moved: ' ' },
      '',
      locale
    );
    expect(publication.shortText).toBe(blocks.join('\n\n'));
    expect(publication.fullText).toBe(publication.shortText);
  });

  test('folds a quiet day into one line', () => {
    const { publication } = buildNightlyReport(conversation, attempt, {}, '', 'zh-Hans');
    expect(publication.shortText?.split('\n\n')[1]).toBe(
      '- 这些没有内容：做完了、卡住后推进了、没能推进、还卡着、可疑'
    );
  });

  test('keeps the findings behind the message and in the file', () => {
    const findings = `Receipt ABC ${'x'.repeat(20_000)}`;
    const { publication, markdown, filename } = buildNightlyReport(
      conversation,
      { ...attempt, earlierFrom: Date.parse('2026-03-05T08:00:00Z') },
      { done: 'Login works again.' },
      findings,
      'zh-Hans'
    );
    expect(filename).toBe('2026-03-08.md');
    expect(publication.shortText).not.toContain('Receipt ABC');
    for (const text of [publication.fullText, markdown]) {
      expect(text).toContain(findings);
      expect(text).toContain('美东时间 2026-03-07 03:00 到 2026-03-08 03:00');
      expect(text).toContain('美东时间 2026-03-05 03:00 到 2026-03-07 03:00');
    }
    expect(publication.fullText).not.toContain('Login works again.');
    expect(markdown).toContain('Login works again.');
    expect(admitNeoPublication(publication)).toHaveProperty('value');
  });

  test('keeps one publication for each date', () => {
    const id = (at: string) =>
      buildNightlyReport(
        conversation,
        { selection, window: nightlyReviewWindow(new Date(at)) },
        {},
        '',
        'en'
      ).publication.publicationId;
    expect(id('2026-03-08T07:35:00Z')).toBe(id('2026-03-08T07:20:00Z'));
    expect(id('2026-03-09T07:20:00Z')).not.toBe(id('2026-03-08T07:20:00Z'));
  });
});
