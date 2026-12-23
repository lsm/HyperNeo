import { createHash } from 'node:crypto';
import { proposalQuestionId } from '../../../../src/lib/neo/proposal.ts';
import { describe, expect, spyOn, test } from 'bun:test';
import { createGoalRoundActions } from '../../../../src/lib/goals/goal-round-actions.ts';
import { createGoalRoundOperations } from '../../../../src/lib/goals/goal-rounds.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import { GOAL_PLACE } from '../../../../src/lib/goals/goal-round-admit.ts';
import { NeoGoalAskLink } from '../../../../src/lib/neo/goal-ask-link.ts';
import { createSessionGoalOperations } from '../../../../src/lib/goals/session-goal-operations.ts';
import { SessionScheduler } from '../../../../src/lib/scheduler/session-schedules.ts';
import { createSessionScheduleFire } from '../../../../src/lib/scheduler/session-schedule-fire.ts';
import { createSessionScheduleOperations } from '../../../../src/lib/scheduler/operations.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import { listOperationSummaries } from '../../../../src/lib/operations/discovery.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { McpAuditLogRepository } from '../../../../src/storage/repositories/mcp-audit-log-repository.ts';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository.ts';
import { SpaceGoalRepository } from '../../../../src/storage/repositories/space-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { insertGoalJournalRow } from '../../../helpers/goal-journal-row.ts';
import { runMigration420 } from '../../../../src/storage/schema/m420-neo-ask-goal.ts';

const neo: OperationCaller = { source: 'mcp', sessionId: 'neo:root', role: 'neo' };
const human: OperationCaller = { source: 'rpc' };

describe('ask goal-link upgrade', () => {
  test('old asks survive reruns and deleting a goal leaves its asks unlinked', () => {
    const db = new Database(':memory:');
    db.exec(
      "PRAGMA foreign_keys = ON; CREATE TABLE space_goals(id TEXT PRIMARY KEY); CREATE TABLE neo_asks(id TEXT PRIMARY KEY); INSERT INTO neo_asks VALUES ('old'); INSERT INTO space_goals VALUES ('goal')"
    );
    runMigration420(db);
    runMigration420(db);
    expect(db.prepare('SELECT wake_schedule FROM space_goals').get()).toEqual({
      wake_schedule: null,
    });
    expect(db.prepare('SELECT * FROM neo_asks').all()).toEqual([{ id: 'old', goal_id: null }]);
    db.exec("UPDATE neo_asks SET goal_id = 'goal'; DELETE FROM space_goals WHERE id = 'goal'");
    expect(db.prepare('SELECT goal_id FROM neo_asks').get()).toEqual({ goal_id: null });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });
});

function setup(committedHomeDocument?: (path: string, revision: string) => Promise<string | null>) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const audited: string[] = [];
  const auditLog = new McpAuditLogRepository(db);
  const goals = new SessionGoalRepository(db);
  const jobs = new JobQueueRepository(db);
  const store = new NeoAskTodoRepository(db);
  const scheduler = new SessionScheduler(db, jobs);
  const canReturn = (sessionId: string) => sessionId.startsWith('goal-session-');
  const parentProblem = async (sessionId: string) =>
    canReturn(sessionId) || sessionId === 'moved'
      ? ('child' as const)
      : sessionId === 'archived'
        ? ('inactive' as const)
        : null;
  const sessions = ['neo:root', 'neo:other', 'plain', 'moved', 'archived'];
  const started: { parentSessionId: string; title: string }[] = [];
  const released: string[] = [];
  const statusChanges: string[] = [];
  const ops = createSessionGoalOperations({
    goals,
    cardSync: { store, jobs, db, changed: (goal) => statusChanges.push(goal.status) },
    withCommittedHomeDocument: async (path, revision, use) =>
      use((await committedHomeDocument?.(path, revision)) ?? null),
    askLink: new NeoGoalAskLink(store),
    sessionExists: (sessionId) => sessions.includes(sessionId),
    parentProblem,
    canReturn,
    releaseSession: async (sessionId) => {
      released.push(sessionId);
    },
    startSession: async (parentSessionId, title) => {
      started.push({ parentSessionId, title });
      sessions.push(`goal-session-${started.length}`);
      return `goal-session-${started.length}`;
    },
    audit: (caller, toolName, summary) => {
      audited.push(toolName);
      auditLog.createEntry({
        sessionId: caller.sessionId,
        toolName,
        paramsSummary: JSON.stringify(summary),
      });
    },
  });
  const roundSettings = {
    planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
    sink: { id: 'neo.todo', settings: {} },
  };
  const call = (name: string, input: object, caller: OperationCaller = neo) => {
    const op = ops.find((item) => item.name === name)!;
    const args = name === 'goal.session.create' ? { ...roundSettings, ...input } : input;
    return op.execute(op.inputSchema.parse(args), caller) as Promise<Record<string, any>>;
  };
  return {
    db,
    call,
    audited,
    scheduler,
    goals,
    started,
    released,
    ops,
    sessions,
    statusChanges,
  };
}

