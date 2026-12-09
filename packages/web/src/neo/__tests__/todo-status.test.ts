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
  it('renders a system card and its buttons in each language', () => {
    const card = {
      text: 'Change your standing rules?\n+ Reply in English',
      textCodes: [{ code: 'question.ruleChange', params: { changes: '\n+ Reply in English' } }],
      options: ['Apply these rule changes', 'Keep current rules'],
      optionCodes: [
        { code: 'question.ruleApply', params: {} },
        { code: 'question.ruleKeep', params: {} },
      ],
    };
    expect(neoQuestionText(card)).toBe(card.text);
    expect(neoQuestionOption(card, 'Keep current rules')).toBe('Keep current rules');
    locale.value = 'zh-Hans';
    expect(neoQuestionText(card)).toBe('修改你的常设规则？\n+ Reply in English');
    expect(neoQuestionOption(card, 'Apply these rule changes')).toBe('应用这些规则修改');
    expect(neoQuestionOption(card, 'Keep current rules')).toBe('保留当前规则');
    expect(neoQuestionOption({ options: ['Ship'] }, 'Ship')).toBe('Ship');
  });

  it('renders a setting card in each language whichever language it was stored in', () => {
    const setting = (en: string, zh: string) => ({ code: 'question.setting', params: { en, zh } });
    const en = 'Apply these settings?\n\n- Set “Merge policy” to “Human approval”.';
    const zh = '应用这些设置？\n\n- 把「合并规则」设为「人工批准」。';
    const card = {
      text: zh,
      textCodes: [setting(en, zh)],
      options: ['应用这些设置', '保留当前设置'],
      optionCodes: [
        setting('Apply these settings', '应用这些设置'),
        setting('Keep current settings', '保留当前设置'),
      ],
    };
    expect(neoQuestionText(card)).toBe(en);
    expect(neoQuestionOption(card, '保留当前设置')).toBe('Keep current settings');
    locale.value = 'zh-Hans';
    expect(neoQuestionText(card)).toBe(zh);
    expect(neoQuestionOption(card, '应用这些设置')).toBe('应用这些设置');
  });

  it('keeps questions Neo wrote itself verbatim', () => {
    locale.value = 'zh-Hans';
    expect(neoQuestionText({ text: 'Which repo should I use?' })).toBe('Which repo should I use?');
  });
});
