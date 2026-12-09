import { afterEach, describe, expect, it } from 'vitest';
import { locale } from '../../lib/i18n/index.ts';
import { neoQuestionOption, neoQuestionText, neoTodoStatus } from '../todo-status.ts';

afterEach(() => {
  locale.value = 'en';
});

const merged = { code: 'todo.pr.merged', params: { pr: '#7426' } };
const waiting = { code: 'todo.pr.waitingCi', params: { pr: '#7427' } };

describe('neoTodoStatus', () => {
  it('renders the same status codes in each language, joined with its separator', () => {
    const todo = {
      status: '#7426 merged; #7427 open, waiting on CI',
      statusCodes: [merged, waiting],
    };
    expect(neoTodoStatus(todo)).toBe('#7426 merged; #7427 open, waiting on CI');
    locale.value = 'zh-Hans';
    expect(neoTodoStatus(todo)).toBe('#7426 已合并；#7427 开着，等 CI');
  });

  it('falls back to the English status when codes are missing or unknown', () => {
    locale.value = 'zh-Hans';
    expect(neoTodoStatus({ status: 'Done' })).toBe('Done');
    expect(neoTodoStatus({ status: 'Done', statusCodes: [] })).toBe('Done');
    expect(
      neoTodoStatus({
        status: 'Something new',
        statusCodes: [merged, { code: 'todo.future', params: {} }],
      })
    ).toBe('Something new');
    expect(neoTodoStatus({ status: 'Done', statusCodes: [{ code: 'toString', params: {} }] })).toBe(
      'Done'
    );
  });
});

describe('neoQuestionText', () => {
  it('renders a daemon card and its buttons in each language', () => {
    const card = {
      text: '"Deploy" is paused: waiting on a review. Resume it, or remove it?',
      textCodes: [
        { code: 'question.paused', params: { steps: '"Deploy"', reason: 'waiting on a review' } },
      ],
      options: ['Resume', 'Remove'],
      optionCodes: [
        { code: 'question.daemonResume', params: {} },
        { code: 'question.daemonRemove', params: {} },
      ],
    };
    expect(neoQuestionText(card)).toBe(card.text);
    expect(neoQuestionOption(card, 'Remove')).toBe('Remove');
    locale.value = 'zh-Hans';
    expect(neoQuestionText(card)).toBe('"Deploy" 暂停了：waiting on a review。继续，还是移除？');
    expect(neoQuestionOption(card, 'Resume')).toBe('继续');
    expect(neoQuestionOption(card, 'Remove')).toBe('移除');
    expect(neoQuestionOption({ options: ['Ship'] }, 'Ship')).toBe('Ship');
  });

  it('keeps questions Neo wrote itself verbatim', () => {
    locale.value = 'zh-Hans';
    expect(neoQuestionText({ text: 'Which repo should I use?' })).toBe('Which repo should I use?');
  });
});
