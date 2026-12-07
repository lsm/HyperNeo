import { describe, expect, test } from 'bun:test';
import { GOAL_PLACE, GOAL_ROUND_START } from '../../../../src/lib/goals/goal-round-admit.ts';
import { runGoalPlace } from '../../../../src/lib/goals/goal-place.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { openGoalRoundSession } from '../../../../src/storage/repositories/goal-round-worker.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const planner = { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' };

function setup(withPlanner = true) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const goals = new SessionGoalRepository(db);
  const rounds = new GoalRoundRepository(db);
  const jobs = new JobQueueRepository(db);
  const goal = goals.create(
    'neo:root',
    {
      title: 'Ten paying users',
      summary: 'Three pay.',
      ...(withPlanner ? { planner, sink: { id: 'neo.todo', settings: {} } } : {}),
    },
    1
  );
  const place = async () => {
    const results = [];
    for (const job of jobs.dequeue(GOAL_PLACE, 100)) results.push(await runGoalPlace(job, rounds));
    return results;
  };
  const roundRows = () =>
    db
      .prepare(
        'SELECT number, event_cursor AS cursor, observed_revision AS revision, ended_at AS endedAt FROM goal_rounds WHERE goal_id = ? ORDER BY number'
      )
      .all(goal.id) as {
      number: number;
      cursor: number;
      revision: number;
      endedAt: number | null;
    }[];
  const starts = () => jobs.listJobs({ queue: GOAL_ROUND_START }).map((job) => job.payload);
  return { db, goal, goals, jobs, place, roundRows, starts };
}

describe('goal.place job', () => {
  test('a new goal with a planner starts its first round at the goal’s last event', async () => {
    const { db, goal, place, roundRows, starts } = setup();
    try {
      expect(await place()).toEqual([
        { goalId: goal.id, place: 'think', roundId: expect.any(String) },
      ]);
      expect(roundRows()).toEqual([{ number: 1, cursor: 1, revision: 1, endedAt: null }]);
      expect(starts()).toEqual([{ roundId: expect.any(String) }]);
    } finally {
      db.close();
    }
  });

  test('a running round is not started twice', async () => {
    const { db, goal, goals, place, roundRows, starts } = setup();
    try {
      await place();
      goals.update(goals.get(goal.id)!, { summary: 'Four pay.' }, Date.now());
      expect(await place()).toEqual([{ goalId: goal.id, place: 'thinking' }]);
      expect(roundRows()).toHaveLength(1);
      expect(starts()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('every goal event queues one place job for its goal', async () => {
    const { db, goal, goals, jobs, place } = setup();
    try {
      await place();
      goals.update(goals.get(goal.id)!, { summary: 'Four pay.' }, Date.now());
      goals.update(goals.get(goal.id)!, { summary: 'Five pay.' }, Date.now());
      expect(
        jobs.listJobs({ queue: GOAL_PLACE, status: 'pending' }).map((job) => job.payload)
      ).toEqual([{ goalId: goal.id }]);
    } finally {
      db.close();
    }
  });

  test('an unanswered question keeps the goal with the human', async () => {
    const { db, goal, place, roundRows } = setup();
    try {
      db.prepare(
        "INSERT INTO goal_questions (id, goal_id, text, asked_at) VALUES ('q', ?, 'Which city?', 1)"
      ).run(goal.id);
      expect(await place()).toEqual([{ goalId: goal.id, place: 'human' }]);
      expect(roundRows()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a goal without a planner runs no rounds', async () => {
    const { db, goal, place, roundRows } = setup(false);
    try {
      expect(await place()).toEqual([{ goalId: goal.id, place: null }]);
      expect(roundRows()).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('openGoalRoundSession', () => {
  test('only the session of an open round is a round session', async () => {
    const { db, place } = setup();
    try {
      await place();
      db.prepare("UPDATE goal_rounds SET session_id = 'round-1'").run();
      expect(openGoalRoundSession(db, 'round-1')).toBe(true);
      expect(openGoalRoundSession(db, 'someone-else')).toBe(false);
      db.prepare('UPDATE goal_rounds SET ended_at = 5').run();
      expect(openGoalRoundSession(db, 'round-1')).toBe(false);
    } finally {
      db.close();
    }
  });
});
