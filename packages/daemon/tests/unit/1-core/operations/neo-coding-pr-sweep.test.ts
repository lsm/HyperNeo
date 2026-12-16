import { createNeoPackPreferencesTable } from '../../../../src/storage/schema/m426-neo-pack-preferences.ts';
import { describe, expect, test } from 'bun:test';
import {
  CodingPrSweepRepository,
  codingFindingsText,
  sweepCodingPrs,
} from '../../../../src/lib/neo/packs/coding/pr-sweep.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { CODING_ATTENTION_KINDS } from '../../../../src/lib/neo/packs/coding/attention.ts';
import type { NeoAttentionEvent } from '../../../../src/lib/neo/attention/decide.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { neoAttentionNotes } from '../../helpers/neo-attention-notes.ts';
import { planCodingPrEvent } from '../../../../src/lib/neo/packs/coding/pr-events.ts';
import { CodingPrLedgerRepository } from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { saveNeoPackPreference } from '../../../../src/lib/neo/preferences.ts';
import { SendWorkInputSchema } from '../../../../src/lib/drivers/work-operations.ts';
import {
  CODING_PR_ADRIFT,
  codingPrAdriftCardId,
} from '../../../../src/lib/neo/packs/coding/pr-adrift-card.ts';
import { codingPrAdriftCards } from '../../../../src/lib/neo/packs/coding/pr-adrift-write.ts';
import type { CodingReminderState } from '../../../../src/lib/neo/packs/coding/pr-reminder.ts';
import { codingSystemCards } from '../../../../src/lib/neo/packs/coding/system-cards.ts';
import { neoSystemCardCodes } from '../../../../src/lib/neo/system-cards.ts';

const MIN = 60_000;
const owner = { adapter: 'claude-desktop', id: 'worker-1' };

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createNeoPackPreferencesTable(db);
  createCodingPackTables(db);
  const insert = (number: number, state: string, ownerRef: unknown = owner) =>
    db
      .prepare(
        `INSERT INTO pack_coding_pr_ledger (repo, number, title, branch, head, state, state_since, owner, read_at)
         VALUES ('lsm/hyperneo', ?, 'Fix login', 'b', 'abc1234def', ?, 0, ?, 0)`
      )
      .run(number, state, ownerRef ? JSON.stringify(ownerRef) : null);
  const told: { ref: unknown; key: string; text: string; findings?: readonly string[] }[] = [];
  const woken: { kind: string; subject: string; text: string }[] = [];
  let reachable = true;
  const attend = async (event: NeoAttentionEvent) => {
    woken.push({ kind: event.kind, subject: event.subject.id, text: String(event.facts.text) });
    return true;
  };
  const deps = {
    host: 'github.com',
    tell: async (
      ref: unknown,
      key: string,
      text: string,
      _pr?: string,
      findings?: readonly string[]
    ) => {
      if (!reachable) return false;
      told.push({ ref, key, text, ...(findings?.length ? { findings } : {}) });
      return true;
    },
    attend,
  };
  const repo = new CodingPrSweepRepository(db);
  const at = async (minutes: number) => {
    db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ?').run(minutes * MIN);
    await sweepCodingPrs(repo, deps, minutes * MIN);
  };
  return {
    db,
    insert,
    told,
    woken,
    attend,
    at,
    unreachable: () => {
      reachable = false;
    },
    reachableAgain: () => {
      reachable = true;
    },
  };
}

