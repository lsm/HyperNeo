import superpipe, { type PipelineAPI } from 'superpipe';
import type { WorkRef, WorkStatus } from '../../lib/drivers/types.ts';
import {
  decideCardLiveStatus,
  isNeoCardUnconfirmed,
  readDriverLive,
} from '../../lib/neo/driver-work.ts';
import type { OperationOutcome } from '../../lib/operations/invoke.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import type { NeoDriverTargetCard } from './neo-driver-session-rows.ts';
import { NeoTodoSessionRepository, neoWorkerKey } from './neo-todo-session-repository.ts';

type WorkerStatusPlan = {
  ref: WorkRef;
  prior: WorkStatus | null;
  status: WorkStatus | null;
  link: string | null;
  remoteLink: string | null;
  changed: boolean;
} | null;

type WorkerSentAt = {
  createdAt: number;
  inputBefore: number | null;
  link: string | null;
  remoteLink: string | null;
} | null;

export function planWorkerStatus(
  card: NeoDriverTargetCard | null,
  sent: WorkerSentAt,
  ref: WorkRef,
  outcome: OperationOutcome,
  now: number
): WorkerStatusPlan {
  if (!card?.ref || neoWorkerKey(card.ref) !== neoWorkerKey(ref)) return null;
  const live = readDriverLive(outcome);
  const unconfirmed =
    card.startedAt === null &&
    !!sent &&
    isNeoCardUnconfirmed(sent, { inputBefore: sent.inputBefore ?? 0 }, now);
  const status = live && (unconfirmed ? live.status : decideCardLiveStatus(live, card.startedAt));
  const link = live?.link ?? null;
  const remoteLink = live?.remoteLink ?? null;
  return {
    ref: card.ref,
    prior: card.liveStatus,
    status,
    link,
    remoteLink,
    changed:
      status !== null &&
      (status !== card.liveStatus ||
        (link !== null && link !== sent?.link) ||
        remoteLink !== (sent?.remoteLink ?? null)),
  };
}

function writeWorkerStatus(db: Database, todoId: string, plan: WorkerStatusPlan, now: number) {
  if (!plan) return false;
  db.prepare(
    `UPDATE neo_todo_sessions
        SET checked_at = ?1, unchecked = ?2 IS NULL,
            live_since = CASE WHEN ?2 IS NULL THEN live_since
              WHEN live_status IS ?2 THEN COALESCE(live_since, ?1) ELSE ?1 END,
            live_status = COALESCE(?2, live_status),
            needs_you_since = CASE WHEN ?2 IS NULL OR ?2 = 'needs_you'
              THEN needs_you_since ELSE NULL END,
            link = COALESCE(?3, link),
            remote_link = CASE WHEN ?2 IS NULL THEN remote_link ELSE ?4 END
      WHERE todo_id = ?5 AND ref IS ?6`
  ).run(now, plan.status, plan.link, plan.remoteLink, todoId, JSON.stringify(plan.ref));
  return plan.changed;
}

function readWorkerSentAt(db: Database, todoId: string): WorkerSentAt {
  return (
    (db
      .prepare(
        `SELECT t.created_at AS createdAt, s.input_before AS inputBefore, s.link,
                s.remote_link AS remoteLink
           FROM neo_todos t JOIN neo_todo_sessions s ON s.todo_id = t.id WHERE t.id = ?`
      )
      .get(todoId) as WorkerSentAt | undefined) ?? null
  );
}

export const recordWorkerStatus = (superpipe({})('neo.worker-status.record') as PipelineAPI)
  .input(['db', 'todoId', 'ref', 'outcome', 'now'])
  .pipe(
    (db: Database, todoId: string) => new NeoTodoSessionRepository(db).readCard(todoId),
    ['db', 'todoId'],
    'card'
  )
  .pipe(readWorkerSentAt, ['db', 'todoId'], 'sent')
  .pipe(planWorkerStatus, ['card', 'sent', 'ref', 'outcome', 'now'], 'plan')
  .pipe(writeWorkerStatus, ['db', 'todoId', 'plan', 'now'], 'changed')
  .end('changed') as (
  db: Database,
  todoId: string,
  ref: WorkRef,
  outcome: OperationOutcome,
  now: number
) => boolean;

class NeoWorkerStatusWrites {
  constructor(private readonly db: Database) {}

  recordWorkerStatus(todoId: string, ref: WorkRef, outcome: OperationOutcome, now: number) {
    return recordWorkerStatus(this.db, todoId, ref, outcome, now);
  }
}

export const neoWorkerStatusWrites = defineRepositoryOp(
  'neo.workerStatusWrites',
  'write',
  NeoWorkerStatusWrites,
  ['recordWorkerStatus']
);
