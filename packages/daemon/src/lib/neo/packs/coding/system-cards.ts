import type { NeoSystemCards } from '../../pack-contract.ts';
import { CODING_HOME_REPOSITORY, homeRepositoryCodes } from './home/github-card.ts';
import { CODING_MERGE_SIGNOFF, codingMergeSignoffCodes } from './merge-signoff-text.ts';
import { codingPrAdriftSystemCards } from './pr-adrift-card.ts';
import { codingIssueSystemCards } from './issue-card.ts';

export const codingSystemCards: NeoSystemCards = {
  [CODING_HOME_REPOSITORY]: { codes: homeRepositoryCodes },
  [CODING_MERGE_SIGNOFF]: { codes: codingMergeSignoffCodes },
  ...codingPrAdriftSystemCards,
  ...codingIssueSystemCards,
};