describe('PR sweep ladder', () => {
  test('an idle approved PR tells its owner at 20 and 40 minutes, then wakes Neo once', async () => {
    const { insert, told, woken, at, db } = setup();
    insert(7, 'approved_green');
    for (const minutes of [19, 20, 25, 39, 40, 45, 59, 60, 65, 120]) await at(minutes);
    expect(told.map((item) => item.key)).toEqual([
      'neo-pr-sweep:lsm/hyperneo#7:abc1234def:approved_green:1',
      'neo-pr-sweep:lsm/hyperneo#7:abc1234def:approved_green:2',
    ]);
    expect(told[0]).toMatchObject({ ref: owner });
    expect(told[0].text).toBe(
      'lsm/hyperneo#7 "Fix login" has been approved and green for 20 min on head abc1234. Complete all required merge gates, re-read the head, then squash-merge manually with --match-head-commit and the full approved head SHA.'
    );
    expect(woken).toHaveLength(1);
    expect(woken[0].text).toBe(
      'PR sweep: https://github.com/lsm/hyperneo/pull/7 "Fix login" has been approved and green since 1970-01-01T00:00:00.000Z on head abc1234, and its owner claude-desktop:worker-1 could not be reached or has made no progress. Reassign it to a free session. If its owner is gone, complete the required merge gates before a SHA-pinned manual merge.'
    );
    db.close();
  });

  test('an escalation told before its ledger mark was written is not told again', async () => {
    const { insert, db } = setup();
    const notes = neoAttentionNotes(
      db,
      new NeoAskTodoRepository(db),
      () => {},
      CODING_ATTENTION_KINDS
    );
    insert(7, 'approved_green');
    for (const minutes of [60, 65]) {
      db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ?, nudges = 0').run(minutes * MIN);
      await sweepCodingPrs(
        new CodingPrSweepRepository(db),
        {
          host: 'github.com',
          tell: async () => true,
          attend: async (event) => 'told' in (await notes.attend(event)),
        },
        minutes * MIN
      );
    }
    expect(notes.stuck()).toEqual([expect.stringContaining('has made no progress')]);
    db.close();
  });

  test('an unreachable owner whose escalation mark was lost is not told again on later rungs', async () => {
    const { insert, db } = setup();
    const notes = neoAttentionNotes(
      db,
      new NeoAskTodoRepository(db),
      () => {},
      CODING_ATTENTION_KINDS
    );
    insert(7, 'dirty');
    for (const minutes of [20, 40, 60]) {
      db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ?, nudges = 0').run(minutes * MIN);
      await sweepCodingPrs(
        new CodingPrSweepRepository(db),
        {
          host: 'github.com',
          tell: async () => false,
          attend: async (event) => 'told' in (await notes.attend(event)),
        },
        minutes * MIN
      );
    }
    expect(notes.stuck()).toEqual([
      expect.stringContaining('could not be reached or has made no progress'),
    ]);
    db.close();
  });

  test('a first observation after 60 minutes does not claim reminders were sent', async () => {
    const { insert, told, woken, at, db } = setup();
    insert(7, 'approved_green');
    await at(60);
    expect(told).toEqual([]);
    expect(woken).toHaveLength(1);
    expect(woken[0].text).not.toContain('was reminded');
    db.close();
  });

  test('progress resets the clock and the count', async () => {
    const { insert, told, at, db } = setup();
    insert(7, 'failing');
    await at(20);
    expect(told).toHaveLength(1);
    db.prepare(
      "UPDATE pack_coding_pr_ledger SET state = 'changes_requested', state_since = ?, nudges = 0"
    ).run(35 * MIN);
    await at(54);
    expect(told).toHaveLength(1);
    await at(55);
    expect(told.map((item) => item.key.split(':').slice(-2).join(':'))).toEqual([
      'failing:1',
      'changes_requested:1',
    ]);
    db.close();
  });

  test('an unowned, draft or stale-read PR is never nudged', async () => {
    const { insert, told, woken, attend, db } = setup();
    insert(1, 'approved_green', null);
    insert(2, 'draft');
    insert(3, 'approved_green');
    await sweepCodingPrs(
      new CodingPrSweepRepository(db),
      {
        tell: async () => {
          told.push({ ref: null, key: 'x', text: 'x' });
          return true;
        },
        host: 'github.com',
        attend,
      },
      300 * MIN
    );
    expect(told).toEqual([]);
    expect(woken).toEqual([]);
    db.close();
  });

  test('an owner that could not be reached is reminded again at the next step', async () => {
    const { insert, told, woken, at, unreachable, reachableAgain, db } = setup();
    insert(7, 'dirty');
    unreachable();
    await at(20);
    expect(told).toEqual([]);
    expect(woken).toHaveLength(1);
    expect(woken[0].text).toContain('could not be reached');
    reachableAgain();
    await at(39);
    expect(told).toEqual([]);
    await at(40);
    expect(told.map((item) => item.key)).toEqual([
      'neo-pr-sweep:lsm/hyperneo#7:abc1234def:dirty:2',
    ]);
    expect(woken).toHaveLength(1);
    db.close();
  });
});

