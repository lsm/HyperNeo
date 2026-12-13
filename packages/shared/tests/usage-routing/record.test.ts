import { describe, expect, test } from 'bun:test';
import { dispatchLogin, routingRecord } from '@hyperneo/shared/usage-routing';

const draft = {
  named: { workKind: 'coding.write' },
  estimate: { files: 1, lines: 2, testLines: 0 },
  plan: false,
};
const codex = { verb: 'start', adapter: 'codex-desktop', model: 'gpt', effort: 'low' };
const ranking = (line: { provider: string; model: string; harness?: string; daemon?: string }) => ({
  ranked: [{ line, reason: 'leads' }],
  skipped: [],
  exhausted: false,
});

describe('routingRecord', () => {
  test('records size, rule, table effort and the stored line as given', () => {
    expect(routingRecord(draft, codex, null)).toEqual({
      size: 'small',
      rule: 'files<=1,lines<=50',
      line: { harness: 'codex-desktop', provider: null, model: 'gpt', effort: 'low', daemon: null },
      login: 'codex-desktop@',
      table: { effort: 'low' },
      rankedFirst: null,
      admitted: null,
    });
  });

  test('admitted is true only when the target login was ranked first', () => {
    const first = ranking({ provider: 'openai', model: 'gpt', harness: 'codex-desktop' });
    expect(routingRecord(draft, codex, first)).toMatchObject({
      rankedFirst: { login: 'codex-desktop@', reason: 'leads', daemon: null },
      admitted: true,
    });
    const other = ranking({ provider: 'anthropic', model: 'opus', harness: 'hyperneo' });
    expect(routingRecord(draft, codex, other)).toMatchObject({
      rankedFirst: { login: 'anthropic' },
      admitted: false,
    });
  });

  test('a send, a bind or no target records nothing', () => {
    expect(routingRecord(draft, { verb: 'send' }, null)).toBeNull();
    expect(routingRecord(draft, { verb: 'bind' }, null)).toBeNull();
    expect(routingRecord(draft, undefined, null)).toBeNull();
  });

  test('a producesFollowUp todo is large whatever its estimate', () => {
    expect(routingRecord({ ...draft, producesFollowUp: true }, codex, null)).toMatchObject({
      size: 'large',
      rule: 'producesFollowUp',
      table: { effort: 'high' },
    });
  });
});

describe('dispatchLogin', () => {
  test('the same adapter here and on a paired daemon are two logins', () => {
    const here = dispatchLogin({ adapter: 'claude-desktop' }, 'anthropic');
    const there = dispatchLogin({ adapter: 'claude-desktop', daemon: 'mini' }, 'anthropic');
    expect(here).toBe('claude-desktop@');
    expect(there).toBe('claude-desktop@mini');
  });

  test('a HyperNeo ref uses its provider login; without one it is unknown', () => {
    expect(dispatchLogin({ adapter: 'hyperneo' }, 'anthropic')).toBe('anthropic');
    expect(dispatchLogin({ adapter: 'hyperneo' }, null)).toBeNull();
    expect(dispatchLogin(null, 'anthropic')).toBeNull();
  });
});
