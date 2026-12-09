import { describe, expect, test } from 'bun:test';
import { runGoalPlace } from '../../../../src/lib/goals/goal-place.ts';
import { GOAL_NEEDS_HUMAN, GOAL_PLACE } from '../../../../src/lib/goals/goal-round-admit.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { runMigration550 } from '../../../../src/storage/schema/m550-legacy-goal-rounds.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { insertGoalJournalRow } from '../../../helpers/goal-journal-row.ts';

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  db.exec('CREATE TEMP VIEW neo_asks AS SELECT * FROM neo_matters');
  const goals = new SessionGoalRepository(db);
  const asks = new NeoAskTodoRepository(db);
  const jobs = new JobQueueRepository(db);
  const session = (id: string, config: Record<string, unknown>) =>
    db
      .prepare(
        `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
         VALUES (?, ?, '2026-01-01', '2026-01-01', 'active', ?, '{}')`
      )
      .run(id, id, JSON.stringify(config));
  const ask = (goalId: string, status: 'open' | 'done' = 'open') => {
    const opened = asks.openMatter({
      id: crypto.randomUUID(),
      goalId,
      sessionId: 'neo:root',
      projectId: null,
      originMessageId: null,
      title: 'Ask',
      request: 'Reach the aim',
      createdAt: 1,
    });
    if (status !== 'open')
      db.prepare("UPDATE neo_matters SET status = 'done' WHERE id = ?").run(opened.id);
    return opened;
  };
  const row = (id: string) =>
    db
      .prepare(
        'SELECT planner, sink, summary, works_note AS worksNote, status FROM neo_goals WHERE id = ?'
      )
      .get(id) as {
      planner: string | null;
      sink: string | null;
      summary: string;
      worksNote: string | null;
      status: string;
    };
  const questions = (goalId: string) =>
    db
      .prepare('SELECT text, answered_at AS answeredAt FROM goal_questions WHERE goal_id = ?')
      .all(goalId);
  const journalCount = (goalId: string) =>
    (
      db.prepare('SELECT COUNT(*) AS n FROM goal_journal WHERE goal_id = ?').get(goalId) as {
        n: number;
      }
    ).n;
  const place = async () => {
    const rounds = new GoalRoundRepository(db);
    const results = [];
    for (const job of jobs.dequeue(GOAL_PLACE, 100)) results.push(await runGoalPlace(job, rounds));
    return results;
  };
  return { db, goals, jobs, session, ask, row, questions, journalCount, place };
}

describe('migration 550: legacy goals run in rounds', () => {
  test('a legacy goal with an open ask gets its owner’s planner, Neo’s todo sink and a round', async () => {
    const { db, goals, session, ask, row, questions, journalCount, place } = setup();
    try {
      session('neo:root', {
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        thinkingLevel: 'think16k',
      });
      const goal = goals.create(
        'neo:root',
        { title: 'Ten paying users', summary: 'Three pay.' },
        1
      );
      db.prepare('UPDATE neo_goals SET works_note = ? WHERE id = ?').run(
        'Demos convert; cold mail does not.',
        goal.id
      );
      insertGoalJournalRow(db, {
        goalId: goal.id,
        sessionId: 'neo:root',
        done: 'Sent five demos',
        effect: 'Two signed',
        evidence: [{ kind: 'url', ref: 'https://example.test/crm' }],
        worked: 'Demos',
        failed: 'Cold mail',
        createdAt: Date.UTC(2026, 0, 2),
      });
      ask(goal.id);
      await place();

      runMigration550(db);

      const migrated = row(goal.id);
      expect(JSON.parse(migrated.planner!)).toEqual({
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        effort: 'think16k',
      });
      expect(JSON.parse(migrated.sink!)).toEqual({
        id: 'neo.todo',
        settings: {
          target: {
            verb: 'start',
            adapter: 'hyperneo',
            provider: 'anthropic',
            model: 'claude-opus-5-5',
            effort: 'think16k',
          },
        },
      });
      expect(migrated.summary).toStartWith('Three pay.');
      expect(migrated.summary).toContain('Demos convert; cold mail does not.');
      expect(migrated.summary).toContain('2026-01-02');
      expect(migrated.summary).toContain('Sent five demos');
      expect(migrated.summary).toContain('Two signed');
      expect(migrated.summary).toContain('https://example.test/crm');
      expect(migrated.summary).toContain('Cold mail');
      expect(migrated.worksNote).toBe('Demos convert; cold mail does not.');
      expect(journalCount(goal.id)).toBe(1);
      expect(questions(goal.id)).toEqual([]);
      expect(await place()).toEqual([
        { goalId: goal.id, place: 'think', roundId: expect.any(String) },
      ]);
    } finally {
      db.close();
    }
  });

  test('a legacy goal with no open ask waits in the human’s queue', async () => {
    const { db, goals, jobs, session, ask, row, questions, place } = setup();
    try {
      session('neo:root', { model: 'claude-sonnet-5-5' });
      const goal = goals.create('neo:root', { title: 'Plan the trip' }, 1);
      ask(goal.id, 'done');
      await place();

      runMigration550(db);

      expect(JSON.parse(row(goal.id).planner!)).toEqual({
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        effort: 'off',
      });
      expect(JSON.parse(row(goal.id).sink!).settings.target).toEqual({
        verb: 'start',
        adapter: 'hyperneo',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        effort: 'off',
      });
      expect(questions(goal.id)).toEqual([
        {
          text: 'This goal has no open ask for its steps: approve a new one or stop the goal.',
          answeredAt: null,
        },
      ]);
      expect(jobs.listJobs({ queue: GOAL_NEEDS_HUMAN })).toHaveLength(1);
      expect(await place()).toEqual([{ goalId: goal.id, place: 'human' }]);
    } finally {
      db.close();
    }
  });

  test('paused goals migrate too; closed goals, round goals and a second run change nothing', async () => {
    const { db, goals, jobs, session, ask, row, questions } = setup();
    try {
      session('neo:root', { model: 'claude-opus-5-5' });
      const paused = goals.create('neo:root', { title: 'Paused' }, 1);
      goals.update(paused, { status: 'paused' }, 2);
      ask(paused.id);
      const closed = goals.create('neo:root', { title: 'Done', summary: 'Met.' }, 1);
      goals.update(closed, { status: 'completed' }, 2);
      const rounds = goals.create(
        'neo:root',
        {
          title: 'Already rounds',
          summary: 'Kept.',
          planner: { provider: 'openai', model: 'gpt-6', effort: 'high' },
          sink: { id: 'neo.todo', settings: {} },
        },
        1
      );

      runMigration550(db);
      const once = [row(paused.id), row(closed.id), row(rounds.id)];
      const needsHuman = jobs.listJobs({ queue: GOAL_NEEDS_HUMAN }).length;
      runMigration550(db);

      expect(row(paused.id).planner).not.toBeNull();
      expect(row(paused.id).status).toBe('paused');
      expect(row(closed.id)).toMatchObject({ planner: null, sink: null, summary: 'Met.' });
      expect(JSON.parse(row(rounds.id).planner!)).toEqual({
        provider: 'openai',
        model: 'gpt-6',
        effort: 'high',
      });
      expect(row(rounds.id).summary).toBe('Kept.');
      expect([row(paused.id), row(closed.id), row(rounds.id)]).toEqual(once);
      expect(jobs.listJobs({ queue: GOAL_NEEDS_HUMAN })).toHaveLength(needsHuman);
      expect(questions(paused.id)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