describe('sweepCodingPrs', () => {
  test('a throwing delivery counts as unreachable and the next rows still get their reminders', async () => {
    const { insert, told, woken, attend, db } = setup();
    insert(1, 'approved_green', { adapter: 'hyperneo', id: 'broken' });
    insert(2, 'approved_green');
    db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ?').run(20 * MIN);
    await sweepCodingPrs(
      new CodingPrSweepRepository(db),
      {
        tell: async (ref, key, text) => {
          if ((ref as { id: string }).id === 'broken') throw new Error('mailbox rejected');
          told.push({ ref, key, text });
          return true;
        },
        host: 'github.com',
        attend,
      },
      20 * MIN
    );
    expect(told.map((item) => item.key)).toEqual([
      'neo-pr-sweep:lsm/hyperneo#2:abc1234def:approved_green:1',
    ]);
    expect(woken.map((item) => item.text)).toEqual([
      expect.stringContaining('lsm/hyperneo/pull/1 '),
    ]);
    db.close();
  });
});

describe('a pull request that waits past the limit of its state', () => {
  const HOUR = 60 * MIN;
  const save = (db: Database, key: string, value: unknown, repo?: string) =>
    saveNeoPackPreference(
      db,
      'coding',
      repo ? { kind: 'repo', key: repo } : { kind: 'global', key: '' },
      key,
      value,
      0
    );

  test.each([
    ['waiting_ci', 45, 'waiting for CI for 45 min'],
    ['approved_pending', 45, 'approved with CI still pending for 45 min'],
    ['waiting_cross_review', 60, 'waiting for a cross-model review for 1 h'],
    ['waiting_human', 24 * 60, 'waiting for human review or sign-off for 1 d 0 h'],
  ])('%s tells Neo once at %i minutes, with the link', async (state, limit, waits) => {
    const { insert, told, woken, at, db } = setup();
    runMigrations(db, () => {});
    insert(11, state);
    await at(limit - 1);
    expect(woken).toEqual([]);
    for (const minutes of [limit, limit + 5, limit * 4]) await at(minutes);
    expect(told).toEqual([]);
    expect(woken).toEqual([
      {
        kind: 'coding.pr_sweep',
        subject: 'https://github.com/lsm/hyperneo/pull/11@abc1234def',
        text: expect.stringContaining(
          `https://github.com/lsm/hyperneo/pull/11 "Fix login" has been ${waits}`
        ),
      },
    ]);
    db.close();
  });

  test.each(['changes_requested', 'failing', 'dirty'])(
    '%s reminds the owner at 20 minutes, not Neo',
    async (state) => {
      const { insert, told, woken, at, db } = setup();
      insert(11, state);
      await at(19);
      expect(told).toEqual([]);
      await at(20);
      expect(told).toHaveLength(1);
      expect(woken).toEqual([]);
      db.close();
    }
  );

  test.each(['waiting_review', 'draft', 'unreviewed', 'merged', 'closed'])(
    '%s is never told by the sweep',
    async (state) => {
      const { insert, told, woken, at, db } = setup();
      insert(11, state);
      await at(30 * 24 * 60);
      expect([told, woken]).toEqual([[], []]);
      db.close();
    }
  );

  test('a pull request the daemon merges is not its owner’s turn once approved and green', async () => {
    const { insert, told, woken, at, db } = setup();
    save(db, 'mergeBy', 'daemon', 'lsm/hyperneo');
    insert(11, 'approved_green');
    await at(300);
    expect([told, woken]).toEqual([[], []]);
    db.close();
  });

  test('a repository limit wins over the global one, for every rung of the owner’s reminders', async () => {
    const { insert, told, woken, at, db } = setup();
    save(db, 'wait.ci', 10);
    save(db, 'wait.ci', 90, 'lsm/hyperneo');
    save(db, 'wait.author', 30, 'LSM/HyperNeo');
    insert(11, 'waiting_ci');
    insert(12, 'dirty');
    await at(29);
    expect([told, woken]).toEqual([[], []]);
    await at(30);
    await at(60);
    expect(told.map((item) => item.key.split(':').slice(-2).join(':'))).toEqual([
      'dirty:1',
      'dirty:2',
    ]);
    await at(89);
    expect(woken).toEqual([]);
    await at(90);
    expect(woken.map((item) => item.subject)).toEqual([
      'https://github.com/lsm/hyperneo/pull/11@abc1234def',
      'https://github.com/lsm/hyperneo/pull/12@abc1234def',
    ]);
    db.close();
  });

  test('a head that returns to waiting for the human is not told twice, a new head is', async () => {
    const { insert, woken, at, db } = setup();
    runMigrations(db, () => {});
    insert(11, 'waiting_human');
    await at(24 * 60);
    db.prepare('UPDATE pack_coding_pr_ledger SET state_since = ?, nudges = 0').run(25 * HOUR);
    await at(50 * 60);
    expect(woken).toHaveLength(1);
    db.prepare('UPDATE pack_coding_pr_ledger SET head = ?, nudges = 0').run('def5678abc');
    await at(50 * 60);
    expect(woken.map((item) => item.subject.split('@')[1])).toEqual(['abc1234def', 'def5678abc']);
    db.close();
  });

  test('a pull request handed to the human after a CI notice still reaches Neo after a day', async () => {
    const { insert, woken, at, db } = setup();
    runMigrations(db, () => {});
    insert(11, 'waiting_ci');
    await at(45);
    expect(woken).toHaveLength(1);
    new CodingPrLedgerRepository(db).holdForHuman('lsm/hyperneo', 11, 'abc1234def', HOUR);
    await at(25 * 60 - 1);
    expect(woken).toHaveLength(1);
    for (const minutes of [25 * 60, 26 * 60]) await at(minutes);
    expect(woken).toHaveLength(2);
    expect(woken[1].text).toContain('waiting for human review or sign-off for 1 d 0 h');
    db.close();
  });

  test('a pull request without an owner is told only while it waits for a cross-model review', async () => {
    const { insert, told, woken, at, db } = setup();
    insert(10, 'waiting_cross_review', null);
    insert(11, 'waiting_human', null);
    insert(12, 'waiting_ci', null);
    await at(48 * 60);
    expect(told).toEqual([]);
    expect(woken.map((item) => item.subject)).toEqual([
      'https://github.com/lsm/hyperneo/pull/10@abc1234def',
    ]);
    db.close();
  });
});

