import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoMatterProposalDraft } from '../../lib/neo/proposal.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

type ProposalRow = Omit<NeoMatterProposalDraft, 'desktopApps'> & {
  questionId: string;
  sessionId: string;
  createdAt: number;
  matterId: string | null;
  desktopAppsJson: string | null;
};

const PROPOSAL_SELECT = `SELECT p.question_id AS questionId, p.project_id AS projectId,
  p.title, p.topic, p.request, p.source_plan AS sourcePlan, p.done_when AS doneWhen,
  p.desktop_apps_json AS desktopAppsJson, p.matter_id AS matterId,
  q.session_id AS sessionId, q.created_at AS createdAt
  FROM neo_matter_proposals p JOIN neo_questions q ON q.id = p.question_id`;

function readProposal({ desktopAppsJson, ...row }: ProposalRow) {
  return {
    ...row,
    ...(desktopAppsJson
      ? { desktopApps: JSON.parse(desktopAppsJson) as NeoMatterProposalDraft['desktopApps'] }
      : {}),
  };
}

type ProposalWrite = { questionId: string } & (
  | { draft: NeoMatterProposalDraft }
  | { matterId: string }
);

const writeMatterProposal = (superpipe({})('neo.matterProposal.write') as PipelineAPI)
  .input(['db', 'write'])
  .pipe(
    (db: Database, write: ProposalWrite): boolean => {
      if ('matterId' in write)
        return (
          db
            .prepare(
              'UPDATE neo_matter_proposals SET matter_id = ? WHERE question_id = ? AND matter_id IS NULL'
            )
            .run(write.matterId, write.questionId).changes === 1
        );
      const { draft } = write;
      return (
        db
          .prepare(`INSERT INTO neo_matter_proposals
          (question_id, project_id, title, topic, request, source_plan, desktop_apps_json, done_when)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            write.questionId,
            draft.projectId,
            draft.title,
            draft.topic,
            draft.request,
            draft.sourcePlan,
            draft.desktopApps ? JSON.stringify(draft.desktopApps) : null,
            draft.doneWhen ?? null
          ).changes === 1
      );
    },
    ['db', 'write'],
    'written'
  )
  .end('written') as (db: Database, write: ProposalWrite) => boolean;

class NeoMatterProposalRepository {
  constructor(private readonly db: Database) {}

  getMatterProposal(questionId: string) {
    const row = this.db
      .prepare(`${PROPOSAL_SELECT} WHERE p.question_id = ?`)
      .get(questionId) as ProposalRow | null;
    return row ? readProposal(row) : null;
  }

  proposalAnswer(matterId: string) {
    return this.db
      .prepare(
        `SELECT q.state, json_extract(q.answer, '$') AS answer, q.answered_by AS answeredBy
         FROM neo_matter_proposals p JOIN neo_questions q ON q.id = p.question_id
         WHERE p.matter_id = ?`
      )
      .get(matterId) as Pick<NeoQuestion, 'state' | 'answer' | 'answeredBy'> | null;
  }

  listPendingMatterProposals(sessionId: string) {
    const rows = this.db
      .prepare(
        `${PROPOSAL_SELECT} WHERE q.session_id = ? AND q.state = 'open' AND p.matter_id IS NULL
         ORDER BY q.created_at, q.rowid`
      )
      .all(sessionId) as ProposalRow[];
    return rows.map(readProposal);
  }

  writeMatterProposal(write: ProposalWrite): boolean {
    return writeMatterProposal(this.db, write);
  }
}

export const neoMatterProposalReads = defineRepositoryOp(
  'neo.matterProposalReads',
  'read',
  NeoMatterProposalRepository,
  ['getMatterProposal', 'listPendingMatterProposals']
);

export const neoMatterProposalWrites = defineRepositoryOp(
  'neo.matterProposalWrites',
  'write',
  NeoMatterProposalRepository,
  ['writeMatterProposal']
);