describe('goal creation from an ask', () => {
  const openMatter = (db: Database, id: string, sessionId = 'neo:root') =>
    new NeoAskTodoRepository(db).openMatter({
      id,
      projectId: null,
      sessionId,
      originMessageId: null,
      title: 'Grow',
      request: 'Grow',
      createdAt: 1,
    });
  const draft = { title: 'Grow', doneTest: 'Public' };

  test.each([
    'title',
    'doneTest',
    'missing revision',
    'old revision',
    'during start',
    'file changed',
    'markdown',
    'missing document',
    'fragment',
    'unapproved fragment',
    'matching',
  ])('keeps goal creation aligned with the confirmed preview: %s', async (change) => {
    let saved: string | null = null;
    const { db, call, started, released, goals } = setup(async (_path, revision) =>
      revision === 'first' ? saved : null
    );
    try {
      openMatter(db, 'ask');
      const store = new NeoAskTodoRepository(db);
      const path = 'goals/ask/mandate.md';
      const confirm = (doneTest: string) => {
        const document =
          change === 'markdown'
            ? '# A goal'
            : JSON.stringify({
                destination: { kind: 'existing', matterId: 'ask' },
                fields: {
                  ...draft,
                  doneTest,
                  firstAction: 'Read',
                  evidence: 'Log',
                  resources: 'Read only',
                  limits: 'Once',
                  stopConditions: 'Before edits',
                  reporting: 'When ready',
                },
              });
        saved ??= document;
        const sha256 = createHash('sha256').update(document).digest('hex');
        store.askQuestion(
          sha256,
          'ask',
          {
            kind: 'choice',
            text: `Approve ${path} ${sha256}`,
            document: change === 'missing document' ? undefined : document,
            confirm: { path, sha256 },
            options: ['Approve'],
            multiple: false,
            yesLabel: null,
            noLabel: null,
          },
          2
        );
        expect(
          store.answerQuestion(store.getQuestion(sha256)!, ['Approve'], 'button', 3)
        ).toBeTruthy();
      };
      if (change !== 'unapproved fragment') confirm(draft.doneTest);
      const start = change === 'during start' || change === 'file changed';
      if (start) {
        started.push = (...items) => {
          if (change === 'file changed') saved = 'Earlier approved content';
          else confirm('Changed while starting');
          return Array.prototype.push.apply(started, items);
        };
      }
      const result = await call('goal.session.create', {
        ...draft,
        askId: 'ask',
        mandateRef: change.endsWith('fragment') ? path + '#adoption' : path,
        mandateRev:
          change === 'missing revision' ? '   ' : change === 'old revision' ? 'old' : 'first',
        ownSession: start,
        ...(change === 'title' || change === 'doneTest' ? { [change]: 'Changed' } : {}),
      });
      if (change === 'matching' || change === 'fragment') {
        expect(result.accepted).toBe(true);
        const rounds = new GoalRoundRepository(db);
        const askLink = new NeoGoalAskLink(store);
        const ops = createGoalRoundOperations({
          goals,
          rounds,
          steps: new GoalStepRepository(db),
          roundContext: (goal) =>
            askLink.roundContext(goal, async (file, rev, use) =>
              use(file === path && rev === 'first' ? saved : null)
            ),
        });
        await rounds.place(result.goal.id, 'first-round', 4);
        const op = ops.find((item) => item.name === 'goal.round.brief')!;
        const read = (caller = neo) =>
          op.execute(op.inputSchema.parse({ roundId: 'first-round' }), caller) as Promise<{
            brief: string;
          }>;
        const { brief } = await read();
        for (const value of ['Read only', 'Log', 'Before edits', 'When ready', 'Once', 'Read'])
          expect(brief).toContain(JSON.stringify(value));
        const planner: OperationCaller = {
          source: 'mcp',
          role: 'goal_round',
          sessionId: 'planner',
        };
        expect((await read(planner)).brief).not.toContain('Before edits');
        await rounds.link('first-round', 'planner');
        expect((await read(planner)).brief).toContain('Before edits');
        expect((await read({ ...neo, sessionId: 'neo:other' })).brief).not.toContain(
          'Before edits'
        );
        const originalDocument = saved;
        if (change === 'matching') saved = null;
        else confirm('Different outcome');
        const stale = await read();
        expect(stale.brief).toContain('Confirmed preview unavailable');
        expect(stale.brief).not.toContain('Before edits');
        const actions = createGoalRoundActions({
          goals,
          rounds,
          steps: new GoalStepRepository(db),
          withCommittedHomeDocument: async (file, revision, use) =>
            use(file === path && revision === 'first' ? saved : null),
          changed: async () => {},
        });
        const step = actions.find((item) => item.name === 'goal.round.step')!;
        const submit = () =>
          step.execute(
            step.inputSchema.parse({
              roundId: 'first-round',
              revision: result.goal.revision,
              note: 'Read one report',
              summary: 'Waiting for a report',
              measure: { observed: 'Pending', verdict: 'unknown', from: [] },
              steps: [
                { title: 'Read', doneWhen: 'Counted', instruction: 'Read report', plan: false },
              ],
            }),
            planner
          );
        expect(await submit()).toMatchObject({ accepted: false, reason: 'goal_preview_changed' });
        expect(await rounds.get('first-round')).toMatchObject({ endedAt: null });
        if (change === 'matching') {
          saved = originalDocument;
          expect(await submit()).toMatchObject({ accepted: true });
        }
      } else {
        expect(result.reason).toBe(
          change === 'markdown' || change === 'missing document' || change === 'unapproved fragment'
            ? 'goal_preview_invalid'
            : 'goal_preview_changed'
        );
        expect(store.getMatter('ask')?.goalId).toBeNull();
        expect(goals.list('neo:root', true)).toHaveLength(0);
        if (start) expect(released).toHaveLength(1);
      }
    } finally {
      db.close();
    }
  });

  test.each(['pending', 'declined', 'accepted', 'during start'])(
    'checks the matter proposal before linking a goal: %s',
    async (state) => {
      const { db, call, started, released } = setup();
      try {
        openMatter(db, 'ask');
        const store = new NeoAskTodoRepository(db);
        const id = proposalQuestionId('ask');
        const propose = () =>
          store.askQuestion(
            id,
            'ask',
            {
              text: 'Start work?',
              kind: 'yesno',
              options: null,
              multiple: false,
              noLabel: null,
              yesLabel: null,
            },
            2
          );
        if (state === 'during start') {
          started.push = (...items) => {
            propose();
            return Array.prototype.push.apply(started, items);
          };
        } else {
          propose();
          if (state !== 'pending')
            store.answerQuestion(
              store.getQuestion(id)!,
              state === 'accepted' ? 'yes' : 'no',
              'button',
              3
            );
        }
        const result = await call('goal.session.create', {
          ...draft,
          askId: 'ask',
          ownSession: true,
        });
        if (state === 'accepted') {
          expect(result.accepted).toBe(true);
          expect(store.getMatter('ask')?.goalId).toBe(result.goal.id);
        } else {
          expect(result).toMatchObject({
            accepted: false,
            reason: expect.stringContaining(
              state === 'declined' ? 'ask_settled' : 'ask_not_accepted'
            ),
          });
          expect(store.getMatter('ask')?.goalId).toBeNull();
          if (state === 'during start') expect(released).toEqual(['goal-session-1']);
          else expect(started).toHaveLength(0);
        }
      } finally {
        db.close();
      }
    }
  );

  test('a step limit approved before the upgrade follows the goal', async () => {
    let saved = '';
    const { db, call, goals } = setup(async () => saved);
    try {
      openMatter(db, 'ask');
      const store = new NeoAskTodoRepository(db);
      const path = 'goals/ask/mandate.md';
      const approve = (id: string, at: number, limit: { stepLimit?: number }) => {
        saved = JSON.stringify({
          destination: { kind: 'existing', matterId: 'ask' },
          fields: {
            ...draft,
            ...limit,
            evidence: 'Log',
            firstAction: 'Read',
            resources: 'Read only',
            limits: 'Once',
            stopConditions: 'Before edits',
            reporting: 'When ready',
          },
        });
        const sha256 = createHash('sha256').update(saved).digest('hex');
        store.askQuestion(
          id,
          'ask',
          {
            kind: 'choice',
            text: `Approve ${path} ${sha256}`,
            document: saved,
            confirm: { path, sha256 },
            options: ['Approve'],
            multiple: false,
            yesLabel: null,
            noLabel: null,
          },
          at
        );
        store.answerQuestion(store.getQuestion(id)!, ['Approve'], 'button', at);
      };
      approve('capped', 2, { stepLimit: 1 });
      const request = { ...draft, askId: 'ask', mandateRef: path, mandateRev: 'first' };

      const created = await call('goal.session.create', request);

      expect(created).toMatchObject({ accepted: true, goal: { stepLimit: 1 } });
      expect(await call('goal.session.create', request)).toEqual(created);

      approve('revised', 3, {});
      const context = await new NeoGoalAskLink(store).roundContext(
        goals.get(created.goal.id)!,
        async (_path, _revision, use) => use(saved)
      );
      expect(context[0]).toBe('Confirmed preview (context only):');
    } finally {
      db.close();
    }
  });

  test('an outdated client cannot silently create an unlimited goal from a capped request', () => {
    const { db, call } = setup();
    try {
      expect(() => call('goal.session.create', { ...draft, stepLimit: 0 })).toThrow(/stepLimit/);
    } finally {
      db.close();
    }
  });

  test('only the local user can start a new matter and retry one accepted goal', async () => {
    const { db, call, audited, started, statusChanges } = setup();
    try {
      const local = { ...human, principal: 'local' };
      const request = {
        ...draft,
        ownerSessionId: 'neo:root',
        newMatterId: crypto.randomUUID(),
        mandateRef: 'mandate.md#grow',
        mandateRev: 'one',
      };
      const create = (extra: object = {}) =>
        call('goal.session.create', { ...request, ...extra }, local);
      expect((await call('goal.session.create', request)).accepted).toBe(false);
      expect((await call('goal.session.create', request, human)).accepted).toBe(false);
      for (const change of [
        { askId: 'other' },
        { ownerSessionId: 'plain' },
        { ownSession: true },
        { mandateRev: ' ' },
        { mandateRef: '' },
        { title: '  ' },
        { title: 'x'.repeat(201) },
        { doneTest: 'x'.repeat(4001) },
      ]) {
        expect((await create(change)).accepted).toBe(false);
      }
      const taken = crypto.randomUUID();
      openMatter(db, taken);
      expect((await create({ newMatterId: taken })).accepted).toBe(false);
      const matters = new NeoAskTodoRepository(db);
      expect(matters.getMatter(taken)?.goalId).toBeNull();
      expect(matters.getMatter(request.newMatterId)).toBeNull();
      expect(started).toHaveLength(0);
      expect(audited).toHaveLength(0);
      expect(statusChanges).toEqual([]);
      const [first, second] = await Promise.all([create(), create()]);
      expect(first.accepted).toBe(true);
      expect(second).toEqual(first);
      expect(statusChanges).toEqual([first.goal.status]);
      expect(matters.getMatter(request.newMatterId)).toMatchObject({
        goalId: first.goal.id,
        sessionId: 'neo:root',
        title: draft.title,
        request: draft.doneTest,
      });
      expect((await create({ title: 'Changed' })).accepted).toBe(false);
      expect((await create({ mandateRev: 'two' })).accepted).toBe(false);
      expect(audited).toEqual(['goal.session.create']);
    } finally {
      db.close();
    }
  });

  test.each([false, true])('links the ask to the goal (own session: %s)', async (ownSession) => {
    const { db, call } = setup();
    try {
      openMatter(db, 'ask');
      const created = await call('goal.session.create', { ...draft, askId: 'ask', ownSession });
      expect(created.accepted).toBe(true);
      expect(new NeoAskTodoRepository(db).getMatter('ask')?.goalId).toBe(created.goal.id);
    } finally {
      db.close();
    }
  });

  test.each([false, true])(
    'an identical mandate retry returns one goal (own session: %s)',
    async (ownSession) => {
      const { db, call, started, released, audited } = setup();
      try {
        openMatter(db, 'ask');
        const request = {
          ...draft,
          askId: 'ask',
          ownSession,
          mandateRef: 'mandate.md#grow',
          mandateRev: 'first',
        };
        const create = (patch = {}) => call('goal.session.create', { ...request, ...patch });
        const [first, second] = await Promise.all([create(), create()]);
        expect(first.accepted).toBe(true);
        expect(second).toEqual(first);
        expect(started.length - released.length).toBe(ownSession ? 1 : 0);
        expect(audited.filter((name) => name === 'goal.session.create')).toHaveLength(1);
        const sessions = started.length;
        expect(await create()).toEqual(first);
        expect(started).toHaveLength(sessions);
        for (const patch of [
          { mandateRev: 'second' },
          { mandateRef: 'other' },
          { ownSession: !ownSession },
          { doneTest: 'Changed' },
          { sink: { id: 'neo.todo', settings: { budget: 2 } } },
        ]) {
          expect((await create(patch)).reason).toMatch(/^ask_has_goal:/);
        }
        expect(
          (await call('goal.session.create', request, { ...neo, sessionId: 'neo:other' })).reason
        ).toMatch(/^ask_not_found:/);
      } finally {
        db.close();
      }
    }
  );

  test('retrying the original request cannot revive a stopped goal or reuse a changed mandate', async () => {
    const { db, call } = setup();
    try {
      openMatter(db, 'ask');
      const input = { ...draft, askId: 'ask', mandateRef: 'mandate.md#grow', mandateRev: 'first' };
      const { goal } = await call('goal.session.create', input);
      await call('goal.session.update', { goalId: goal.id, status: 'archived' });
      const retry = await call('goal.session.create', input);
      expect(retry.goal).toMatchObject({ id: goal.id, status: 'archived' });
      await call('goal.session.update', { goalId: goal.id, mandateRev: 'second' });
      expect((await call('goal.session.create', input)).reason).toMatch(/^ask_has_goal:/);
      expect(
        (await call('goal.session.create', { ...input, mandateRev: 'second' })).reason
      ).toMatch(/^ask_has_goal:/);
    } finally {
      db.close();
    }
  });

  test('competing requests on one matter leave exactly one linked goal', async () => {
    const { db, call } = setup();
    try {
      openMatter(db, 'ask');
      const create = () => call('goal.session.create', { ...draft, askId: 'ask' });
      const replies = await Promise.all([create(), create()]);
      const accepted = replies.filter((reply) => reply.accepted);
      expect(accepted).toHaveLength(1);
      expect(replies.find((reply) => !reply.accepted)?.reason).toMatch(/^ask_has_goal:/);
      const { goals } = await call('goal.session.list', {});
      expect(goals).toEqual([accepted[0]!.goal]);
      expect(new NeoAskTodoRepository(db).getMatter('ask')?.goalId).toBe(goals[0].id);
    } finally {
      db.close();
    }
  });

  test.each([
    ['missing', 'ask_not_found'],
    ['settled', 'ask_settled'],
    ['foreign', 'ask_not_found'],
    ['taken', 'ask_has_goal'],
  ])('refuses a %s ask and creates no goal', async (kind, reason) => {
    const { db, call } = setup();
    try {
      const asks = new NeoAskTodoRepository(db);
      if (kind !== 'missing') openMatter(db, 'ask', kind === 'foreign' ? 'neo:other' : 'neo:root');
      if (kind === 'settled') asks.settleMatter(asks.getMatter('ask')!, 'done', 'Closed', 2);
      if (kind === 'taken') await call('goal.session.create', { ...draft, askId: 'ask' });
      const before = (await call('goal.session.list', {})).goals.length;
      const linked = asks.getMatter('ask')?.goalId;
      expect(await call('goal.session.create', { ...draft, askId: 'ask' })).toEqual({
        accepted: false,
        reason: expect.stringContaining(reason),
      });
      expect((await call('goal.session.list', {})).goals).toHaveLength(before);
      expect(asks.getMatter('ask')?.goalId).toBe(linked);
    } finally {
      db.close();
    }
  });

  test('an ask that settles while the goal session starts refuses and releases that session', async () => {
    const f = setup();
    try {
      const asks = new NeoAskTodoRepository(f.db);
      openMatter(f.db, 'ask');
      f.started.push = (...args) => {
        asks.settleMatter(asks.getMatter('ask')!, 'done', 'Closed', 2);
        return Array.prototype.push.apply(f.started, args);
      };
      expect(
        await f.call('goal.session.create', { ...draft, askId: 'ask', ownSession: true })
      ).toEqual({ accepted: false, reason: expect.stringContaining('ask_settled') });
      expect(f.released).toEqual(['goal-session-1']);
      expect(
        (await f.call('goal.session.list', { ownerSessionId: 'goal-session-1' })).goals
      ).toEqual([]);
    } finally {
      f.db.close();
    }
  });
});

