import superpipe, { type PipelineAPI } from 'superpipe';
import { canonicalJson } from '../../lib/agent/prompt-comparison.ts';
import { enqueueMailboxEntry } from '../../lib/mailbox/enqueue.ts';
import {
  createMailboxEntry,
  type MailboxDeliveryMode,
  type MailboxEntry,
} from '../../lib/mailbox/entry.ts';
import type {
  HandedScan,
  HeldVersion,
  NeoCloneRecord,
  NeoRoundTold,
  planNeoRound,
} from '../../lib/neo/attention/round-plan.ts';
import { HELPER_REPORT_ATTENTION } from '../../lib/neo/attention/coverage.ts';
import { SCHEDULED_WAKE_ATTENTION } from '../../lib/neo/attention/decide.ts';
import { neoDerivedId } from '../../lib/neo/derived-id.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { type Job, JobQueueRepository } from './job-queue-repository.ts';

import {
  type HeldAttention,
  heldNeoVersion,
  type NeoNoteProducerReceipt,
  NeoWakeQueueRepository,
  readHeldNeoNotes,
} from './neo-wake-queue-repository.ts';

type Input = {
  sessionId: string;
  deliveryMode: MailboxDeliveryMode;
  now: number;
  plan: ReturnType<typeof planNeoRound>;
  inactiveSteps?: readonly string[];
};

type Receipt = { kind: 'enqueued'; id: string } | { kind: 'consumed' };
type Committed = Receipt & { handed?: HeldVersion[] };
type Outcome = Committed | { kind: 'stale'; id: string };

const roundReceiptKey = ({ sessionId, plan }: Input): string => {
  const uuid = plan.message?.uuid ?? plan.clone?.uuid;
  if (uuid) return `neo-attention-round:${uuid}`;
  const consumed = plan.consume.map((row) => canonicalJson(row)).sort();
  return `neo-attention-drop:${neoDerivedId(canonicalJson([sessionId, consumed]))}`;
};

function readCommit(jobs: JobQueueRepository, input: Input, key: string) {
  const prior = jobs.submissionReceipt<Committed>(key, 'v1');
  if (prior) return { reason: prior };
  const { consume, clone } = input.plan;
  const rows: Job[] = [];
  for (const { id, version } of [...consume, ...(clone?.consume ?? [])]) {
    const job = jobs.getJob(version.jobId);
    const entry = job?.payload as Partial<MailboxEntry> | undefined;
    if (
      job?.queue !== 'neo_notes' ||
      job.status !== 'pending' ||
      entry?.to?.kind !== 'session' ||
      entry.to.sessionId !== input.sessionId ||
      (entry.messageUuid ?? entry.id) !== id ||
      heldNeoVersion(job.payload) !== version.payloadHash
    ) {
      return { reason: { kind: 'stale', id } satisfies Outcome };
    }
    rows.push(job);
  }
  return { value: rows.slice(0, consume.length) };
}

function submitRound(jobs: JobQueueRepository, { sessionId, plan, deliveryMode }: Input): Receipt {
  if (!plan.message) return { kind: 'consumed' };
  const { uuid, text, content = text } = plan.message;
  const outcome = enqueueMailboxEntry(
    jobs,
    createMailboxEntry({
      to: { kind: 'session', sessionId },
      origin: 'neo.attention',
      messageUuid: uuid,
      deliveryMode,
      message: {
        type: 'user',
        parent_tool_use_id: null,
        inputKind: 'system',
        neoWakeEvent: true,
        message: { role: 'user', content },
      },
    })
  );
  if (outcome.kind === 'rejected') throw new Error(outcome.reason);
  return outcome;
}

const scannedRow = (sessionId: string, { kind, subject, since, text }: HandedScan) => ({
  ...createMailboxEntry({
    to: { kind: 'session', sessionId },
    origin: 'neo.attention',
    message: {
      type: 'user',
      parent_tool_use_id: null,
      inputKind: 'system',
      message: { content: text },
    },
  }),
  neoAttention: {
    kind,
    subject,
    since,
    level: 3,
    latestOnly: false,
    repeats: true,
  } satisfies HeldAttention,
});

