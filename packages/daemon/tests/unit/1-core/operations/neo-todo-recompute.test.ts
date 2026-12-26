import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type {
  NeoPack,
  NeoTodoCheckResult,
  NeoTodoJudgement,
} from '../../../../src/lib/neo/pack-contract.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { neoPlanCheckWrites } from '../../../../src/storage/repositories/neo-plan-check-worker.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0).reverse()) close();
});

function fixture(legacyCheck = false, legacyResult?: NeoTodoCheckResult) {
  const directory = mkdtempSync(join(tmpdir(), 'neo-todo-plan-'));
  closing.push(() => rmSync(directory, { recursive: true, force: true }));
  let db: Database;
  let store: NeoAskTodoRepository;
  let sessions: NeoTodoSessionRepository;
  const starts: string[] = [];
  const sends: string[] = [];
  const send = { fails: false };
  let activity = 1;
  const facts = new Map<string, NeoTodoJudgement>();
  const receipt = { executionId: 'synthetic-worker', inputId: 'dispatched-input' };
  const pack = {
    id: 'synthetic',
    describe: 'Synthetic facts',
    readFacts: async (todo: NeoTodo) => facts.get(todo.id) ?? { state: 'no_opinion' },
    judge: (_todo: NeoTodo, read: unknown) => read as NeoTodoJudgement,
    todos: {
      schema: () => {},
      check: async (todo: NeoTodo) => {
        if (legacyResult) return legacyResult;
        const read = facts.get(todo.id);
        return {
          done: read?.state === 'done',
          evidence: read?.state === 'done' ? read.evidence : null,
          ...(read?.state === 'failed' ? { failed: read.reason } : {}),
          ...(read?.state === 'blocked'
            ? { blocked: { reason: read.reason, nextAction: 'Resolve the synthetic blocker' } }
            : {}),
        };
      },
    },
  } satisfies NeoPack;
  const open = () => {
    db = new Database(join(directory, 'plan.db'));
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db);
    store = new NeoAskTodoRepository(db);
    sessions = new NeoTodoSessionRepository(db);
    if (!store.getMatter('ask'))
      store.openMatter({
        id: 'ask',
        projectId: null,
        sessionId: 'neo',
        originMessageId: null,
        title: 'Complete ordered plan',
        request: 'Do every step',
        createdAt: 1,
      });
    return createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions,
      packs: () => [legacyCheck ? { ...pack, readFacts: undefined, judge: undefined } : pack],
      invoke: async (_caller, name, input) => {
        if (name === 'work.folder.status')
          return { kind: 'completed', value: { ok: true, value: { state: 'clean' } } };
        if (name === 'work.send' && send.fails)
          return {
            kind: 'completed',
            value: { ok: false, reason: 'not_found', detail: 'session gone' },
          };
        if (name === 'work.start' || name === 'work.send') {
          (name === 'work.start' ? starts : sends).push(String(input.message));
          return {
            kind: 'completed',
            value: {
              ok: true,
              value: {
                ref: { adapter: 'hyperneo', id: 'synthetic-worker' },
                receipt,
                lastActivityAt: Date.now(),
              },
            },
          };
        }
        return {
          kind: 'completed',
          value: {
            ok: true,
            value: {
              status: activity === 1 ? 'stopped' : 'done',
              lastActivityAt: activity,
              ...(activity > 1
                ? {
                    inputEvidence: {
                      receipt,
                      state: 'observed',
                      exchangeCut: false,
                      exchange: [
                        { at: activity, role: 'agent', text: 'Complete synthetic report' },
                      ],
                    },
                    exchange: [
                      { at: activity - 1, role: 'user', text: starts.at(-1)! },
                      { at: activity, role: 'agent', text: 'Complete synthetic report' },
                    ],
                  }
                : {}),
              lastReply: 'Complete synthetic report',
            },
          },
        };
      },
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
    });
  };
  let runner = open();
  closing.push(() => db.close());
  return {
    facts,
    starts,
    sends,
    send,
    claimDoer(id: string) {
      sessions.claimWorker({ adapter: 'hyperneo', id: 'synthetic-worker' }, id);
    },
    answer(id: string, items: string[], text?: string) {
      const { json } = db
        .prepare('SELECT remaining_json AS json FROM neo_todos WHERE id = ?')
        .get(id) as {
        json: string;
      };
      return gatewayFor(db).run(neoPlanCheckWrites, {
        method: 'recordRemaining',
        args: [
          { todoId: id },
          {
            report: { at: JSON.parse(json).asked.at + 1, session: 'synthetic-worker', items, text },
          },
        ],
      });
    },
    progress: () => {
      activity = Date.now() + 1;
    },
    get store() {
      return store;
    },
    get runner() {
      return runner;
    },
    add(id: string, state: NeoTodo['state'] = 'todo') {
      const before = store.listTodos('ask').at(-1);
      const todo = store.addTodo(
        id,
        'ask',
        {
          approvedAt: 1,
          dependsOn: before ? [before.id] : [],
          title: id,
          doneWhen: 'Synthetic facts met',
          check: { pack: 'synthetic', kind: 'met', params: {} },
          instruction: `Perform ${id}`,
          named: null,
        },
        1
      );
      sessions.create(id, {
        verb: 'start',
        adapter: 'hyperneo',
        place: { machine: 'laptop', name: 'synthetic', folder: '/synthetic' },
      });
      if (state !== 'todo') store.updateTodo(todo, { state, report: 'Retain these bytes 🦊' }, 2);
    },
    restart() {
      db.close();
      runner = open();
    },
    refresh: () =>
      runner.refresh((message, error) => {
        throw new Error(message, { cause: error });
      }),
  };
}

