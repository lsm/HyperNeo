import { defineDbOp } from '../../../../../storage/db-gateway/db-op.ts';
import type { Database } from '../../../../../storage/sqlite-compat.ts';

type Proposal = {
  question_id: string | null;
  repository: string | null;
  question_text: string | null;
  state: 'local' | 'proposed' | 'creating' | 'created';
};

export function readHomeGithubProposal(db: Database): Proposal | undefined {
  return db.prepare('SELECT * FROM neo_home_github WHERE id=1').get() as Proposal | undefined;
}

export const homeGithubProposalRead = defineDbOp<null, Proposal | undefined>({
  name: 'coding.home.githubProposal',
  mode: 'read',
  run: readHomeGithubProposal,
});