function handOut(jobs: JobQueueRepository, { sessionId, plan }: Input): HeldVersion[] {
  if (!plan.clone) return [];
  const stored = plan.clone.store.map((item) => {
    const payload = scannedRow(sessionId, item);
    const job = jobs.enqueue({ queue: 'neo_notes', payload, createdAt: item.heldAt });
    return { id: payload.id, jobId: job.id };
  });
  const waiting = plan.clone.consume.map(({ id, version }) => ({ id, jobId: version.jobId }));
  const mark = jobs.db.prepare(
    `UPDATE job_queue SET payload=json_set(payload, '$.neoAttention.handed',
      COALESCE(json_extract(payload, '$.neoAttention.handed'), 0) + 1) WHERE id=?`
  );
  return [...waiting, ...stored].map(({ id, jobId }) => {
    mark.run(jobId);
    return { id, version: { jobId, payloadHash: heldNeoVersion(jobs.getJob(jobId)?.payload) } };
  });
}

function persistCommit(
  jobs: JobQueueRepository,
  input: Input,
  key: string,
  rows: Job[]
): Committed {
  const { plan, now, inactiveSteps } = input;
  const receipt = submitRound(jobs, input);
  if (inactiveSteps?.length)
    jobs.db
      .prepare(`DELETE FROM neo_turn_told
      WHERE kind = 'neo.turn_list' AND subject_type = 'step'
        AND id IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(inactiveSteps));
  if (!plan.message && !plan.clone && !rows.length) return receipt;
  completeRows(jobs, rows, {
    now,
    uuid: plan.message?.uuid ?? null,
    workerReports: new Set(plan.message?.workerReports),
    sessionId: input.sessionId,
    receipt,
  });
  writeTold(jobs.db, plan.told);
  const handed = handOut(jobs, input);
  const committed: Committed = handed.length ? { ...receipt, handed } : receipt;
  jobs.recordSubmissionReceipt(key, 'v1', committed);
  return committed;
}

function completeRows(
  jobs: JobQueueRepository,
  rows: Job[],
  {
    now,
    uuid,
    workerReports,
    sessionId,
    receipt,
  }: {
    now: number;
    uuid: string | null;
    workerReports: ReadonlySet<string>;
    sessionId: string;
    receipt: Receipt;
  }
) {
  const complete = jobs.db.prepare(
    `UPDATE job_queue SET status='completed', completed_at=?,
      payload=CASE WHEN ? IS NULL THEN payload ELSE json_set(payload, '$.neoBatchUuid', ?) END
     WHERE id=?`
  );
  const delivered = jobs.db.prepare('UPDATE message_send_receipts SET receipt=? WHERE key=?');
  const producerReceipt = jobs.db.prepare(
    'INSERT INTO message_send_receipts (key, fingerprint, receipt) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING'
  );
  const workerReceipt = jobs.db.prepare(
    "UPDATE message_send_receipts SET receipt=json_set(receipt, '$.roundMessageId', ?) WHERE key=? AND fingerprint=?"
  );
  const scheduleReceipt = jobs.db.prepare(
    `UPDATE session_schedule_wakes SET metadata_json=json_set(metadata_json, '$.roundMessageId', ?)
     WHERE session_id=? AND message_id=?`
  );
  for (const row of rows) {
    const { neoReceipt, neoProducerReceipt, neoAttention } = row.payload;
    const producer = neoProducerReceipt as NeoNoteProducerReceipt | undefined;
    const messageId = String(row.payload.messageUuid ?? row.payload.id);
    const batch = !producer?.workerReport || workerReports.has(messageId) ? uuid : null;
    complete.run(now, batch, batch, row.id);
    if (batch && (neoAttention as { kind: string } | undefined)?.kind === SCHEDULED_WAKE_ATTENTION)
      scheduleReceipt.run(batch, sessionId, messageId);
    if (batch && typeof neoReceipt === 'string') delivered.run(JSON.stringify(batch), neoReceipt);
    if (producer?.workerReport) workerReceipt.run(batch, producer.key, producer.fingerprint);
    else if (producer)
      producerReceipt.run(producer.key, producer.fingerprint, JSON.stringify(receipt));
  }
}

const commitRound = (superpipe({})('neo.attention.commitRound') as PipelineAPI)
  .input(['db', 'input'])
  .pipe((db: Database) => new JobQueueRepository(db), 'db', 'jobs')
  .pipe(roundReceiptKey, 'input', 'key')
  .pipe(readCommit, ['jobs', 'input', 'key'], 'result:outcome')
  .pipe(persistCommit, ['jobs', 'input', 'key', 'outcome'], 'outcome')
  .end('outcome') as (db: Database, input: Input) => Outcome;

function writeTold(db: Database, told: readonly NeoRoundTold[]) {
  const bump = db.prepare(
    `INSERT INTO neo_turn_told (kind, subject_type, id, since, times, told_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (kind, subject_type, id) DO UPDATE
     SET since=excluded.since, times=excluded.times, told_at=excluded.told_at`
  );
  for (const { kind, subject, since, times, toldAt } of told)
    bump.run(kind, subject.type, subject.id, since, times, toldAt);
}

type CloneRecord = NeoCloneRecord & { now: number };

const readCloneRows = (jobs: JobQueueRepository, { consume }: CloneRecord) =>
  consume.flatMap(({ version }) => {
    const job = jobs.getJob(version.jobId);
    return job?.queue === 'neo_notes' &&
      job.status === 'pending' &&
      heldNeoVersion(job.payload) === version.payloadHash
      ? [job]
      : [];
  });

function persistClone(jobs: JobQueueRepository, { told, now }: CloneRecord, rows: Job[]) {
  completeRows(jobs, rows, {
    now,
    uuid: null,
    workerReports: new Set(),
    sessionId: '',
    receipt: { kind: 'consumed' },
  });
  writeTold(jobs.db, told);
  return null;
}

const recordClone = (superpipe({})('neo.attention.recordClone') as PipelineAPI)
  .input(['db', 'record'])
  .pipe((db: Database) => new JobQueueRepository(db), 'db', 'jobs')
  .pipe(readCloneRows, ['jobs', 'record'], 'rows')
  .pipe(persistClone, ['jobs', 'record', 'rows'], 'done')
  .end('done') as (db: Database, record: CloneRecord) => null;

export const neoAttentionRecordClone = defineDbOp({
  name: 'neo.attention.recordClone',
  mode: 'write',
  run: recordClone,
});

type HelperReport = CloneRecord & {
  neoId: string;
  helperId: string;
  todoId: string;
  needsNeo: boolean;
  text: string;
};
type HelperItems = { mine: ReturnType<typeof readHeldNeoNotes>; open: string[] };

function readHelperItems(jobs: JobQueueRepository, { consume, neoId, todoId }: HelperReport) {
  const given = consume.some(({ version }) => {
    const attention = jobs.getJob(version.jobId)?.payload.neoAttention;
    return (attention as { subject: { id: string } } | undefined)?.subject.id === todoId;
  });
  if (!given) return { reason: { reason: 'not_given' as const } };
  const versions = new Map(consume.map(({ version }) => [version.jobId, version.payloadHash]));
  const waiting = readHeldNeoNotes(jobs.db, neoId).filter(
    ({ version }) => versions.get(version.jobId) === version.payloadHash
  );
  return {
    value: {
      mine: waiting.filter(({ subject }) => subject.id === todoId),
      open: waiting.flatMap(({ subject }) => (subject.id === todoId ? [] : [subject.id])),
    },
  };
}

function holdHelperReport(jobs: JobQueueRepository, report: HelperReport, { mine }: HelperItems) {
  const { neoId, helperId, todoId, needsNeo, now } = report;
  const originals = needsNeo ? mine : [];
  const text = [report.text, ...originals.map((item) => `Original: ${item.text}`)].join(' ');
  const entry = createMailboxEntry({
    to: { kind: 'session', sessionId: neoId },
    origin: 'neo.attention',
    messageUuid: neoDerivedId(canonicalJson([HELPER_REPORT_ATTENTION, helperId, todoId])),
    message: {
      type: 'user',
      parent_tool_use_id: null,
      inputKind: 'system',
      message: {
        role: 'user',
        content: [{ type: 'text', text }, ...originals.flatMap(({ details }) => details ?? [])],
      },
    },
  });
  const held = new NeoWakeQueueRepository(jobs.db).holdOnce(
    entry,
    `${HELPER_REPORT_ATTENTION}:${todoId}`,
    {
      kind: HELPER_REPORT_ATTENTION,
      subject: { type: 'todo', id: todoId },
      since: now,
      level: needsNeo ? 2 : 4,
      latestOnly: false,
      preserveText: true,
    }
  );
  return held ? { value: entry.id } : { reason: { reason: 'already_reported' as const } };
}

function closeHelperItems(
  jobs: JobQueueRepository,
  { todoId, told, now }: HelperReport,
  { mine, open }: HelperItems
) {
  const record = { now, consume: mine, told: told.filter(({ subject }) => subject.id === todoId) };
  persistClone(jobs, record, readCloneRows(jobs, record));
  return { open };
}

const recordHelperReport = (superpipe({})('neo.attention.recordHelperReport') as PipelineAPI)
  .input(['db', 'report'])
  .pipe((db: Database) => new JobQueueRepository(db), 'db', 'jobs')
  .pipe(readHelperItems, ['jobs', 'report'], 'result:outcome')
  .pipe((items: HelperItems) => items, 'outcome', 'items')
  .pipe(holdHelperReport, ['jobs', 'report', 'items'], 'result:outcome')
  .pipe(closeHelperItems, ['jobs', 'report', 'items'], 'outcome')
  .end('outcome') as (
  db: Database,
  report: HelperReport
) => { open: string[] } | { reason: 'not_given' | 'already_reported' };

export const neoAttentionRecordHelperReport = defineDbOp({
  name: 'neo.attention.recordHelperReport',
  mode: 'write',
  run: recordHelperReport,
});

export const neoAttentionTold = defineDbOp({
  name: 'neo.attention.told',
  mode: 'read',
  run: (db: Database, keys: readonly (readonly [string, string, string])[]): NeoRoundTold[] => {
    const rows = db
      .prepare(
        `SELECT t.kind, t.subject_type AS type, t.id, t.since, t.times, t.told_at AS toldAt
       FROM json_each(?) AS key
       JOIN neo_turn_told AS t ON t.kind = json_extract(key.value, '$[0]')
         AND t.subject_type = json_extract(key.value, '$[1]')
         AND t.id = json_extract(key.value, '$[2]')`
      )
      .all(JSON.stringify(keys)) as (Omit<NeoRoundTold, 'subject'> & {
      type: string;
      id: string;
    })[];
    return rows.map(({ type, id, ...row }) => ({ ...row, subject: { type, id } }));
  },
});

export const neoAttentionCommitRound = defineDbOp({
  name: 'neo.attention.commitRound',
  mode: 'write',
  run: commitRound,
});

export const neoAttentionLegacySessions = defineDbOp({
  name: 'neo.attention.legacySessions',
  mode: 'read',
  run: (db: Database, _args: null): string[] => {
    const rows = db
      .prepare(`SELECT DISTINCT sessions.id FROM job_queue
        JOIN sessions ON sessions.id = json_extract(job_queue.payload, '$.to.sessionId')
        WHERE job_queue.queue = 'neo_notes' AND job_queue.status = 'pending'
          AND json_extract(job_queue.payload, '$.neoAttention') IS NULL
          AND sessions.status NOT IN ('archived', 'ended')
        ORDER BY sessions.id`)
      .all() as { id: string }[];
    return rows.map(({ id }) => id);
  },
});
