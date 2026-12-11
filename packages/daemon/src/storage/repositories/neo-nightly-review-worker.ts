import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { enqueueMailboxEntry } from '../../lib/mailbox/enqueue.ts';
import type { MailboxEntry } from '../../lib/mailbox/entry.ts';
import type { buildNightlyReport } from '../../lib/neo/nightly-review-builders.ts';
import { defineDbOp, type ChangeRecorder } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import { readNeoReviewActivity } from './neo-answered-card-read.ts';
import { decodeNeoConversationAsk } from './neo-conversation-ask-repository.ts';
import { NeoPublicationRepository } from './neo-publication-repository.ts';
import { SessionScheduleRepository } from './session-schedule-repository.ts';

export const readNightlyEvidence = defineDbOp({
  name: 'neo.nightly.evidence',
  mode: 'read',
  run(
    db,
    {
      root,
      conversation,
      from,
      until,
    }: {
      root: string;
      conversation: string;
      from: number;
      until: number;
    }
  ) {
    const rows = db
      .prepare(`SELECT sequence, payload_json AS payloadJson, created_at AS createdAt
      FROM neo_conversation_asks WHERE conversation_id = ? AND created_at >= ? AND created_at < ?
      ORDER BY sequence`)
      .all(conversation, new Date(from).toISOString(), new Date(until).toISOString()) as Parameters<
      typeof decodeNeoConversationAsk
    >[0][];
    return {
      asks: rows.map(decodeNeoConversationAsk),
      activity: readNeoReviewActivity(db, root, from - 1, until - 1),
    };
  },
});

type Filing = {
  scheduleId: string;
  previousNote: string | null;
  attempt: { runId: string; window: { date: string } };
  directory: string;
  report: ReturnType<typeof buildNightlyReport>;
  wake: MailboxEntry | null;
};

function persistReport(
  db: Database,
  { scheduleId, previousNote, attempt, directory, report, wake }: Filing,
  changes: ChangeRecorder
) {
  const schedules = new SessionScheduleRepository(db, changes);
  const publications = new NeoPublicationRepository(db);
  return db.transaction(() => {
    if (
      schedules.get(scheduleId)?.status !== 'active' ||
      !schedules.replaceNote(
        scheduleId,
        previousNote,
        JSON.stringify({ completedOn: attempt.window.date })
      )
    )
      return false;
    const receipt = publications.append(report.publication);
    if (!receipt.accepted) throw new Error(`Nightly report refused: ${receipt.reason}`);
    if (wake) {
      const queued = enqueueMailboxEntry(new JobQueueRepository(db), wake);
      if (queued.kind === 'rejected') throw new Error(queued.reason);
    }
    mkdirSync(directory, { recursive: true });
    const file = join(directory, report.filename);
    const staging = `${file}.${attempt.runId}.tmp`;
    try {
      writeFileSync(staging, report.markdown, { mode: 0o600, flush: true });
      renameSync(staging, file);
    } finally {
      rmSync(staging, { force: true });
    }
    return true;
  })();
}

const fileReport = (superpipe({})('neo.nightly.file') as PipelineAPI)
  .input(['db', 'filing', 'changes'])
  .pipe(persistReport, ['db', 'filing', 'changes'], 'filed')
  .end('filed') as (db: Database, filing: Filing, changes: ChangeRecorder) => boolean;

export const fileNightlyReview = defineDbOp({
  name: 'neo.nightly.file',
  mode: 'write',
  run: fileReport,
});
