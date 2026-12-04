import { describe, expect, it } from 'vitest';
import { formatNeoAnsweredCard, type NeoAnsweredCard } from '../src/types/neo-answered-card.ts';

const option = { code: 'question.daemonRetry', params: {} };
const base = {
  questionId: 'card',
  askId: 'ask',
  answeredAt: 1,
  answeredBy: 'chat',
  text: 'Proceed?',
  more: 0,
} as const;

const fixtures: { name: string; card: NeoAnsweredCard; en: string; zh: string }[] = [
  {
    name: 'coded option',
    card: { ...base, kind: 'choice', picked: [{ value: 'Retry', index: 2, code: option }] },
    en: '2 (Retry)',
    zh: '2 (\u91cd\u8bd5)',
  },
  {
    name: 'yes in chat',
    card: { ...base, kind: 'yesno', picked: [{ value: 'yes' }] },
    en: 'Confirm',
    zh: '\u786e\u5b9a',
  },
  {
    name: 'typed answer to a yes/no card',
    card: { ...base, kind: 'yesno', picked: [{ value: 'Only after the checks pass' }] },
    en: 'Only after the checks pass',
    zh: 'Only after the checks pass',
  },
  {
    name: 'todo picker',
    card: { ...base, kind: 'start', picked: [{ value: 'Build' }, { value: 'Publish' }], more: 2 },
    en: 'Build, Publish +2',
    zh: 'Build\u3001Publish +2',
  },
  {
    name: 'typed reply',
    card: { ...base, kind: 'reply', picked: [{ value: 'Use the sample.' }] },
    en: 'Use the sample.',
    zh: 'Use the sample.',
  },
  {
    name: 'no with a label',
    card: { ...base, kind: 'yesno', noLabel: 'Wait', picked: [{ value: 'no' }] },
    en: 'Wait',
    zh: 'Wait',
  },
  {
    name: 'empty pick',
    card: { ...base, kind: 'choice', picked: [] },
    en: 'None',
    zh: '\u90fd\u4e0d\u8981',
  },
];

const words = {
  en: {
    'question.daemonRetry': 'Retry',
    'question.confirm': 'Confirm',
    'question.cancel': 'Cancel',
    'question.none': 'None',
    'list.separator': ', ',
  },
  zh: {
    'question.daemonRetry': '\u91cd\u8bd5',
    'question.confirm': '\u786e\u5b9a',
    'question.cancel': '\u53d6\u6d88',
    'question.none': '\u90fd\u4e0d\u8981',
    'list.separator': '\u3001',
  },
} satisfies Record<string, Record<string, string>>;

describe('formatNeoAnsweredCard', () => {
  it('formats the coded question using its parameters', () => {
    const card: NeoAnsweredCard = {
      ...base,
      kind: 'reply',
      picked: [],
      textCodes: [{ code: 'question.sample', params: { step: 'Build' } }],
    };
    const formatted = formatNeoAnsweredCard(card, (key, params) =>
      key === 'question.sample' ? `\u7ee7\u7eed${params?.step}\uff1f` : key
    );
    expect(formatted.question).toBe('\u7ee7\u7eedBuild\uff1f');
  });

  it.each(fixtures)('formats $name in both languages', ({ card, en, zh }) => {
    const translate = (lang: keyof typeof words, key: string) =>
      (words[lang] as Record<string, string>)[key] ?? key;
    expect(formatNeoAnsweredCard(card, (key) => translate('en', key))).toEqual({
      question: 'Proceed?',
      answer: en,
    });
    expect(formatNeoAnsweredCard(card, (key) => translate('zh', key))).toEqual({
      question: 'Proceed?',
      answer: zh,
    });
  });
});
