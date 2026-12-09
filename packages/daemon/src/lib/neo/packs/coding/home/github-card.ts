import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { NeoSystemCards } from '../../../pack-contract.ts';
import type { NeoQuestionDraft } from '../../../../../storage/repositories/neo-ask-todo-repository.ts';
import { applyOrKeepCard } from '../../../human-card.ts';
import { neoStatusLine } from '../../../status-codes.ts';

const CODING_HOME_REPOSITORY = 'coding-home-repository';
const CREATE = 'Create private repo';
const KEEP = 'Keep local';

const line = (repository: string) =>
  neoStatusLine(
    {
      'question.homeRepository':
        "Create private GitHub repository {repository} and push this Neo home's committed curated history? Coordinator transcripts stay ignored. No keeps this home local.",
    },
    [{ code: 'question.homeRepository', params: { repository } }]
  );

export const homeRepositoryText = (repository: string) => line(repository).status;

export const homeRepositoryCard = (repository: string): NeoQuestionDraft => ({
  ...applyOrKeepCard(homeRepositoryText(repository), CREATE, KEEP),
  cause: CODING_HOME_REPOSITORY,
  subject: { params: { repository } },
});

function homeRepositoryCodes({
  subject,
  text,
  options,
}: Pick<NeoQuestion, 'subject' | 'text' | 'options'>) {
  const coded = subject && 'params' in subject ? line(subject.params.repository ?? '') : null;
  return {
    ...(coded && coded.status === text ? { textCodes: coded.statusCodes } : {}),
    ...(options?.join('\n') === `${CREATE}\n${KEEP}`
      ? {
          optionCodes: [
            { code: 'question.homeRepositoryCreate', params: {} },
            { code: 'question.homeKeepLocal', params: {} },
          ],
        }
      : {}),
  };
}

export const codingSystemCards: NeoSystemCards = {
  [CODING_HOME_REPOSITORY]: { codes: homeRepositoryCodes },
};
