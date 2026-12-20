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

  it('renders the merge sign-off card in each language', () => {
    const params = { url: 'https://github.com/o/r/pull/7', head: 'aaaaaaaaaaaa', checks: '3' };
    const card = {
      text: 'stored text',
      textCodes: [{ code: 'question.mergeSignoffReviewed', params }],
      options: ['Merge'],
      optionCodes: [{ code: 'question.mergePress', params: {} }],
    };
    expect(neoQuestionText(card)).toBe(
      'Merge https://github.com/o/r/pull/7?\n- Required checks pass on head aaaaaaaaaaaa (3).\n- Review approved and every thread resolved.\n- Press Merge and the daemon merges this head. A new push replaces this card.'
    );
    expect(neoQuestionOption(card, 'Merge')).toBe('Merge');
    locale.value = 'zh-Hans';
    expect(neoQuestionText(card)).toBe(
      '合并 https://github.com/o/r/pull/7 吗？\n- 提交 aaaaaaaaaaaa 的必需检查已通过（3 项）。\n- 评审已批准，讨论都已解决。\n- 按“合并”后，HyperNeo 会合并这个提交。有新的推送时，会换成一张新卡。'
    );
    expect(neoQuestionOption(card, 'Merge')).toBe('合并');
    const plain = { ...card, textCodes: [{ code: 'question.mergeSignoff', params }] };
    expect(neoQuestionText(plain)).not.toContain('评审');
  });

  it('renders the design sign-off with its review line in each language', () => {
    const code = (code: string, params: Record<string, string> = {}) => ({ code, params });
    const card = {
      text: 'stored text',
      textCodes: [
        code('question.planSignoffDesign', { steps: '' }),
        code('question.planSignoffBotApproved', { bot: 'review-bot', engine: ' (claude-code)' }),
        code('question.planSignoffCrossNone'),
        code('question.planSignoffCiGreen', { checks: '12' }),
      ],
    };
    expect(neoQuestionText(card)).toBe(
      'Sign to merge the design. The matter still needs an implementation todo. Review bot review-bot approved this commit (claude-code); no cross-model review on this commit; required checks pass (12).'
    );
    locale.value = 'zh-Hans';
    expect(neoQuestionText(card)).toBe(
      '签字后合并设计。事项仍需添加实现待办。 评审机器人 review-bot 批准了这个提交 (claude-code)；这个提交没有跨模型评审；必需检查已通过（12 项）。'
    );
  });

  it('renders a one-day card in each language', () => {
    const code = (code: string, params: Record<string, string> = {}) => ({ code, params });
    const card = {
      text: 'stored text',
      textCodes: [
        code('question.overdueStep', { title: 'Ship it' }),
        code('question.stuck.needs_you'),
        code('question.stuckDetail', { detail: 'sign in to the registry' }),
        code('question.overdueDone'),
      ],
      options: ['Done, continue'],
      optionCodes: [code('question.overdueDonePress')],
    };
    expect(neoQuestionText(card)).toBe(
      '"Ship it" has not moved for a day; its worker needs you; sign in to the registry; do that, then let the work continue'
    );
    locale.value = 'zh-Hans';
    expect(neoQuestionText(card)).toBe(
      '“Ship it”已经一天没有进展；负责的会话需要你来做一件事；sign in to the registry；做好后，就让它继续'
    );
    expect(neoQuestionOption(card, 'Done, continue')).toBe('做好了，继续');
  });

  it.each<{ code: string; params: Record<string, string>; en: string; zh: string }>([
    {
      code: 'roundUndecided',
      params: { number: '3' },
      en: 'Ten users: Round 3 ended without a decision.',
      zh: 'Ten users：第 3 轮结束了，但没有做出决定。',
    },
    {
      code: 'roundUndelivered',
      params: { number: '3' },
      en: 'Ten users: Round 3 could not start: its prompt was not delivered',
      zh: 'Ten users：第 3 轮没能开始：任务说明没有送达。',
    },
    {
      code: 'roundFailed',
      params: { number: '3', detail: 'Model unavailable' },
      en: 'Ten users: Round 3 could not start: Model unavailable',
      zh: 'Ten users：第 3 轮没能开始：Model unavailable',
    },
    {
      code: 'noAsk',
      params: {},
      en: 'Ten users: This goal has no open ask for its steps: approve a new one or stop the goal.',
      zh: 'Ten users：这个目标没有进行中的事来放它的步骤。请批准一件新的，或停止这个目标。',
    },
    {
      code: 'stepRefused',
      params: { step: 'Set a price', detail: 'place_taken: in use.' },
      en: 'Ten users: Step "Set a price" could not be arranged. Say what to do instead, or stop the goal.',
      zh: 'Ten users：步骤“Set a price”没能安排下去。请说说接下来怎么做，或停止这个目标。',
    },
    {
      code: 'stepAskClosed',
      params: { step: 'Set a price' },
      en: 'Ten users: Step "Set a price" could not be arranged: the matter it belongs to is already closed. Say what to do instead, or stop the goal.',
      zh: 'Ten users：步骤“Set a price”没能安排下去：它所属的事已经结束了。请说说接下来怎么做，或停止这个目标。',
    },
    {
      code: 'stepNoFolder',
      params: { step: 'Set a price' },
      en: 'Ten users: Step "Set a price" could not be arranged: no project folder is set for it. Say where to work, or stop the goal.',
      zh: 'Ten users：步骤“Set a price”没能安排下去：还没有指定在哪个项目文件夹里做。请说说在哪里做，或停止这个目标。',
    },
    {
      code: 'stepPlanSigned',
      params: { step: 'Set a price' },
      en: 'Ten users: Step "Set a price" could not be arranged: the plan is already signed, so it takes no new steps. Say what to do instead, or stop the goal.',
      zh: 'Ten users：步骤“Set a price”没能安排下去：计划已经签过字，不能再加步骤。请说说接下来怎么做，或停止这个目标。',
    },
    {
      code: 'stepNoAsk',
      params: { step: 'Set a price' },
      en: 'Ten users: Step "Set a price" could not be arranged: this goal has no open matter for its steps. Approve a new one, or stop the goal.',
      zh: 'Ten users：步骤“Set a price”没能安排下去：这个目标没有进行中的事来放它的步骤。请批准一件新的，或停止这个目标。',
    },
    {
      code: 'stepSubmitFailed',
      params: { step: 'Set a price', detail: 'disk full' },
      en: 'Ten users: Step "Set a price" could not be arranged: handing it over failed: disk full',
      zh: 'Ten users：步骤“Set a price”没能安排下去：交出这一步时出错：disk full',
    },
  ])('renders the goal card $code in each language', ({ code, params, en, zh }) => {
    const card = {
      text: 'stored text',
      textCodes: [{ code: `question.goal.${code}`, params: { title: 'Ten users', ...params } }],
    };
    expect(neoQuestionText(card)).toBe(en);
    locale.value = 'zh-Hans';
    expect(neoQuestionText(card)).toBe(zh);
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

  it('keeps the words of a matter proposal and translates its source plan line', () => {
    const request = 'Carry out the plan';
    const card = (name: string, params: Record<string, string>) => ({
      text: 'stored text',
      textCodes: [{ code: `question.${name}`, params: { request, apps: '', ...params } }],
    });
    const linked = card('proposalSourcePlan', { plan: 'https://example.test/plan' });
    const none = card('proposalNoSourcePlan', {});
    expect(neoQuestionText(linked)).toBe(`${request}\n\nSource plan: https://example.test/plan`);
    expect(neoQuestionText(none)).toBe(`${request}\n\nNo source plan.`);
    locale.value = 'zh-Hans';
    expect(neoQuestionText(linked)).toBe(`${request}\n\n原计划：https://example.test/plan`);
    expect(neoQuestionText(none)).toBe(`${request}\n\n没有原计划。`);
  });

  it('tells the human in their language what the worker sees in the apps of a proposal', () => {
    const request = 'Find the March invoice';
    const card = (name: string, params: Record<string, string>) => ({
      text: 'stored text',
      textCodes: [
        { code: `question.${name}`, params: { request, appNames: 'Safari, 1Password', ...params } },
      ],
    });
    const linked = card('proposalSourcePlanApps', { plan: 'https://example.test/plan' });
    const none = card('proposalNoSourcePlanApps', {});
    const en =
      '🖥 Safari, 1Password. The worker and its model will see everything these apps show, on every page.';
    expect(neoQuestionText(linked)).toBe(
      `${request}\n\nSource plan: https://example.test/plan\n\n${en}`
    );
    expect(neoQuestionText(none)).toBe(`${request}\n\nNo source plan.\n\n${en}`);
    locale.value = 'zh-Hans';
    const zh =
      '🖥 Safari, 1Password。负责的会话和它用的模型会看到这些应用显示的所有内容，每个页面都包括在内。';
    expect(neoQuestionText(linked)).toBe(
      `${request}\n\n原计划：https://example.test/plan\n\n${zh}`
    );
    expect(neoQuestionText(none)).toBe(`${request}\n\n没有原计划。\n\n${zh}`);
  });

  it('keeps questions Neo wrote itself verbatim', () => {
    locale.value = 'zh-Hans';
    expect(neoQuestionText({ text: 'Which repo should I use?' })).toBe('Which repo should I use?');
  });
});
