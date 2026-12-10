import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../../../../src/lib/agent/prompt-comparison.ts';
import { createMailboxEntry } from '../../../../src/lib/mailbox/entry.ts';
import { planNeoRound } from '../../../../src/lib/neo/attention/round-plan.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import {
  neoAttentionCommitRound,
  neoAttentionRecordClone,
} from '../../../../src/storage/repositories/neo-attention-round-write.ts';
import {
  NeoWakeQueueRepository,
  readHeldNeoNotes,
} from '../../../../src/storage/repositories/neo-wake-queue-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const sessionId = 'neo';
const now = 60_000;
const subject = { type: 'todo', id: 'release' };
const stalled = {
  kind: 'todo.stalled',
  subject,
  since: 10,
  covered: false,
  text: 'Release stalled',
};

describe('neo.attention.commitRound', () => {
  let db: Database;
  let gateway: DbGateway;
  let jobs: JobQueueRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    gateway = new DbGateway(':memory:', db);
    jobs = new JobQueueRepository(db);
  });

  afterEach(async () => {
    await gateway.close();
    db.close();
  });

  function hold(id: string, covered = false) {
    const queue = new NeoWakeQueueRepository(db);
    const entry = createMailboxEntry({
      to: { kind: 'session', sessionId },
      origin: 'session:worker',
      messageUuid: id,
      message: {
        type: 'user',
        parent_tool_use_id: null,
        inputKind: 'system',
        message: { content: id },
      },
    });
    const noteKey = `neo-note:turn.report:release:${id}:${sessionId}`;
    const producerKey = `report:${id}`;
    queue.holdOnce(entry, 'turn.report:release');
    const held = jobs.getLatestByPayload('neo_notes', { messageUuid: id });
    assert(held);
    jobs.snapshotPayload(held.id, 'neoProducerReceipt', { key: producerKey, fingerprint: id });
    const saved = jobs.getJob(held.id);
    assert(saved);
    return {
      ...stalled,
      kind: 'turn.report',
      covered,
      id,
      level: 2 as const,
      text: id,
      heldAt: now,
      version: {
        jobId: held.id,
        payloadHash: createHash('sha256').update(canonicalJson(saved.payload)).digest('hex'),
      },
      noteKey,
      producerKey,
    };
  }

  const commit = (plan: ReturnType<typeof planNeoRound>) =>
    gateway.run(neoAttentionCommitRound, { sessionId, now, deliveryMode: 'defer', plan });
  const planRound = (rows: ReturnType<typeof hold>[], scanned = [stalled]) =>
    planNeoRound(rows, scanned, [], { busy: false, settled: true }, now);
  const mailbox = () => jobs.listActiveByPayload('mailbox', { 'to.sessionId': sessionId });
  const told = () => db.prepare('SELECT * FROM neo_turn_told').all();

  it('adopts a level-less note once with its full text and image', async () => {
    const text = `${'x'.repeat(5_000)} Legacy text beyond the preview.`;
    const image = {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'aW1hZ2U=' },
    };
    const entry = createMailboxEntry({
      to: { kind: 'session', sessionId },
      origin: 'session:worker',
      messageUuid: 'original-progress',
      message: {
        type: 'user',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text }, image] },
      },
    });
    const queue = new NeoWakeQueueRepository(db);
    queue.holdOnce(entry, 'legacy.progress');
    const plan = planNeoRound(
      readHeldNeoNotes(db, sessionId).map((row) => ({ ...row, covered: false })),
      [],
      [],
      { busy: true, settled: true },
      now
    );
    expect(plan.message?.text).toContain('## P2 · Progress');
    expect(plan.message?.text).toContain('original-progress');
    expect(await commit(plan)).toMatchObject({ kind: 'enqueued' });
    expect(mailbox()).toHaveLength(1);
    expect(mailbox()[0]?.payload).toMatchObject({
      message: { message: { content: expect.arrayContaining([{ type: 'text', text }, image]) } },
    });
    expect(jobs.submissionReceipt('neo-note:legacy.progress:original-progress:neo', 'v1')).toBe(
      plan.message?.uuid
    );
    expect(queue.holdOnce(entry, 'legacy.progress')).toBe(false);
    expect(readHeldNeoNotes(db, sessionId)).toEqual([]);
  });

  it('delivers one message and records held, producer and episode receipts on concurrent replay', async () => {
    const row = hold('First worker update');
    const incidental = hold('Unplanned update');
    const plan = planRound([row]);
    const [first, replay] = await Promise.all([commit(plan), commit(plan)]);
    expect(first).toEqual({ kind: 'enqueued', id: mailbox()[0]?.payload.id });
    expect(replay).toEqual(first);
    expect(mailbox().map(({ payload }) => payload)).toEqual([
      expect.objectContaining({
        messageUuid: plan.message?.uuid,
        deliveryMode: 'defer',
        message: expect.objectContaining({
          inputKind: 'system',
          neoWakeEvent: true,
          message: expect.objectContaining({ content: plan.message?.text }),
        }),
      }),
    ]);
    expect(jobs.getJob(row.version.jobId)).toMatchObject({
      status: 'completed',
      payload: { neoBatchUuid: plan.message?.uuid },
    });
    expect(jobs.getJob(incidental.version.jobId)?.status).toBe('pending');
    expect(jobs.submissionReceipt(row.noteKey, 'v1')).toBe(plan.message?.uuid);
    expect(jobs.submissionReceipt(row.producerKey, row.id)).toEqual(first);
    expect(told()).toEqual([
      {
        kind: stalled.kind,
        subject_type: subject.type,
        id: subject.id,
        since: 10,
        times: 1,
        told_at: now,
      },
    ]);
  });

  it.each(['replaced', 'consumed'])(
    'aborts the whole round when a planned row was %s',
    async (change) => {
      const stale = hold('Z stale update');
      const unaffected = hold('A valid update');
      const plan = planRound([unaffected, stale]);
      if (change === 'replaced') {
        db.prepare(
          "UPDATE job_queue SET payload = json_set(payload, '$.message.message.content', ?) WHERE id = ?"
        ).run('New report', stale.version.jobId);
      } else {
        db.prepare("UPDATE job_queue SET status = 'completed' WHERE id = ?").run(
          stale.version.jobId
        );
      }
      const before = jobs.getJob(stale.version.jobId);
      expect(await commit(plan)).toEqual({ kind: 'stale', id: stale.id });
      expect(mailbox()).toEqual([]);
      expect(told()).toEqual([]);
      expect(jobs.getJob(stale.version.jobId)).toEqual(before);
      expect(jobs.getJob(unaffected.version.jobId)?.status).toBe('pending');
      expect(jobs.submissionReceipt(unaffected.noteKey, 'v1')).toBe(true);
      expect(jobs.submissionReceipt(unaffected.producerKey, unaffected.id)).toBeNull();
      expect(jobs.submissionReceipt(stale.producerKey, stale.id)).toBeNull();
      expect(await commit(planRound([unaffected]))).toMatchObject({ kind: 'enqueued' });
    }
  );

  it('rolls back the mailbox and receipts if writing the told record fails', async () => {
    const row = hold('Update with a stalled episode');
    db.exec(`CREATE TRIGGER fail_told BEFORE INSERT ON neo_turn_told
             BEGIN SELECT RAISE(ABORT, 'synthetic told-record failure'); END`);
    await expect(commit(planRound([row]))).rejects.toThrow('synthetic told-record failure');
    expect(mailbox()).toEqual([]);
    expect(jobs.getJob(row.version.jobId)?.status).toBe('pending');
    expect(jobs.submissionReceipt(row.noteKey, 'v1')).toBe(true);
    expect(jobs.submissionReceipt(row.producerKey, row.id)).toBeNull();
    expect(told()).toEqual([]);
  });

  it('consumes covered rows once without enqueuing or counting a tell', async () => {
    const row = hold('Covered update', true);
    const plan = planRound([row], []);
    expect(await commit(plan)).toEqual({ kind: 'consumed' });
    expect(await commit(plan)).toEqual({ kind: 'consumed' });
    expect(mailbox()).toEqual([]);
    expect(told()).toEqual([]);
    expect(jobs.getJob(row.version.jobId)).toMatchObject({ status: 'completed' });
    expect(jobs.submissionReceipt(row.noteKey, 'v1')).toBe(true);
    expect(jobs.submissionReceipt(row.producerKey, row.id)).toEqual({ kind: 'consumed' });
  });

  describe('items handed to a helper', () => {
    const item = { ...stalled, matterId: 'launch' };
    const history = [{ kind: item.kind, subject, since: item.since, times: 1, toldAt: 20 }];
    const helper = { running: false, held: new Set<string>(), free: () => true };
    const scan = { ...item, ladder: [5] };
    const rows = () =>
      readHeldNeoNotes(db, sessionId).map((row) => ({
        ...row,
        covered: false,
        matterId: 'launch',
      }));
    const plan = (scanned = [scan]) =>
      planNeoRound(rows(), scanned, history, { busy: false, settled: true }, now, helper);

    it('stores a scanned item once as a marked row, and the row outlives the scan', async () => {
      const first = plan();
      const [outcome, replay] = await Promise.all([commit(first), commit(first)]);
      expect(replay).toEqual(outcome);
      expect(rows()).toEqual([
        expect.objectContaining({ ...item, level: 3, repeats: true, handed: 1, heldAt: 15 }),
      ]);
      const [{ id, version }] = rows();
      expect(outcome).toEqual({
        kind: 'enqueued',
        id: mailbox()[0]?.payload.id,
        handed: [{ id, version }],
      });

      const second = plan([]);
      expect(second.clone?.text).toContain('a helper had this and stopped before reporting');
      expect(await commit(second)).toMatchObject({ handed: [{ id }] });
      expect(rows()).toEqual([expect.objectContaining({ id, handed: 2, heldAt: 15 })]);
    });

    it('closes the marked rows and records the tell when the helper ends', async () => {
      const first = plan();
      const outcome = await commit(first);
      assert(first.clone && 'handed' in outcome && outcome.handed);
      await gateway.run(neoAttentionRecordClone, {
        told: first.clone.told,
        consume: outcome.handed,
        now,
      });
      expect(rows()).toEqual([]);
      expect(told()).toEqual([expect.objectContaining({ id: 'release', times: 2 })]);
    });

    it('hands out nothing when a row changed after the round was planned', async () => {
      await commit(plan());
      const [row] = rows();
      const next = plan();
      db.prepare("UPDATE job_queue SET status = 'completed' WHERE id = ?").run(row.version.jobId);
      const sent = mailbox().length;
      expect(await commit(next)).toEqual({ kind: 'stale', id: row.id });
      expect(mailbox()).toHaveLength(sent);
    });

    it('sends nothing when the items cannot be stored', async () => {
      db.exec(`CREATE TRIGGER fail_note BEFORE INSERT ON job_queue WHEN NEW.queue = 'neo_notes'
               BEGIN SELECT RAISE(ABORT, 'synthetic note failure'); END`);
      await expect(commit(plan())).rejects.toThrow('synthetic note failure');
      expect(mailbox()).toEqual([]);
      expect(rows()).toEqual([]);
    });
  });

  describe('neo.attention.recordClone', () => {
    it('consumes the notes a clone held and records its tell when the clone ends', async () => {
      const row = hold('Handed note');
      const stale = hold('Changed note');
      const tell = { kind: 'todo.stalled', subject, since: 10, times: 2, toldAt: now };
      await gateway.run(neoAttentionRecordClone, {
        told: [tell],
        consume: [
          { id: row.id, version: row.version },
          { id: stale.id, version: { ...stale.version, payloadHash: 'old' } },
        ],
        now,
      });
      expect(jobs.getJob(row.version.jobId)).toMatchObject({ status: 'completed' });
      expect(jobs.submissionReceipt(row.producerKey, row.id)).toEqual({ kind: 'consumed' });
      expect(jobs.getJob(stale.version.jobId)).toMatchObject({ status: 'pending' });
      expect(told()).toEqual([
        expect.objectContaining({ kind: 'todo.stalled', id: 'release', times: 2 }),
      ]);
      expect(mailbox()).toEqual([]);
    });
  });
});