describe('session goal detail reads', () => {
  test('get and list project the persisted what-works note without changing it', async () => {
    const { db, call } = setup();
    try {
      const created = await call('goal.session.create', {
        title: 'Publish guide',
        doneTest: 'Public',
      });
      expect(created.goal.worksNote).toBeNull();
      db.prepare('UPDATE neo_goals SET works_note = ? WHERE id = ?').run(
        'Concrete examples work',
        created.goal.id
      );
      expect((await call('goal.session.get', { goalId: created.goal.id })).goal.worksNote).toBe(
        'Concrete examples work'
      );
      expect((await call('goal.session.list', {})).goals[0].worksNote).toBe(
        'Concrete examples work'
      );
      expect(
        db.prepare('SELECT works_note FROM neo_goals WHERE id = ?').get(created.goal.id)
      ).toEqual({ works_note: 'Concrete examples work' });
    } finally {
      db.close();
    }
  });
});

describe('goals that run in rounds', () => {
  test('a migrated planner goal can pause without setting a done test', async () => {
    const { db, call, goals } = setup();
    try {
      const goal = goals.create(
        'neo:root',
        {
          title: 'Migrated goal',
          planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
        },
        1
      );
      expect(
        await call('goal.session.update', { goalId: goal.id, status: 'paused' })
      ).toMatchObject({ accepted: true, goal: { status: 'paused', doneTest: null } });
    } finally {
      db.close();
    }
  });

  test('a goal created with a planner and a sink keeps both and is placed', async () => {
    const { db, call } = setup();
    try {
      const planner = { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' };
      const sink = { id: 'neo.todo', settings: { target: { verb: 'start', adapter: 'hyperneo' } } };
      const created = await call('goal.session.create', {
        title: 'Ten paying users',
        doneTest: 'Ten invoices paid',
        planner,
        sink,
      });
      expect(created.goal).toMatchObject({ planner, sink });
      expect((await call('goal.session.get', { goalId: created.goal.id })).goal).toMatchObject({
        planner,
        sink,
      });
      expect(
        new JobQueueRepository(db).listJobs({ queue: GOAL_PLACE }).map((job) => job.payload)
      ).toEqual([{ goalId: created.goal.id }]);
    } finally {
      db.close();
    }
  });
});

describe('session-owned goals', () => {
  test('root Neo creates, reads and lists its own goal; a planner goal needs a done test', async () => {
    const { db, call } = setup();
    expect(
      await call('goal.session.create', { title: 'Grow OAP', metrics: { adopters: 0 } })
    ).toEqual({
      accepted: false,
      reason: expect.stringMatching(/^done_test_required:/),
    });
    const created = await call('goal.session.create', {
      title: 'Grow OAP',
      doneTest: 'Three outside projects run an OAP adapter',
      mandateRef: 'mandate.md#oap-adoption',
    });
    expect(created.goal).toMatchObject({
      ownerSessionId: 'neo:root',
      status: 'active',
      doneTest: 'Three outside projects run an OAP adapter',
      mandateRef: 'mandate.md#oap-adoption',
    });
    expect((await call('goal.session.get', { goalId: created.goal.id })).goal.title).toBe(
      'Grow OAP'
    );
    expect(
      (await call('goal.session.list', {})).goals.map((goal: { title: string }) => goal.title)
    ).toEqual(['Grow OAP']);
    expect(
      db.prepare('SELECT kind FROM goal_events WHERE goal_id = ?').all(created.goal.id)
    ).toEqual([{ kind: 'create' }]);
    db.close();
  });

  test('another session reaches the goal, and a human names the owner', async () => {
    const { db, call } = setup();
    const created = await call('goal.session.create', {
      title: 'Ship',
      doneTest: 'One adopter',
      metrics: { adopters: 0 },
    });
    const other: OperationCaller = { source: 'mcp', sessionId: 'neo:other', role: 'neo' };
    expect(await call('goal.session.get', { goalId: created.goal.id }, other)).toMatchObject({
      accepted: true,
      goal: { id: created.goal.id },
    });
    expect(await call('goal.session.list', { ownerSessionId: 'neo:root' }, other)).toMatchObject({
      accepted: true,
    });
    expect(await call('goal.session.list', {}, human)).toMatchObject({
      reason: expect.stringContaining('owner_unresolved'),
    });
    expect(
      (
        await call(
          'goal.session.get',
          { ownerSessionId: 'neo:root', goalId: created.goal.id },
          human
        )
      ).goal.id
    ).toBe(created.goal.id);
    expect(
      await call(
        'goal.session.create',
        { ownerSessionId: 'neo:typo', title: 'X', doneTest: 'Y' },
        human
      )
    ).toEqual({ accepted: false, reason: 'owner_unknown: no session neo:typo.' });
    db.close();
  });

  test('completing a goal records it, closes it from the default list, and keeps the done-test rule', async () => {
    const { db, call, audited } = setup();
    const created = await call('goal.session.create', {
      title: 'Ship',
      doneTest: 'Released',
      metrics: { adopters: 1 },
    });
    expect(await call('goal.session.update', { goalId: created.goal.id })).toEqual({
      accepted: false,
      reason: 'nothing_to_update: name at least one field to change.',
    });
    expect(
      await call('goal.session.update', { goalId: created.goal.id, doneTest: null })
    ).toMatchObject({ reason: expect.stringContaining('done_test_required') });
    expect(
      await call('goal.session.update', { goalId: created.goal.id, status: 'completed' })
    ).toMatchObject({ reason: expect.stringMatching(/^complete_via_round:/) });
    db.prepare('UPDATE neo_goals SET planner = NULL WHERE id = ?').run(created.goal.id);
    const updated = await call(
      'goal.session.update',
      { ownerSessionId: 'neo:root', goalId: created.goal.id, status: 'completed', progress: 100 },
      human
    );
    expect(updated.goal).toMatchObject({
      status: 'completed',
      progress: 100,
      completedAt: expect.any(Number),
    });
    expect((await call('goal.session.list', {})).goals).toEqual([]);
    expect(
      (await call('goal.session.update', { goalId: created.goal.id, status: 'active' })).goal
    ).toMatchObject({ status: 'active', completedAt: null });
    await call('goal.session.update', { goalId: created.goal.id, status: 'completed' });
    expect((await call('goal.session.list', { includeClosed: true })).goals).toHaveLength(1);
    expect(audited).toEqual([
      'goal.session.create',
      'goal.session.update',
      'goal.session.update',
      'goal.session.update',
    ]);
    db.close();
  });

  test('Space goal reads never see a session goal', async () => {
    const { db, call } = setup();
    const created = await call('goal.session.create', { title: 'Ship', doneTest: 'Released' });
    const spaceGoals = new SpaceGoalRepository(db);
    expect(spaceGoals.getById(created.goal.id)).toBeNull();
    expect(spaceGoals.listAllActive()).toEqual([]);
    db.close();
  });

  test('any session owns goals and works on goals it does not own', async () => {
    const { db, call } = setup();
    const worker: OperationCaller = {
      source: 'mcp',
      sessionId: 'neo:other',
      role: 'workflow_worker',
    };
    const created = await call('goal.session.create', { title: 'Shared', doneTest: 'Done' });
    expect(
      (await call('goal.session.create', { title: 'Mine', doneTest: 'Done' }, worker)).goal
    ).toMatchObject({ ownerSessionId: 'neo:other' });
    expect(await call('goal.session.get', { goalId: created.goal.id }, worker)).toMatchObject({
      accepted: true,
      goal: { ownerSessionId: 'neo:root' },
    });
    expect(
      await call('goal.session.update', { goalId: created.goal.id, title: 'Shared 2' }, worker)
    ).toMatchObject({ accepted: true, goal: { title: 'Shared 2' } });
    expect(await call('goal.session.list', { ownerSessionId: 'neo:root' }, worker)).toMatchObject({
      accepted: true,
    });
    db.close();
  });
});

describe('a goal in its own session', () => {
  test('creating with ownSession starts a session that owns the goal', async () => {
    const { db, call, started } = setup();
    try {
      const created = await call('goal.session.create', {
        title: 'Market the guide',
        doneTest: 'Ten readers a week',
        ownSession: true,
      });
      expect(started).toEqual([{ parentSessionId: 'neo:root', title: 'Goal: Market the guide' }]);
      expect(created.goal.ownerSessionId).toBe('goal-session-1');

      const own: OperationCaller = {
        source: 'mcp',
        sessionId: 'goal-session-1',
        role: 'universal_read',
      };
      const goalId = created.goal.id;
      expect(await call('goal.session.update', { goalId, progress: 20 }, own)).toMatchObject({
        accepted: true,
        goal: { progress: 20 },
      });
      expect(await call('goal.session.list', { ownerSessionId: 'neo:root' }, own)).toMatchObject({
        reason: expect.stringContaining('owner_denied'),
      });
      expect(await call('goal.session.update', { goalId, status: 'completed' }, own)).toMatchObject(
        { reason: expect.stringMatching(/^complete_via_round:/) }
      );
    } finally {
      db.close();
    }
  });

  test("Neo's goal list includes goals that run in its own child sessions", async () => {
    const { db, call } = setup();
    try {
      const sessions = new SessionRepository(db);
      const record = (id: string, parentSessionId: string) =>
        sessions.createSession({
          id,
          title: id,
          workspacePath: '/tmp',
          createdAt: new Date(0).toISOString(),
          lastActiveAt: new Date(0).toISOString(),
          status: 'active',
          config: {},
          metadata: {},
          parentSessionId,
        } as never);
      await call('goal.session.create', { title: 'Plain', doneTest: 'Done' });
      await call('goal.session.create', { title: 'Own', doneTest: 'Done', ownSession: true });
      record('goal-session-1', 'neo:root');
      record('plain', 'neo:other');
      await call(
        'goal.session.create',
        { title: 'Elsewhere', doneTest: 'Done', ownerSessionId: 'plain' },
        human
      );
      const titles = async (ownerSessionId: string) =>
        (await call('goal.session.list', { ownerSessionId }, human)).goals.map(
          (goal: { title: string }) => goal.title
        );
      expect((await titles('neo:root')).sort()).toEqual(['Own', 'Plain']);
      expect(await titles('neo:other')).toEqual(['Elsewhere']);
    } finally {
      db.close();
    }
  });

  test('a child session cannot start another goal session under itself', async () => {
    const { db, call, scheduler, started } = setup();
    try {
      await call('goal.session.create', { title: 'First', doneTest: 'Done', ownSession: true });
      const child: OperationCaller = {
        source: 'mcp',
        sessionId: 'goal-session-1',
        role: 'universal_read',
      };
      const goalsBefore = db.prepare('SELECT COUNT(*) AS n FROM neo_goals').get();
      const schedulesBefore = scheduler.repo.list().length;
      expect(
        await call(
          'goal.session.create',
          { title: 'Nested', doneTest: 'Done', ownSession: true },
          child
        )
      ).toEqual({
        accepted: false,
        reason: 'parent_is_child: a goal session must start under a top-level session.',
      });
      expect(started).toHaveLength(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM neo_goals').get()).toEqual(goalsBefore);
      expect(scheduler.repo.list()).toHaveLength(schedulesBefore);
    } finally {
      db.close();
    }
  });

  test('an archived session cannot get a goal session under it', async () => {
    const { db, call, scheduler, started } = setup();
    try {
      expect(
        await call(
          'goal.session.create',
          { ownerSessionId: 'archived', title: 'Late', doneTest: 'Done', ownSession: true },
          human
        )
      ).toEqual({
        accepted: false,
        reason:
          'parent_unavailable: a goal session must start under an active session that may be cloned.',
      });
      expect(started).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM neo_goals').get()).toEqual({ n: 0 });
      expect(scheduler.repo.list()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a goal that fails to save releases the session started for it', async () => {
    const { db, call, goals, scheduler, started, released } = setup();
    try {
      spyOn(goals, 'create').mockImplementation(() => {
        throw new Error('disk full');
      });
      await expect(
        call('goal.session.create', { title: 'Broken', doneTest: 'Done', ownSession: true })
      ).rejects.toThrow('disk full');
      expect(started).toHaveLength(1);
      expect(released).toEqual(['goal-session-1']);
      expect(scheduler.repo.list()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('the goal session finds its goal operations in operations.list', async () => {
    const { db, ops } = setup();
    try {
      const listed = listOperationSummaries(createOperationRegistry(ops), {
        source: 'mcp',
        sessionId: 'goal-session-1',
        role: 'universal_read',
      }).map(({ name }) => name);
      expect(listed).toEqual(
        expect.arrayContaining(['goal.session.get', 'goal.journal.list', 'goal.session.update'])
      );
      expect(listed).not.toContain('goal.journal.append');
    } finally {
      db.close();
    }
  });

  test('a clone that runs no goal cannot start owning goals', async () => {
    const { db, call, sessions } = setup();
    try {
      sessions.push('goal-session-clone');
      const clone: OperationCaller = {
        source: 'mcp',
        sessionId: 'goal-session-clone',
        role: 'universal_read',
      };
      expect(
        await call('goal.session.create', { title: 'Mine', doneTest: 'Done' }, clone)
      ).toMatchObject({ reason: expect.stringContaining('owner_denied') });
      expect(db.prepare('SELECT COUNT(*) AS n FROM neo_goals').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test('a top-level plain session cannot own goals itself', async () => {
    const { db, call } = setup();
    try {
      const plain: OperationCaller = { source: 'mcp', sessionId: 'plain', role: 'universal_read' };
      expect(
        await call('goal.session.create', { title: 'Mine', doneTest: 'Done' }, plain)
      ).toMatchObject({ reason: expect.stringContaining('owner_denied') });
      expect(await call('goal.session.list', {}, plain)).toMatchObject({
        reason: expect.stringContaining('owner_denied'),
      });
    } finally {
      db.close();
    }
  });

  test('a chat moved under a parent cannot report back, so it owns no goals itself', async () => {
    const { db, call } = setup();
    try {
      const moved: OperationCaller = { source: 'mcp', sessionId: 'moved', role: 'universal_read' };
      expect(
        await call('goal.session.create', { title: 'Mine', doneTest: 'Done' }, moved)
      ).toMatchObject({ reason: expect.stringContaining('owner_denied') });
    } finally {
      db.close();
    }
  });
});

describe('deleting the owner session', () => {
  test('removes its goals and their events, and leaves other sessions’ goals', async () => {
    const { db, call } = setup();
    db.exec('PRAGMA foreign_keys = ON');
    const mine = (await call('goal.session.create', { title: 'Mine', doneTest: 'Done' })).goal;
    const other: OperationCaller = { source: 'mcp', sessionId: 'neo:other', role: 'neo' };
    const kept = (await call('goal.session.create', { title: 'Kept', doneTest: 'Done' }, other))
      .goal;
    new SessionRepository(db).deleteSession('neo:root');
    expect(new SessionGoalRepository(db).get(mine.id)).toBeNull();
    expect(new SessionGoalRepository(db).get(kept.id)?.title).toBe('Kept');
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM space_goal_events WHERE goal_id = ?').get(mine.id)
    ).toEqual({ n: 0 });
    db.close();
  });
});

describe('goal journal', () => {
  test('a new structured metric, a journal entry, a works note and next steps can no longer be written', async () => {
    const { db, call, ops } = setup();
    const metric = { name: 'adopters', target: 10, direction: 'increase', baseline: 2 };
    for (const input of [
      { title: 'Grow', metric },
      { ownerSessionId: 'plain', title: 'Grow', metric, ownSession: true },
    ])
      expect(() => call('goal.session.create', input)).toThrow(/unrecognized_keys[\s\S]*"metric"/);
    expect(() =>
      call('goal.session.create', { title: 'Grow', doneTest: 'Ten', nextSteps: ['Post'] })
    ).toThrow(/unrecognized_keys[\s\S]*"nextSteps"/);
    const goal = (await call('goal.session.create', { title: 'Grow', doneTest: 'Ten adopters' }))
      .goal;
    expect(ops.map((op) => op.name)).not.toContain('goal.journal.append');
    for (const field of [{ worksNote: 'Examples help' }, { nextSteps: ['Post'] }])
      expect(() => call('goal.session.update', { goalId: goal.id, ...field })).toThrow(
        new RegExp(`unrecognized_keys[\\s\\S]*"${Object.keys(field)[0]}"`)
      );
    db.close();
  });

  test('stored entries still page newest first, through ties, and an unknown cursor is refused', async () => {
    const { db, call } = setup();
    const goal = (await call('goal.session.create', { title: 'Grow', doneTest: 'Ten adopters' }))
      .goal;
    for (const runId of ['a', 'b', 'c'])
      insertGoalJournalRow(db, {
        goalId: goal.id,
        sessionId: 'neo:root',
        runId,
        done: runId,
        effect: 'e',
        worked: 'w',
        createdAt: 5,
      });
    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 4; page++) {
      const entries = (
        await call('goal.journal.list', {
          goalId: goal.id,
          limit: 1,
          ...(before ? { before } : {}),
        })
      ).entries as { id: string; runId: string }[];
      if (!entries.length) break;
      seen.push(entries[0].runId);
      before = entries[0].id;
    }
    expect(seen).toEqual(['c', 'b', 'a']);
    expect(await call('goal.journal.list', { goalId: goal.id, before: 'missing' })).toEqual({
      accepted: false,
      reason: 'cursor_not_found: before names no entry of this goal; list again without it.',
    });
    db.close();
  });
});
