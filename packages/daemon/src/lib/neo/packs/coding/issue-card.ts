import type { NeoQuestion, NeoStatusCode } from '@hyperneo/shared/types/neo-ask';
import type {
  NeoAskTodoRepository,
  NeoQuestionDraft,
} from '../../../../storage/repositories/neo-ask-todo-repository.ts';
import { openDaemonCard } from '../../daemon-card-write.ts';
import { neoDerivedId } from '../../derived-id.ts';
import { choiceCard } from '../../human-card.ts';
import type { NeoSystemCard, NeoSystemCardCodes, NeoSystemCards } from '../../pack-contract.ts';
import { neoStatusLine } from '../../status-codes.ts';

export const CODING_ISSUES_UNCLAIMED = 'coding-issues-unclaimed';
const SHOWN = 10;
const OPTIONS = [
  ['Let Neo take them', 'question.issuesUnclaimedTake'],
  ['Set them aside', 'question.issuesUnclaimedAside'],
] as const;
const ISSUES_EN = {
  'question.issuesUnclaimed':
    'Nobody took {count} issues agents filed in {name}: {numbers}. Neo was reminded twice about each.',
  'question.issuesUnclaimedMore':
    'Nobody took {count} issues agents filed in {name}: {numbers}. Neo was reminded twice about each. {more} more wait for the next card.',
};

type Episode = { number: number; since: number };
type Card = Pick<NeoQuestion, 'state' | 'answeredAt' | 'subject'>;

const textCodes = ({ name, count, numbers, more }: Record<string, string>): NeoStatusCode[] => [
  more === '0'
    ? { code: 'question.issuesUnclaimed', params: { name, count, numbers } }
    : { code: 'question.issuesUnclaimedMore', params: { name, count, numbers, more } },
];

const onCard = (card: Card): Episode[] =>
  card.subject && 'params' in card.subject
    ? card.subject.params.issues.split(',').map((item) => {
        const [number, since] = item.split('@').map(Number);
        return { number, since };
      })
    : [];

export function planCodingIssueCard(
  card: Card | null,
  episodes: Readonly<Record<string, number>>,
  now: number
): { episodes: Record<string, number>; retire: boolean; blocked: boolean } {
  const keep = { episodes: { ...episodes }, retire: false, blocked: false };
  if (!card) return keep;
  const left = onCard(card).filter(({ number, since }) => episodes[number] === since);
  if (card.state === 'open') return { ...keep, retire: !left.length, blocked: !!left.length };
  for (const { number, since } of left)
    keep.episodes[number] = Math.max(card.answeredAt ?? now, since + 1);
  return keep;
}

export function codingIssueCard(
  host: string,
  name: string,
  repo: string,
  due: readonly Episode[]
): { id: string; draft: NeoQuestionDraft } | null {
  if (!due.length) return null;
  const shown = [...due].sort((a, b) => a.since - b.since || a.number - b.number).slice(0, SHOWN);
  const issues = shown.map(({ number, since }) => `${number}@${since}`).join(',');
  const params = {
    repo,
    name,
    issues,
    numbers: shown.map(({ number }) => `#${number}`).join(', '),
    count: String(shown.length),
    more: String(due.length - shown.length),
  };
  return {
    id: neoDerivedId(`${CODING_ISSUES_UNCLAIMED}:${repo}:${issues}`),
    draft: {
      ...choiceCard(
        neoStatusLine(ISSUES_EN, textCodes(params)).status,
        OPTIONS.map(([option]) => option)
      ),
      document: shown
        .map(
          ({ number, since }) =>
            `- https://${host}/${name}/issues/${number} (listed since ${new Date(since).toISOString()})`
        )
        .join('\n'),
      cause: CODING_ISSUES_UNCLAIMED,
      subject: { params },
      todos: [],
    },
  };
}

function codingIssueCardCodes({ subject }: NeoSystemCard): NeoSystemCardCodes {
  if (!subject || !('params' in subject)) return {};
  return {
    textCodes: textCodes(subject.params),
    optionCodes: OPTIONS.map(([, code]) => ({ code, params: {} })),
  };
}

export const codingIssueSystemCards: NeoSystemCards = {
  [CODING_ISSUES_UNCLAIMED]: { codes: codingIssueCardCodes },
};

export type CodingIssueCards = {
  read(id: string): NeoQuestion | null;
  open(id: string, sessionId: string, draft: NeoQuestionDraft, now: number): void;
  retire(card: NeoQuestion, now: number): void;
};

export const codingIssueCards = (store: NeoAskTodoRepository): CodingIssueCards => ({
  read: (id) => store.getQuestion(id),
  open: (id, sessionId, draft, now) =>
    openDaemonCard(store, id, { sessionId }, draft, now, [{ systemCards: codingIssueSystemCards }]),
  retire: (card, now) =>
    store.retireQuestion(card, 'Someone took each issue on it, or it closed.', null, now),
});
