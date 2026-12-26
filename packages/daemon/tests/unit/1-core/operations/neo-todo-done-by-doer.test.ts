import { describe, expect, test } from 'bun:test';
import {
  neoDoneByDoer,
  neoRemainingKey,
  type NeoRemaining,
} from '../../../../src/lib/neo/todo-remaining.ts';

const todo = {
  id: 'lane',
  instruction: 'Ship the lane as several PRs',
  doneWhen: 'First PR merged',
};
const doer = { adapter: 'hyperneo', id: 'worker' };
const key = neoRemainingKey(todo);
const asked = { at: 10, key, input: 'input', doer: 'hyperneo:worker' };
const decide = (remaining: NeoRemaining | null, input: { failure: string | null } | null = null) =>
  neoDoneByDoer({ todo, remaining, doer, input }).kind;

describe('neoDoneByDoer', () => {
  test('a todo with no doer, or a legacy todo, is done on its check', () => {
    expect(neoDoneByDoer({ todo, remaining: null, doer: null, input: null }).kind).toBe('done');
    expect(decide({ legacy: true })).toBe('done');
  });

  test('an unasked doer is asked, with its instruction quoted', () => {
    const decision = neoDoneByDoer({ todo, remaining: null, doer, input: null });
    expect(decision).toMatchObject({ kind: 'ask', asked: { key, doer: 'hyperneo:worker' } });
    expect('message' in decision && decision.message).toContain('Ship the lane as several PRs');
    expect('message' in decision && decision.message).toContain('"lane"');
  });

  test('each doer is told the way it really has to answer', () => {
    const messages = (adapter: string) => {
      const worker = { adapter, id: 'worker' };
      const answered = {
        asked: { ...asked, doer: `${adapter}:worker` },
        report: { at: 20, session: 'worker', items: ['next PR'] },
      };
      return [null, answered].map((remaining) => {
        const decision = neoDoneByDoer({ todo, remaining, doer: worker, input: null });
        return 'message' in decision ? decision.message : '';
      });
    };
    for (const adapter of ['hyperneo', 'space'])
      for (const message of messages(adapter)) {
        expect(message).toContain('message.send');
        expect(message).not.toContain('hyperneo send');
      }
    for (const adapter of ['claude-desktop', 'codex-desktop', 'cursor-cli'])
      for (const message of messages(adapter)) {
        expect(message).toContain('--remaining');
        expect(message).not.toContain('message.send');
      }
    expect(messages('claude-desktop')[0]).toContain('apostrophe in items as \\u0027');
  });

  test('the doer is asked for the result, which the finished todo keeps', () => {
    for (const adapter of ['hyperneo', 'claude-desktop']) {
      const decision = neoDoneByDoer({
        todo,
        remaining: null,
        doer: { adapter, id: 'worker' },
        input: null,
      });
      expect('message' in decision && decision.message).toMatch(/what you did.*exact numbers/);
    }
    const text = 'Added 5 tests; coverage went from 60% to 62%.';
    const remaining = { asked, report: { at: 20, session: 'worker', items: [], text } };
    const facts = { todo, remaining, doer, input: null };
    expect(neoDoneByDoer(facts)).toEqual({ kind: 'done', report: text });
    expect(neoDoneByDoer({ ...facts, confirmed: true })).toEqual({ kind: 'done', report: text });
  });

  test('a report sent before the question does not count', () => {
    expect(decide({ report: { at: 5, session: 'worker', items: [] } })).toBe('ask');
    expect(decide({ asked, report: { at: 5, session: 'worker', items: [] } })).toBe('wait');
  });

  test('a stale key or an earlier doer is asked again', () => {
    const report = { at: 20, session: 'worker', items: [] };
    expect(decide({ asked: { ...asked, key: 'old' }, report })).toBe('ask');
    expect(decide({ asked: { ...asked, doer: 'hyperneo:old' }, report })).toBe('ask');
    expect(
      neoDoneByDoer({
        todo: { ...todo, doneWhen: 'Last PR merged' },
        remaining: { asked, report },
        doer,
        input: null,
      }).kind
    ).toBe('ask');
  });

  test('the answer after the question decides', () => {
    expect(decide({ asked })).toBe('wait');
    expect(decide({ asked, report: { at: 20, session: 'worker', items: [] } })).toBe('done');
    const more = neoDoneByDoer({
      todo,
      remaining: { asked, report: { at: 20, session: 'worker', items: ['next PR'] } },
      doer,
      input: null,
    });
    expect(more).toMatchObject({ kind: 'continue' });
    expect('message' in more && more.message).toContain('Continue with: next PR');
  });

  test('a done reply without remaining is asked about once, then left unanswered', () => {
    expect(decide({ asked, bare: 5 })).toBe('wait');
    const pending = { ...asked, pending: 'Continue with: next PR' };
    expect(neoDoneByDoer({ todo, remaining: { asked: pending }, doer, input: null })).toMatchObject(
      {
        kind: 'ask',
        message: 'Continue with: next PR',
      }
    );
    expect(decide({ asked: pending, bare: 20 })).toBe('ask');
    expect(decide({ asked, bare: asked.at })).toBe('ask');
    expect(decide({ asked, report: { at: asked.at, session: 'worker', items: [] } })).toBe('done');
    expect(decide({ asked, report: { at: 20, session: 'worker' } })).toBe('wait');
    const again = neoDoneByDoer({
      todo,
      remaining: { asked, bare: 20 },
      doer,
      input: null,
    });
    expect(again).toMatchObject({ kind: 'ask', asked: { again: true } });
    expect('message' in again && again.message).toContain('had no remaining field');
    const second = { ...asked, at: 30, again: true as const };
    expect(decide({ asked: second, bare: 20 })).toBe('wait');
    expect(decide({ asked: second, bare: 40 })).toBe('unanswered');
    const report = { at: 50, session: 'worker', items: [] };
    expect(decide({ asked: second, bare: 40, report })).toBe('done');
  });

  test('a question whose delivery failed is unsent', () => {
    expect(decide({ asked }, { failure: 'session gone' })).toBe('unsent');
    expect(decide({ asked }, { failure: null })).toBe('wait');
  });
});
