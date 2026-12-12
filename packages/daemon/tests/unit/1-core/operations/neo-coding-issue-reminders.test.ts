import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMailboxDeliveryHandler } from '../../../../src/lib/mailbox/delivery.ts';
import { planNeoRound } from '../../../../src/lib/neo/attention/round-plan.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import { Logger } from '../../../../src/lib/logger.ts';
import {
  createCodingQuotaReader,
  type LedgerQuotaRun,
} from '../../../../src/lib/neo/packs/coding/ledger-quota.ts';
import { CODING_ATTENTION_KINDS } from '../../../../src/lib/neo/packs/coding/attention.ts';
import {
  CODING_ISSUES_UNCLAIMED,
  codingIssueCards,
} from '../../../../src/lib/neo/packs/coding/issue-card.ts';
import { codingSystemCards } from '../../../../src/lib/neo/packs/coding/system-cards.ts';
import { neoSystemCardCodes } from '../../../../src/lib/neo/system-cards.ts';
import { neoQuestionAnsweredNote } from '../../../../src/lib/neo/question-operations.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import {
  sweepCodingUnclaimedIssues,
  type CodingIssueFacts,
} from '../../../../src/lib/neo/packs/coding/unclaimed-issues.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { neoAttentionCommitRound } from '../../../../src/storage/repositories/neo-attention-round-write.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import {
  NeoWakeQueueRepository,
  readHeldNeoNotes,
} from '../../../../src/storage/repositories/neo-wake-queue-repository.ts';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 1);
const REPO = 'acme/widgets';
const NEO = 'neo-1';
const issue = (number: number, extra: Partial<CodingIssueFacts> = {}): CodingIssueFacts => ({
  number,
  title: `Issue ${number}`,
  body: 'It breaks.\n\nAgent: claude-opus-5-5 (effort: high) via Claude',
  createdAt: START + HOUR,
  labels: [],
  parent: null,
  open: true,
  assigned: false,
  prOpen: false,
  ...extra,
});

