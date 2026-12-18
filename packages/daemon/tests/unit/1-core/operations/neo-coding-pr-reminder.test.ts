import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activatePrompts } from '../../../../src/lib/agent/message-delivery-outbox.ts';
import { createMailboxDeliveryHandler } from '../../../../src/lib/mailbox/delivery.ts';
import type { NeoAttentionKind } from '../../../../src/lib/neo/attention/decide.ts';
import { planNeoRound } from '../../../../src/lib/neo/attention/round-plan.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import {
  CODING_PR_REMINDER_GAPS,
  planCodingPrCaretaker,
  planCodingReminder,
} from '../../../../src/lib/neo/packs/coding/pr-reminder.ts';
import { codingReminderStates } from '../../../../src/lib/neo/packs/coding/pr-reminder-worker.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { neoAttentionCommitRound } from '../../../../src/storage/repositories/neo-attention-round-write.ts';
import {
  NeoWakeQueueRepository,
  readHeldNeoNotes,
} from '../../../../src/storage/repositories/neo-wake-queue-repository.ts';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 1);
const SUBJECT = 'acme/widgets#7@1000';
const adrift: NeoAttentionKind = {
  id: 'coding.pr_adrift',
  decide: () => 2,
  render: ({ facts }) => String(facts.text),
};

describe('planCodingPrCaretaker', () => {
  it('names an open todo first, then an open owner, and Neo otherwise', () => {
    expect(planCodingPrCaretaker({ todoClaim: true, owner: { archived: true } })).toEqual({
      by: 'todo',
    });
    expect(planCodingPrCaretaker({ todoClaim: false, owner: { archived: false } })).toEqual({
      by: 'worker',
    });
    expect(planCodingPrCaretaker({ todoClaim: false, owner: { archived: true } })).toEqual({
      by: 'neo',
    });
    expect(planCodingPrCaretaker({ todoClaim: false, owner: null })).toEqual({ by: 'neo' });
  });
});

describe('planCodingReminder', () => {
  const got = (at: number) => ({ state: 'got' as const, at });
  const pr = CODING_PR_REMINDER_GAPS;

  it('counts only what Neo got and spaces the pull request schedule 2, 4 and 18 hours', () => {
    expect(planCodingReminder([], pr, 0)).toEqual({ send: 'reminder', identityText: '0' });
    expect(planCodingReminder([got(0)], pr, 2 * HOUR - 1)).toEqual({ send: null, at: 2 * HOUR });
    expect(planCodingReminder([got(0)], pr, 2 * HOUR)).toEqual({
      send: 'reminder',
      identityText: '1',
    });
    expect(planCodingReminder([got(0), got(3 * HOUR)], pr, 7 * HOUR)).toEqual({
      send: 'reminder',
      identityText: '2',
    });
    const three = [got(0), got(3 * HOUR), got(8 * HOUR)];
    expect(planCodingReminder(three, pr, 26 * HOUR - 1)).toEqual({ send: null, at: 26 * HOUR });
    expect(planCodingReminder(three, pr, 26 * HOUR)).toEqual({ send: 'card' });
  });

  it('sends nothing while one waits and retries a lost one as a new event', () => {
    expect(planCodingReminder([got(0), { state: 'waiting' }], pr, 99 * HOUR)).toEqual({
      send: null,
    });
    expect(planCodingReminder([{ state: 'lost' }], pr, 0)).toEqual({
      send: 'reminder',
      identityText: '1',
    });
    expect(planCodingReminder([{ state: 'lost' }, { state: 'lost' }], pr, 0)).toEqual({
      send: 'reminder',
      identityText: '2',
    });
    expect(planCodingReminder([got(0), { state: 'lost' }], pr, HOUR)).toEqual({
      send: null,
      at: 2 * HOUR,
    });
  });

  it('opens the card no sooner than a day after Neo got the first reminder', () => {
    const early = [got(2 * HOUR), got(3 * HOUR), got(7 * HOUR)];
    expect(planCodingReminder(early, pr, 25 * HOUR)).toEqual({ send: null, at: 26 * HOUR });
    expect(planCodingReminder(early, pr, 26 * HOUR)).toEqual({ send: 'card' });
  });

  it('runs the shorter issue schedule with the same rules', () => {
    const issue = [8 * HOUR, 16 * HOUR];
    expect(planCodingReminder([got(0)], issue, 8 * HOUR)).toMatchObject({ send: 'reminder' });
    expect(planCodingReminder([got(0), got(8 * HOUR)], issue, 24 * HOUR)).toEqual({
      send: 'card',
    });
  });
});

