import { describe, expect, mock, test } from 'bun:test';
import { GOAL_ROUND } from '@hyperneo/prompts';
import { runGoalPlace } from '../../../../src/lib/goals/goal-place.ts';
import {
  GOAL_NEEDS_HUMAN,
  GOAL_PLACE,
  GOAL_ROUND_START,
} from '../../../../src/lib/goals/goal-round-admit.ts';
import {
  endGoalRound,
  endGoalRoundOnFailedPrompt,
  endGoalRoundWhenIdle,
  endStrandedGoalRounds,
  sessionIdle,
  runGoalRoundStart,
  settleDeadGoalRoundStart,
} from '../../../../src/lib/goals/goal-round-start.ts';
import { createMailboxDeadHandler } from '../../../../src/lib/mailbox/failure.ts';
import {
  handoffPromptToMailbox,
  type MailboxHandoffArgs,
  type MailboxHandoffOutcome,
} from '../../../../src/lib/mailbox/handoff.ts';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository.ts';
import type { Job } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { openGoalRoundSession } from '../../../../src/storage/repositories/goal-round-worker.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const planner = { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' };

async function setup() {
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
      doneTest: 'Ten invoices paid.',
      planner,
      sink: { id: 'neo.todo', settings: {} },
    },
    1
  );
  const place = async () => {
    const results = [];
    for (const job of jobs.dequeue(GOAL_PLACE, 100)) results.push(await runGoalPlace(job, rounds));
    return results;
  };
  await place();
  const [startJob] = jobs.dequeue(GOAL_ROUND_START, 1) as Job[];
  const roundId = (startJob.payload as { roundId: string }).roundId;
  const sessions = new Set<string>();
  const handoffs = new Map<string, unknown>();
  const deps = {
    rounds,
    releaseSession: mock(async (id: string) => {
      sessions.delete(id);
    }),
    sessionExists: (id: string) => sessions.has(id),
    createSession: mock(async (params: { sessionId?: string }) => {
      sessions.add(params.sessionId!);
      return params.sessionId!;
    }),
    brief: mock(async () => 'Goal: Ten paying users'),
    handoff: mock(
      async (args: {
        messageUuid?: string;
        to: string;
        message: unknown;
      }): Promise<MailboxHandoffOutcome> => {
        handoffs.set(args.messageUuid!, args);
        return { kind: 'enqueued', id: 'entry' };
      }
    ),
  };
  const round = () =>
    db
      .prepare(
        'SELECT session_id AS sessionId, ended_at AS endedAt, outcome FROM goal_rounds WHERE id = ?'
      )
      .get(roundId) as { sessionId: string | null; endedAt: number | null; outcome: string | null };
  const questions = () =>
    db.prepare('SELECT id, text FROM goal_questions WHERE goal_id = ?').all(goal.id) as {
      id: string;
      text: string;
    }[];
  const humanJobs = () => jobs.listJobs({ queue: GOAL_NEEDS_HUMAN }).map((job) => job.payload);
  return {
    db,
    goal,
    rounds,
    jobs,
    place,
    startJob,
    roundId,
    deps,
    handoffs,
    round,
    questions,
    humanJobs,
  };
}