describe('sweepCodingPrs failed cross-model review', () => {
  test('the author is reminded with the review findings, and Neo is not asked for another reviewer', async () => {
    const { insert, told, woken, at, db } = setup();
    insert(11, 'changes_requested');
    const url = 'https://github.com/lsm/hyperneo/pull/11';
    db.prepare('INSERT INTO pack_coding_stage_heads (url, head, observed_at) VALUES (?, ?, 0)').run(
      url,
      'abc1234def'
    );
    db.prepare(
      'INSERT INTO pack_coding_stage_facts (url, head, stage, fact_json) VALUES (?, ?, ?, ?)'
    ).run(
      url,
      'abc1234def',
      'review',
      JSON.stringify({
        url,
        head: 'abc1234def',
        stage: 'review',
        actor: { kind: 'agent', id: 'reviewer', model: 'gpt-6.1-sol', harness: 'Codex' },
        verdict: 'fail',
        acceptanceContract: 'contract',
        evidence: ['P1 the retry loop never stops.'],
      })
    );
    await at(20);
    expect(told).toEqual([
      {
        ref: owner,
        key: 'neo-pr-sweep:lsm/hyperneo#11:abc1234def:changes_requested:review:1',
        text: 'lsm/hyperneo#11 "Fix login" has been waiting on requested changes for 20 min on head abc1234. Address the review and push.',
        findings: ['P1 the retry loop never stops.'],
      },
    ]);
    expect(woken).toEqual([]);
    db.close();
  });
});

