import type {
  NeoHomeConflictSubject,
  NeoQuestion,
  NeoStatusCode,
} from '@hyperneo/shared/types/neo-ask';
import { neoDerivedId } from '../derived-id.ts';
import { neoStatusLine } from '../status-codes.ts';

export const NEO_HOME_CONFLICT = 'home-conflict';
export const HOME_CONFLICT_OPTIONS = ['Keep local', 'Use remote', 'Review together'];

const FENCE = '`'.repeat(8);
const ask = `\n\nLocal → remote (excerpt):\n\n${FENCE}diff\n{excerpt}\n${FENCE}\n\nWhich version should we use? View full report before choosing. Your answer records a choice; it does not apply a change by itself. Ask Neo to save the chosen version; protected documents require separate confirmation.`;
const HOME_CONFLICT_EN = {
  'question.homeConflict': `Home sync conflict: {paths}${ask}`,
  'question.homeHistoryConflict': `Home sync history conflict: {paths}${ask}`,
} as const;

const homeSubject = (question: Pick<NeoQuestion, 'cause' | 'subject'>) =>
  question.cause === NEO_HOME_CONFLICT && question.subject && 'local' in question.subject
    ? question.subject
    : null;

const textCodes = (subject: NeoHomeConflictSubject): NeoStatusCode[] => [
  {
    code: subject.diverged ? 'question.homeHistoryConflict' : 'question.homeConflict',
    params: {
      paths: subject.paths
        .map((path) => JSON.stringify(path))
        .join(', ')
        .slice(0, 350),
      excerpt: subject.excerpt,
    },
  },
];

export const homeConflictText = (subject: NeoHomeConflictSubject) =>
  neoStatusLine(HOME_CONFLICT_EN, textCodes(subject)).status;

export function homeConflictCodes(
  question: Pick<NeoQuestion, 'cause' | 'subject' | 'text' | 'options'>
): { textCodes?: NeoStatusCode[]; optionCodes?: NeoStatusCode[] } {
  const subject = homeSubject(question);
  if (!subject) return {};
  return {
    ...(question.text === homeConflictText(subject) ? { textCodes: textCodes(subject) } : {}),
    ...(question.options?.join('\n') === HOME_CONFLICT_OPTIONS.join('\n')
      ? {
          optionCodes: [
            { code: 'question.homeKeepLocal', params: {} },
            { code: 'question.homeUseRemote', params: {} },
            { code: 'question.homeReviewTogether', params: {} },
          ],
        }
      : {}),
  };
}

export function homeConflictBinding(
  question: Pick<NeoQuestion, 'id' | 'cause' | 'subject'>,
  root: string
) {
  const subject = homeSubject(question);
  return subject &&
    question.id ===
      neoDerivedId(
        `home-conflict-question:${neoDerivedId(JSON.stringify([root, subject.local, subject.remote]))}`
      )
    ? subject
    : undefined;
}

export function recordedHomeChoice(question: Pick<NeoQuestion, 'answer'>) {
  const picked = [question.answer].flat();
  return picked.length === 1 && (picked[0] === 'Keep local' || picked[0] === 'Use remote')
    ? picked[0]
    : null;
}
