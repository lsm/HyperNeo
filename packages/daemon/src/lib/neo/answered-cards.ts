import type { NeoAnsweredCard } from '@hyperneo/shared/types/neo-answered-card';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { z } from 'zod';
import { neoDaemonCardCodes } from './daemon-cards.ts';
import { NeoStatusCodesSchema } from './status-codes.ts';
import { neoRemovedPrerequisiteCodes } from './todo-removal.ts';
import { neoDesignScopeCodes } from './plan-design-scope.ts';

const RECORD_BYTES = 1024;
export const NEO_ANSWERED_CARDS_LIMIT = 30;
const POINTS = { text: 120, label: 40, value: 80, reply: 200 };
const truncate = (text: string, limit: number) => Array.from(text).slice(0, limit).join('');
const within = (limit: number) => z.string().refine((value) => Array.from(value).length <= limit);
const valueLimit = (kind: NeoAnsweredCard['kind'], value: string) =>
  kind === 'reply' || (kind === 'yesno' && value !== 'yes' && value !== 'no')
    ? POINTS.reply
    : POINTS.value;

export const NeoAnsweredCardsSchema = z
  .array(
    z
      .object({
        questionId: z.string(),
        askId: z.string(),
        answeredAt: z.number(),
        answeredBy: z.enum(['button', 'chat']),
        kind: z.enum(['yesno', 'choice', 'reply', 'start']),
        text: within(POINTS.text),
        textCodes: NeoStatusCodesSchema,
        yesLabel: within(POINTS.label).optional(),
        noLabel: within(POINTS.label).optional(),
        picked: z
          .array(
            z.object({
              value: z.string(),
              index: z.number().int().positive().optional(),
              code: NeoStatusCodesSchema.unwrap().element.optional(),
            })
          )
          .max(5),
        more: z.number().int().nonnegative(),
      })
      .refine(({ kind, picked }) =>
        picked.every(({ value }) => Array.from(value).length <= valueLimit(kind, value))
      )
  )
  .max(NEO_ANSWERED_CARDS_LIMIT);

const bytes = (record: NeoAnsweredCard) => Buffer.byteLength(JSON.stringify(record));

export function fitNeoAnsweredCard(card: NeoAnsweredCard): NeoAnsweredCard {
  if (bytes(card) <= RECORD_BYTES) return card;
  const { textCodes: _textCodes, ...fields } = card;
  const record = { ...fields, picked: card.picked.map(({ code: _code, ...pick }) => pick) };
  while (bytes(record) > RECORD_BYTES && record.picked.length > 1) {
    record.picked.pop();
    record.more++;
  }
  const text = Array.from(record.text);
  const [pick] = record.picked;
  const value = Array.from(pick?.value ?? '');
  while (bytes(record) > RECORD_BYTES && (text.length || value.length)) {
    if (text.length >= value.length) {
      text.pop();
      record.text = text.join('');
    } else if (pick) {
      value.pop();
      pick.value = value.join('');
    }
  }
  return record;
}

export function neoQuestionCodes(
  question: Pick<NeoQuestion, 'cause' | 'text' | 'todos' | 'options' | 'todoId'>,
  todos: readonly NeoTodo[]
) {
  return {
    ...neoRemovedPrerequisiteCodes(question, todos),
    ...neoDaemonCardCodes(question, todos),
    ...neoDesignScopeCodes(question, todos),
  };
}

type AnsweredQuestion = Pick<
  Extract<NeoQuestion, { askId: string }>,
  | 'id'
  | 'askId'
  | 'todoId'
  | 'text'
  | 'yesLabel'
  | 'noLabel'
  | 'cause'
  | 'todos'
  | 'options'
  | 'answer'
> &
  Pick<NeoAnsweredCard, 'kind' | 'answeredAt' | 'answeredBy'>;

export function previewNeoAnsweredCard(
  question: AnsweredQuestion,
  todos: readonly NeoTodo[]
): NeoAnsweredCard {
  const { id, askId, text, yesLabel, noLabel, kind, answeredBy, answeredAt, options } = question;
  const answers = question.answer === null ? [] : [question.answer].flat();
  const { textCodes, optionCodes } = kind === 'choice' ? neoQuestionCodes(question, todos) : {};
  const picked = answers.slice(0, 5).map((answer) => {
    const index = kind === 'choice' ? (options?.indexOf(answer) ?? -1) : -1;
    const code = optionCodes?.[index];
    const value =
      kind === 'start' ? (todos.find((todo) => todo.id === answer)?.title ?? '') : answer;
    return {
      value: truncate(value, valueLimit(kind, value)),
      ...(index >= 0 ? { index: index + 1 } : {}),
      ...(code ? { code } : {}),
    };
  });
  return fitNeoAnsweredCard({
    questionId: id,
    askId,
    answeredAt,
    answeredBy,
    kind,
    text: truncate(text.split(/\r?\n/, 1)[0], POINTS.text),
    ...(textCodes ? { textCodes } : {}),
    ...(kind === 'yesno' && yesLabel != null ? { yesLabel: truncate(yesLabel, POINTS.label) } : {}),
    ...(kind === 'yesno' && noLabel != null ? { noLabel: truncate(noLabel, POINTS.label) } : {}),
    picked,
    more: answers.length - picked.length,
  });
}
