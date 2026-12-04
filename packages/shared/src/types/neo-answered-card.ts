import type { NeoQuestionKind, NeoStatusCode } from './neo-ask.ts';

export interface NeoAnsweredCard {
  questionId: string;
  askId: string;
  answeredAt: number;
  answeredBy: 'button' | 'chat';
  kind: NeoQuestionKind | 'start';
  text: string;
  textCodes?: NeoStatusCode[];
  yesLabel?: string;
  noLabel?: string;
  picked: { value: string; index?: number; code?: NeoStatusCode }[];
  more: number;
}

type Translate = (key: string, params?: Record<string, string>) => string;

function localized(code: NeoStatusCode, fallback: string, t: Translate): string {
  const text = t(code.code, code.params);
  return text === code.code ? fallback : text;
}

export function formatNeoAnsweredCard(card: NeoAnsweredCard, t: Translate) {
  const question =
    card.textCodes?.map((code) => localized(code, card.text, t)).join('; ') || card.text;
  const picked = card.picked.map(({ value, index, code }) => {
    if (card.kind === 'yesno') {
      if (value === 'yes') return card.yesLabel ?? t('question.confirm');
      if (value === 'no') return card.noLabel ?? t('question.cancel');
    }
    const label = code ? localized(code, value, t) : value;
    return index === undefined ? label : `${index} (${label})`;
  });
  const answer = picked.join(t('list.separator')) || t('question.none');
  return { question, answer: card.more ? `${answer} +${card.more}` : answer };
}