describe('goal.round.start job', () => {
  for (const status of ['paused', 'archived'] as const) {
    test(`${status} withdraws a queued start even after reactivation`, async () => {
      const { db, goal, startJob, deps, place, questions, jobs, roundId } = await setup();
      try {
        const goals = new SessionGoalRepository(db);
        const stopped = goals.update(goal, { status }, Date.now());
        goals.update(stopped, { status: 'active' }, Date.now());
        await runGoalRoundStart(startJob, deps);
        expect(deps.createSession).not.toHaveBeenCalled();
        expect(deps.handoff).not.toHaveBeenCalled();
        expect(questions()).toEqual([]);
        await place();
        const fresh = jobs.dequeue(GOAL_ROUND_START, 10);
        expect(fresh).toHaveLength(1);
        expect(fresh[0].payload.roundId).not.toBe(roundId);
        await runGoalRoundStart(fresh[0], deps);
        expect(deps.handoff).toHaveBeenCalledTimes(1);
      } finally {
        db.close();
      }
    });
  }

  test('a second concurrent edit leaves the retry to the queue without a prompt', async () => {
    const { db, startJob, deps } = await setup();
    try {
      const brief = mock(async () => null);
      await expect(runGoalRoundStart(startJob, { ...deps, brief })).rejects.toThrow('goal_changed');
      expect(brief).toHaveBeenCalledTimes(2);
      expect(deps.createSession).not.toHaveBeenCalled();
      expect(deps.handoff).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  test('a withdrawal during a conflicting read skips the second read', async () => {
    const { db, goal, startJob, deps } = await setup();
    try {
      const brief = mock(async () => {
        new SessionGoalRepository(db).update(goal, { status: 'paused' }, Date.now());
        return null;
      });
      await runGoalRoundStart(startJob, { ...deps, brief });
      expect(brief).toHaveBeenCalledTimes(1);
      expect(deps.createSession).not.toHaveBeenCalled();
      expect(deps.handoff).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  test('a pause while reading the brief prevents prompt delivery', async () => {
    const { db, goal, startJob, deps, roundId } = await setup();
    try {
      await runGoalRoundStart(startJob, {
        ...deps,
        brief: async () => {
          new SessionGoalRepository(db).update(goal, { status: 'paused' }, Date.now());
          return 'Interrupted';
        },
      });
      expect(deps.handoff).not.toHaveBeenCalled();
      expect(deps.sessionExists(roundId)).toBe(false);
    } finally {
      db.close();
    }
  });

  test('pause during session creation releases the unused session without sending a prompt', async () => {
    const { db, goal, startJob, deps, roundId, questions } = await setup();
    try {
      await runGoalRoundStart(startJob, {
        ...deps,
        createSession: async (params) => {
          const id = await deps.createSession(params);
          new SessionGoalRepository(db).update(goal, { status: 'paused' }, Date.now());
          return id;
        },
      });
      expect(deps.sessionExists(roundId)).toBe(false);
      expect(deps.handoff).not.toHaveBeenCalled();
      expect(questions()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('starts one session with the planner settings and hands it the round prompt and brief', async () => {
    const { db, startJob, roundId, deps, handoffs, round } = await setup();
    try {
      await runGoalRoundStart(startJob, deps);
      expect(deps.createSession).toHaveBeenCalledTimes(1);
      expect(deps.createSession.mock.calls[0][0]).toMatchObject({
        sessionId: roundId,
        config: {
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          thinkingLevel: expect.any(String),
        },
      });
      expect(round().sessionId).toBe(roundId);
      expect(openGoalRoundSession(db, roundId)).toBe(true);
      const [handoff] = [...handoffs.values()] as {
        to: string;
        once?: boolean;
        message: { message: { content: string } };
      }[];
      expect(handoff.once).toBe(true);
      const content = handoff.message.message.content;
      expect(content).toContain(GOAL_ROUND.split('\n')[0]);
      expect(content).toContain(roundId);
      expect(content).toContain('Goal: Ten paying users');
    } finally {
      db.close();
    }
  });

  test('a retried start reuses the round’s session and hands the prompt over once', async () => {
    const { db, startJob, deps, handoffs } = await setup();
    try {
      await runGoalRoundStart(startJob, deps);
      await runGoalRoundStart(startJob, deps);
      expect(deps.createSession).toHaveBeenCalledTimes(1);
      expect(deps.handoff).toHaveBeenCalledTimes(2);
      const [first, second] = deps.handoff.mock.calls.map(([args]) => args) as {
        messageUuid?: string;
        once?: boolean;
      }[];
      expect(first).toMatchObject({
        messageUuid: `goal-round:${startJob.payload.roundId}`,
        once: true,
      });
      expect(second).toMatchObject({ messageUuid: first.messageUuid, once: true });
      expect(handoffs.size).toBe(1);
    } finally {
      db.close();
    }
  });

  test('a start that keeps failing closes the round and asks the human with the error', async () => {
    const { db, startJob, rounds, place, round, questions, humanJobs } = await setup();
    try {
      await settleDeadGoalRoundStart(
        { ...startJob, error: 'Model unavailable' },
        { rounds, releaseSession: async () => {}, sessionExists: () => false }
      );
      expect(round()).toMatchObject({ endedAt: expect.any(Number), outcome: 'none' });
      const [question] = questions();
      expect(question.text).toContain('Round 1 could not start: Model unavailable');
      expect(humanJobs()).toEqual([{ questionId: question.id }]);
      expect(await place()).toEqual([expect.objectContaining({ place: 'human' })]);
    } finally {
      db.close();
    }
  });

  test('a start that dies after creating its session releases that session', async () => {
    const { db, startJob, roundId, rounds, deps, round } = await setup();
    try {
      deps.handoff.mockImplementation(async () => ({ kind: 'rejected' as const, reason: 'full' }));
      await expect(runGoalRoundStart(startJob, deps)).rejects.toThrow('full');
      const releaseSession = mock(async () => {});
      await settleDeadGoalRoundStart(
        { ...startJob, error: 'round prompt handoff rejected: full' },
        { rounds, releaseSession, sessionExists: deps.sessionExists }
      );
      expect(round()).toMatchObject({ endedAt: expect.any(Number), outcome: 'none' });
      expect(releaseSession).toHaveBeenCalledWith(roundId);
    } finally {
      db.close();
    }
  });
});

describe('goal round end on idle', () => {
  test('a round that ended without an action goes to the human and its session is released', async () => {
    const { db, startJob, roundId, rounds, deps, place, round, questions, humanJobs } =
      await setup();
    try {
      await runGoalRoundStart(startJob, deps);
      const releaseSession = mock(async () => {});
      await endGoalRound(roundId, { rounds, releaseSession });
      expect(round()).toMatchObject({ endedAt: expect.any(Number), outcome: 'none' });
      expect(releaseSession).toHaveBeenCalledWith(roundId);
      expect(questions().map(({ text }) => text)).toEqual(['Round 1 ended without a decision.']);
      expect(humanJobs()).toHaveLength(1);
      expect(openGoalRoundSession(db, roundId)).toBe(false);
      expect(await place()).toEqual([expect.objectContaining({ place: 'human' })]);
    } finally {
      db.close();
    }
  });

  test('a round that handed off a step ends and the goal waits on it', async () => {
    const { db, goal, startJob, roundId, rounds, deps, place, round, questions } = await setup();
    try {
      await runGoalRoundStart(startJob, deps);
      const write = {
        roundId,
        action: 'step' as const,
        revision: goal.revision,
        note: 'Price first.',
        summary: 'Pricing next.',
        steps: [
          { id: 's1', title: 'Price', doneWhen: 'Priced', instruction: 'Price it.', plan: false },
        ],
        question: null,
        measure: { observed: 'No current reading.', verdict: 'unknown' as const, from: [] },
        by: 'goal_round',
        sessionId: roundId,
        now: 2,
      };
      expect(await rounds.act(write)).toBeNull();
      const releaseSession = mock(async () => {});
      await endGoalRound(roundId, { rounds, releaseSession });
      expect(round()).toMatchObject({ endedAt: expect.any(Number), outcome: 'step' });
      expect(questions()).toEqual([]);
      expect(await place()).toEqual([expect.objectContaining({ place: 'wait' })]);
    } finally {
      db.close();
    }
  });

  test('ending a round does not wait for its session to be released', async () => {
    const { db, startJob, roundId, rounds, deps, round } = await setup();
    try {
      await runGoalRoundStart(startJob, deps);
      const releaseSession = mock(() => new Promise<void>(() => {}));
      await endGoalRound(roundId, { rounds, releaseSession });
      expect(round().endedAt).toEqual(expect.any(Number));
      expect(releaseSession).toHaveBeenCalledWith(roundId);
    } finally {
      db.close();
    }
  });

  test('an idle session that runs no open round is left alone', async () => {
    const { db, rounds } = await setup();
    try {
      const releaseSession = mock(async () => {});
      await endGoalRound('someone-else', { rounds, releaseSession });
      expect(releaseSession).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  test('after a restart, an open round whose session is not working is ended', async () => {
    const { db, startJob, roundId, rounds, deps, round, questions } = await setup();
    try {
      await runGoalRoundStart(startJob, deps);
      const releaseSession = mock(async () => {});
      await endStrandedGoalRounds({ rounds, releaseSession, isProcessing: () => true });
      expect(round().endedAt).toBeNull();
      await endStrandedGoalRounds({ rounds, releaseSession, isProcessing: () => false });
      expect(round()).toMatchObject({ endedAt: expect.any(Number), outcome: 'none' });
      expect(releaseSession).toHaveBeenCalledWith(roundId);
      expect(questions().map(({ text }) => text)).toEqual(['Round 1 ended without a decision.']);
    } finally {
      db.close();
    }
  });

  test('an idle publish ends the round only if the session is still idle after it settles', async () => {
    const { db, startJob, roundId, rounds, deps, round } = await setup();
    try {
      await runGoalRoundStart(startJob, deps);
      const releaseSession = mock(async () => {});
      await endGoalRoundWhenIdle(roundId, {
        rounds,
        releaseSession,
        isIdle: () => false,
        settleMs: 0,
      });
      expect(round().endedAt).toBeNull();
      await endGoalRoundWhenIdle(roundId, {
        rounds,
        releaseSession,
        isIdle: () => true,
        settleMs: 0,
      });
      expect(round().endedAt).toEqual(expect.any(Number));
    } finally {
      db.close();
    }
  });

  test('only a persisted idle state counts as idle', () => {
    expect(sessionIdle(undefined)).toBe(true);
    expect(sessionIdle(JSON.stringify({ status: 'idle' }))).toBe(true);
    for (const status of ['processing', 'rate_limit_cooldown', 'waiting_for_input', 'interrupted'])
      expect(sessionIdle(JSON.stringify({ status }))).toBe(false);
  });

  test('a session with a queued delivery is not done with its round', async () => {
    const { db, startJob, roundId, rounds, jobs, deps } = await setup();
    try {
      await runGoalRoundStart(startJob, deps);
      expect(await rounds.deliveryPending(roundId)).toBe(false);
      const mailbox = jobs.enqueue({
        queue: 'mailbox',
        payload: { to: { kind: 'session', sessionId: roundId } },
      });
      expect(await rounds.deliveryPending(roundId)).toBe(true);
      jobs.dequeue('mailbox', 1);
      expect(await rounds.deliveryPending(roundId)).toBe(true);
      jobs.complete(mailbox.id, {});
      const delivery = jobs.enqueue({ queue: 'message_delivery', payload: { sessionId: roundId } });
      expect(await rounds.deliveryPending(roundId)).toBe(true);
      jobs.dequeue('message_delivery', 1);
      expect(await rounds.deliveryPending(roundId)).toBe(true);
      jobs.complete(delivery.id, {});
      expect(await rounds.deliveryPending(roundId)).toBe(false);
    } finally {
      db.close();
    }
  });

  test('a round whose prompt was never delivered ends and asks the human', async () => {
    const { db, startJob, roundId, rounds, jobs, deps, place, round, questions } = await setup();
    try {
      db.exec('PRAGMA foreign_keys = OFF');
      deps.handoff.mockImplementation((args) =>
        handoffPromptToMailbox({
          ...(args as Omit<MailboxHandoffArgs, 'jobQueue'>),
          jobQueue: jobs,
        })
      );
      await runGoalRoundStart(startJob, deps);
      const releaseSession = mock(async () => {});
      const sdkMessageRepo = new SDKMessageRepository(db);
      const failed: Promise<void>[] = [];
      const deadLetter = createMailboxDeadHandler(() => {}, {
        sdkMessageRepo,
        saveFailed: async (sessionId, message, origin) =>
          sdkMessageRepo.saveUserMessage(sessionId, message, 'failed', origin),
        publishFailed: async (sessionId) => {
          failed.push(endGoalRoundOnFailedPrompt(sessionId, { rounds, releaseSession }));
        },
      });
      await endGoalRoundOnFailedPrompt(roundId, { rounds, releaseSession });
      expect(round().endedAt).toBeNull();
      const [prompt] = jobs.dequeue('mailbox', 1) as Job[];
      deadLetter({ ...prompt, status: 'dead', error: 'delivery failed' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await Promise.all(failed);
      expect(failed).toHaveLength(1);
      expect(round()).toMatchObject({ endedAt: expect.any(Number), outcome: 'none' });
      expect(releaseSession).toHaveBeenCalledWith(roundId);
      expect(questions().map(({ text }) => text)).toEqual([
        'Round 1 could not start: its prompt was not delivered',
      ]);
      expect(await place()).toEqual([expect.objectContaining({ place: 'human' })]);
    } finally {
      db.close();
    }
  });

  test('an idle session with no open round is not checked again', async () => {
    const { db, rounds } = await setup();
    try {
      const isIdle = mock(() => true);
      await endGoalRoundWhenIdle('someone-else', {
        rounds,
        releaseSession: async () => {},
        isIdle,
        settleMs: 0,
      });
      expect(isIdle).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