describe('PR delivery keys', () => {
  test('a long repository name still gives keys the send accepts, one per head, state, review and rung', async () => {
    const { db, told, at } = setup();
    const repo = `${'o'.repeat(39)}/${'r'.repeat(78)}`;
    const head = 'f'.repeat(40);
    const url = `https://github.com/${repo}/pull/123`;
    db.prepare(
      `INSERT INTO pack_coding_pr_ledger (repo, number, title, branch, head, state, state_since, owner, read_at)
       VALUES (?, 123, 'Fix login', 'b', ?, 'changes_requested', 0, ?, 0)`
    ).run(repo, head, JSON.stringify(owner));
    db.prepare('INSERT INTO pack_coding_stage_heads (url, head, observed_at) VALUES (?, ?, 0)').run(
      url,
      head
    );
    db.prepare(
      'INSERT INTO pack_coding_stage_facts (url, head, stage, fact_json) VALUES (?, ?, ?, ?)'
    ).run(
      url,
      head,
      'review',
      JSON.stringify({
        url,
        head,
        stage: 'review',
        actor: { kind: 'agent', id: 'reviewer', model: 'gpt-6.1-sol', harness: 'Codex' },
        verdict: 'fail',
        acceptanceContract: 'contract',
        evidence: ['P1 the retry loop never stops.'],
      })
    );
    await at(20);
    await at(40);
    const row = {
      repo,
      number: 123,
      title: 'Fix login',
      branch: 'b',
      head,
      closedAt: null,
      from: 'waiting_cross_review' as const,
    };
    const keys = [
      ...told.map((item) => item.key),
      planCodingPrEvent({ ...row, state: 'changes_requested', findings: ['P1'] })!.key,
      planCodingPrEvent({ ...row, state: 'changes_requested' })!.key,
      planCodingPrEvent({ ...row, head: 'e'.repeat(40), state: 'changes_requested' })!.key,
      planCodingPrEvent({ ...row, state: 'failing' })!.key,
    ];
    expect(told).toHaveLength(2);
    for (const key of keys)
      expect(SendWorkInputSchema.shape.idempotencyKey.safeParse(key).success).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
    db.close();
  });

  test('a merged or closed PR is announced without review findings', () => {
    for (const state of ['merged', 'closed'] as const) {
      const event = planCodingPrEvent({
        repo: 'lsm/hyperneo',
        number: 1,
        title: 'Fix login',
        branch: 'b',
        head: 'abc1234def',
        state,
        closedAt: 1,
        findings: ['P1 the retry loop never stops.'],
        from: 'changes_requested',
      });
      expect(event).toEqual({
        key: `neo-pr-event:lsm/hyperneo#1:abc1234def:${state}`,
        text: expect.stringMatching(/^lsm\/hyperneo#1 "Fix login" was /),
      });
    }
  });
});

describe('sweepCodingPrs acknowledgement after a late review fail', () => {
  test.each([
    ['reminder', 0, 20],
    ['escalation', 2, 60],
  ] as const)(
    'a review fail recorded while its %s is in flight keeps the fresh reminders',
    async (_kind, nudges, minutes) => {
      const { db, insert } = setup();
      insert(12, 'changes_requested');
      const now = minutes * MIN;
      db.prepare('UPDATE pack_coding_pr_ledger SET nudges = ?, read_at = ?').run(nudges, now);
      const url = 'https://github.com/lsm/hyperneo/pull/12';
      db.prepare(
        'INSERT INTO pack_coding_stage_heads (url, head, observed_at) VALUES (?, ?, 0)'
      ).run(url, 'abc1234def');
      const recordFail = () =>
        new CodingPrLedgerRepository(db).recordStage(
          {
            url,
            head: 'abc1234def',
            stage: 'review',
            actor: { kind: 'agent', id: 'reviewer', model: 'gpt-6.1-sol', harness: 'Codex' },
            verdict: 'fail',
            acceptanceContract: 'contract',
            evidence: ['P1 the retry loop never stops.'],
          },
          now
        );
      const repo = new CodingPrSweepRepository(db);
      await sweepCodingPrs(
        repo,
        {
          host: 'github.com',
          tell: async () => recordFail(),
          attend: async () => recordFail(),
        },
        now
      );
      expect(repo.rows().map((row) => [row.nudges, row.stateSince, row.findings])).toEqual([
        [0, now, ['P1 the retry loop never stops.']],
      ]);
      const told: string[] = [];
      db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ?').run(now + 20 * MIN);
      await sweepCodingPrs(
        repo,
        {
          host: 'github.com',
          tell: async (_ref, key) => {
            told.push(key);
            return true;
          },
          attend: async () => true,
        },
        now + 20 * MIN
      );
      expect(told).toEqual(['neo-pr-sweep:lsm/hyperneo#12:abc1234def:changes_requested:review:1']);
      db.close();
    }
  );
});

describe('codingFindingsText', () => {
  test('a truncated report never splits a character in two', () => {
    const findings = ['\u{1F600}'.repeat(40)];
    const full = codingFindingsText(findings);
    const truncated = codingFindingsText(findings, full.length - 1);
    expect(truncated.length).toBeLessThan(full.length);
    for (let budget = 80; budget < full.length; budget++)
      expect(codingFindingsText(findings, budget).isWellFormed()).toBe(true);
    expect(truncated.isWellFormed()).toBe(true);
  });
});

describe('CodingPrLedgerRepository.recordStage', () => {
  test('a failed ledger refresh leaves no review fail recorded, so a retry refreshes it', () => {
    const { db, insert } = setup();
    insert(12, 'changes_requested');
    const url = 'https://github.com/lsm/hyperneo/pull/12';
    db.prepare('INSERT INTO pack_coding_stage_heads (url, head, observed_at) VALUES (?, ?, 0)').run(
      url,
      'abc1234def'
    );
    db.exec(
      "CREATE TRIGGER fail_refresh BEFORE UPDATE ON pack_coding_pr_ledger BEGIN SELECT RAISE(ABORT, 'busy'); END"
    );
    const ledger = new CodingPrLedgerRepository(db);
    const fail = () =>
      ledger.recordStage(
        {
          url,
          head: 'abc1234def',
          stage: 'review',
          actor: { kind: 'agent', id: 'reviewer', model: 'gpt-6.1-sol', harness: 'Codex' },
          verdict: 'fail',
          acceptanceContract: 'contract',
          evidence: ['P1 the retry loop never stops.'],
        },
        500
      );
    expect(fail).toThrow('busy');
    db.exec('DROP TRIGGER fail_refresh');
    expect(fail()).toBe(true);
    expect(
      db.prepare('SELECT state_since AS since FROM pack_coding_pr_ledger WHERE number = 12').get()
    ).toEqual({ since: 500 });
    db.close();
  });
});

describe('one caretaker per pull request', () => {
  function adrift() {
    const f = setup();
    const notes = neoAttentionNotes(
      f.db,
      new NeoAskTodoRepository(f.db),
      () => {},
      CODING_ATTENTION_KINDS
    );
    const tells: unknown[] = [];
    const sweep = async (minutes: number) => {
      f.db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ?').run(minutes * MIN);
      await sweepCodingPrs(
        new CodingPrSweepRepository(f.db),
        {
          host: 'github.com',
          tell: async (ref) => (tells.push(ref), true),
          attend: async (event) => 'told' in (await notes.attend(event)),
          neoSessionId: () => 'neo',
        },
        minutes * MIN
      );
    };
    const reminders = () => notes.progress().filter((text) => text.includes('PR adrift'));
    const since = () =>
      (f.db.prepare('SELECT adrift_since AS at FROM pack_coding_pr_ledger').get() as { at: number })
        .at;
    f.db.prepare('UPDATE pack_coding_pr_ledger SET author_is_bot = 0').run();
    return { ...f, sweep, reminders, since, tells };
  }

  test('a conflict nobody owns is adrift past its limit, and Neo gets one reminder while it waits', async () => {
    const f = adrift();
    f.insert(7, 'dirty', null);
    f.db.prepare('UPDATE pack_coding_pr_ledger SET author_is_bot = 0').run();
    await f.sweep(19);
    expect(f.reminders()).toEqual([]);
    await f.sweep(20);
    await f.sweep(30);
    expect(f.reminders()).toEqual([expect.stringContaining('nobody is looking after it')]);
    expect(f.reminders()[0]).toContain('reminder 1');
    expect(f.since()).toBe(20 * MIN);
    expect(f.tells).toEqual([]);
  });

  test('a new state or head does not end the episode while nobody has it', async () => {
    const f = adrift();
    f.insert(7, 'dirty', null);
    f.db.prepare('UPDATE pack_coding_pr_ledger SET author_is_bot = 0').run();
    await f.sweep(20);
    f.db.prepare("UPDATE pack_coding_pr_ledger SET state = 'waiting_ci', head = 'n'").run();
    await f.sweep(21);
    expect(f.since()).toBe(20 * MIN);
  });

  test('an archived owner waiting for review is adrift, and its session is not told', async () => {
    const f = adrift();
    f.insert(7, 'waiting_review');
    f.db
      .prepare(
        `INSERT INTO work_sessions (adapter, id, name, status, archived, updated_at)
         VALUES ('claude-desktop', 'worker-1', 'w', 'idle', 1, 0)`
      )
      .run();
    await f.sweep(120);
    expect(f.reminders()).toEqual([expect.stringContaining('nobody is looking after it')]);
    expect(f.tells).toEqual([]);
  });

  test('an open owner whose review wait passes its limit is adrift until the wait ends', async () => {
    const f = adrift();
    f.insert(7, 'waiting_review');
    await f.sweep(119);
    expect(f.since()).toBeNull();
    await f.sweep(120);
    expect(f.reminders()).toEqual([expect.stringContaining('is not moving it on')]);
    f.db
      .prepare("UPDATE pack_coding_pr_ledger SET state = 'waiting_ci', state_since = ?")
      .run(121 * MIN);
    await f.sweep(121);
    expect(f.since()).toBeNull();
  });

  test('a pull request an open todo names is not adrift', async () => {
    const f = adrift();
    f.insert(7, 'dirty', null);
    f.db.prepare('UPDATE pack_coding_pr_ledger SET author_is_bot = 0').run();
    const store = new NeoAskTodoRepository(f.db);
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Work',
      request: 'Work',
      createdAt: 1,
    });
    store.addTodo(
      'todo',
      'ask',
      {
        title: 'Work',
        doneWhen: 'Merged',
        check: {
          pack: 'coding',
          kind: 'pr_merged',
          params: { url: 'https://github.com/lsm/hyperneo/pull/7' },
        },
        instruction: 'Go',
        named: null,
      },
      1
    );
    await f.sweep(60);
    expect(f.since()).toBeNull();
    expect(f.reminders()).toEqual([]);
  });

  test('a human wait still gets its single reminder when the owner is archived or missing', async () => {
    const f = adrift();
    f.insert(7, 'waiting_human');
    f.insert(8, 'waiting_human', null);
    f.db.prepare('UPDATE pack_coding_pr_ledger SET author_is_bot = 0').run();
    f.db
      .prepare(
        `INSERT INTO work_sessions (adapter, id, name, status, archived, updated_at)
         VALUES ('claude-desktop', 'worker-1', 'w', 'idle', 1, 0)`
      )
      .run();
    await f.sweep(24 * 60);
    await f.sweep(25 * 60);
    expect(f.tells).toEqual([]);
    expect(f.reminders()).toEqual([]);
    expect(
      f.db.prepare("SELECT count(*) AS n FROM job_queue WHERE queue = 'neo_notes'").get()
    ).toEqual({ n: 2 });
  });

  test('a todo naming the pull request on the configured GitHub host claims it', async () => {
    const host = process.env.GH_HOST;
    process.env.GH_HOST = 'github.example.com';
    try {
      const f = adrift();
      f.insert(7, 'dirty', null);
      f.db.prepare('UPDATE pack_coding_pr_ledger SET author_is_bot = 0').run();
      const store = new NeoAskTodoRepository(f.db);
      store.openMatter({
        id: 'ask',
        projectId: null,
        sessionId: 'neo',
        originMessageId: null,
        title: 'Work',
        request: 'Work',
        createdAt: 1,
      });
      store.addTodo(
        'todo',
        'ask',
        {
          title: 'Work',
          doneWhen: 'Merged',
          check: {
            pack: 'coding',
            kind: 'pr_merged',
            params: { url: 'https://github.example.com/lsm/hyperneo/pull/7' },
          },
          instruction: 'Go',
          named: null,
        },
        1
      );
      await f.sweep(60);
      expect(f.since()).toBeNull();
    } finally {
      if (host === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = host;
    }
  });

  test('a bot pull request or a stale read is never adrift', async () => {
    const f = adrift();
    f.insert(7, 'dirty', null);
    f.db.prepare('UPDATE pack_coding_pr_ledger SET author_is_bot = 1').run();
    await f.sweep(60);
    f.insert(8, 'dirty', null);
    f.db.prepare('UPDATE pack_coding_pr_ledger SET author_is_bot = 0 WHERE number = 8').run();
    f.db.prepare('UPDATE pack_coding_pr_ledger SET read_at = 0').run();
    await sweepCodingPrs(
      new CodingPrSweepRepository(f.db),
      { host: 'github.com', tell: async () => true, attend: f.attend, neoSessionId: () => 'neo' },
      60 * MIN
    );
    expect(f.reminders()).toEqual([]);
    expect(f.woken).toEqual([]);
  });
});

