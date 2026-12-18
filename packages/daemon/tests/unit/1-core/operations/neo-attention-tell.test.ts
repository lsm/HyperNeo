import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type NeoAttentionEvent,
  type NeoAttentionKnown,
  NEO_ATTENTION_KINDS,
  neoAttentionUuid,
} from '../../../../src/lib/neo/attention/decide.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import { mailSessionEvent } from '../../../../src/lib/external-events/session-event-delivery.ts';
import { renderAddress } from '../../../../src/lib/mailbox/address.ts';
import { handoffPromptToMailbox } from '../../../../src/lib/mailbox/handoff.ts';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db';

const RUNG = 4 * 3_600_000;
const ROOT = 'neo:root';
const step = (change: Partial<NeoAttentionEvent> = {}): NeoAttentionEvent => ({
  kind: 'todo.stalled',
  subject: { type: 'todo', id: 'todo-1' },
  since: 1_000,
  facts: { text: 'Todo Ship it is stalled.' },
  ...change,
});

describe('neo.attention.tell', () => {
  let mailbox: MailboxTestDb;
  let known: NeoAttentionKnown;
  let dropped: string[];
  let tell: ReturnType<typeof createNeoAttention>;
  const wakes = () => mailbox.jobsByQueue('mailbox').length;
  const held = () => mailbox.jobsByQueue('neo_notes').length;

  beforeEach(() => {
    mailbox = createMailboxTestDb();
    known = { covered: false, latestReportAt: null };
    dropped = [];
    tell = createNeoAttention({
      kinds: () => NEO_ATTENTION_KINDS,
      read: () => known,
      ...neoAttentionDelivery(mailbox.db, () => ROOT),
      dropped: (event, reason) => dropped.push(`${event.kind}: ${reason}`),
    });
  });
  afterEach(() => mailbox.close());

  test('a rung is sent once and the next rung is sent', async () => {
    const first = await tell(step(), 1_000);
    expect(await tell(step(), 1_000 + RUNG - 1)).toEqual(first);
    expect(first).toMatchObject({ told: 3, step: 0 });
    expect(held()).toBe(1);
    expect(await tell(step(), 1_000 + RUNG)).toMatchObject({ told: 3, step: 1 });
    await tell(step(), 1_000 + RUNG + 1);
    expect(held()).toBe(2);
    expect(
      JSON.parse(mailbox.jobsByQueue('neo_notes')[0].payload).message.message.content
    ).toStartWith('Todo Ship it is stalled.');
  });

  test('a change of since restarts the ladder', async () => {
    await tell(step(), 1_000 + 2 * RUNG);
    expect(await tell(step({ since: 1_000 + 2 * RUNG }), 1_000 + 2 * RUNG)).toMatchObject({
      told: 3,
      step: 0,
    });
    expect(held()).toBe(2);
  });

  test('an unchanged event is sent once at its last rung and not again', async () => {
    const sent: number[] = [];
    for (let hour = 24; hour < 96; hour++) {
      const before = held();
      await tell(step(), 1_000 + hour * 3_600_000);
      if (held() > before) sent.push(hour);
    }
    expect(sent).toEqual([24]);
  });

  test('a digest item is held once and wakes nobody', async () => {
    const blocked = step({ kind: 'todo.blocked', facts: { text: 'Todo "Ship it" is blocked.' } });
    expect(await tell(blocked, 1_000)).toMatchObject({ told: 3, step: 0 });
    await tell(blocked, 2_000);
    expect([held(), wakes()]).toEqual([1, 0]);
    await tell(blocked, 1_000 + 4 * RUNG);
    expect(held()).toBe(2);
  });

  test('a drop delivers nothing and is logged with its reason', async () => {
    known = { covered: true, latestReportAt: null };
    expect(await tell(step(), 1_000)).toEqual({ dropped: 'covered by card' });
    expect([wakes(), held(), dropped]).toEqual([0, 0, ['todo.stalled: covered by card']]);
  });

  test('a real change in what Neo would be told is a new message on the same step', async () => {
    const named = (title: string) => step({ facts: { text: `Todo ${title} is stalled.` } });
    const first = await tell(named('Write the plan'), 1_000);
    const second = await tell(named('Write the design'), 1_000);
    expect(first).toMatchObject({ told: 3, step: 0 });
    expect(second).toMatchObject({ told: 3, step: 0 });
    expect(held()).toBe(2);
  });

  test('with no Neo session nothing is delivered', async () => {
    const quiet = createNeoAttention({
      kinds: () => NEO_ATTENTION_KINDS,
      read: () => known,
      ...neoAttentionDelivery(mailbox.db, () => null),
      dropped: () => {},
    });
    await quiet(step(), 1_000);
    expect([wakes(), held()]).toEqual([0, 0]);
  });

  test('requests a round for a newly held P1 and retains distinct questions', async () => {
    const requested: number[] = [];
    const urgent = createNeoAttention({
      kinds: () => NEO_ATTENTION_KINDS,
      read: () => known,
      ...neoAttentionDelivery(
        mailbox.db,
        () => ROOT,
        async () => {
          requested.push(held());
        }
      ),
      dropped: () => {},
    });
    const question = step({
      kind: 'turn.report',
      facts: { question: true, text: 'First question' },
    });
    await urgent(question, 1_000);
    await urgent(question, 1_000);
    await urgent(
      { ...question, since: 2_000, facts: { question: true, text: 'Second question' } },
      2_000
    );
    expect(requested).toEqual([1, 2]);
    expect(wakes()).toBe(0);
  });

  test('requests planning once per inserted chore or other progress line', async () => {
    const requested: string[] = [];
    const attend = createNeoAttention({
      kinds: () => NEO_ATTENTION_KINDS,
      read: () => known,
      ...neoAttentionDelivery(
        mailbox.db,
        () => ROOT,
        async (kind) => {
          requested.push(kind);
        }
      ),
      dropped: () => {},
    });
    const chores = ['todo.worker_release', 'todo.wait_ended', 'turn.report', 'todo.stalled'];
    for (const kind of chores) {
      await attend(step({ kind, facts: { text: kind } }), 1_000);
      await attend(step({ kind, facts: { text: kind } }), 1_000);
    }
    expect(requested).toEqual(chores.map(() => 'chore'));
    for (const kind of ['turn.human_work', 'external.event', 'driver.health'])
      await attend(step({ kind, facts: { text: kind } }), 1_000);
    expect(requested).toHaveLength(chores.length + 3);
    expect(held()).toBe(7);
  });

  test('a wake sent before the upgrade still deduplicates the same event', async () => {
    const event = step({
      kind: 'turn.report',
      since: 0,
      facts: { text: 'Worker failed', status: 'failed' },
    });
    const text = String(event.facts.text);
    await mailSessionEvent(mailbox.jobQueue, {
      sessionId: ROOT,
      messageUuid: neoAttentionUuid(event, 0, text),
      mode: 'immediate',
      text,
    });
    await tell({ ...event, reportedAt: 1_000 }, 1_000);
    expect(wakes()).toBe(1);
    expect(held()).toBe(0);
  });

  test('a hold that could not be saved fails the tell and is saved when raised again', async () => {
    mailbox.db.exec('ALTER TABLE job_queue RENAME TO job_queue_away');
    await expect(tell(step(), 1_000)).rejects.toThrow('no such table: job_queue');
    mailbox.db.exec('ALTER TABLE job_queue_away RENAME TO job_queue');
    expect(wakes()).toBe(0);
    expect(await tell(step(), 1_000)).toMatchObject({ told: 3, step: 0 });
    expect(held()).toBe(1);
  });

  test.each(['queued', 'materialized'])(
    'a %s legacy runner notice stays delivered once',
    async (state) => {
      const sessionId = 'neo:previous-root';
      const messageUuid = 'legacy-runner-notice';
      const text = 'Finished worker needs release.';
      if (state === 'queued') {
        const address = renderAddress({ kind: 'session', sessionId });
        expect(
          await handoffPromptToMailbox({
            to: address,
            origin: address,
            deliveryMode: 'immediate',
            messageUuid,
            message: { type: 'user', parent_tool_use_id: null, message: { content: text } },
            jobQueue: mailbox.jobQueue,
          })
        ).toMatchObject({ kind: 'enqueued' });
      } else {
        mailbox.db
          .prepare(
            "INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, sdk_uuid) VALUES (?, ?, 'user', '{}', '2026-01-01', ?)"
          )
          .run('old-delivery', sessionId, messageUuid);
      }
      const event = step({
        kind: 'todo.worker_release',
        legacyDelivery: { sessionId, messageUuid },
        facts: { text },
      });
      await tell(event, 1_000);
      expect(held()).toBe(0);
      const fresh = { ...event, legacyDelivery: { sessionId, messageUuid: 'another-worker' } };
      await tell(fresh, 2_000);
      await tell({ ...fresh, since: 3_000 }, 3_000);
      expect(
        mailbox.jobsByQueue('neo_notes').map((job) => JSON.parse(job.payload).messageUuid)
      ).toEqual(['another-worker']);
    }
  );
});
