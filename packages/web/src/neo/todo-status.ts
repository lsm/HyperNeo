import type { NeoQuestionEntry, NeoStatusCode, NeoTodoEntry } from '@hyperneo/shared/types/neo-ask';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import { isMessageKey, t } from '../lib/i18n/index.ts';

function neoCodedText(text: string, codes: readonly NeoStatusCode[] = []): string {
  if (!codes.length || !codes.every(({ code }) => isMessageKey(code))) return text;
  return codes
    .map(({ code, params }) => t(code as Parameters<typeof t>[0], params))
    .reduce((text, piece, index) =>
      index && !/^\s/.test(piece) ? text + t('status.separator') + piece : text + piece
    );
}

export function neoTodoStatus(todo: Pick<NeoTodoEntry, 'status' | 'statusCodes'>): string {
  return neoCodedText(todo.status, todo.statusCodes);
}

export function neoQuestionText(question: Pick<NeoQuestionEntry, 'text' | 'textCodes'>): string {
  return neoCodedText(question.text, question.textCodes);
}

export function neoPublicationText(
  publication: Pick<NeoPublication, 'shortText' | 'fullText' | 'textCodes' | 'display'>
): string {
  const { display } = publication;
  return neoCodedText(
    display?.shortText ?? publication.shortText ?? display?.fullText ?? publication.fullText,
    publication.textCodes
  );
}

export function neoQuestionOption(
  question: Pick<NeoQuestionEntry, 'options' | 'optionCodes'>,
  option: string
): string {
  const code = question.optionCodes?.[question.options?.indexOf(option) ?? -1];
  return code ? neoCodedText(option, [code]) : option;
}

export function neoTodoNextAction(
  todo: Pick<NeoTodoEntry, 'state' | 'blockedBy' | 'nextAction'>
): string | null {
  return todo.state === 'blocked' && todo.blockedBy !== 'check' ? todo.nextAction : null;
}

export function neoTodoHasMore(todo: NeoTodoEntry): boolean {
  return (
    neoTodoDetail(todo).length > 0 || (todo.artifacts?.length ?? 0) > 0 || !!neoTodoNextAction(todo)
  );
}

export function neoTodoDetail(todo: NeoTodoEntry): string[] {
  const status = neoTodoStatus(todo).trim();
  return [
    ...new Set(
      [todo.instruction, todo.report, todo.evidence]
        .map((text) => text?.trim())
        .filter((text): text is string => !!text && text !== status)
    ),
  ];
}

export function neoDisplayed<T extends { display?: Partial<Record<string, string>> }>(card: T): T {
  const shown = Object.entries(card.display ?? {}).filter(([, text]) => text !== undefined);
  return shown.length ? { ...card, ...Object.fromEntries(shown) } : card;
}
