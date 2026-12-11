import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type {
  NeoAskTodoRepository,
  NeoQuestionDraft,
} from '../../../../storage/repositories/neo-ask-todo-repository.ts';
import { openDaemonCard } from '../../daemon-card-write.ts';
import { neoDerivedId } from '../../derived-id.ts';
import { choiceCard } from '../../human-card.ts';
import type { NeoSystemCard, NeoSystemCardCodes, NeoSystemCards } from '../../pack-contract.ts';
import { neoStatusLine } from '../../status-codes.ts';
import { codingAsksAbout } from './merge-signoff.ts';
import { codingPrKey } from './pr-key.ts';

export const CODING_PR_ADRIFT = 'coding-pr-adrift';
const LEAVE = 'Leave it';
const OPTIONS = [
  ['Let Neo find a worker', 'question.prAdriftFind'],
  ['Close it', 'question.prAdriftClose'],
  [LEAVE, 'question.prAdriftLeave'],
] as const;
const PR_ADRIFT_EN = {
  'question.prAdrift':
    'Nobody is moving {url} "{title}" on. Neo was reminded three times over a day.',
};

export const codingPrAdriftCardId = (url: string, adriftSince: number) =>
  neoDerivedId(`${CODING_PR_ADRIFT}:${url}@${adriftSince}`);

const textCodes = ({ url, title }: Record<string, string>) => [
  { code: 'question.prAdrift', params: { url, title } },
];

export function codingPrAdriftCard(url: string, title: string, head: string): NeoQuestionDraft {
  const params = { url, title, head };
  return {
    ...choiceCard(
      neoStatusLine(PR_ADRIFT_EN, textCodes(params)).status,
      OPTIONS.map(([option]) => option)
    ),
    cause: CODING_PR_ADRIFT,
    subject: { params },
    todos: [],
  };
}

function codingPrAdriftCodes({ subject }: NeoSystemCard): NeoSystemCardCodes {
  if (!subject || !('params' in subject)) return {};
  return {
    textCodes: textCodes(subject.params),
    optionCodes: OPTIONS.map(([, code]) => ({ code, params: {} })),
  };
}

export const codingPrAdriftSystemCards: NeoSystemCards = {
  [CODING_PR_ADRIFT]: { codes: codingPrAdriftCodes },
};

type Card = Pick<NeoQuestion, 'state' | 'answer' | 'answeredAt' | 'subject'>;

export function planCodingPrAdriftCard(
  card: Card | null,
  adriftSince: number | null,
  head: string,
  now: number
): { adriftSince: number | null; quiet: boolean; retire: boolean } {
  const keep = { adriftSince, quiet: false, retire: false };
  if (!card) return keep;
  if (adriftSince === null) return { ...keep, quiet: true, retire: card.state === 'open' };
  if (card.state === 'open') return { ...keep, quiet: true };
  const asked = card.subject && 'params' in card.subject ? card.subject.params.head : null;
  if (card.state === 'answered' && [card.answer].flat().join() === LEAVE)
    return asked === head ? { ...keep, quiet: true } : { ...keep, adriftSince: now };
  return { ...keep, adriftSince: card.answeredAt ?? now };
}

export type CodingPrAdriftCards = {
  read(id: string): NeoQuestion | null;
  othersOpen(url: string): boolean;
  open(id: string, sessionId: string, draft: NeoQuestionDraft, now: number): void;
  retire(card: NeoQuestion, now: number): void;
};

export const codingPrAdriftCards = (store: NeoAskTodoRepository): CodingPrAdriftCards => ({
  read: (id) => store.getQuestion(id),
  othersOpen: (url) =>
    store
      .openQuestionChecks()
      .some(({ question }) => codingAsksAbout(question, codingPrKey(url) ?? url)),
  open: (id, sessionId, draft, now) =>
    openDaemonCard(store, id, { sessionId }, draft, now, [
      { systemCards: codingPrAdriftSystemCards },
    ]),
  retire: (card, now) =>
    store.retireQuestion(card, 'Someone took the pull request, or it closed.', null, now),
});