describe('ordered ask progression from facts', () => {
  test('failure wins when a legacy check also reports done', async () => {
    const f = fixture(true, {
      done: true,
      failed: 'Observed failure',
      evidence: 'Conflicting success',
    });
    f.add('first', 'doing');
    await f.runner.checkNow(['first'], (_message, error) => {
      throw error;
    });
    expect(f.store.getTodo('first')).toMatchObject({
      state: 'blocked',
      blockedBy: 'failure',
      blockedReason: 'Observed failure',
    });
    expect(f.starts).toHaveLength(0);
  });
  test('a legacy pack check also supersedes a stale human hold', async () => {
    const f = fixture(true);
    f.add('first');
    f.store.updateTodo(
      f.store.getTodo('first')!,
      {
        state: 'blocked',
        blockedBy: 'waiting',
        wait: { since: 2 },
        blockedReason: 'Old question',
        nextAction: 'Answer',
      },
      2
    );
    f.facts.set('first', { state: 'done', evidence: 'Observed completion' });
    await f.runner.checkNow(['first'], (_message, error) => {
      throw error;
    });
    expect(f.store.getTodo('first')).toMatchObject({
      state: 'done',
      blockedBy: null,
      evidence: 'Observed completion',
    });
  });
  test('done starts the next recorded todo through the existing dispatch path', async () => {
    const f = fixture();
    f.add('first');
    f.add('next');
    await f.runner.start('first');
    f.facts.set('first', { state: 'done', evidence: 'Observed completion' });
    await f.runner.checkNow(['first'], (_message, error) => {
      throw error;
    });
    expect(f.store.getTodo('first')?.state).toBe('done');
    expect(f.store.getTodo('next')?.state).toBe('doing');
    expect(f.starts).toHaveLength(2);
    expect(f.starts[1]).toContain('Perform next');
  });

  test('the final step completes without another start', async () => {
    const f = fixture();
    f.add('final');
    await f.runner.start('final');
    f.facts.set('final', { state: 'done', evidence: 'Final evidence' });
    await f.refresh();
    expect(f.store.getTodo('final')?.state).toBe('done');
    expect(f.starts).toHaveLength(1);
  });

  test.each(['done'] as const)(
    'restart completes a %s handoff exactly once across repeated facts',
    async (state) => {
      const f = fixture();
      f.add('first', state);
      f.add('next');
      f.store.updateTodo(f.store.getTodo('first')!, { startedAt: 1 }, 1);
      f.restart();
      await f.refresh();
      await f.refresh();
      f.restart();
      await f.refresh();
      expect(f.store.getTodo('next')?.state).toBe('doing');
      expect(f.starts).toHaveLength(1);
      expect(f.store.getTodo('first')?.report).toBe('Retain these bytes 🦊');
    }
  );

  test.each(['failed', 'blocked'] as const)(
    'a %s check does not advance to a later todo',
    async (state) => {
      const f = fixture();
      f.add('previous', 'done');
      f.add('first', 'blocked');
      f.add('next');
      f.facts.set(
        'first',
        state === 'failed'
          ? { state: 'failed', reason: 'Synthetic failure' }
          : { state: 'blocked', reason: 'Synthetic blocker' }
      );
      await f.refresh();
      expect(f.store.getTodo('first')?.state).toBe('blocked');
      expect(f.store.getTodo('next')?.state).toBe('todo');
      expect(f.starts).toHaveLength(0);
    }
  );

  test('an ask question holds pending work without pausing an already dispatched worker', async () => {
    const f = fixture();
    f.add('running');
    f.add('pending');
    await f.runner.start('running');
    f.store.askQuestion(
      'question',
      'ask',
      {
        text: 'Choose the later step',
        kind: 'yesno',
        options: null,
        multiple: false,
        noLabel: 'No',
        yesLabel: 'Yes',
      },
      Date.now()
    );
    await f.runner.checkNow(['running', 'pending'], (_message, error) => {
      throw error;
    });
    expect(f.store.getTodo('running')?.state).toBe('doing');
    expect(f.store.getTodo('pending')?.state).toBe('blocked');
    f.progress();
    await f.refresh();
    expect(f.store.getTodo('running')?.report).toContain('Complete synthetic report');
    expect(f.starts).toHaveLength(1);
  });

  test('removed stays removed despite done facts and restart', async () => {
    const f = fixture();
    f.add('removed', 'removed');
    f.facts.set('removed', { state: 'done', evidence: 'Late completion' });
    f.restart();
    await f.refresh();
    expect(f.store.getTodo('removed')?.state).toBe('removed');
    expect(f.store.getTodo('removed')?.report).toBe('Retain these bytes 🦊');
    expect(f.starts).toHaveLength(0);
  });

  test('a lane whose check passes stays open until its doer has nothing left', async () => {
    const f = fixture();
    const check = () =>
      f.runner.checkNow(['lane'], (_message, error) => {
        throw error;
      });
    f.add('lane');
    await f.runner.start('lane');
    f.claimDoer('lane');
    f.facts.set('lane', { state: 'done', evidence: 'First PR merged' });
    await check();
    expect(f.store.getTodo('lane')?.state).toBe('doing');
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0]).toContain('Your check passed');
    expect(f.sends[0]).toContain('Perform lane');
    await check();
    expect(f.sends).toHaveLength(1);
    await f.answer('lane', ['next PR']);
    await check();
    expect(f.store.getTodo('lane')?.state).toBe('doing');
    expect(f.sends).toHaveLength(2);
    expect(f.sends[1]).toContain('Continue with: next PR');
    await f.answer('lane', [], 'Merged 2 PRs; coverage 60% to 62%');
    f.store.updateTodo(f.store.getTodo('lane')!, { report: 'No response requested.' }, 9);
    await check();
    expect(f.store.getTodo('lane')).toMatchObject({
      state: 'done',
      report: 'Merged 2 PRs; coverage 60% to 62%',
    });
    expect(f.sends).toHaveLength(2);
  });

  test('a question that cannot be sent blocks the todo and is sent again on the next check', async () => {
    const f = fixture();
    const check = () =>
      f.runner.checkNow(['lane'], (_message, error) => {
        throw error;
      });
    f.add('lane');
    await f.runner.start('lane');
    f.claimDoer('lane');
    f.facts.set('lane', { state: 'done', evidence: 'First PR merged' });
    f.send.fails = true;
    await check();
    expect(f.store.getTodo('lane')).toMatchObject({
      state: 'blocked',
      blockedBy: 'check',
      blockedReason: expect.stringMatching(/^remaining_unsent:/),
    });
    expect(f.sends).toHaveLength(0);
    f.send.fails = false;
    await check();
    expect(f.sends).toHaveLength(1);
    await f.answer('lane', []);
    await check();
    expect(f.store.getTodo('lane')?.state).toBe('done');
  });
});
