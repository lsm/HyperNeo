import type { NeoSessionMessage } from '@hyperneo/shared/types/neo-session-message';
import type { WORKER_REPORT_KINDS } from '@hyperneo/shared/types/worker-report';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { defineDbOp, defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import type { TurnObservation } from '../../lib/neo/turn-report-receipts.ts';
import { JobQueueRepository } from './job-queue-repository.ts';

export const recordTurnObservation = defineDbOp({
  name: 'neo.turnReport.observe',
  mode: 'write',
  run: (db: Database, input: { key: string; observation: TurnObservation }) =>
    new JobQueueRepository(db).commitSubmissionReceipt(input.key, 'v2', () => input.observation),
});

const SELECT = `SELECT message_id AS messageId, conversation_id AS conversationId, sequence,
  from_session AS fromSession, from_name AS fromName, to_session AS toSession, to_name AS toName,
  text, created_at AS createdAt, kind FROM neo_session_messages`;

export const WORKER_BATCH_SENDER = 'system:worker-batch';
export const VISIBLE_IN_NEO = `from_session = '${WORKER_BATCH_SENDER}'`;

export type NeoSessionMessageDraft = Omit<NeoSessionMessage, 'sequence'> & {
  reportKind?: (typeof WORKER_REPORT_KINDS)[number];
};

export const recordNeoSessionMessage = defineDbOp({
  name: 'neo.sessionMessage.record',
  mode: 'write',
  run: (db: Database, message: NeoSessionMessageDraft, changes): void => {
    db.prepare(
      `INSERT OR IGNORE INTO neo_session_messages (conversation_id, message_id, from_session,
         from_name, to_session, to_name, text, created_at, kind, report_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      message.conversationId,
      message.messageId,
      message.fromSession,
      message.fromName,
      message.toSession,
      message.toName,
      message.text,
      message.createdAt,
      message.kind,
      message.reportKind ?? null
    );
    changes.notifyChange('neo_session_messages');
  },
});

export class NeoSessionMessageRepository {
  constructor(private readonly db: Database) {}

  private select(where: string) {
    return this.db.prepare(`${SELECT} ${where}`);
  }

  sentDuringTurn(input: { sender: string; recipient: string; from: number; to: number }) {
    return !!this.select(
      `WHERE conversation_id=(SELECT id FROM neo_conversation WHERE singleton=1)
        AND from_session=? AND to_session=? AND created_at>=? AND created_at<=? LIMIT 1`
    ).get(
      input.sender,
      input.recipient,
      new Date(input.from).toISOString(),
      new Date(input.to).toISOString()
    );
  }

  sentTo(sender: string, recipient: string): boolean {
    return !!this.select('WHERE from_session=? AND to_session=? LIMIT 1').get(sender, recipient);
  }

  record(message: NeoSessionMessageDraft): Promise<void> {
    return gatewayFor(this.db).run(recordNeoSessionMessage, message);
  }

  get(conversationId: string, messageId: string): NeoSessionMessage | null {
    return (
      (this.select('WHERE conversation_id = ? AND message_id = ?').get(
        conversationId,
        messageId
      ) as NeoSessionMessage | null) ?? null
    );
  }
}

export const sentDuringTurn = defineRepositoryOp(
  'neo.turnReport.sentDuringTurn',
  'read',
  NeoSessionMessageRepository,
  ['sentDuringTurn']
);