describe('coding pull request reminders through the Neo queue', () => {
  let db: Database;
  let gateway: DbGateway;
  let jobs: JobQueueRepository;
  let messages: SDKMessageRepository;
  let neo: string;
  let dir: string;

  function open() {
    db = new Database(join(dir, 'daemon.db'));
    createTables(db);
    runMigrations(db, () => {});
    gateway = new DbGateway(':memory:', db);
    bindGateway(db, gateway);
    jobs = new JobQueueRepository(db);
    messages = new SDKMessageRepository(db);
  }
  async function restart() {
    await gateway.close();
    db.close();
    open();
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    dir = mkdtempSync(join(tmpdir(), 'coding-reminder-'));
    open();
    for (const id of ['neo-1', 'neo-2'])
      db.prepare(
        `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
         VALUES (?, 'Neo', '2026-12-01', '2026-12-01', 'active', '{}', '{}')`
      ).run(id);
    neo = 'neo-1';
  });

  afterEach(async () => {
    vi.useRealTimers();
    await gateway.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const at = (hours: number) => {
    vi.setSystemTime(START + hours * HOUR);
    return START + hours * HOUR;
  };
  const tell = createNeoAttentionFor();
  function createNeoAttentionFor() {
    return (now: number, identityText: string) =>
      createNeoAttention({
        kinds: () => [adrift],
        read: () => ({ covered: false, latestReportAt: null }),
        hold: neoAttentionDelivery(db, () => neo).hold,
        dropped: () => {},
      })(
        {
          kind: adrift.id,
          subject: { type: 'pr', id: SUBJECT },
          since: 1000,
          identityText,
          facts: { text: `acme/widgets#7 has nobody (${identityText}).` },
        },
        now
      );
  }
  const states = () =>
    gateway.run(codingReminderStates, { kind: adrift.id, subject: SUBJECT, neoSessionId: neo });
  async function sweep(now: number) {
    const plan = planCodingReminder(await states(), CODING_PR_REMINDER_GAPS, now);
    if (plan.send === 'reminder') await tell(now, plan.identityText);
    return plan;
  }
  async function round(now: number, busy = false) {
    const held = readHeldNeoNotes(db, neo).map((row) => ({ ...row, covered: false }));
    const plan = planNeoRound(held, [], [], { busy, settled: true }, now + 10 * 60_000);
    await gateway.run(neoAttentionCommitRound, {
      sessionId: neo,
      now,
      deliveryMode: busy ? 'defer' : 'immediate',
      plan,
    });
    return plan.message?.uuid;
  }
  async function deliver() {
    const handler = createMailboxDeliveryHandler({
      jobQueue: jobs,
      db,
      sdkMessageRepo: messages,
      getSession: async () => ({}),
      isSessionArchived: () => false,
      prepareEntry: async (entry) =>
        new NeoWakeQueueRepository(db).prepare(entry, !!entry.message.neoWakeEvent),
    });
    for (const job of jobs.dequeue('mailbox', 10)) {
      const result = await handler(job);
      jobs.complete(job.id, result ?? undefined);
    }
  }
  async function take(uuid: string | undefined, sessionId = neo) {
    const messageUuids = [uuid ?? ''];
    if (messages.getUserSendStatus(sessionId, messageUuids[0]) === 'deferred')
      await activatePrompts({ db, jobQueue: jobs, sessionId, messageUuids, origin: 'chat' });
    return messages.markDeliveryConsumedByUuids(sessionId, messageUuids);
  }
  const held = () => readHeldNeoNotes(db, neo).length;

  it('counts the clock from when Neo took the reminder, not when a busy turn held it', async () => {
    await sweep(at(0));
    expect(await states()).toEqual([{ state: 'waiting' }]);
    const uuid = await round(at(1), true);
    await deliver();
    expect(await states()).toEqual([{ state: 'waiting' }]);
    await sweep(at(30));
    expect(held()).toBe(0);
    expect(jobs.listActiveByPayload('mailbox', { 'to.sessionId': neo })).toEqual([]);
    await take(uuid);
    expect(await states()).toEqual([{ state: 'got', at: at(30) }]);
    expect(await sweep(at(31))).toEqual({ send: null, at: START + 32 * HOUR });
    expect(await sweep(at(32))).toEqual({ send: 'reminder', identityText: '1' });
    expect(held()).toBe(1);
  });

  it('sends a failed round again and counts only the one Neo got', async () => {
    await sweep(at(0));
    const first = await round(at(0));
    await deliver();
    messages.markDeliveryFailedByUuid(neo, first ?? '');
    expect(await states()).toEqual([{ state: 'lost' }]);
    await restart();
    expect(await states()).toEqual([{ state: 'lost' }]);
    expect(await sweep(at(1))).toEqual({ send: 'reminder', identityText: '1' });
    await restart();
    expect(await sweep(at(1))).toEqual({ send: null });
    expect(held()).toBe(1);
    const second = await round(at(1));
    await restart();
    expect(await sweep(at(1))).toEqual({ send: null });
    await deliver();
    messages.markDeliveryFailedByUuid(neo, second ?? '');
    await restart();
    expect(await sweep(at(2))).toEqual({ send: 'reminder', identityText: '2' });
    await restart();
    expect(await sweep(at(2))).toEqual({ send: null });
    const third = await round(at(2));
    await deliver();
    await take(third);
    await restart();
    const now = at(3);
    expect(await sweep(now)).toEqual({ send: null, at: now - HOUR + 2 * HOUR });
  });

  it('sends a cancelled round again', async () => {
    await sweep(at(0));
    const uuid = await round(at(0), true);
    await deliver();
    const row = messages.findMessageIdByUuid(neo, uuid ?? '');
    expect(messages.deletePendingUserMessage(neo, row ?? '')).not.toBeNull();
    await restart();
    expect(await states()).toEqual([{ state: 'lost' }]);
    expect(await sweep(at(1))).toEqual({ send: 'reminder', identityText: '1' });
    await restart();
    expect(await sweep(at(1))).toEqual({ send: null });
    expect(held()).toBe(1);
    const retry = await round(at(1));
    await restart();
    await deliver();
    await take(retry);
    await restart();
    expect(await sweep(at(2))).toEqual({ send: null, at: START + 3 * HOUR });
  });

  it('sends again to a new Neo session and still counts a late delivery to the old one', async () => {
    await sweep(at(0));
    const old = await round(at(0), true);
    await deliver();
    neo = 'neo-2';
    await restart();
    expect(await states()).toEqual([{ state: 'lost' }]);
    expect(await sweep(at(1))).toEqual({ send: 'reminder', identityText: '1' });
    await restart();
    expect(await sweep(at(1))).toEqual({ send: null });
    expect(held()).toBe(1);
    const late = at(2);
    await take(old, 'neo-1');
    await restart();
    expect(await states()).toContainEqual({ state: 'got', at: late });
    expect(await sweep(at(2))).toEqual({ send: null });
    const fresh = await round(at(3));
    await restart();
    await deliver();
    await take(fresh);
    await restart();
    expect(await sweep(at(3))).toEqual({ send: null, at: START + 7 * HOUR });
  });

  it('a new adrift episode starts with no reminders', async () => {
    await sweep(at(0));
    await take(await round(at(0)).then(async (uuid) => (await deliver(), uuid)));
    expect(await states()).toEqual([{ state: 'got', at: at(0) }]);
    for (const subject of ['acme/widgets#7@2000', 'acme/widgets#7@10000'])
      expect(
        await gateway.run(codingReminderStates, { kind: adrift.id, subject, neoSessionId: neo })
      ).toEqual([]);
  });

  it('a held note for a session Neo left is lost', async () => {
    await sweep(at(0));
    neo = 'neo-2';
    expect(await states()).toEqual([{ state: 'lost' }]);
  });

  it('repeated sweeps and restarts at each point add one reminder and keep the clock', async () => {
    await sweep(at(0));
    await restart();
    await sweep(at(0));
    expect(held()).toBe(1);
    const uuid = await round(at(1), true);
    await restart();
    await sweep(at(1));
    await deliver();
    await restart();
    await sweep(at(2));
    expect(held()).toBe(0);
    expect(messages.findMessageIdByUuid(neo, uuid ?? '')).not.toBeNull();
    await take(uuid);
    await restart();
    expect(await sweep(at(3))).toEqual({ send: null, at: START + 4 * HOUR });
    expect(await sweep(at(3))).toEqual({ send: null, at: START + 4 * HOUR });
    expect(held()).toBe(0);
    expect(
      db
        .prepare("SELECT count(*) AS n FROM message_send_receipts WHERE key LIKE 'neo-note:%'")
        .get()
    ).toEqual({ n: 1 });
  });

  it('reaches the human card a day after Neo got the first reminder', async () => {
    let hour = 0;
    for (const gap of [0, 2, 4]) {
      hour += gap;
      expect(await sweep(at(hour))).toMatchObject({ send: 'reminder' });
      await take(await round(at(hour)).then(async (uuid) => (await deliver(), uuid)));
    }
    expect(await sweep(at(hour + 18) - 1)).toMatchObject({ send: null });
    expect(await sweep(at(hour + 18))).toEqual({ send: 'card' });
    expect(hour + 18).toBe(24);
  });

  it('writes being taken and its time in one transaction', async () => {
    await sweep(at(0));
    const uuid = await round(at(0));
    await deliver();
    const before = messages.getUserDeliveryReceipt(neo, uuid ?? '');
    db.exec(`CREATE TRIGGER refuse BEFORE UPDATE OF send_status ON sdk_messages
      WHEN NEW.send_status = 'consumed' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    at(5);
    await expect(take(uuid)).rejects.toThrow('refused');
    expect(messages.getUserDeliveryReceipt(neo, uuid ?? '')).toEqual(before);
    db.exec('DROP TRIGGER refuse');
    await take(uuid);
    expect(messages.getUserDeliveryReceipt(neo, uuid ?? '')).toEqual({
      status: 'consumed',
      timestamp: START + 5 * HOUR,
    });
  });

  it('adds adrift_since to an existing ledger', () => {
    const old = new Database(':memory:');
    old.exec(`CREATE TABLE pack_coding_pr_ledger (repo TEXT NOT NULL, number INTEGER NOT NULL,
      title TEXT NOT NULL, branch TEXT NOT NULL, head TEXT NOT NULL, state TEXT NOT NULL,
      state_since INTEGER NOT NULL, closed_at INTEGER, owner TEXT, nudges INTEGER NOT NULL DEFAULT 0,
      told_at INTEGER, read_at INTEGER NOT NULL, PRIMARY KEY (repo, number))`);
    createCodingPackTables(old, 0);
    const columns = old.prepare('PRAGMA table_info(pack_coding_pr_ledger)').all() as {
      name: string;
    }[];
    expect(columns.map(({ name }) => name)).toContain('adrift_since');
    old.close();
  });
});