describe('coding.unclaimed-issues', () => {
  let db: Database;
  let gateway: DbGateway;
  let dir: string;
  let issues: CodingIssueFacts[];
  let reads: number[];
  let queries: string[];
  let neoSessionId: string | null;
  let answer: 'page' | 'error' | 'limited';
  let github: LedgerQuotaRun;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    dir = mkdtempSync(join(tmpdir(), 'coding-issues-'));
    db = new Database(join(dir, 'daemon.db'));
    createTables(db);
    runMigrations(db, () => {});
    createCodingPackTables(db);
    gateway = new DbGateway(':memory:', db);
    bindGateway(db, gateway);
    db.prepare(
      `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
       VALUES (?, 'Neo', '2026-12-01', '2026-12-01', 'active', '{}', '{}')`
    ).run(NEO);
    issues = [];
    reads = [];
    queries = [];
    neoSessionId = NEO;
    answer = 'page';
    github = gh;
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  const gh: LedgerQuotaRun = async (args) => {
    if (args.includes('user'))
      return { ok: true, data: { id: 1, url: 'https://api.github.com/users/neo' } };
    const q = args.find((arg) => arg.startsWith('q=')) ?? '';
    queries.push(q);
    reads.push(Date.parse(/created:>=(\S+)/.exec(q)?.[1] ?? ''));
    if (answer === 'error') return { ok: false, error: 'HTTP 401: Bad credentials' };
    if (answer === 'limited')
      return {
        ok: false,
        error: 'API rate limit exceeded',
        quota: {
          status: 403,
          resource: 'graphql',
          remaining: 0,
          resetAt: null,
          requestId: null,
          retryAfterMs: 2 * HOUR,
        },
      };
    const nodes = issues.map((item) => ({
      number: item.number,
      title: item.title,
      body: item.body,
      createdAt: new Date(item.createdAt).toISOString(),
      state: item.open ? 'OPEN' : 'CLOSED',
      assignees: { totalCount: item.assigned ? 1 : 0 },
      labels: { nodes: item.labels.map((name) => ({ name })) },
      closedByPullRequestsReferences: { nodes: item.prOpen ? [{ state: 'OPEN' }] : [] },
      parent: null,
    }));
    return {
      ok: true,
      data: {
        data: {
          search: {
            issueCount: nodes.length,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes,
          },
        },
      },
    };
  };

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
  const sweep = (hours: number, repo = REPO) => {
    const now = at(hours);
    return sweepCodingUnclaimedIssues({
      db,
      host: 'github.com',
      neoSessionId,
      run: github,
      cards: codingIssueCards(new NeoAskTodoRepository(db)),
      attend: async (event) =>
        'told' in
        (await createNeoAttention({
          kinds: () => CODING_ATTENTION_KINDS,
          read: () => ({ covered: false, latestReportAt: null }),
          hold: neoAttentionDelivery(db, () => NEO).hold,
          dropped: () => {},
        })(event, now)),
    })(repo, now);
  };
  const notes = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue
            WHERE queue = 'neo_notes' ORDER BY rowid`
        )
        .all() as { text: string }[]
    ).map(({ text }) => text);
  async function neoTakes(hours: number) {
    const now = at(hours);
    const held = readHeldNeoNotes(db, NEO).map((row) => ({ ...row, covered: false }));
    const plan = planNeoRound(held, [], [], { busy: false, settled: true }, now);
    await gateway.run(neoAttentionCommitRound, {
      sessionId: NEO,
      now,
      deliveryMode: 'immediate',
      plan,
    });
    const jobs = new JobQueueRepository(db);
    const messages = new SDKMessageRepository(db);
    const handler = createMailboxDeliveryHandler({
      jobQueue: jobs,
      db,
      sdkMessageRepo: messages,
      getSession: async () => ({}),
      isSessionArchived: () => false,
      prepareEntry: async (entry) =>
        new NeoWakeQueueRepository(db).prepare(entry, !!entry.message.neoWakeEvent),
    });
    for (const job of jobs.dequeue('mailbox', 10))
      jobs.complete(job.id, (await handler(job)) ?? undefined);
    messages.markDeliveryConsumedByUuids(NEO, [plan.message?.uuid ?? '']);
  }

  it('lists nothing that was open before the feature started', async () => {
    issues = [issue(1, { createdAt: START - HOUR })];
    expect(await sweep(0)).toBe(0);
    expect(reads).toEqual([START]);
    expect(await sweep(8)).toBe(0);
    expect(notes()).toEqual([]);
  });

  it('tells Neo 4 hours after an agent filed it, then 8 hours after Neo got that', async () => {
    await sweep(0);
    issues = [issue(7)];
    expect(await sweep(5)).toBe(1);
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toContain('https://github.com/acme/widgets/issues/7');
    expect(notes()[0]).toContain('reminder 1');
    expect(await sweep(6)).toBe(0);
    await neoTakes(6);
    expect(await sweep(13)).toBe(0);
    expect(await sweep(14)).toBe(1);
    expect(notes().filter((text) => text.includes('reminder 2'))).toHaveLength(1);
    expect(await sweep(15)).toBe(0);
  });

  it('reads GitHub at most every 4 hours', async () => {
    await sweep(0);
    await sweep(3);
    await sweep(4);
    expect(reads).toHaveLength(2);
  });

  it('sends nothing after Neo got two; the card is due instead', async () => {
    await sweep(0);
    issues = [issue(7)];
    await sweep(5);
    await neoTakes(5);
    await sweep(13);
    await neoTakes(13);
    expect(await sweep(40)).toBe(0);
    expect(notes()).toHaveLength(2);
  });

  it('stops once someone takes the issue', async () => {
    await sweep(0);
    issues = [issue(7)];
    await sweep(5);
    await neoTakes(5);
    issues = [issue(7, { assigned: true })];
    expect(await sweep(13)).toBe(0);
    expect(notes()).toHaveLength(1);
  });

  it('logs a failed read, keeps the watch, and still reminds from it', async () => {
    await sweep(0);
    issues = [issue(7)];
    await sweep(5);
    await neoTakes(5);
    answer = 'error';
    expect(await sweep(13)).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('acme/widgets'),
      'HTTP 401: Bad credentials'
    );
    const row = db
      .prepare('SELECT read_at AS readAt, episodes_json AS episodes FROM pack_coding_issue_watch')
      .get() as { readAt: number; episodes: string };
    expect(row).toEqual({
      readAt: START + 5 * HOUR,
      episodes: JSON.stringify({ 7: START + 5 * HOUR }),
    });
  });

  it('retires a held reminder once a read finds the issue taken', async () => {
    await sweep(0);
    issues = [issue(7)];
    await sweep(5);
    expect(readHeldNeoNotes(db, NEO)).toHaveLength(1);
    issues = [issue(7, { assigned: true })];
    await sweep(9);
    expect(readHeldNeoNotes(db, NEO)).toHaveLength(0);
  });

  it('keeps the watch and its reminder when retiring the reminder fails', async () => {
    await sweep(0);
    issues = [issue(7)];
    await sweep(5);
    issues = [issue(7, { assigned: true })];
    const refuse = vi.spyOn(JobQueueRepository.prototype, 'deleteJob').mockImplementation(() => {
      throw new Error('disk full');
    });
    await expect(sweep(9)).rejects.toThrow('disk full');
    refuse.mockRestore();
    const row = db.prepare('SELECT episodes_json AS episodes FROM pack_coding_issue_watch').get();
    expect(row).toEqual({ episodes: JSON.stringify({ 7: START + 5 * HOUR }) });
    expect(readHeldNeoNotes(db, NEO)).toHaveLength(1);
    await sweep(9.1);
    expect(readHeldNeoNotes(db, NEO)).toHaveLength(0);
  });

  it('keeps a watch, its reminder count and a failed read through a rename', async () => {
    await sweep(0, 'acme/old-widgets');
    issues = [issue(7)];
    await sweep(5, 'acme/old-widgets');
    await neoTakes(5);
    db.prepare('INSERT INTO pack_coding_repo_aliases (alias, canonical) VALUES (?, ?)').run(
      'acme/old-widgets',
      REPO
    );
    const watch = () =>
      db
        .prepare(
          'SELECT repo, started_at AS startedAt, read_at AS readAt FROM pack_coding_issue_watch'
        )
        .all();
    answer = 'error';
    expect(await sweep(9, REPO)).toBe(0);
    expect(watch()).toEqual([
      { repo: 'acme/old-widgets', startedAt: START, readAt: START + 5 * HOUR },
    ]);
    answer = 'page';
    expect(await sweep(9.1, REPO)).toBe(0);
    expect(reads.at(-1)).toBe(START);
    expect(queries.at(-1)).toContain(`repo:${REPO} `);
    expect(watch()).toEqual([
      { repo: 'acme/old-widgets', startedAt: START, readAt: START + 9.1 * HOUR },
    ]);
    expect(await sweep(13, REPO)).toBe(1);
    const second = notes().filter((text) => text.includes('reminder 2'));
    expect(second).toHaveLength(1);
    expect(second[0]).toContain('https://github.com/acme/widgets/issues/7');
  });

  it('keeps the rate-limit cooldown of the shared reader across sweeps', async () => {
    github = createCodingQuotaReader(gh);
    await sweep(0);
    answer = 'limited';
    await sweep(5);
    expect(reads).toHaveLength(2);
    answer = 'page';
    await sweep(5.5);
    await sweep(6.5);
    expect(reads).toHaveLength(2);
    await sweep(7.5);
    expect(reads).toHaveLength(3);
  });

  it('reads a renamed repository under its current name, once for both names', async () => {
    db.prepare('INSERT INTO pack_coding_repo_aliases (alias, canonical) VALUES (?, ?)').run(
      'acme/old-widgets',
      REPO
    );
    await sweep(0, 'acme/old-widgets');
    issues = [issue(7)];
    await sweep(5, 'acme/old-widgets');
    await sweep(5, REPO);
    expect(reads).toHaveLength(2);
    expect(queries.every((q) => q.includes(`repo:${REPO} `))).toBe(true);
    expect(db.prepare('SELECT repo FROM pack_coding_issue_watch').all()).toEqual([{ repo: REPO }]);
    expect(notes()).toHaveLength(1);
  });

  it('tells nobody while Neo has no session, and tells it once it has one', async () => {
    await sweep(0);
    issues = [issue(7)];
    neoSessionId = null;
    expect(await sweep(5)).toBe(0);
    neoSessionId = NEO;
    expect(await sweep(6)).toBe(1);
  });

  describe('the human card', () => {
    const cards = () =>
      db
        .prepare(
          `SELECT id, state, session_id AS sessionId FROM neo_questions WHERE cause = ?
            ORDER BY created_at, rowid`
        )
        .all(CODING_ISSUES_UNCLAIMED) as { id: string; state: string; sessionId: string }[];
    const card = (index = -1) => new NeoAskTodoRepository(db).getQuestion(cards().at(index)!.id)!;
    async function take(hours: number) {
      for (let page = 0; page < 5; page += 1) await neoTakes(hours);
    }
    async function remindTwice(numbers: number[]) {
      await sweep(0);
      issues = numbers.map((number) => issue(number));
      await sweep(5);
      await take(5);
      await sweep(13);
      await take(13);
    }

    it('opens one card in Neo session a day after the first reminder; Neo is not told again', async () => {
      await remindTwice([7]);
      await sweep(28.9);
      expect(cards()).toEqual([]);
      const told = notes().length;
      expect(await sweep(29)).toBe(0);
      expect(cards()).toEqual([expect.objectContaining({ state: 'open', sessionId: NEO })]);
      expect(card()).toMatchObject({
        options: ['Let Neo take them', 'Set them aside'],
        document: expect.stringContaining('https://github.com/acme/widgets/issues/7'),
      });
      expect(card().text).toContain('Nobody took 1 issues agents filed in acme/widgets');
      expect(neoSystemCardCodes(card(), [], [{ systemCards: codingSystemCards }])).toEqual({
        textCodes: [
          { code: 'question.issuesUnclaimed', params: { name: REPO, count: '1', numbers: '#7' } },
        ],
        optionCodes: ['Take', 'Aside'].map((name) => ({
          code: `question.issuesUnclaimed${name}`,
          params: {},
        })),
      });
      await sweep(40);
      expect(cards()).toHaveLength(1);
      expect(notes()).toHaveLength(told);
    });

    it('lists ten of twelve, and the other two go on the next card after an answer', async () => {
      await remindTwice([...Array(12).keys()].map((n) => n + 1));
      await sweep(29);
      expect(cards()).toHaveLength(1);
      expect(card().text).toContain('Nobody took 10 issues');
      expect(card().text).toContain('2 more wait');
      expect(card().document?.split('\n')).toHaveLength(10);
      expect(card().document).not.toContain('/issues/11 ');
      await sweep(30);
      expect(cards()).toHaveLength(1);
      new NeoAskTodoRepository(db).answerQuestion(card(), ['Let Neo take them'], 'button', at(31));
      await sweep(31);
      expect(cards().map(({ state }) => state)).toEqual(['answered', 'open']);
      expect(card().text).toContain('Nobody took 2 issues');
      expect(card().document).toContain('/issues/11 ');
      expect(card().document).toContain('/issues/12 ');
    });

    it('starts a new episode at the answer for each issue still nobody has', async () => {
      await remindTwice([7]);
      await sweep(29);
      await take(29);
      const told = notes().length;
      new NeoAskTodoRepository(db).answerQuestion(card(), ['Set them aside'], 'button', at(30));
      expect(await sweep(30)).toBe(1);
      expect(notes().slice(told)).toEqual([expect.stringContaining('reminder 1')]);
      expect(cards()).toHaveLength(1);
    });

    it('names the issues in the note Neo gets for an answer', async () => {
      await remindTwice([7, 8]);
      await sweep(29);
      const answered = new NeoAskTodoRepository(db).answerQuestion(
        card(),
        ['Let Neo take them'],
        'button',
        at(30)
      )!;
      expect(neoQuestionAnsweredNote(answered)).toContain('acme/widgets: #7, #8');
      expect(card().text).not.toContain('.;');
    });

    it('starts new episodes when Neo retires the card, and opens a new card a day later', async () => {
      await remindTwice([7]);
      await sweep(29);
      new NeoAskTodoRepository(db).retireQuestion(card(), 'Neo set it aside', null, at(30));
      expect(await sweep(30)).toBe(1);
      expect(cards().map(({ state }) => state)).toEqual(['retired']);
      await take(30);
      await sweep(38);
      await take(38);
      await sweep(54);
      expect(cards().map(({ state }) => state)).toEqual(['retired', 'open']);
    });

    it('retires the card when none of its issues is left', async () => {
      await remindTwice([7, 8]);
      await sweep(29);
      issues = [issue(7, { assigned: true }), issue(8)];
      await sweep(33);
      expect(cards().map(({ state }) => state)).toEqual(['open']);
      issues = [issue(7, { assigned: true }), issue(8, { labels: ['later'] })];
      await sweep(37);
      expect(cards().map(({ state }) => state)).toEqual(['retired']);
    });
  });
});