describe('the adrift card', () => {
  const URL = 'https://github.com/lsm/hyperneo/pull/7';
  const HOUR = 60 * MIN;
  function carded() {
    const f = setup();
    const store = new NeoAskTodoRepository(f.db);
    let states: CodingReminderState[] = [];
    class Repo extends CodingPrSweepRepository {
      override reminderStatesLater() {
        return Promise.resolve(states);
      }
    }
    const notes: string[] = [];
    const sweep = async (minutes: number) => {
      f.db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ?').run(minutes * MIN);
      await sweepCodingPrs(
        new Repo(f.db),
        {
          host: 'github.com',
          tell: async () => true,
          attend: async (event) => (notes.push(String(event.facts.text)), true),
          neoSessionId: () => 'neo',
          cards: codingPrAdriftCards(f.db),
        },
        minutes * MIN
      );
    };
    f.insert(7, 'dirty', null);
    f.db.prepare('UPDATE pack_coding_pr_ledger SET author_is_bot = 0').run();
    const since = () =>
      (f.db.prepare('SELECT adrift_since AS at FROM pack_coding_pr_ledger').get() as { at: number })
        .at;
    const cards = () =>
      f.db
        .prepare('SELECT id, state, session_id AS sessionId FROM neo_questions WHERE cause = ?')
        .all(CODING_PR_ADRIFT) as {
        id: string;
        state: string;
        sessionId: string;
      }[];
    const due = async (overlap = false) => {
      await sweep(20);
      states = [
        { state: 'got', at: 0 },
        { state: 'got', at: 2 * HOUR },
        { state: 'got', at: 6 * HOUR },
      ];
      notes.length = 0;
      await Promise.all(overlap ? [sweep(25 * 60), sweep(25 * 60)] : [sweep(25 * 60)]);
      return store.getQuestion(codingPrAdriftCardId(URL, 20 * MIN))!;
    };
    return { ...f, store, sweep, since, cards, notes, due };
  }

  test('overlapping sweeps open one card for the same episode', async () => {
    const f = carded();
    await f.due(true);
    expect(f.cards()).toHaveLength(1);
  });

  test('a day after the third reminder the human gets one card with language codes, and Neo is not told again', async () => {
    const f = carded();
    const card = await f.due();
    expect(card).toMatchObject({
      sessionId: 'neo',
      state: 'open',
      options: ['Let Neo find a worker', 'Close it', 'Leave it'],
    });
    expect(card.text).toContain(URL);
    expect(neoSystemCardCodes(card, [], [{ systemCards: codingSystemCards }])).toEqual({
      textCodes: [{ code: 'question.prAdrift', params: { url: URL, title: 'Fix login' } }],
      optionCodes: ['Find', 'Close', 'Leave'].map((name) => ({
        code: `question.prAdrift${name}`,
        params: {},
      })),
    });
    await f.sweep(30 * 60);
    expect(f.cards()).toHaveLength(1);
    expect(f.notes).toEqual([]);
  });

  test('no card opens while Neo has its own open card about the pull request', async () => {
    const f = carded();
    f.store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Work',
      request: 'Work',
      createdAt: 1,
    });
    f.store.askQuestion(
      'mine',
      'ask',
      {
        text: 'Merge it?',
        kind: 'choice',
        options: ['Yes'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: [],
        retireWhen: {
          pack: 'coding',
          kind: 'pr_merged',
          params: { urls: [URL] },
        },
      },
      1
    );
    await f.due();
    expect(f.cards()).toEqual([]);
  });

  test('the card retires when someone takes the pull request', async () => {
    const f = carded();
    await f.due();
    f.db
      .prepare('UPDATE pack_coding_pr_ledger SET owner = ?')
      .run(JSON.stringify({ adapter: 'claude-desktop', id: 'worker-1' }));
    await f.sweep(26 * 60);
    expect(f.cards().map(({ state }) => state)).toEqual(['retired']);
    expect(f.since()).toBeNull();
  });

  test('the card retires when the pull request closes', async () => {
    const f = carded();
    await f.due();
    f.db.prepare('UPDATE pack_coding_pr_ledger SET closed_at = 1').run();
    await f.sweep(26 * 60);
    expect(f.cards().map(({ state }) => state)).toEqual(['retired']);
    expect(f.since()).toBeNull();
    await f.sweep(27 * 60);
    expect(f.notes).toEqual([]);
  });

  test('"Leave it" stays quiet on that head; a new head starts a new episode', async () => {
    const f = carded();
    const card = await f.due();
    f.store.answerQuestion(card, ['Leave it'], 'button', 26 * HOUR);
    await f.sweep(27 * 60);
    await f.sweep(40 * 60);
    expect(f.notes).toEqual([]);
    expect(f.since()).toBe(20 * MIN);
    f.db.prepare("UPDATE pack_coding_pr_ledger SET head = 'fff0000aaa'").run();
    await f.sweep(41 * 60);
    expect(f.since()).toBe(41 * HOUR);
  });

  test('after any other answer nobody having it starts a new episode at the answer time', async () => {
    const f = carded();
    const card = await f.due();
    f.store.answerQuestion(card, ['Let Neo find a worker'], 'button', 26 * HOUR);
    await f.sweep(27 * 60);
    expect(f.since()).toBe(26 * HOUR);
  });
});
