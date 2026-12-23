import { createGoalAnswerOperation } from '../../../../src/lib/goals/goal-answer.ts';
import { insertGoalQuestion } from '../../../../src/storage/repositories/goal-round-worker.ts';
import { createGoalRoundActions } from '../../../../src/lib/goals/goal-round-actions.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { withCodingWorkGoal } from '../../../../src/lib/neo/packs/coding/work-goal.ts';
import { withCodingMergeContext } from '../../../../src/lib/neo/packs/coding/merge-context.ts';
import { deliverNeoTurnReport } from '../../../../src/lib/neo/turn-report.ts';
import { withCodingWorkerStartBrief } from '../../../../src/lib/neo/packs/coding/worker-worktree-brief';
import { createComputerUsePack } from '../../../../src/lib/neo/packs/computer-use/pack.ts';
import { createDelegationPack } from '../../../../src/lib/neo/packs/delegation/pack.ts';
import { createPackPreferenceOperations } from '../../../../src/lib/neo/preference-operations.ts';
import {
  describeClaudeSession,
  readLiveClaudeSessions,
  requireClaudeLiveStatus,
} from '../../../../src/lib/drivers/claude-desktop-adapter.ts';
import type { WorkRef } from '../../../../src/lib/drivers/types.ts';
import { configureWorkerSandbox } from '../../../../src/lib/drivers/worker-sandbox';
import { NEO_PACK_CODING_WORKER_RULES, NEO_PACK_DELEGATION_WORKER } from '@hyperneo/prompts';
import { createNeoQuestionAnswerDelivery } from '../../../../src/lib/neo/question-answer-delivery.ts';
import { driverExchangeReport, readDriverLanded } from '../../../../src/lib/neo/driver-work.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import { planNudge } from '../../../../src/lib/neo/nudge.ts';
import { withCodingWorkerProvenance } from '../../../../src/lib/neo/packs/coding/worker-provenance.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { vi } from 'vitest';
import { workerEngine, workerIdentity } from '@hyperneo/shared/types/worker-identity';
import { openHumanCard } from '../../../../src/lib/neo/human-card.ts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  neoAttentionUuid,
  type NeoAttentionEvent,
} from '../../../../src/lib/neo/attention/decide.ts';
import type { NeoPack, NeoTodoCheckResult } from '../../../../src/lib/neo/pack-contract.ts';
import {
  createNeoTodoRunner,
  neoTodoNeedsYouNote,
  neoTodoNote,
  neoTodoStateEvent,
  neoTurnQuestionDue,
  neoTurnQuestionGone,
  planNeoTodoCheck,
  planNeoTodoSettled,
  requireNeoTodoStartable,
} from '../../../../src/lib/neo/todo-runner.ts';
import { neoAttentionNotes } from '../../helpers/neo-attention-notes.ts';
import { workerInputWrites } from '../../../../src/storage/repositories/worker-input-worker.ts';
import { recordedWorkInvoke } from '../../helpers/recorded-work-invoke.ts';
import type { OperationOutcome } from '../../../../src/lib/operations/invoke.ts';
import type { NeoMemory } from '../../../../src/storage/repositories/neo-memory-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { qualifyRemoteOrigin, renderAddress } from '../../../../src/lib/mailbox/address.ts';
import { sessionSender } from '../../../../src/lib/messaging/message-send.ts';
import { clearModelsCache, setModelsCache } from '../../../../src/lib/model-service.ts';
import { breakdownId, decidePlanBreakdown } from '../../../../src/lib/neo/plan-breakdown.ts';

const blockerCard = (
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  todoId: string
) => {
  const todo = store.getTodo(todoId)!;
  const ref = sessions.readRef(todoId)!;
  const source = {
    ...workerIdentity(ref, null),
    provider: workerEngine(ref.adapter),
    link: null,
  };
  const card = openHumanCard(
    store,
    crypto.randomUUID(),
    todo.askId,
    {
      text: `"${todo.title}" is blocked. Which host should it use?`,
      kind: 'reply',
      options: null,
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todoId,
      document: todo.report,
      sourceSession: source,
    },
    Date.now()
  );
  store.questionAnswers.bind(card.id, todoId, source);
  return card;
};

function coverTodo(store: NeoAskTodoRepository, todo: NeoTodo, now = Date.now()) {
  return store.askQuestion(
    crypto.randomUUID(),
    todo.askId,
    {
      text: 'Which scope should the worker use?',
      kind: 'reply',
      options: null,
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todos: [todo.id],
    },
    now
  );
}

const ref = { adapter: 'hyperneo', id: 'worker-1' };
const receipt = { executionId: ref.id, inputId: 'input-1' };
const observed = (text: string, at: number) => ({
  receipt,
  state: 'observed',
  exchange: [{ at, role: 'agent', text }],
  exchangeCut: false,
});
const completed = (value: unknown): OperationOutcome =>
  ({ kind: 'completed', value }) as OperationOutcome;

function setup(
  packDone: boolean | null = null,
  dbPath = ':memory:',
  beforeInvoke?: (name: string) => void | Promise<void>,
  beforeTell?: () => void,
  queueFollowUp?: Parameters<typeof createNeoTodoRunner>[0]['queueFollowUp']
) {
  const db = new Database(dbPath);
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  db.prepare(
    "INSERT INTO neo_conversation (singleton,id,created_at) VALUES (1,'conversation',0)"
  ).run();
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: 'm1',
    title: 'iOS card',
    request: 'Redo the iOS card',
    createdAt: 1,
  });
  const calls: { name: string; input: Record<string, unknown>; workerTemplate?: string }[] = [];
  const told: string[] = [];
  const toldKeys: (string | undefined)[] = [];
  const events: NeoAttentionEvent[] = [];
  const reports = neoAttentionNotes(db, store, (text) => {
    told.push(text);
    toldKeys.push('turn.report');
  });
  let prOpen: boolean | Promise<boolean> = false;
  const checkedTodos: string[] = [];
  let status: unknown = null;
  let sendResult: unknown;
  let startResult: (input: Record<string, unknown>) => unknown = () => undefined;
  let found: (cursor: unknown) => unknown = () => ({ places: [], unreachable: [] });
  const recall = vi.fn<(_query: string) => Promise<NeoMemory[]>>().mockResolvedValue([]);
  let history: unknown;
  let result: NeoTodoCheckResult | null | undefined;
  const pack = {
    id: 'coding',
    describe: 'coding',
    instructions: () => null,
    workerRules: 'Rules for this work: prove it by running it.',
    workerBrief: withCodingWorkerProvenance,
    todos: {
      schema: () => {},
      check: async (todo: NeoTodo) => {
        checkedTodos.push(todo.id);
        if (result !== undefined) return result;
        return packDone === null ? null : { done: packDone, evidence: '#1 已合并' };
      },
      waiting: async (todos) => new Set((await prOpen) ? todos.map((todo) => todo.id) : []),
    },
  } satisfies NeoPack;
  const packs: NeoPack[] = [pack];
  const tell = async (_ask: unknown, _todo: unknown, note: string, key?: string) => {
    beforeTell?.();
    told.push(note);
    toldKeys.push(key);
  };
  const attend = async (event: NeoAttentionEvent) => {
    beforeTell?.();
    events.push(event);
    if (
      'latestAt' in event.facts ||
      'focused' in event.facts ||
      typeof event.facts.wakeKey === 'string' ||
      event.facts.cardWaitProgress === true
    )
      return reports.attend(event);
    told.push(String(event.facts.text));
    toldKeys.push(event.kind);
  };
  const runnerDeps: Parameters<typeof createNeoTodoRunner>[0] = {
    memories: recall,
    limits: () => ({ running: 99, perGroup: 99 }),
    write: gatewayFor(db).run.bind(gatewayFor(db)),
    store,
    sessions,
    queueFollowUp,
    invoke: recordedWorkInvoke(sessions.inputs, async (caller, name, input) => {
      await beforeInvoke?.(name);
      calls.push({
        name,
        input,
        ...(caller.workerTemplate ? { workerTemplate: caller.workerTemplate } : {}),
      });
      if (name === 'work.start')
        return completed(
          startResult(input) ?? {
            ok: true,
            value: { ref, receipt, lastActivityAt: 1_000, link: '/session/w' },
          }
        );
      if (name === 'work.find') return completed(found(input.cursor));
      if (name === 'work.read') return completed(history);
      if (name === 'work.send')
        return completed(sendResult ?? { ok: true, value: { delivered: true, receipt } });
      return completed(status);
    }),
    packs: () => packs,
    tell,
    attend,

    changed: () => {},
  };
  const runner = createNeoTodoRunner(runnerDeps);
  const add = (
    check: NeoTodo['check'] = null,
    instruction: string | null = 'Build the rows.',
    adapter = 'hyperneo',
    place: { machine: string; name: string; folder?: string; daemon?: string } = {
      machine: 'laptop',
      name: 'repo',
      folder: '/repo',
    }
  ) => {
    const todo = store.addTodo(
      crypto.randomUUID(),
      'ask',
      {
        approvedAt: 1,
        dependsOn: [],
        title: 'Rows',
        doneWhen: 'PR merged',
        check,
        instruction,
        named: null,
      },
      1
    );
    sessions.create(todo.id, {
      verb: 'start',
      adapter,
      place,
    });
    return todo;
  };
  return {
    db,
    store,
    sessions,
    runner,
    restart: () => createNeoTodoRunner(runnerDeps),
    calls,
    told,
    toldKeys,
    events,
    attend,
    reports,
    checkedTodos,
    packs,
    add,
    recall,
    setStatus: (value: unknown) => {
      status = value;
    },
    setHistory: (value: unknown) => {
      history = value;
    },
    setFound: (value: unknown) => {
      found = () => value;
    },
    setFindPage: (value: (cursor: unknown) => unknown) => {
      found = value;
    },
    setPrOpen: (value: boolean | Promise<boolean>) => {
      prOpen = value;
    },
    setStart: (value: (input: Record<string, unknown>) => unknown) => {
      startResult = value;
    },
    setSend: (value: unknown) => {
      sendResult = value;
    },
    setResult: (value: NeoTodoCheckResult | null) => {
      result = value;
    },
  };
}

test.each([
  ['hyperneo', true, true],
  ['hyperneo', false, false],
  ['hyperneo', null, false],
  ['codex-desktop', true, false],
] as const)(
  'dispatch scopes the task brief for %s desktop scope %s',
  async (adapter, desktop, templated) => {
    const h = setup();
    try {
      h.packs.push(
        createComputerUsePack(),
        createDelegationPack(() => h.db)
      );
      h.packs[0].workGoal = (brief, goal) =>
        withCodingMergeContext(withCodingWorkGoal(brief, goal), [
          {
            repo: 'example/project',
            policy: { mergePolicy: 'review_bot', mergeBy: 'daemon' },
          },
        ]);
      const todo = h.add(
        { pack: 'coding', kind: 'pr_merged', params: {} },
        'Build the rows.',
        adapter
      );
      if (desktop !== null)
        h.db
          .prepare('UPDATE neo_todos SET desktop_apps = ?, named = ? WHERE id = ?')
          .run(
            '[{"bundleId":"com.apple.finder","name":"Finder"}]',
            JSON.stringify({ desktopControl: desktop }),
            todo.id
          );
      await h.runner.start(todo.id);
      const call = h.calls.find(({ name }) => name === 'work.start');
      expect(call?.workerTemplate).toBe(templated ? 'worker.desktop' : undefined);
      const brief = String(call?.input.message);
      expect(brief.includes('Rules for this work: prove it by running it.')).toBe(!templated);
      expect(brief.includes('example/project merge policy: review_bot')).toBe(!templated);
      expect(/\bNeo\b|HyperNeo|message\.send/i.test(brief)).toBe(!templated);
      expect(brief).toContain('Delegation preferences');
      expect(brief).toContain('PR merged');
      expect(brief.includes('desktop_permissions_required')).toBe(desktop === true && !templated);
      expect(brief).toContain('Build the rows.');
    } finally {
      h.db.close();
    }
  }
);

describe('neo todo runner', () => {
  test('adds one todo-text memory lookup to a new worker brief', async () => {
    const h = setup();
    try {
      h.recall.mockResolvedValueOnce([
        {
          key: 'ci-runs-tests',
          content: 'Let CI run the daemon tests.',
          createdBySession: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ]);
      const instruction = 'Fix the loader and run the daemon tests.';
      const todo = h.add(null, instruction);
      await h.runner.start(todo.id);
      expect(h.recall.mock.calls).toEqual([[`${todo.title}\n${instruction}`]]);
      const message = String(h.calls.find((call) => call.name === 'work.start')!.input.message);
      const heading = "Neo's saved memories that may apply to this task:";
      expect(message).toContain(heading);
      expect(message).toContain('- ci-runs-tests: Let CI run the daemon tests.');
      expect(message.indexOf(heading)).toBeLessThan(message.indexOf(instruction));
      expect(message).not.toMatch(/memory\.(read|search)/);
    } finally {
      h.db.close();
    }
  });

  test('does not look up memories for a follow-up send', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      h.setStatus({ ok: true, value: { ref, status: 'done', lastActivityAt: 1_000 } });
      const instruction = 'Continue with the next step.';
      await h.runner.proceed(todo.id, instruction);
      const message = String(h.calls.find((call) => call.name === 'work.send')!.input.message);
      expect(message).toContain(instruction);
      expect(message).not.toContain('ci-runs-tests');
      expect(h.recall).toHaveBeenCalledTimes(1);
    } finally {
      h.db.close();
    }
  });

  test('starts the worker without memories when the lookup fails', async () => {
    const h = setup();
    try {
      h.recall.mockRejectedValueOnce(new Error('Search unavailable'));
      const todo = h.add();
      await h.runner.start(todo.id);
      expect(h.recall).toHaveBeenCalledTimes(1);
      const message = String(h.calls.find((call) => call.name === 'work.start')!.input.message);
      expect(message).toContain(todo.instruction!);
      expect(message).not.toContain("Neo's saved memories");
    } finally {
      h.db.close();
    }
  });

  test('long worker instructions refuse an oversized brief instead of cutting delegation data', async () => {
    const h = setup();
    try {
      h.packs.push(createDelegationPack(() => h.db));
      const outcome = await h.runner.start(h.add(null, 'Long task. '.repeat(2000)).id);
      expect(outcome).toMatchObject({
        ok: true,
        todo: { state: 'blocked', blockedBy: 'failure' },
      });
      if (!('todo' in outcome)) throw new Error('Expected a todo outcome');
      expect(outcome.todo.blockedReason).toContain('message_too_large');
      expect(h.calls.filter((call) => call.name === 'work.start')).toEqual([]);
    } finally {
      h.db.close();
    }
  });
  test('coding workers receive shared delegation rules and the next worker sees changed values', async () => {
    const h = setup();
    try {
      const shared = createDelegationPack(() => h.db);
      h.packs.push(shared);
      const check = { pack: 'coding', kind: 'pr_merged', params: {} };
      await h.runner.start(h.add(check).id);
      const set = createPackPreferenceOperations(h.db, () => h.packs).find(
        (op) => op.name === 'pack.preferences.set'
      )!;
      await set.execute(
        set.inputSchema.parse({
          pack: 'delegation',
          scope: { kind: 'global', key: '' },
          key: 'payment',
          value: 'fillStop',
        }),
        { source: 'rpc', principal: 'local' }
      );
      await h.runner.start(h.add(check).id);
      const messages = h.calls
        .filter((call) => call.name === 'work.start')
        .map((call) => String(call.input.message));
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain('"payment":{"value":"self","configured":false}');
      expect(messages[1]).toContain('"payment":{"value":"fillStop","configured":true}');
      for (const message of messages) {
        expect(message).toContain(NEO_PACK_DELEGATION_WORKER);
        expect(message).toContain('Rules for this work');
      }
    } finally {
      h.db.close();
    }
  });
  test.each(['doing', 'done', 'blocked', 'todo'] as const)(
    'reports direct human work once on an open ask with todo state %s',
    async (state) => {
      const h = setup(false);
      try {
        const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
        await h.runner.start(todo.id);
        const at = Date.now() + 100;
        h.store.updateTodo(h.store.getTodo(todo.id)!, { state, report: 'Prior work' }, at - 50);
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: at + 100,
            recentInputs: [
              {
                at,
                text: 'Please change the heading directly.',
                human: true,
                inputId: 'human-input',
              },
            ],
            turnEnds: [
              { id: 'human-turn', startedAt: at, at: at + 100, message: 'Changed the heading.' },
            ],
          },
        });
        await h.runner.refresh(() => {});
        await h.runner.refresh(() => {});
        const reports = h.told.filter((note) => note.startsWith('The human worked directly'));
        expect(reports).toHaveLength(1);
        expect(reports[0]).toContain(`ask iOS card, todo ${todo.id}`);
        expect(reports[0]).toContain('The human said: Please change the heading directly.');
        expect(reports[0]).toContain('The worker replied: Changed the heading.');
        expect(reports[0]).not.toContain('dispatch');
        expect(h.events.filter((event) => String(event.facts.text).includes('human'))).toEqual([]);
      } finally {
        h.db.close();
      }
    }
  );

  test('direct human work is told as it is when a newer worker turn is read with it', async () => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const at = Date.now() + 100;
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: at + 300,
          recentInputs: [
            { at, text: 'Use the blue palette.', human: true, inputId: 'human-input' },
            { at: at + 200, text: 'And ship it.', human: true, inputId: 'human-input-2' },
          ],
          turnEnds: [
            { id: 'human-turn', startedAt: at, at: at + 100, message: 'Switched to blue.' },
            { id: 'human-turn-2', startedAt: at + 200, at: at + 300, message: 'Shipped.' },
          ],
        },
      });
      await h.runner.refresh(() => {});
      await h.runner.refresh(() => {});
      const reports = h.told.filter((note) => note.startsWith('The human worked directly'));
      expect(reports.map((note) => /The human said: (.+)/.exec(note)?.[1])).toEqual([
        'Use the blue palette.',
        'And ship it.',
      ]);
      expect(h.toldKeys.filter((key) => key === 'turn.report')).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('reports tracked human turns only after the follow anchor without a dispatch', async () => {
    const h = setup(false);
    try {
      const todo = h.add(null, null);
      const at = Date.now() + 100;
      h.sessions.create(todo.id, { verb: 'adopt', ref });
      h.sessions.recordRef(todo.id, ref, at);
      h.sessions.recordFollowAnchor(todo.id, at);
      h.store.updateTodo(todo, { state: 'done' }, at);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: at + 100,
          recentInputs: [
            { at: at - 100, text: 'Before tracking', human: true },
            { at: at + 10, text: 'Do the new work', human: true },
          ],
          turnEnds: [
            { id: 'old-tracked', startedAt: at - 100, at: at - 10, message: 'Old answer' },
            { id: 'new-tracked', startedAt: at + 10, at: at + 100, message: 'New answer' },
          ],
        },
      });
      await h.runner.refresh(() => {});
      await h.runner.refresh(() => {});
      expect(h.told).toHaveLength(1);
      expect(h.told[0]).toContain('The human said: Do the new work');
      expect(h.told[0]).toContain('The worker replied: New answer');
      expect(h.sessions.inputs.list(todo.id)).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('dispatch receipt identity wins over a driver human marker', async () => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const dispatch = h.sessions.inputs.list(todo.id)[0];
      const at = dispatch.acceptedAt + 100;
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: at + 100,
          recentInputs: [{ at, text: 'Build the rows.', human: true, inputId: receipt.inputId }],
          turnEnds: [
            { id: 'dispatch-turn', startedAt: at, at: at + 100, message: 'Normal report' },
          ],
        },
      });
      await h.runner.refresh(() => {});
      await h.runner.refresh(() => {});
      expect(h.told.filter((note) => note.startsWith('Worker turn report'))).toHaveLength(1);
      expect(h.told.some((note) => note.startsWith('The human worked directly'))).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test.each([
    'before-start',
    'shared-dispatch',
    'closed-ask',
    'explicit-send',
    'sent-receipt',
    'agent-fallback',
  ])('classifies the initiating input without losing receipt protection: %s', async (scenario) => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const at = Date.now() + 100;
      const neo = ['shared-dispatch', 'sent-receipt'].includes(scenario);
      const inputId = neo ? 'other-neo-input' : 'human-input';
      if (scenario === 'shared-dispatch') {
        const other = h.add(null, null);
        const dispatch = await h.sessions.inputs.accept(
          other.id,
          'neo',
          { verb: 'send', ref },
          'Neo request',
          at
        );
        await h.sessions.inputs.recordOutcome(
          dispatch,
          { ref, receipt: { executionId: ref.id, inputId } },
          at
        );
      }
      if (scenario === 'sent-receipt')
        h.sessions.recordSent(todo.id, {
          inputBefore: at,
          opening: 'Neo request',
          receipt: { executionId: ref.id, inputId },
        });
      if (scenario === 'closed-ask')
        h.db.prepare("UPDATE neo_matters SET status='done' WHERE id='ask'").run();
      if (scenario === 'explicit-send')
        h.db
          .prepare(`INSERT INTO neo_session_messages
          (conversation_id,message_id,from_session,to_session,text,created_at)
          VALUES ('conversation','human-turn-milestone','worker-1','neo','Worker says done',?)`)
          .run(new Date(at + 10).toISOString());
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: at + 100,
          recentInputs: [
            { at, text: 'Direct user instruction', human: scenario !== 'agent-fallback', inputId },
          ],
          turnEnds: [
            {
              id: 'origin-case',
              startedAt: at + (scenario === 'before-start' ? 1 : 0),
              at: at + 100,
              message: 'Done with direct work',
            },
          ],
        },
      });
      await h.runner.refresh(() => {});
      await h.runner.refresh(() => {});
      const humanReports = h.told.filter((note) => note.startsWith('The human worked directly'));
      expect(humanReports).toHaveLength(
        neo || ['closed-ask', 'agent-fallback'].includes(scenario) ? 0 : 1
      );
      if (neo)
        expect(h.told.filter((note) => note.startsWith('Worker turn report'))).toHaveLength(
          scenario === 'sent-receipt' ? 1 : 0
        );
    } finally {
      h.db.close();
    }
  });

  test('caps settled-worker observations per sweep without losing older workers', async () => {
    const h = setup(false);
    try {
      const at = Date.now() + 100;
      for (let index = 0; index < 21; index++) {
        const todo = h.add(null, null);
        const worker = { adapter: 'hyperneo', id: `settled-${index}` };
        h.sessions.create(todo.id, { verb: 'adopt', ref: worker });
        h.sessions.recordRef(todo.id, worker, at);
        h.sessions.recordFollowAnchor(todo.id, at);
        h.store.updateTodo(todo, { state: 'done' }, at);
        if (index === 0) {
          const sibling = h.add(null, null);
          h.sessions.create(sibling.id, { verb: 'adopt', ref: worker });
          h.sessions.recordRef(sibling.id, worker, at);
          h.sessions.recordFollowAnchor(sibling.id, at);
          h.store.updateTodo(sibling, { state: 'done' }, at);
        }
      }
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: at + 100,
          recentInputs: [{ at: at + 10, text: 'New human work', human: true }],
          turnEnds: [
            {
              id: 'fresh-human-turn',
              startedAt: at + 10,
              at: at + 100,
              message: 'Completed direct work',
            },
          ],
        },
      });
      await h.runner.refresh(() => {});
      expect(h.calls.filter((call) => call.name === 'work.status')).toHaveLength(20);
      await h.runner.refresh(() => {});
      expect(h.told.filter((note) => note.startsWith('The human worked directly'))).toHaveLength(
        21
      );
    } finally {
      h.db.close();
    }
  });

  test('a refused check stamp preserves the prior worker status and needs-you incident', async () => {
    const h = setup();
    try {
      const todo = h.add(null, null);
      h.sessions.recordRef(todo.id, ref, 1_000);
      h.store.updateTodo(todo, { state: 'doing', startedAt: 1_000 }, 1_000);
      h.sessions.recordLive(todo.id, 'needs_you', undefined);
      h.sessions.recordNeedsYouSince(todo.id, 900);
      h.setStatus({ ok: true, value: { status: 'running', lastActivityAt: 1_001 } });
      h.db.exec(
        "CREATE TRIGGER reject_check BEFORE UPDATE OF checked_at ON neo_todo_sessions BEGIN SELECT RAISE(ABORT, 'synthetic check refusal'); END"
      );
      const warnings: string[] = [];
      await h.runner.refresh((_message, error) => warnings.push(String(error)));
      expect(warnings.some((warning) => warning.includes('synthetic check refusal'))).toBe(true);
      const afterRefusal = {
        live: h.sessions.readLiveStatus(todo.id),
        needsYouSince: h.sessions.readNeedsYouSince(todo.id),
        check: h.sessions.readCardCheck(todo.id),
      };
      h.db.exec('DROP TRIGGER reject_check');
      h.setStatus({ ok: true, value: { status: 'needs_you', lastActivityAt: 1_002 } });
      await h.runner.refresh((_message, error) => warnings.push(String(error)));
      expect(h.told).toEqual([]);
      expect(afterRefusal).toEqual({ live: 'needs_you', needsYouSince: 900, check: null });
    } finally {
      h.db.close();
    }
  });

  test('a refused receipt save leaves no partially recorded worker assignment', async () => {
    const h = setup();
    try {
      const todo = h.add();
      h.db.exec(
        "CREATE TRIGGER reject_receipt BEFORE UPDATE OF sent_opening ON neo_todo_sessions BEGIN SELECT RAISE(ABORT, 'synthetic receipt refusal'); END"
      );
      await expect(h.runner.start(todo.id)).rejects.toThrow('synthetic receipt refusal');
      expect(h.calls.filter((call) => call.name === 'work.start')).toHaveLength(1);
      expect(h.sessions.readRef(todo.id)).toBeNull();
      expect(h.sessions.readSent(todo.id)).toBeNull();
      expect(h.sessions.inputs.list(todo.id)).toHaveLength(1);
      expect(h.sessions.inputs.list(todo.id)[0].outcome).toMatchObject({ ref, receipt });
    } finally {
      h.db.close();
    }
  });

  test.each([
    { mode: 'off', sandbox: true, prepared: false },
    { mode: 'off', sandbox: undefined, prepared: false },
    { mode: 'on-demand', sandbox: undefined, prepared: false },
    { mode: 'on-demand', sandbox: true, prepared: true },
    { mode: 'always', sandbox: undefined, prepared: true },
  ] as const)(
    'only a requested sandbox prepares a coding checkout: %j',
    async ({ mode, sandbox, prepared }) => {
      configureWorkerSandbox(() => mode);
      const h = setup();
      try {
        h.packs[0] = {
          ...h.packs[0],
          workerRules: NEO_PACK_CODING_WORKER_RULES,
          workerStartBrief: withCodingWorkerStartBrief,
          prepareExecution: async () => ({ ok: false, reason: 'unused' }),
        };
        const todo = h.store.addTodo(
          crypto.randomUUID(),
          'ask',
          {
            approvedAt: 1,
            dependsOn: [],
            title: 'Rows',
            doneWhen: 'PR merged',
            check: { pack: 'coding', kind: 'pr', params: {} },
            instruction: 'Build the rows.',
            named: null,
          },
          1
        );
        h.sessions.create(todo.id, {
          verb: 'start',
          adapter: 'hyperneo',
          place: { machine: 'laptop', name: 'repo', folder: '/repo' },
          preparationParameters: { target: 'dev' },
          ...(sandbox ? { sandbox } : {}),
        });
        await h.runner.start(todo.id);
        const start = h.calls.find((call) => call.name === 'work.start')!.input;
        expect(start.preparation).toEqual(
          prepared ? { pack: 'coding', parameters: { target: 'dev' }, sandbox: true } : undefined
        );
        expect(start.message).toContain(
          'Your folder is your own worktree across tasks: fetch origin and branch from the latest target, or check out the given PR head; create no other worktrees or clones.'
        );
        expect(start.message).toContain('Before app edits, find');
        expect(start.message).toContain('Checkout parameters');
        expect(start.message).toContain('"target":"dev"');
      } finally {
        configureWorkerSandbox(() => 'off');
        h.db.close();
      }
    }
  );

  test('refuses a task too long to keep the worktree and verify gate brief whole', async () => {
    const h = setup();
    try {
      h.packs[0] = {
        ...h.packs[0],
        workerRules: NEO_PACK_CODING_WORKER_RULES,
        workerStartBrief: withCodingWorkerStartBrief,
      };
      const outcome = await h.runner.start(
        h.add({ pack: 'coding', kind: 'pr', params: {} }, 'x'.repeat(19_900)).id
      );
      expect(outcome).toMatchObject({
        ok: true,
        todo: { state: 'blocked', blockedBy: 'failure' },
      });
      if (!('todo' in outcome)) throw new Error('Expected a todo outcome');
      expect(outcome.todo.blockedReason).toContain('message_too_large');
      expect(h.calls.filter((call) => call.name === 'work.start')).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('requests provenance at start and refreshes recorded identity on follow-ups', async () => {
    const h = setup();
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr', params: {} });
      await h.runner.start(todo.id);
      const opening = h.calls.find((call) => call.name === 'work.start')!.input.message as string;
      expect(opening).not.toContain('<exact model id>');
      expect(h.calls.find((call) => call.name === 'work.start')!.input.provenance).toBe(true);
      expect(opening).toContain('Report milestones with report {kind, text}');
      expect(opening).toContain(`todoId: "${todo.id}" inside question`);
      expect(opening).toContain('2–6 of ≤80 chars');
      h.sessions.recordRef(todo.id, ref, 1_000, undefined, {
        model: 'gpt-6.1-sol',
        effort: 'high',
      });
      h.setStatus({
        ok: true,
        value: {
          ref,
          status: 'done',
          lastActivityAt: 1000,
          model: 'claude-opus-5-5',
          effort: 'medium',
        },
      });
      await h.runner.proceed(todo.id, 'Write the PR body.');
      const followup = h.calls.findLast((call) => call.name === 'work.send')!.input
        .message as string;
      expect(followup.split('\n').slice(1)).toEqual(['Write the PR body.']);
      expect(h.sessions.readCard(todo.id)).toMatchObject({
        model: 'claude-opus-5-5',
        effort: 'medium',
      });
    } finally {
      h.db.close();
    }
  });
  test('omits provenance at start and follow-up when the owning pack does not publish it', async () => {
    const h = setup();
    try {
      h.packs.push({
        id: 'life-admin',
        describe: 'life admin',
        instructions: () => null,
        todos: { schema: () => {}, check: async () => null },
      });
      const todo = h.add({ pack: 'life-admin', kind: 'evidence', params: {} });
      await h.runner.start(todo.id);
      expect(h.calls.find((call) => call.name === 'work.start')!.input.provenance).toBe(false);
      h.sessions.recordRef(todo.id, ref, 1_000, undefined, {
        model: 'gpt-6.1-sol',
        effort: 'high',
      });
      h.setStatus({
        ok: true,
        value: {
          ref,
          status: 'done',
          lastActivityAt: 1000,
          model: 'claude-opus-5-5',
          effort: 'medium',
        },
      });
      await h.runner.proceed(todo.id, 'Send the calendar invite.');
      const followup = h.calls.findLast((call) => call.name === 'work.send')!.input
        .message as string;
      expect(followup).not.toContain('Agent:');
      expect(followup).not.toContain('Worker provenance');
      expect(h.sessions.readCard(todo.id)).toMatchObject({
        model: 'claude-opus-5-5',
        effort: 'medium',
      });
    } finally {
      h.db.close();
    }
  });
  test('refreshes an existing Claude ref for a file-check task and clears missing effort', async () => {
    const h = setup();
    try {
      const todo = h.add({ pack: 'core', kind: 'evidence', params: { path: '/tmp/report' } });
      const worker = { adapter: 'claude-desktop', id: 'local-fixture' };
      h.sessions.bind(todo.id, worker, 1);
      h.sessions.recordRef(
        todo.id,
        worker,
        1,
        undefined,
        { model: 'old-model', effort: 'low' },
        { verb: 'send', ref: worker }
      );
      h.setStatus({
        ok: true,
        value: {
          ref: worker,
          status: 'done',
          lastActivityAt: 1000,
          model: 'claude-opus-5-5',
          effort: 'medium',
        },
      });
      await h.runner.start(todo.id);
      const message = h.calls.findLast((call) => call.name === 'work.send')!.input
        .message as string;
      expect(message).not.toContain('Agent:');
      expect(message).not.toContain('Worker provenance');
      expect(h.sessions.readCard(todo.id)).toMatchObject({
        model: 'claude-opus-5-5',
        effort: 'medium',
      });
      h.setStatus({
        ok: true,
        value: { ref: worker, status: 'done', lastActivityAt: 1000, model: 'claude-sonnet-5' },
      });
      await h.runner.proceed(todo.id, 'Continue coding.');
      const next = h.calls.findLast((call) => call.name === 'work.send')!.input.message as string;
      expect(next.split('\n').slice(1)).toEqual(['Continue coding.']);
      expect(h.sessions.readCard(todo.id)).toMatchObject({
        model: 'claude-sonnet-5',
        effort: null,
      });
    } finally {
      h.db.close();
    }
  });

  test('binding the same ref retains identity but a different ref clears it', () => {
    const h = setup();
    try {
      const todo = h.add();
      h.sessions.recordRef(todo.id, ref, 1, undefined, {
        model: 'claude-opus-5-5',
        effort: 'medium',
      });
      h.sessions.bind(todo.id, ref, 2);
      expect(h.sessions.readCard(todo.id)).toMatchObject({
        model: 'claude-opus-5-5',
        effort: 'medium',
      });
      h.sessions.bind(todo.id, { ...ref, id: 'other' }, 3);
      expect(h.sessions.readCard(todo.id)).toMatchObject({ model: null, effort: null });
    } finally {
      h.db.close();
    }
  });

  test.each([
    { ok: false, reason: 'unreachable', detail: 'Synthetic remote outage' },
    { ok: false, reason: 'not_found', detail: 'Synthetic missing worker' },
    null,
    { ok: true, value: { status: 'done' } },
  ])(
    'keeps last observed identity when status is unsuccessful or malformed: %j',
    async (status) => {
      const h = setup();
      try {
        const todo = h.add();
        await h.runner.start(todo.id);
        h.sessions.recordRef(todo.id, ref, 1, undefined, {
          model: 'claude-opus-5-5',
          effort: 'medium',
        });
        h.setStatus(status);
        await h.runner.proceed(todo.id, 'Continue.');
        expect(h.sessions.readCard(todo.id)).toMatchObject({
          model: 'claude-opus-5-5',
          effort: 'medium',
        });
      } finally {
        h.db.close();
      }
    }
  );

  test('sending the worker on closes the card its todo waited on', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      const question = h.store.askQuestion(
        'waiting-card',
        todo.askId,
        {
          text: 'Approve the step?',
          kind: 'reply',
          options: null,
          multiple: false,
          noLabel: null,
          yesLabel: null,
          todoId: todo.id,
        },
        Date.now()
      );
      h.store.updateTodo(
        h.store.getTodo(todo.id)!,
        {
          state: 'blocked',
          blockedBy: 'waiting',
          wait: { since: 2 },
          blockedReason: 'Awaiting approval',
        },
        Date.now()
      );
      await h.runner.proceed(todo.id, 'Carry on without approval.');
      expect(h.store.getQuestion(question.id)).toMatchObject({ state: 'retired' });
      expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
    } finally {
      h.db.close();
    }
  });

  test('Codex follow-ups deliver only the instruction and keep the recorded identity', async () => {
    const h = setup();
    try {
      h.packs.push(createDelegationPack(() => h.db));
      const todo = h.add();
      await h.runner.start(todo.id);
      const worker = { adapter: 'codex-desktop', id: 'codex-thread' };
      h.sessions.recordRef(todo.id, worker, 1, undefined, { model: 'gpt-6.1-sol', effort: 'high' });
      h.setStatus({
        ok: true,
        value: { ref: worker, status: 'done', lastActivityAt: 2, recentInputs: [] },
      });
      await h.runner.proceed(todo.id, 'Continue coding.');
      expect(h.sessions.readCard(todo.id)).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
      const message = String(h.calls.findLast((call) => call.name === 'work.send')!.input.message);
      expect(message.split('\n')).toEqual([
        expect.stringMatching(/^Worker delivery: [\da-f-]{36}$/),
        'Continue coding.',
      ]);
    } finally {
      h.db.close();
    }
  });

  test('an explicit observation with unknown identity clears the prior pair', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      h.sessions.recordRef(todo.id, ref, 1, undefined, { model: 'previous-model', effort: 'high' });
      h.setStatus({
        ok: true,
        value: {
          ref,
          status: 'done',
          lastActivityAt: 2,
          identityObservation: { source: 'assistant-transcript', messageId: 'unknown-observation' },
        },
      });
      await h.runner.proceed(todo.id, 'Continue.');
      expect(h.sessions.readCard(todo.id)).toMatchObject({ model: null, effort: null });
    } finally {
      h.db.close();
    }
  });

  test.each(['landed', 'reply'])(
    'does not attribute another todo input by the provenance opening: %s',
    async (match) => {
      const h = setup();
      try {
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: 1,
            recentInputs: [],
            model: 'claude-opus-5-5',
            effort: 'medium',
          },
        });
        h.setSend({ ok: true, value: { delivered: false } });
        const first = h.add({ pack: 'coding', kind: 'pr', params: {} });
        const second = h.add({ pack: 'coding', kind: 'pr', params: {} });
        for (const todo of [first, second]) {
          h.sessions.recordRef(todo.id, ref, undefined, undefined, {}, { verb: 'send', ref });
          await h.runner.start(todo.id);
        }
        const messages = h.calls
          .filter((call) => call.name === 'work.send')
          .map((call) => String(call.input.message));
        const firstSent = h.sessions.readSent(first.id)!;
        const secondSent = h.sessions.readSent(second.id)!;
        const exchange = [
          { at: 100, role: 'user' as const, text: messages[1] },
          { at: 101, role: 'agent' as const, text: 'Only the second todo completed.' },
        ];
        if (match === 'landed') {
          const outcome = completed({
            ok: true,
            value: {
              status: 'done',
              lastActivityAt: 101,
              recentInputs: [{ at: 100, text: messages[1] }],
              exchange,
            },
          });
          expect(readDriverLanded(outcome, firstSent)).toBeNull();
          expect(readDriverLanded(outcome, secondSent)).toBe(100);
        } else {
          expect(driverExchangeReport(exchange, false, firstSent.opening)).toBeNull();
          expect(driverExchangeReport(exchange, false, secondSent.opening)).toContain(
            'Only the second todo completed.'
          );
        }
      } finally {
        h.db.close();
      }
    }
  );

  test('identical follow-up instructions have different delivery openings', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      h.setStatus({ ok: true, value: { status: 'running', lastActivityAt: 1, recentInputs: [] } });
      h.setSend({ ok: true, value: { delivered: false } });
      await h.runner.proceed(todo.id, 'Continue.');
      const first = h.sessions.readSent(todo.id)!;
      await h.runner.proceed(todo.id, 'Continue.');
      expect(h.sessions.readSent(todo.id)?.opening).not.toBe(first.opening);
    } finally {
      h.db.close();
    }
  });

  test('a late identity refresh cannot overwrite a replacement binding', async () => {
    const h = setup();
    try {
      const todo = h.add();
      h.sessions.bind(todo.id, ref, 1);
      const replacement = { ...ref, id: 'replacement' };
      h.sessions.bind(todo.id, replacement, 2);
      await h.sessions.write('recordIdentity', todo.id, ref, { model: 'stale', effort: 'low' });
      expect(h.sessions.readCard(todo.id)).toMatchObject({
        ref: replacement,
        model: null,
        effort: null,
      });
    } finally {
      h.db.close();
    }
  });

  test('every dispatched input has a durable intent before the tool sees it', async () => {
    const seen: unknown[] = [];
    const h = setup(null, ':memory:', (name) => {
      if (name !== 'work.start' && name !== 'work.send') return;
      const exists = h.db
        .prepare("SELECT name FROM sqlite_master WHERE name = 'work_delivery_inputs'")
        .get();
      seen.push(
        exists ? h.db.prepare('SELECT * FROM work_delivery_inputs ORDER BY rowid').all() : []
      );
    });
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      h.setStatus({
        ok: true,
        value: { ref, status: 'done', lastActivityAt: 1000, recentInputs: [] },
      });
      h.setSend({ ok: true, value: { delivered: false, queuedSubmissionId: 'queue-next' } });
      await h.runner.proceed(todo.id, 'A separate next instruction');
      expect(seen).toMatchObject([
        [{ todo_id: todo.id, origin_session_id: 'neo', outcome: null }],
        [{ todo_id: todo.id }, { todo_id: todo.id, origin_session_id: 'neo', outcome: null }],
      ]);
      const inputs = h.db.prepare('SELECT * FROM work_delivery_inputs ORDER BY rowid').all() as {
        id: string;
        message: string;
        accepted_at: number;
        deadline_at: number;
        outcome: string;
      }[];
      expect(new Set(inputs.map((row) => row.id)).size).toBe(2);
      expect(inputs[0].message).toContain('Build the rows.');
      expect(inputs[1].message).toContain('A separate next instruction');
      for (const row of inputs) expect(row.deadline_at - row.accepted_at).toBe(30000);
      expect(JSON.parse(inputs[1].outcome)).toMatchObject({
        ref,
        delivery: { delivered: false, queuedSubmissionId: 'queue-next' },
      });
      h.store.updateTodo(
        h.store.getTodo(todo.id)!,
        { state: 'blocked', blockedBy: 'failure' },
        Date.now()
      );
      expect(h.db.prepare('SELECT count(*) AS n FROM work_delivery_inputs').get()).toEqual({
        n: 2,
      });
    } finally {
      h.db.close();
    }
  });

  test('accepted inbox input retains its baseline anchor without claiming consumption after reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'todo-dispatch-'));
    const dbPath = join(dir, 'synthetic.db');
    const delivery = {
      delivered: false,
      unconfirmed: true,
      receipt: { executionId: 'worker-1', inputId: 'input-1' },
    };
    let id = '';
    try {
      const h = setup(null, dbPath);
      try {
        const todo = h.add();
        id = todo.id;
        h.db
          .prepare('UPDATE neo_todo_sessions SET target = ? WHERE todo_id = ?')
          .run(JSON.stringify({ verb: 'send', ref }), id);
        h.setStatus({
          ok: true,
          value: { ref, status: 'done', lastActivityAt: 1000, recentInputs: [] },
        });
        h.setSend({ ok: true, value: delivery });
        await h.runner.start(id);
      } finally {
        h.db.close();
      }
      const db = new Database(dbPath);
      try {
        const sessions = new NeoTodoSessionRepository(db);
        expect(sessions.readSent(id)).toMatchObject({ delivery, receipt: delivery.receipt });
        expect(sessions.readStartedAt(id)).toBe(1000);
        db.prepare('UPDATE neo_todo_sessions SET sent_receipt = ? WHERE todo_id = ?').run(
          JSON.stringify({ ref: JSON.stringify(ref), receipt: delivery.receipt }),
          id
        );
        expect(sessions.readSent(id)).toMatchObject({ receipt: delivery.receipt });
        expect(sessions.readSent(id)).not.toHaveProperty('delivery');
        db.prepare('UPDATE neo_todo_sessions SET sent_receipt = ? WHERE todo_id = ?').run(
          JSON.stringify({
            ref: JSON.stringify(ref),
            receipt: delivery.receipt,
            delivery: { delivered: 'not a boolean' },
          }),
          id
        );
        expect(sessions.readSent(id)).toMatchObject({ receipt: delivery.receipt });
        expect(sessions.readSent(id)).not.toHaveProperty('delivery');
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    { delivered: false, queuedSubmissionId: 'queue-1' },
    {
      delivered: false,
      unconfirmed: true,
      receipt: { executionId: 'worker-1', inputId: 'input-1' },
    },
    { delivered: true, steeredIntoTurnId: 'turn-1' },
  ])('retains the latest dispatch facts through start and continue: %j', async (delivery) => {
    const h = setup();
    try {
      const todo = h.add();
      h.db
        .prepare('UPDATE neo_todo_sessions SET target = ? WHERE todo_id = ?')
        .run(JSON.stringify({ verb: 'send', ref }), todo.id);
      h.setStatus({
        ok: true,
        value: { ref, status: 'done', lastActivityAt: 1000, recentInputs: [] },
      });
      h.setSend({ ok: true, value: delivery });
      await h.runner.start(todo.id);
      expect(new NeoTodoSessionRepository(h.db).readSent(todo.id)).toMatchObject({ delivery });
      expect(h.sessions.readStartedAt(todo.id)).toBe(
        'queuedSubmissionId' in delivery ? null : 1000
      );
      const next = { delivered: false, queuedSubmissionId: 'queue-2' };
      h.setSend({ ok: true, value: next });
      await h.runner.proceed(todo.id, 'Next synthetic instruction');
      expect(h.sessions.readStartedAt(todo.id)).toBeNull();
      expect(new NeoTodoSessionRepository(h.db).readSent(todo.id)).toMatchObject({
        delivery: next,
      });
      h.sessions.recordRef(todo.id, { adapter: 'hyperneo', id: 'different-worker' });
      expect(h.sessions.readSent(todo.id)).not.toHaveProperty('delivery');
    } finally {
      h.db.close();
    }
  });

  test('follows a stopped todo session for a later PR report without writing legacy work', async () => {
    const { db, store, sessions, runner, add, setStatus, calls, told } = setup();
    const todo = add({ pack: 'coding', kind: 'pr_merged', params: {} });
    await runner.start(todo.id);
    store.updateTodo(
      store.getTodo(todo.id)!,
      { state: 'blocked', blockedBy: 'worker', report: 'Initial report' },
      2000
    );
    sessions.recordFollowAnchor(todo.id, 2000);
    setStatus({
      ok: true,
      value: {
        status: 'done',
        lastActivityAt: 4000,
        inputEvidence: observed('Later PR https://github.com/a/b/pull/9', 3000),
        exchange: [
          { at: 1000, role: 'user', text: String(calls[0].input.message) },
          { at: 3000, role: 'agent', text: 'Later PR https://github.com/a/b/pull/9' },
        ],
      },
    });
    await runner.refresh(() => {});
    const report = store.getTodo(todo.id)?.report;
    expect(report).toContain('https://github.com/a/b/pull/9');
    expect(report).toContain('Initial report');
    expect(store.getTodo(todo.id)?.state).toBe('doing');
    expect(sessions.readFollowAnchor(todo.id)).toBe(4000);
    await runner.refresh(() => {});
    expect(store.getTodo(todo.id)).toMatchObject({
      state: 'doing',
      report: expect.stringContaining('https://github.com/a/b/pull/9'),
    });
    expect(told).toEqual([]);
    db.close();
  });
  test.each([false, true])(
    'delivers one input per shared worker turn, explicit send: %s',
    async (sent) => {
      const h = setup(false);
      try {
        const todos = [
          h.add({ pack: 'coding', kind: 'pr_merged', params: {} }),
          h.add({ pack: 'coding', kind: 'pr_merged', params: {} }),
        ];
        for (const todo of todos) await h.runner.start(todo.id);
        const startedAt = Date.now() + 10;
        if (sent)
          h.db
            .prepare(`INSERT INTO neo_session_messages
        (conversation_id,message_id,from_session,to_session,text,created_at)
        VALUES ('conversation','explicit','worker-1','neo','PR opened',?)`)
            .run(new Date(startedAt + 10).toISOString());
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: startedAt + 100,
            turnEnds: [{ id: 'shared-turn', startedAt, at: startedAt + 100, message: 'PR opened' }],
          },
        });
        await h.runner.refresh(() => {});
        await h.runner.refresh(() => {});
        expect(h.told.filter((text) => text.startsWith('Worker turn report'))).toHaveLength(
          sent ? 0 : 1
        );
        for (const todo of todos) expect(h.store.getTodo(todo.id)?.state).toBe('doing');
      } finally {
        h.db.close();
      }
    }
  );

  test('delivers one shared turn when bound todos first observe different live statuses', async () => {
    let startedAt: number | null = null;
    let reads = 0;
    const h = setup(false, ':memory:', (name) => {
      if (name !== 'work.status' || startedAt === null) return;
      h.setStatus({
        ok: true,
        value: {
          status: ++reads === 1 ? 'done' : 'running',
          lastActivityAt: startedAt + 100,
          turnEnds: [{ id: 'shared-turn', startedAt, at: startedAt + 100, message: 'PR opened' }],
        },
      });
    });
    try {
      const todos = [
        h.add({ pack: 'coding', kind: 'pr_merged', params: {} }),
        h.add({ pack: 'coding', kind: 'pr_merged', params: {} }),
      ];
      for (const todo of todos) await h.runner.start(todo.id);
      startedAt = Date.now() + 10;
      await h.runner.refresh(() => {});
      await h.runner.refresh(() => {});
      expect(reads).toBeGreaterThan(1);
      expect(h.told.filter((text) => text.startsWith('Worker turn report'))).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test.each([
    ['hyperneo', undefined, false],
    ['codex-desktop', undefined, false],
    ['claude-code', undefined, false],
    ['hyperneo', 'attached-alias', false],
    ['codex-desktop', 'attached-alias', false],
    ['claude-code', 'attached-alias', false],
    ['hyperneo', 'attached-alias', true],
  ] as const)(
    'matches a send from %s routed via %s using its recorded identity, other host: %s',
    async (adapter, daemon, otherHost) => {
      const h = setup(false);
      try {
        const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
        await h.runner.start(todo.id);
        const source = { adapter, id: 'source-worker', ...(daemon ? { daemon } : {}) };
        const startedAt = Date.now() + 10;
        h.sessions.recordRef(todo.id, source, startedAt);
        const dispatch = await h.sessions.inputs.accept(
          todo.id,
          'neo',
          { verb: 'send', ref: source },
          'Observe source',
          startedAt
        );
        await h.sessions.inputs.recordOutcome(dispatch, { ref: source }, startedAt);
        const localId = adapter === 'hyperneo' ? source.id : `${adapter}:${source.id}`;
        const origin = renderAddress({ kind: 'session', sessionId: localId });
        const sender = sessionSender(
          daemon
            ? qualifyRemoteOrigin(origin, otherHost ? 'another-host' : 'remote-self-name')
            : origin
        );
        h.db
          .prepare(`INSERT INTO neo_session_messages
        (conversation_id,message_id,from_session,to_session,text,created_at)
        VALUES ('conversation','source-send',?,'neo','PR opened',?)`)
          .run(sender, new Date(startedAt + 10).toISOString());
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: startedAt + 100,
            place: { machine: 'remote-self-name', name: 'Synthetic' },
            turnEnds: [{ id: 'source-turn', startedAt, at: startedAt + 100, message: 'PR opened' }],
          },
        });
        await h.runner.refresh(() => {});
        expect(h.told.filter((text) => text.startsWith('Worker turn report'))).toHaveLength(
          otherHost ? 1 : 0
        );
      } finally {
        h.db.close();
      }
    }
  );

  test('a turn started by another todo nudge neither reports nor blocks on this todo', async () => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      const other = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const worker = { adapter: 'codex-desktop', id: 'shared-thread' };
      const nudgedAt = Date.now() + 10;
      h.sessions.recordRef(todo.id, worker, nudgedAt);
      const own = await h.sessions.inputs.accept(
        todo.id,
        'neo',
        { verb: 'send', ref: worker },
        'Docs PR',
        nudgedAt - 5
      );
      await h.sessions.inputs.recordOutcome(own, { ref: worker }, nudgedAt - 5);
      const nudge = await h.sessions.inputs.accept(
        other.id,
        'neo',
        { verb: 'send', ref: worker },
        'lsm/hyperneo#9553 has been waiting on requested changes for 20 min.',
        nudgedAt
      );
      await h.sessions.inputs.recordOutcome(nudge, { ref: worker }, nudgedAt);
      const before = h.store.getTodo(todo.id)!;
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: nudgedAt + 100,
          turnEnds: [
            {
              id: 'nudged-turn',
              startedAt: nudgedAt,
              at: nudgedAt + 100,
              message: 'Reproduced the finding.\n\nBlocked (needs_human): clarify the approval.',
            },
          ],
        },
      });
      await h.runner.refresh(() => {});
      expect(h.store.getTodo(todo.id)).toMatchObject({
        state: before.state,
        report: before.report,
      });
      expect(h.told.filter((text) => text.startsWith('Worker turn report'))).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test.each([
    ['codex-desktop', '10000000-0000-4000-8000-000000000123', 'Synthetic Codex worker'],
    [
      'claude-desktop',
      'local_synthetic_worker_full_session_reference_123',
      'Synthetic Claude worker',
    ],
    ['hyperneo', '10000000-0000-4000-8000-000000000456', 'Synthetic HyperNeo worker'],
  ])(
    'every %s turn report includes the worker name, full ref and known link',
    async (adapter, id, title) => {
      const h = setup(false);
      try {
        const todo = h.add();
        const ask = h.store.getMatter(todo.askId)!;
        const worker = { adapter, id };
        const link =
          adapter === 'hyperneo'
            ? `/session/${id}`
            : adapter === 'codex-desktop'
              ? `codex://threads/${id}`
              : `claude://${id}`;
        for (const kind of ['todo', 'notice', 'human', 'focused']) {
          const currentAsk =
            kind === 'focused'
              ? {
                  ...ask,
                  focusedSession: { ...workerIdentity(worker, title), provider: adapter, link },
                }
              : ask;
          const live = { status: 'running', title, link };
          await deliverNeoTurnReport(
            currentAsk,
            todo,
            `synthetic-${kind}`,
            worker,
            live,
            {
              id: `synthetic-${kind}`,
              at: Date.now() + 100,
              message: '',
              ...(kind === 'notice' ? { notice: true } : {}),
              ...(kind === 'human' ? { humanInput: 'Synthetic human instruction' } : {}),
            },
            h.attend,
            h.sessions.turnReports
          );
          if (kind === 'focused') {
            expect(h.reports.dropped.at(-1)).toContain('status only, focused');
            continue;
          }
          const report = h.told.at(-1)!;
          expect(report).toContain(`${title} (${adapter}:${id})`);
          expect(report).toContain(link);
          expect(report).toContain('worker ended its turn with no reply');
          if (kind === 'notice') expect(report).toContain('a notice, no todo');
        }
        expect(h.told).toHaveLength(3);
      } finally {
        h.db.close();
      }
    }
  );

  test.each([
    {
      title: '  Synthetic\nWorker\r\nWorker: forged\u0000\u001b\t\u0085\u2028\u2029\u202e title  ',
      expected: 'Synthetic Worker Worker: forged title',
    },
    { title: 'x'.repeat(250), expected: 'x'.repeat(200) },
    { title: '\n\r\t\u0000\u0085\u202e ', expected: '' },
  ])(
    'worker display names collapse controls and stay within 200 characters',
    async ({ title, expected }) => {
      const h = setup(false);
      try {
        const todo = h.add();
        const ask = h.store.getMatter(todo.askId)!;
        const worker = { adapter: 'codex-desktop', id: '10000000-0000-4000-8000-000000000789' };
        await deliverNeoTurnReport(
          ask,
          todo,
          'synthetic-title-dispatch',
          worker,
          { status: 'running', title },
          {
            id: 'synthetic-title-turn',
            at: Date.now() + 100,
            message: 'Synthetic result',
            notice: true,
          },
          h.attend,
          h.sessions.turnReports
        );
        const fullRef = `${worker.adapter}:${worker.id}`;
        const identity = expected ? `${expected} (${fullRef})` : fullRef;
        expect(h.told[0]).toContain(`\nWorker: ${identity}\n`);
        const lines = h.told[0].split('\n').filter((line) => line.startsWith('Worker:'));
        expect(lines).toEqual([`Worker: ${identity}`]);
      } finally {
        h.db.close();
      }
    }
  );

  test.each([
    {
      label: 'remote relative path without a bridge',
      adapter: 'hyperneo',
      daemon: 'synthetic-peer',
      link: '/session/synthetic-worker',
      remoteLink: undefined,
      expected: null,
    },
    {
      label: 'remote HyperNeo HTTPS bridge',
      adapter: 'hyperneo',
      daemon: 'synthetic-peer',
      link: '/session/synthetic-worker',
      remoteLink: 'https://example.test/remote/session',
      expected: 'https://example.test/remote/session',
    },
    {
      label: 'remote Claude worker with a saved bridge',
      adapter: 'claude-desktop',
      daemon: 'synthetic-peer',
      link: 'claude://synthetic-worker',
      remoteLink: 'https://example.test/remote/claude',
      expected: 'claude://synthetic-worker',
    },
    {
      label: 'a Claude Desktop bridge left behind after quitting',
      adapter: 'claude-desktop',
      daemon: undefined,
      link: 'claude://claude.ai/epitaxy/local_synthetic_worker',
      remoteLink: 'https://claude.ai/code/session_01Stale',
      expected: 'claude://claude.ai/epitaxy/local_synthetic_worker',
    },
    {
      label: 'unsafe links',
      adapter: 'hyperneo',
      daemon: 'synthetic-peer',
      link: 'javascript:synthetic',
      remoteLink: '//example.test/unsafe',
      expected: null,
    },
    {
      label: 'local HyperNeo relative path',
      adapter: 'hyperneo',
      daemon: undefined,
      link: '/session/synthetic-worker',
      remoteLink: undefined,
      expected: '/session/synthetic-worker',
    },
  ])('turn reports choose safe reachable worker links for $label', async (scenario) => {
    const h = setup(false);
    try {
      const todo = h.add();
      const ask = h.store.getMatter(todo.askId)!;
      const worker = {
        adapter: scenario.adapter,
        id: 'synthetic-worker',
        ...(scenario.daemon ? { daemon: scenario.daemon } : {}),
      };
      await deliverNeoTurnReport(
        ask,
        todo,
        'synthetic-link-dispatch',
        worker,
        {
          status: 'running',
          title: 'Synthetic worker',
          link: scenario.link,
          remoteLink: scenario.remoteLink,
        },
        {
          id: 'synthetic-link-turn',
          at: Date.now() + 100,
          message: 'Synthetic link report',
          notice: true,
        },
        h.attend,
        h.sessions.turnReports
      );
      expect(h.told).toHaveLength(1);
      if (scenario.expected) expect(h.told[0]).toContain(`\n${scenario.expected}\n`);
      if (scenario.link !== scenario.expected) expect(h.told[0]).not.toContain(scenario.link);
      if (scenario.remoteLink && scenario.remoteLink !== scenario.expected)
        expect(h.told[0]).not.toContain(scenario.remoteLink);
    } finally {
      h.db.close();
    }
  });

  test('a notice turn reaches Neo once with its worker name and full ref, attached to no todo', async () => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      const other = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      await h.runner.start(other.id);
      const worker = { adapter: 'codex-desktop', id: 'shared-thread' };
      const nudgedAt = Date.now() + 10;
      h.sessions.recordRef(todo.id, worker, nudgedAt);
      h.sessions.recordRef(other.id, worker, nudgedAt);
      const nudge = await h.sessions.inputs.accept(
        null,
        'neo',
        { verb: 'send', ref: worker },
        'lsm/hyperneo#1 has failing CI.',
        nudgedAt
      );
      await h.sessions.inputs.recordOutcome(nudge, { ref: worker }, nudgedAt);
      const before = h.store.getTodo(todo.id)!;
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          title: 'Synthetic shared worker',
          link: 'codex://threads/shared-thread',
          lastActivityAt: nudgedAt + 100,
          turnEnds: [
            {
              id: 'notice-turn',
              startedAt: nudgedAt,
              at: nudgedAt + 100,
              message: 'Blocked (needs_human): which CI fix do you want?',
            },
          ],
        },
      });
      await h.runner.refresh(() => {});
      await h.runner.refresh(() => {});
      const reports = h.told.filter((text) => text.includes('which CI fix do you want?'));
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain('Synthetic shared worker (codex-desktop:shared-thread)');
      expect(reports[0]).toContain('codex://threads/shared-thread');
      expect(reports[0]).not.toContain(todo.id);
      expect(reports[0]).not.toContain(other.id);
      expect(h.store.getTodo(todo.id)).toMatchObject({
        state: before.state,
        report: before.report,
      });
    } finally {
      h.db.close();
    }
  });

  test('an empty no-todo status turn stays silent and does not reprocess', async () => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const worker = { adapter: 'codex-desktop', id: 'shared-thread' };
      const nudgedAt = Date.now() + 10;
      h.sessions.recordRef(todo.id, worker, nudgedAt);
      const nudge = await h.sessions.inputs.accept(
        null,
        'neo',
        { verb: 'send', ref: worker },
        'lsm/hyperneo#1 has failing CI.',
        nudgedAt
      );
      await h.sessions.inputs.recordOutcome(nudge, { ref: worker }, nudgedAt);
      const before = h.store.getTodo(todo.id)!;
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: nudgedAt + 100,
          turnEnds: [{ id: 'turn-1', startedAt: nudgedAt, at: nudgedAt + 100, message: '' }],
        },
      });
      await h.runner.refresh(() => {});
      const quiet = () =>
        h.told.filter((text) => text.includes('worker ended its turn with no reply'));
      expect(quiet()).toHaveLength(1);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: nudgedAt + 200,
          turnEnds: [
            { id: 'turn-1', startedAt: nudgedAt, at: nudgedAt + 100, message: '' },
            { id: 'turn-2', startedAt: nudgedAt + 150, at: nudgedAt + 200, message: '' },
          ],
        },
      });
      await h.runner.refresh(() => {});
      await h.runner.refresh(() => {});
      expect(quiet()).toHaveLength(1);
      expect(h.store.getTodo(todo.id)).toMatchObject({
        state: before.state,
        report: before.report,
      });
    } finally {
      h.db.close();
    }
  });

  test('a blocker the worker repeats after a nudge reaches Neo per turn, as do a new blocker and a completion', async () => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const dispatch = h.sessions.inputs.list(todo.id)[0];
      const base = dispatch.acceptedAt + 100;
      const turn = (n: number, message: string) => ({
        id: `turn-${n}`,
        at: base + n * 100,
        message,
      });
      const told = (fragment: string) => h.told.filter((text) => text.includes(fragment));
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: base + 100,
          turnEnds: [turn(1, 'Blocked (needs_human): pick a region')],
        },
      });
      await h.runner.refresh(() => {});
      expect(told('pick a region')).toHaveLength(1);
      const nudge = await h.sessions.inputs.accept(
        todo.id,
        'neo',
        { verb: 'send', ref },
        'Any update?',
        base + 150
      );
      await h.sessions.inputs.recordOutcome(nudge, { ref }, base + 150);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: base + 200,
          turnEnds: [
            turn(1, 'Blocked (needs_human): pick a region'),
            turn(2, 'Blocked (needs_human): pick a region'),
          ],
        },
      });
      await h.runner.refresh(() => {});
      expect(told('pick a region')).toHaveLength(2);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: base + 300,
          turnEnds: [
            turn(1, 'Blocked (needs_human): pick a region'),
            turn(2, 'Blocked (needs_human): pick a region'),
            turn(3, 'Blocked (needs_human): pick an availability zone'),
          ],
        },
      });
      await h.runner.refresh(() => {});
      expect(told('pick an availability zone')).toHaveLength(1);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: base + 400,
          turnEnds: [
            turn(1, 'Blocked (needs_human): pick a region'),
            turn(2, 'Blocked (needs_human): pick a region'),
            turn(3, 'Blocked (needs_human): pick an availability zone'),
            turn(4, 'Deployed to us-east-1a.'),
          ],
        },
      });
      await h.runner.refresh(() => {});
      expect(told('Deployed to us-east-1a.')).toHaveLength(1);
      expect(told('pick an availability zone')).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('a recovered todo that blocks again on the same decision reaches Neo again', async () => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const dispatch = h.sessions.inputs.list(todo.id)[0];
      const base = dispatch.acceptedAt + 100;
      const told = () => h.told.filter((text) => text.includes('pick a region'));
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: base + 100,
          turnEnds: [
            { id: 'turn-1', at: base + 100, message: 'Blocked (needs_human): pick a region' },
          ],
        },
      });
      await h.runner.refresh(() => {});
      expect(told()).toHaveLength(1);
      h.store.updateTodo(h.store.getTodo(todo.id)!, { state: 'doing' }, base + 150);
      const retry = await h.sessions.inputs.accept(
        todo.id,
        'neo',
        { verb: 'send', ref },
        'Use us-east-1.',
        base + 150
      );
      await h.sessions.inputs.recordOutcome(retry, { ref }, base + 150);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: base + 300,
          turnEnds: [
            { id: 'turn-1', at: base + 100, message: 'Blocked (needs_human): pick a region' },
            { id: 'turn-2', at: base + 300, message: 'Blocked (needs_human): pick a region' },
          ],
        },
      });
      await h.runner.refresh(() => {});
      expect(told()).toHaveLength(2);
    } finally {
      h.db.close();
    }
  });

  test.each(['earlier', 'later', 'other-sender', 'other-recipient', 'unknown-start'])(
    'does not silence a new worker report for an unrelated send: %s',
    async (scenario) => {
      const h = setup(false);
      try {
        const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
        await h.runner.start(todo.id);
        const startedAt = Date.now() + 100;
        const sentAt = startedAt + (scenario === 'earlier' ? -10 : scenario === 'later' ? 200 : 10);
        h.db
          .prepare(`INSERT INTO neo_session_messages
          (conversation_id,message_id,from_session,to_session,text,created_at)
          VALUES ('conversation','unrelated',?,?, 'Old milestone',?)`)
          .run(
            scenario === 'other-sender' ? 'another-worker' : ref.id,
            scenario === 'other-recipient' ? 'another-neo' : 'neo',
            new Date(sentAt).toISOString()
          );
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: startedAt + 100,
            turnEnds: [
              {
                id: 'new-turn',
                ...(scenario === 'unknown-start' ? {} : { startedAt }),
                at: startedAt + 100,
                message: 'Blocked for a new reason',
              },
            ],
          },
        });
        await h.runner.refresh(() => {});
        expect(h.told.filter((text) => text.startsWith('Worker turn report'))).toHaveLength(1);
        expect(h.told.at(-1)).toContain('Blocked for a new reason');
      } finally {
        h.db.close();
      }
    }
  );

  test.each([
    'empty',
    'whitespace',
    'meaningful',
    'unknown-prior',
    'changed-status',
    'question',
    'turn-question',
    'waiting',
    'new-block',
    'legacy-observation',
  ] as const)(
    'empty automatic reports preserve the nearest actionable case: %s',
    async (scenario) => {
      const h = setup(false);
      try {
        const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
        await h.runner.start(todo.id);
        if (scenario !== 'unknown-prior')
          h.sessions.recordLive(
            todo.id,
            scenario === 'changed-status' ? 'running' : 'done',
            undefined
          );
        if (scenario === 'question') askForWorker(h, todo.id);
        if (scenario === 'new-block')
          h.store.updateTodo(
            h.store.getTodo(todo.id)!,
            {
              state: 'blocked',
              blockedBy: 'waiting',
              wait: { since: 2 },
              blockedReason: 'A new decision is required',
            },
            Date.now()
          );
        const dispatch = h.sessions.inputs.list(todo.id)[0]!;
        const at = dispatch.acceptedAt + 100;
        const message =
          scenario === 'meaningful' ? 'A new decision' : scenario === 'whitespace' ? '  \n' : '';
        if (scenario === 'legacy-observation')
          await h.sessions.turnReports.observe(
            todo.id,
            dispatch.id,
            ref,
            { status: 'done' },
            { id: 'empty-observation', at },
            'neo',
            false
          );
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: at,
            ...(scenario === 'waiting' ? { waitingFor: 'Human approval' } : {}),
            ...(scenario === 'turn-question'
              ? {
                  turnQuestion: {
                    id: 'worker-question',
                    at,
                    text: 'Choose next step',
                    actions: ['Continue'],
                  },
                }
              : {}),
            turnEnds: [{ id: 'empty-observation', at, message }],
          },
        });
        await h.runner.refresh(() => {});
        const reports = h.told.filter((text) => text.startsWith('Worker turn report'));
        expect(reports).toHaveLength(
          ['empty', 'whitespace', 'question'].includes(scenario) ? 0 : 1
        );
        expect(h.store.getTodo(todo.id)?.state).not.toBe('done');
      } finally {
        h.db.close();
      }
    }
  );

  test('a failed actionable empty report remains retryable after idle state is recorded', async () => {
    let failDelivery = true;
    const h = setup(false, ':memory:', undefined, () => {
      if (failDelivery) throw new Error('Synthetic report admission failure');
    });
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      h.sessions.recordLive(todo.id, 'running', undefined);
      const dispatch = h.sessions.inputs.list(todo.id)[0]!;
      const at = dispatch.acceptedAt + 100;
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: at,
          turnEnds: [{ id: 'retry-empty', at, message: '' }],
        },
      });
      await h.runner.refresh(() => {});
      expect(h.told).toHaveLength(0);
      h.sessions.recordLive(todo.id, 'done', undefined);
      failDelivery = false;
      await h.runner.refresh(() => {});
      expect(h.told.filter((text) => text.startsWith('Worker turn report'))).toHaveLength(1);
      await h.runner.refresh(() => {});
      expect(h.told.filter((text) => text.startsWith('Worker turn report'))).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('a quiet assignment cannot acknowledge another assignment actionable retry', async () => {
    const h = setup(false);
    try {
      const quiet = h.add();
      const actionable = h.add();
      const ask = h.store.getMatter('ask')!;
      const turn = { id: 'shared-empty', at: Date.now() + 10, message: '' };
      let attempts = 0;
      const delivered: string[] = [];
      const tell = async (event: NeoAttentionEvent) => {
        if (++attempts === 1) throw new Error('Synthetic admission failure');
        delivered.push(String(event.facts.text));
      };
      const facts = {
        priorStatus: 'done' as const,
        state: 'doing' as const,
        blockedBy: null,
        questionOpen: false,
      };
      const sendQuiet = () =>
        deliverNeoTurnReport(
          ask,
          quiet,
          'quiet',
          ref,
          { status: 'done' },
          turn,
          tell,
          h.sessions.turnReports,
          facts
        );
      const sendActionable = () =>
        deliverNeoTurnReport(
          ask,
          actionable,
          'actionable',
          ref,
          { status: 'done' },
          turn,
          tell,
          h.sessions.turnReports,
          { ...facts, priorStatus: 'running' }
        );
      await sendQuiet();
      expect(attempts).toBe(0);
      await expect(sendActionable()).rejects.toThrow('Synthetic admission failure');
      await sendQuiet();
      await sendActionable();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toContain(`todo ${actionable.id}`);
    } finally {
      h.db.close();
    }
  });

  test.each([
    'covered',
    'uncovered',
    'closed',
    'environment-covered',
    'environment-uncovered',
    'restart-uncovered',
  ] as const)(
    'a blocker report reaches Neo once per turn unless a card covers the todo: %s',
    async (scenario) => {
      const h = setup(false);
      try {
        const todo = h.add();
        const kind = scenario.startsWith('environment') ? 'environment' : 'needs_human';
        h.store.updateTodo(
          todo,
          {
            state: 'blocked',
            blockedBy: kind === 'environment' ? 'environment' : 'worker',
            blockedReason: 'Approval required',
          },
          2
        );
        const question = scenario.endsWith('uncovered')
          ? null
          : askForWorker(h, todo.id, 'Approval required', ref);
        const ask = h.store.getMatter('ask')!;
        const base = Date.now();
        const delivered = h.told;
        const send = (id: string, message: string, restarted = false) => {
          const current = h.store.getTodo(todo.id)!;
          const facts = {
            priorStatus: 'done' as const,
            state: current.state,
            blockedBy: current.blockedBy,
            questionOpen: h.store
              .listQuestions('ask')
              .some((q) => q.state === 'open' && q.todoId === todo.id),
          };
          return deliverNeoTurnReport(
            ask,
            current,
            'dispatch',
            ref,
            { status: 'done' },
            { id, at: base + (id === 'first-block' ? 10 : 20), message },
            h.attend,
            restarted ? new NeoTodoSessionRepository(h.db).turnReports : h.sessions.turnReports,
            facts
          );
        };
        const uncovered = scenario.endsWith('uncovered');
        const message = `Blocked (${kind}): Approval required`;
        await send('first-block', message);
        expect(delivered).toHaveLength(uncovered ? 1 : 0);
        if (scenario === 'closed') h.store.retireQuestion(question!, 'Resolved', null, 3);
        if (scenario === 'restart-uncovered') await send('first-block', message, true);
        else await send('second-block', `${message}\r\n`);
        expect(delivered).toHaveLength(
          scenario === 'restart-uncovered' ? 1 : uncovered ? 2 : scenario === 'closed' ? 1 : 0
        );
      } finally {
        h.db.close();
      }
    }
  );

  test.each(['', '  Final worker message 🔬\n'.repeat(400)])(
    'relays a terminal message verbatim as a report without changing the todo result: %s',
    async (message) => {
      const h = setup(false);
      try {
        const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
        await h.runner.start(todo.id);
        const dispatch = h.sessions.inputs.list(todo.id)[0];
        const prior = 'Keep the stored result';
        h.store.updateTodo(h.store.getTodo(todo.id)!, { report: prior }, Date.now());
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: dispatch.acceptedAt + 100,
            lastReply: 'Unverified prose says complete',
            turnEnds: [{ id: 'turn-1', at: dispatch.acceptedAt + 100, message }],
          },
        });
        await h.runner.refresh(() => {});
        expect(h.told).toContain(
          `Worker turn report (todo ${todo.id}, dispatch ${dispatch.id}, status done):\n\nWorker: hyperneo:worker-1\n\n${message || 'worker ended its turn with no reply'}`
        );
        expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'doing', report: prior });
      } finally {
        h.db.close();
      }
    }
  );

  test.each(['', 'Approve it and start implementation.\nVerbatim discussion text.'])(
    'a focused discussion turn is status only: dropped, with the todo and ask unchanged: %s',
    async (message) => {
      const h = setup(false);
      try {
        const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
        await h.runner.start(todo.id);
        const op = createNeoQuestionOperations(
          h.store,
          async () => {},
          undefined,
          undefined,
          async (source) => ({
            ...source,
            name: 'Discussion',
            label: 'Discussion',
            provider: 'Anthropic',
            link: '/session/worker-1',
          })
        ).find((op) => op.name === 'neo.question.ask')!;
        const input = {
          askId: 'ask',
          kind: 'reply',
          text: 'Prepared?',
          todoId: todo.id,
          focused: true,
          sourceSession: ref,
        };
        await op.execute(op.inputSchema.parse(input), {
          source: 'mcp',
          sessionId: 'neo',
          role: 'neo',
        });
        const dispatch = h.sessions.inputs.list(todo.id)[0];
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: dispatch.acceptedAt + 100,
            turnEnds: [{ id: 'focused-turn', at: dispatch.acceptedAt + 100, message }],
          },
        });
        await h.runner.refresh(() => {});
        const content = message || 'worker ended its turn with no reply';
        expect(h.told.filter((note) => note.includes(content))).toEqual([]);
        expect(h.reports.dropped).toContain(`turn.report ${todo.id}: covered by card`);
        expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'waiting' });
        expect(h.store.getMatter('ask')).toMatchObject({ status: 'open', outcome: null });
      } finally {
        h.db.close();
      }
    }
  );

  test('does not relay a turn that predates this dispatch or belongs to the replaced worker', async () => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const dispatch = h.sessions.inputs.list(todo.id)[0];
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: dispatch.acceptedAt - 1,
          turnEnds: [{ id: 'old', at: dispatch.acceptedAt - 1, message: 'Old worker turn' }],
        },
      });
      await h.runner.refresh(() => {});
      expect(h.told).toEqual([]);
      h.sessions.recordRef(todo.id, { ...ref, id: 'replacement' });
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: dispatch.acceptedAt + 1,
          turnEnds: [
            { id: 'wrong-worker', at: dispatch.acceptedAt + 1, message: 'Wrong worker turn' },
          ],
        },
      });
      await h.runner.refresh(() => {});
      expect(h.told).toEqual([]);
    } finally {
      h.db.close();
    }
  });

  test('starts a todo in its session, settles its report and lets the pack tick it done', async () => {
    const { store, sessions, runner, calls, told, add, setStatus } = setup(true);
    const todo = add({ pack: 'coding', kind: 'pr_merged', params: {} });
    const started = await runner.start(todo.id);
    expect(started.ok && started.todo).toMatchObject({
      title: 'Rows',
      state: 'doing',
      startedAt: expect.any(Number),
    });
    expect(calls[0]).toMatchObject({
      name: 'work.start',
      input: { adapter: 'hyperneo', title: 'HyperNeo repo 1' },
    });
    expect(String(calls[0].input.message)).toContain('Build the rows.');
    expect(sessions.readRef(todo.id)).toEqual(ref);
    expect(await runner.start(todo.id)).toEqual({
      ok: false,
      reason: 'already_started: this todo is doing.',
    });

    setStatus({
      ok: true,
      value: {
        status: 'done',
        lastActivityAt: 2_000,
        lastReply: 'Opened the PR',
        inputEvidence: observed('Opened https://github.com/a/b/pull/1', 2000),
        exchange: [
          { at: 1_500, role: 'user', text: String(calls[0].input.message) },
          { at: 2_000, role: 'agent', text: 'Opened https://github.com/a/b/pull/1' },
        ],
      },
    });
    await runner.refresh(() => {});
    expect(store.getTodo(todo.id)).toMatchObject({
      state: 'done',
      report: expect.stringContaining('pull/1'),
      evidence: '#1 已合并',
    });
    expect(told).toEqual(['Todo "Rows" is done: #1 已合并']);
  });

  test('a todo starting in another repository stays on its original card', async () => {
    const { store, sessions, runner } = setup();
    const todo = store.addTodo(
      'moving',
      'ask',
      {
        approvedAt: 1,
        dependsOn: [],
        title: 'Rows',
        doneWhen: 'PR merged',
        check: null,
        instruction: 'Go.',
        named: null,
      },
      1,
      'github.com/lsm/hyperneo'
    );
    sessions.create(todo.id, {
      verb: 'start',
      adapter: 'hyperneo',
      place: {
        machine: 'laptop',
        name: 'ops',
        folder: '/ops',
        remotes: ['git@github.com:lsm/ops.git'],
      },
    });
    const started = await runner.start(todo.id);
    expect(started.ok && started.todo.askId).toBe('ask');
    expect(store.getTodo('moving')).toMatchObject({ state: 'doing', askId: 'ask' });
    expect(store.listChildMatters('ask')).toEqual([]);
  });

  test("a todo checked by a pack sends that pack's worker rules after its instruction", async () => {
    const { runner, calls, add } = setup();
    await runner.start(add({ pack: 'coding', kind: 'pr_merged', params: {} }).id);
    await runner.start(add().id);
    expect(
      calls.filter((call) => call.name === 'work.start').map((call) => call.input.message)
    ).toEqual([
      expect.stringMatching(/Build the rows\.[\s\S]*Rules for this work: prove it by running it\./),
      expect.not.stringContaining('Rules for this work'),
    ]);
  });

  test('lets the packs track a todo without a check, and never finishes it from them', async () => {
    const { runner, store, sessions, add, checkedTodos } = setup(true);
    const todo = store.updateTodo(add(null), { state: 'doing' }, 2);
    sessions.recordRef(todo.id, { adapter: 'hyperneo', id: 'w' });
    await runner.refresh(() => {});
    expect(checkedTodos).toEqual([todo.id]);
    expect(store.getTodo(todo.id)?.state).toBe('doing');
  });

  test('a start that lands after its ask settled stops its session', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    const ask = store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'T',
      request: 'T',
      createdAt: 1,
    });
    const todo = store.addTodo(
      't',
      'ask',
      {
        approvedAt: 1,
        dependsOn: [],
        title: 'Rows',
        doneWhen: 'Done',
        check: null,
        instruction: 'Do',
        named: null,
      },
      1
    );
    sessions.create(todo.id, { verb: 'send', ref });
    const calls: string[] = [];
    const runner = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions,
      invoke: async (_caller, name) => {
        calls.push(name);
        if (name === 'work.send') {
          store.settleMatter(ask, 'dropped', 'Dropped', 2);
          return completed({ ok: true, value: { ref } });
        }
        return completed({ ok: true, value: { status: 'running' } });
      },
      packs: () => [],
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
    });
    await runner.start(todo.id);
    expect(calls.at(-1)).toBe('work.stop');
  });

  test('a ref recorded while recovery reads are in flight keeps the started todo doing', async () => {
    const { db, store, sessions, runner, told, add, setStatus } = setup();
    try {
      const todo = add();
      store.claimStart(todo, 2);
      setStatus({ ok: true, value: { status: 'running', lastActivityAt: 1000 } });
      const read = vi.spyOn(sessions, 'read').mockImplementationOnce((async () => {
        const stale = sessions.unrecordedStarts();
        sessions.recordRef(todo.id, ref, 1000);
        return stale;
      }) as typeof sessions.read);
      try {
        await runner.refresh(() => {});
        expect(store.getTodo(todo.id)).toMatchObject({ state: 'doing', reason: null });
        expect(sessions.readRef(todo.id)).toEqual(ref);
        expect(told).toEqual([]);
      } finally {
        read.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  for (const state of ['done', 'blocked', 'removed'] as const) {
    test(`a todo changed to ${state} during recovery keeps the recorded decision`, async () => {
      const { db, store, sessions, runner, told, add } = setup();
      try {
        const todo = add();
        store.claimStart(todo, 2);
        const read = vi.spyOn(sessions, 'read').mockImplementationOnce((async () => {
          const stale = sessions.unrecordedStarts();
          store.updateTodo(
            todo,
            {
              state,
              reason: 'Human decision',
              ...(state === 'blocked'
                ? ({ blockedBy: 'failure', blockedReason: 'Human decision' } as const)
                : {}),
            },
            3
          );
          return stale;
        }) as typeof sessions.read);
        try {
          await runner.refresh(() => {});
          expect(store.getTodo(todo.id)).toMatchObject({ state, reason: 'Human decision' });
          expect(told).toEqual([]);
        } finally {
          read.mockRestore();
        }
      } finally {
        db.close();
      }
    });
  }

  for (const verb of ['send', 'start'] as const) {
    for (const observation of ['landed', 'absent', 'unreachable'] as const) {
      test(`restart recovers a ${verb} with ${observation} delivery`, async () => {
        const h = setup();
        try {
          const todo = h.add();
          if (verb === 'send') h.sessions.queueOn(todo.id, ref, '');
          const claimedAt = Date.now() - 1_000;
          h.store.claimStart(todo, claimedAt);
          const place = { machine: 'laptop', name: 'repo', folder: '/repo' };
          const value = {
            ref,
            place,
            title: 'Worker',
            status: 'done',
            lastActivityAt: claimedAt + 2,
            recentInputs:
              observation === 'landed'
                ? [
                    {
                      at: claimedAt + 1,
                      text: `Todo dispatch: ${todo.id}/${claimedAt}\nBuild the rows.`,
                    },
                  ]
                : [],
          };
          h.setStatus(
            observation === 'unreachable' && verb === 'send'
              ? { ok: false, reason: 'unreachable', detail: 'Offline' }
              : { ok: true, value }
          );
          h.setFound({
            places:
              observation === 'landed'
                ? [
                    {
                      place,
                      work: [value],
                      lastActivityAt: claimedAt + 2,
                      openCount: 1,
                      archivedCount: 0,
                      adapters: [ref.adapter],
                    },
                  ]
                : [],
            unreachable:
              observation === 'unreachable' ? [{ source: ref.adapter, reason: 'Offline' }] : [],
          });
          await h.runner.refresh(() => {});
          expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
          expect(h.sessions.readRef(todo.id)).toEqual(observation === 'unreachable' ? null : ref);
          expect(h.calls.filter((call) => call.name === `work.${verb}`)).toHaveLength(
            observation === 'absent' ? 1 : 0
          );
          expect(h.told).toEqual([]);
        } finally {
          h.db.close();
        }
      });
    }
  }

  for (const verb of ['start', 'send'] as const) {
    test(`recovers a remote ${verb} whose worker clock is behind`, async () => {
      const h = setup();
      try {
        const ref = { adapter: 'codex-desktop', id: 'remote-worker', daemon: 'peer' };
        const place = { machine: 'peer', daemon: 'peer', name: 'repo' };
        const todo = h.add(null, undefined, ref.adapter, place);
        if (verb === 'send') h.sessions.queueOn(todo.id, ref, '');
        const claimedAt = Date.now() - 1_000;
        const peerAt = claimedAt - 2_000;
        h.store.claimStart(todo, claimedAt);
        const marker = `Todo dispatch: ${todo.id}/${claimedAt}`;
        const worker = { ref, place, title: 'Worker', status: 'done', lastActivityAt: peerAt };
        h.setStatus({
          ok: true,
          value:
            verb === 'start' ? { ...worker, recentInputs: [{ at: peerAt, text: marker }] } : worker,
        });
        h.setFindPage((cursor) =>
          cursor
            ? {
                places: [
                  {
                    place,
                    work: [worker],
                    lastActivityAt: peerAt,
                    openCount: 1,
                    archivedCount: 0,
                    adapters: [ref.adapter],
                  },
                ],
                unreachable: [],
              }
            : { places: [], unreachable: [], more: true, cursor: '50.0' }
        );
        h.setHistory({
          ok: true,
          value: {
            sessionId: ref.id,
            matchedInput: { adapter: ref.adapter, marker },
            turns: [{ messageId: 'accepted', role: 'user', at: peerAt, text: marker }],
          },
        });
        await h.runner.refresh(() => {});
        expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
        expect(h.sessions.readRef(todo.id)).toEqual(ref);
        if (verb === 'start')
          expect(
            h.calls.filter(({ name }) => name === 'work.find').map(({ input }) => input.cursor)
          ).toEqual([undefined, '50.0']);
        expect(h.calls.filter(({ name }) => name === `work.${verb}`)).toHaveLength(0);
      } finally {
        h.db.close();
      }
    });
  }

  test('an incomplete peer input window cannot authorize a repeat send', async () => {
    const h = setup();
    try {
      const todo = h.add();
      const remote = { ...ref, daemon: 'peer' };
      h.sessions.queueOn(todo.id, remote, '');
      const claimedAt = Date.now() - 1_000;
      const peerAt = claimedAt - 2_000;
      h.store.claimStart(todo, claimedAt);
      const worker = { ref: remote, status: 'done', lastActivityAt: peerAt + 8 };
      const later = Array.from({ length: 8 }, (_, i) => ({
        at: peerAt + 1 + i,
        text: 'Later input',
      }));
      h.setStatus({ ok: true, value: { ...worker, recentInputs: later } });
      await h.runner.refresh(() => {});
      expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
      expect(h.sessions.readRef(todo.id)).toBeNull();
      expect(h.calls.filter(({ name }) => name === 'work.send')).toHaveLength(0);

      h.setStatus({
        ok: true,
        value: {
          ...worker,
          recentInputs: [{ at: peerAt, text: `Todo dispatch: ${todo.id}/${claimedAt}` }],
        },
      });
      await h.runner.refresh(() => {});
      expect(h.sessions.readRef(todo.id)).toEqual(remote);
      expect(h.calls.filter(({ name }) => name === 'work.send')).toHaveLength(0);
    } finally {
      h.db.close();
    }
  });

  test('shutdown waits for an admitted start and leaves later work queued', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const h = setup(null, ':memory:', async (name) => {
      if (name !== 'work.start') return;
      entered.resolve();
      await release.promise;
    });
    try {
      const todo = h.add();
      const later = h.add();
      const pending = h.runner.start(todo.id);
      await entered.promise;
      let drained = false;
      const drain = h.runner.drainStarts().then(() => {
        drained = true;
      });
      await h.runner.start(later.id);
      expect(drained).toBe(false);
      expect(h.store.getTodo(later.id)?.state).toBe('todo');
      release.resolve();
      await drain;
      await pending;
      expect(h.sessions.readRef(todo.id)).toEqual(ref);
      expect(h.calls.filter(({ name }) => name === 'work.start')).toHaveLength(1);
    } finally {
      release.resolve();
      h.db.close();
    }
  });

  test('shutdown stops waiting when the drain deadline expires', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const h = setup(null, ':memory:', async (name) => {
      if (name !== 'work.start') return;
      entered.resolve();
      await release.promise;
    });
    const todo = h.add();
    const pending = h.runner.start(todo.id);
    try {
      await entered.promise;
      await h.runner.drainStarts(0);
      expect(h.store.getTodo(todo.id)?.state).toBe('doing');
      expect(h.sessions.readRef(todo.id)).toBeNull();
    } finally {
      release.resolve();
      await pending;
      h.db.close();
    }
  });

  test('a start the driver keeps refusing is retried twice, then is Neo’s with no card', async () => {
    const { db, store, add, told } = setup();
    const todo = add();
    const starts: string[] = [];
    const failing = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions: new NeoTodoSessionRepository(db),
      invoke: async (_caller, name) => {
        starts.push(name);
        return completed({ ok: false, reason: 'unavailable', detail: 'login expired' });
      },
      packs: () => [],
      tell: async () => {},
      attend: async (event) => {
        told.push(String(event.facts.text));
      },
      changed: () => {},
    });
    const result = await failing.start(todo.id);
    expect(starts).toEqual(['work.start', 'work.start', 'work.start']);
    expect(result.ok && result.todo).toMatchObject({
      state: 'blocked',
      blockedBy: 'failure',
      blockedReason: 'unavailable: login expired',
    });
    expect(store.listQuestions('ask')).toEqual([]);
    expect(told).toEqual([]);
  });

  test('a refused dispatch records failure after a concurrent report write', async () => {
    const h = setup();
    const todo = h.add();
    try {
      const runner = createNeoTodoRunner({
        limits: () => ({ running: 99, perGroup: 99 }),
        write: gatewayFor(h.db).run.bind(gatewayFor(h.db)),
        store: h.store,
        sessions: h.sessions,
        packs: () => [],
        invoke: async () => {
          const current = h.store.getTodo(todo.id)!;
          h.store.updateTodo(current, { report: 'Concurrent start report' }, current.updatedAt + 1);
          return completed({ ok: false, reason: 'unavailable', detail: 'Synthetic refusal' });
        },
        tell: async () => {},
        attend: async () => {},
        changed: () => {},
      });
      expect(await runner.start(todo.id)).toMatchObject({
        ok: true,
        todo: { state: 'blocked', blockedBy: 'failure', report: 'Concurrent start report' },
      });
    } finally {
      h.db.close();
    }
  });

  test('a start whose input was accepted but now waits on a prompt keeps its session', async () => {
    const { db, store, add } = setup();
    const todo = add();
    const accepted = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions: new NeoTodoSessionRepository(db),
      invoke: async () =>
        completed({
          ok: true,
          value: {
            ref: { adapter: 'copilot', id: 's1' },
            title: 'Rows',
            place: { machine: 'laptop', name: 'repo' },
            status: 'needs_you',
            lastActivityAt: 1,
            receipt: { executionId: 's1', inputId: 'in-1' },
          },
        }),
      packs: () => [],
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
    });
    const result = await accepted.start(todo.id);
    expect(result.ok && result.todo).toMatchObject({ state: 'doing', blockedBy: null });
    expect(new NeoTodoSessionRepository(db).doingTodoOn({ adapter: 'copilot', id: 's1' })?.id).toBe(
      todo.id
    );
  });

  test('a start that needs the human blocks the todo with its plain hint, and retry starts it again', async () => {
    const { db, store, runner, add, told } = setup();
    const todo = add();
    const hint =
      'Claude Desktop did not import the new session. The task was not started. Open Claude Desktop, then ask Neo to start it again.';
    const waiting = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions: new NeoTodoSessionRepository(db),
      invoke: async () =>
        completed({
          ok: true,
          value: {
            ref: { adapter: 'claude-desktop', id: 'local_u1' },
            title: 'Rows',
            place: { machine: 'laptop', name: 'repo' },
            status: 'needs_you',
            lastActivityAt: 1,
            watchHint: hint,
          },
        }),
      packs: () => [],
      tell: async () => {},
      attend: async (event) => {
        told.push(String(event.facts.text));
      },
      changed: () => {},
    });
    const result = await waiting.start(todo.id);
    expect(result.ok && result.todo).toMatchObject({
      state: 'blocked',
      blockedBy: 'failure',
      blockedReason: `Could not start: ${hint}`,
      nextAction: 'Ask the human to open Claude Desktop, then retry this todo.',
    });
    expect(told).toEqual([]);
    expect(await runner.retry(todo.id)).toMatchObject({ ok: true });
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
  });
});

describe('neo plan breakdown', () => {
  test('the daemon starts the drafting todo on a named provider, model and effort', async () => {
    const h = setup();
    setModelsCache(
      new Map([
        [
          'global',
          [
            {
              id: 'claude-sonnet-4-5',
              name: 'Sonnet',
              alias: 'sonnet',
              family: 'sonnet',
              provider: 'anthropic',
              contextWindow: 200000,
              description: '',
              releaseDate: '2026-01-01',
              available: true,
              effortLevels: ['low', 'medium', 'high'],
            },
          ],
        ],
      ])
    );
    try {
      h.packs[0].todos!.plan = {
        ready: async () => ({ ready: true, revision: 'design-head' }),
        consentNeeded: () => false,
        breakdownBrief: () => 'Read the design.',
      };
      const plan = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      h.db.prepare('UPDATE neo_todos SET plan = 1 WHERE id = ?').run(plan.id);
      await h.runner.refresh(() => {});
      const job = breakdownId(plan.id, 'design-head');
      expect(h.store.getTodo(job)?.title).toBe('Draft implementation steps');
      const start = h.calls.find(
        ({ name, input }) => name === 'work.start' && input.todoId === job
      );
      expect(start?.input).toMatchObject({
        adapter: 'hyperneo',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        effort: 'medium',
      });
    } finally {
      clearModelsCache();
      h.db.close();
    }
  });
  test('with no available line the daemon queues no drafting todo and queues it once a line returns', async () => {
    const h = setup();
    setModelsCache(new Map([['global', []]]));
    try {
      h.packs[0].todos!.plan = {
        ready: async () => ({ ready: true, revision: 'design-head' }),
        consentNeeded: () => false,
        breakdownBrief: () => 'Read the design.',
      };
      const plan = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      h.db.prepare('UPDATE neo_todos SET plan = 1 WHERE id = ?').run(plan.id);
      await h.runner.refresh(() => {});
      const job = breakdownId(plan.id, 'design-head');
      expect(h.store.getTodo(job)).toBeFalsy();
      expect(h.calls.some(({ name, input }) => name === 'work.start' && input.todoId === job)).toBe(
        false
      );
      setModelsCache(
        new Map([
          [
            'global',
            [
              {
                id: 'claude-sonnet-4-5',
                name: 'Sonnet',
                alias: 'sonnet',
                family: 'sonnet',
                provider: 'anthropic',
                contextWindow: 200000,
                description: '',
                releaseDate: '2026-01-01',
                available: true,
                effortLevels: ['medium'],
              },
            ],
          ],
        ])
      );
      await h.runner.refresh(() => {});
      expect(h.store.getTodo(job)?.title).toBe('Draft implementation steps');
    } finally {
      clearModelsCache();
      h.db.close();
    }
  });

  const rankOnly = (id: string) =>
    setModelsCache(
      new Map([
        [
          'global',
          [
            {
              id,
              name: id,
              alias: id,
              family: 'sonnet',
              provider: 'anthropic',
              contextWindow: 200000,
              description: '',
              releaseDate: '2026-01-01',
              available: true,
              effortLevels: ['medium'],
            },
          ],
        ],
      ])
    );
  const breakdownSetup = () => {
    const h = setup();
    h.packs[0].todos!.plan = {
      ready: async () => ({ ready: true, revision: 'design-head' }),
      consentNeeded: () => false,
      breakdownBrief: () => 'Read the design.',
    };
    const plan = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
    h.db.prepare('UPDATE neo_todos SET plan = 1 WHERE id = ?').run(plan.id);
    const job = breakdownId(plan.id, 'design-head');
    const starts = () =>
      h.calls
        .filter(({ name, input }) => name === 'work.start' && input.todoId === job)
        .map(({ input }) => input.model);
    return { ...h, job, starts, refresh: () => h.runner.refresh(() => {}) };
  };
  const refuse = (models: string[]) => (input: Record<string, unknown>) =>
    models.includes(String(input.model))
      ? { ok: false, reason: 'unsupported_model', detail: `${input.model} is unavailable` }
      : undefined;

  test('a breakdown job refused on one line restarts on refresh once another line ranks first', async () => {
    const h = breakdownSetup();
    try {
      h.setStart(refuse(['line-a']));
      rankOnly('line-a');
      await h.refresh();
      expect(h.store.getTodo(h.job)).toMatchObject({ state: 'blocked', blockedBy: 'failure' });
      expect(h.starts()).toEqual(['line-a', 'line-a', 'line-a']);
      await h.refresh();
      expect(h.starts()).toHaveLength(3);
      rankOnly('line-b');
      await h.refresh();
      expect(h.starts()).toEqual(['line-a', 'line-a', 'line-a', 'line-b']);
      expect(h.store.getTodo(h.job)?.state).toBe('doing');
    } finally {
      clearModelsCache();
      h.db.close();
    }
  });

  test('a refused restart stays blocked and line switches stop at a fixed number', async () => {
    const h = breakdownSetup();
    try {
      h.setStart(refuse(['line-a', 'line-b']));
      rankOnly('line-a');
      await h.refresh();
      rankOnly('line-b');
      await h.refresh();
      await h.refresh();
      expect(h.starts()).toEqual(['line-a', 'line-a', 'line-a', 'line-b']);
      rankOnly('line-a');
      await h.refresh();
      rankOnly('line-b');
      await h.refresh();
      await h.refresh();
      expect(h.starts()).toEqual(['line-a', 'line-a', 'line-a', 'line-b', 'line-a']);
      expect(h.store.getTodo(h.job)).toMatchObject({ state: 'blocked', blockedBy: 'failure' });
    } finally {
      clearModelsCache();
      h.db.close();
    }
  });

  test('a blocked breakdown job whose worker started is not restarted on another line', async () => {
    const h = breakdownSetup();
    try {
      rankOnly('line-a');
      await h.refresh();
      expect(h.starts()).toEqual(['line-a']);
      h.store.updateTodo(
        h.store.getTodo(h.job)!,
        { state: 'blocked', blockedBy: 'failure', blockedReason: 'The worker failed.' },
        Date.now()
      );
      h.db.prepare('UPDATE neo_todo_sessions SET retries = 2 WHERE todo_id = ?').run(h.job);
      rankOnly('line-b');
      await h.refresh();
      expect(h.starts()).toEqual(['line-a']);
      expect(h.store.getTodo(h.job)?.state).toBe('blocked');
    } finally {
      clearModelsCache();
      h.db.close();
    }
  });

  test('only a breakdown job blocked by a failure is up for restart', async () => {
    const h = breakdownSetup();
    try {
      rankOnly('line-a');
      await h.refresh();
      const job = h.store.getTodo(h.job)!;
      const ready = { ready: true as const, revision: 'design-head' };
      const waiting = { ...job, state: 'blocked' as const, blockedBy: 'waiting' as const };
      const failed = { ...job, state: 'blocked' as const, blockedBy: 'failure' as const };
      expect(decidePlanBreakdown(ready, [waiting]).restart).toEqual([]);
      expect(decidePlanBreakdown(ready, [failed]).restart).toEqual([failed]);
    } finally {
      clearModelsCache();
      h.db.close();
    }
  });

  test('a breakdown job removed by hand with any reason is queued again for the same revision', async () => {
    const h = breakdownSetup();
    try {
      h.setStart(refuse(['line-a']));
      rankOnly('line-a');
      await h.refresh();
      h.store.updateTodo(
        h.store.getTodo(h.job)!,
        {
          state: 'removed',
          reason: 'Removed by hand to unblock the plan.',
          finishedAt: Date.now(),
        },
        Date.now()
      );
      rankOnly('line-b');
      await h.refresh();
      expect(h.starts().at(-1)).toBe('line-b');
      expect(h.store.getTodo(h.job)?.state).toBe('doing');
    } finally {
      clearModelsCache();
      h.db.close();
    }
  });
});

describe('neo todo runner follow-ups', () => {
  test.each(['local', 'paired'])(
    'keeps a note while work.start is in flight on a %s daemon',
    async (host) => {
      const daemon = host === 'paired' ? 'peer' : undefined;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const h = setup(
        null,
        ':memory:',
        async (name) => {
          if (name !== 'work.start') return;
          entered.resolve();
          await release.promise;
        },
        undefined,
        async (todoId, message, origin): Promise<string> =>
          gatewayFor(h.db).call(
            workerInputWrites,
            'accept',
            { todoId, message, continuation: true },
            origin,
            { source: 'internal', role: 'neo', sessionId: origin }
          )
      );
      const worker = daemon ? { ...ref, daemon } : ref;
      h.setStart(() => ({ ok: true, value: { ref: worker, receipt, lastActivityAt: 1000 } }));
      const todo = h.add(null, 'Initial request', worker.adapter, {
        machine: 'host',
        name: 'Project',
        daemon,
      });
      const pending = h.runner.start(todo.id);
      try {
        await entered.promise;
        expect(h.store.getTodo(todo.id)?.state).toBe('doing');
        expect(h.sessions.readRef(todo.id)).toBeNull();
        expect(await h.runner.proceed(todo.id, 'Include the notes')).toMatchObject({
          ok: true,
          records: [expect.stringContaining('queued:')],
        });
        expect(h.sessions.inputs.list(todo.id)).toContainEqual(
          expect.objectContaining({
            target: { verb: 'todo', todoId: todo.id },
            message: 'Include the notes',
            outcome: null,
          })
        );
        release.resolve();
        await pending;
        expect(h.sessions.readRef(todo.id)).toEqual(worker);
      } finally {
        release.resolve();
        await pending;
        h.db.close();
      }
    }
  );

  test('continue sends the next step and reopens the todo; retry goes again only before a session', async () => {
    const { store, runner, calls, add, setStatus } = setup();
    const todo = add();
    expect(await runner.proceed(todo.id, 'next')).toMatchObject({
      ok: true,
      todo: { id: todo.id, state: 'todo' },
      records: [expect.stringContaining('not_started:')],
    });
    await runner.start(todo.id);
    store.updateTodo(store.getTodo(todo.id)!, { state: 'done', report: 'Done' }, 3);
    setStatus({ ok: true, value: { delivered: true } });
    const continued = await runner.proceed(todo.id, 'Now add tests.');
    expect(continued.ok && continued.todo).toMatchObject({ state: 'doing', report: null });
    expect(calls.at(-1)).toMatchObject({ name: 'work.send', input: { ref } });
    expect(String(calls.at(-1)?.input.message)).toContain('Now add tests.');
    expect(await runner.retry(todo.id)).toMatchObject({
      ok: true,
      todo: { id: todo.id, state: 'doing' },
      records: [expect.stringContaining('not_retryable:')],
    });
  });
});

describe('neoTurnQuestionDue', () => {
  const question = { id: 't', at: 100, text: 'Ship it?', actions: [] };
  const facts = { noted: undefined, anchor: 50, lastInputAt: null };
  test.each([
    ['a fresh question', facts, true],
    ['one already told', { ...facts, noted: 't' }, false],
    ['a new one after a told one', { ...facts, noted: 's' }, true],
    ['one from before the latest send', { ...facts, anchor: 100 }, false],
    ['while the human is in the session', { ...facts, lastInputAt: 900_000 }, false],
  ])('%s', (_label, given, due) => {
    expect(neoTurnQuestionDue(question, given, 960_000)).toBe(due);
  });

  test.each([
    ['a first wait before the anchor', undefined, 0, undefined, true],
    ['a wait after its first zero stamp', 't', 1, 0, true],
    ['an unchanged wait', 't', 1, 1, false],
    ['a wait rediscovered after restart', 't', 0, 1, false],
    ['a wait after a clock change', 't', 1, 2, true],
    ['a wait for a legacy incident', 't', 1, undefined, false],
  ])('%s', (_label, noted, wait, notedWait, due) => {
    const incident = { ...facts, noted, notedWait, anchor: 200, lastInputAt: 900_000 };
    expect(neoTurnQuestionDue({ ...question, answerInApp: true, wait }, incident, 960_000)).toBe(
      due
    );
  });
});

describe('native prompt wake identity', () => {
  test('two boundaries at the same time have distinct mailbox identities', () => {
    const event: NeoAttentionEvent = {
      kind: 'turn.report',
      subject: { type: 'todo', id: 'todo' },
      since: 100,
      facts: { question: true, text: 'Review the Codex prompt' },
    };
    const first = { ...event, facts: { ...event.facts, wakeKey: 'codex-wait:turn:100' } };
    const next = { ...event, facts: { ...event.facts, wakeKey: 'codex-wait:turn:101' } };
    const id = (wake: NeoAttentionEvent) => neoAttentionUuid(wake, 0, String(wake.facts.text));
    expect(id(first)).not.toBe(id(next));
    expect(id(first)).toBe(id(structuredClone(first)));
  });
});

describe('neoTurnQuestionGone', () => {
  test('only when a told question is no longer the live one', () => {
    const live = { turnQuestion: { id: 't', at: 1, text: 'x', actions: [] } };
    expect(neoTurnQuestionGone('t', live)).toBe(false);
    expect(neoTurnQuestionGone('t', {})).toBe(true);
    expect(neoTurnQuestionGone('s', live)).toBe(true);
    expect(neoTurnQuestionGone(undefined, {})).toBe(false);
    expect(neoTurnQuestionGone('t', null)).toBe(false);
  });
});

describe('a todo session waiting on the human', () => {
  const warn = () => {};

  test('a wait stamped zero after restart retries the durable wake without adding a mailbox entry', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      const question = {
        id: 'codex-wait:turn',
        at: 2_000,
        wait: 2_000,
        text: 'Review the Codex prompt',
        actions: [],
        answerInApp: true as const,
      };
      const event = {
        kind: 'turn.report',
        subject: { type: 'todo', id: todo.id },
        since: question.at,
        facts: { question: true, text: question.text, wakeKey: 'codex-wait:turn:2000' },
      };
      h.sessions.stageTurnQuestion(todo.id, question, 2_000, event);
      await h.reports.attend(event);
      h.setStatus({
        ok: true,
        value: {
          status: 'needs_you',
          lastActivityAt: 3_000,
          turnQuestion: { ...question, at: 3_000, wait: 0 },
        },
      });
      await h.runner.refresh(warn);
      await h.runner.refresh(warn);
      expect(h.events.filter(({ kind }) => kind === 'turn.report')).toEqual([event]);
      expect(h.reports.urgent()).toEqual([event.facts.text]);
    } finally {
      h.db.close();
    }
  });

  test('a Claude prompt keeps its one card through unclear reads until it really ends', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      const since = Date.now();
      const record = {
        sessionId: 'local_w',
        cliSessionId: 'cli-w',
        title: 'Worker',
        isArchived: false,
        lastActivityAt: 2_000,
      };
      const round = async (status: string, registration?: object) => {
        const spawn = () => ({
          stdout: new Response(JSON.stringify([{ pid: 41, sessionId: 'cli-w', status }])).body,
          stderr: null,
          exited: Promise.resolve(0),
          exitCode: 0,
          kill: () => {},
        });
        const dir = mkdtempSync(join(tmpdir(), 'claude-card-'));
        if (registration)
          writeFileSync(
            join(dir, '41.json'),
            JSON.stringify({
              pid: 41,
              sessionId: 'cli-w',
              procStart: 1,
              entrypoint: 'claude-desktop',
              version: '2.1.345',
              ...registration,
            })
          );
        const live = await readLiveClaudeSessions(spawn, dir);
        rmSync(dir, { recursive: true });
        const gate = requireClaudeLiveStatus(record, { value: live });
        h.setStatus(
          'reason' in gate
            ? gate.reason
            : describeClaudeSession(record, live, null, { machine: 'm' })
        );
        await h.runner.refresh(warn);
      };
      const open = { status: 'waiting', statusUpdatedAt: since };
      const asked = () => h.events.filter(({ kind }) => kind === 'turn.report');

      await round('waiting', open);
      expect(asked()).toHaveLength(1);
      expect(asked()[0].facts.wakeKey).toBe(`claude-wait:${since}:${since}`);

      const card = h.store.askQuestion(
        crypto.randomUUID(),
        todo.askId,
        {
          text: 'Claude Code is waiting for you in the app.',
          kind: 'reply',
          options: null,
          multiple: false,
          noLabel: null,
          yesLabel: null,
          todoId: todo.id,
          sourceSession: {
            ...ref,
            name: 'Worker',
            label: 'Worker',
            provider: 'Claude',
            link: null,
          },
        },
        since
      );
      expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'waiting' });
      h.sessions.recordNudge(todo.id, {
        ...h.sessions.readNudge(todo.id)!,
        workerQuestion: undefined,
        turnQuestionCard: { questionId: `claude-wait:${since}`, cardId: card.id },
      });
      const state = () => h.store.getQuestion(card.id)?.state;

      await round('waiting', { status: 'busy', statusUpdatedAt: since + 1 });
      expect(state()).toBe('open');
      await round('waiting');
      expect(state()).toBe('open');
      await round('waiting', open);
      expect(state()).toBe('open');
      expect(asked()).toHaveLength(1);

      await round('busy', { status: 'busy', statusUpdatedAt: since + 2 });
      expect(state()).toBe('retired');
    } finally {
      h.db.close();
    }
  });

  test.each([
    { covered: false, remoteLink: undefined },
    { covered: true, remoteLink: undefined },
    { covered: false, remoteLink: 'https://example.test/remote/worker' },
  ])(
    'tells Neo once with the link and holds sends (card $covered, bridge $remoteLink)',
    async ({ covered, remoteLink }) => {
      const { store, runner, told, events, calls, add, setStatus } = setup();
      const todo = add();
      await runner.start(todo.id);
      if (covered) coverTodo(store, todo);
      const waiting = {
        ok: true,
        value: {
          status: 'needs_you',
          lastActivityAt: 2_000,
          waitingFor: 'permission prompt',
          link: 'claude://claude.ai/epitaxy/local_x',
          remoteLink,
        },
      };
      setStatus(waiting);
      await runner.refresh(warn);
      await runner.refresh(warn);
      const notes = told.filter((note) => note.includes('waiting on the human'));
      expect(notes).toEqual([
        `Todo "Rows": its session is waiting on the human (permission prompt). Ask the human once to answer it there: ${remoteLink ?? waiting.value.link}. Do not send to it until it runs again.`,
      ]);
      expect(events.at(-1)).toMatchObject({
        kind: 'turn.report',
        subject: { type: 'todo', id: todo.id },
      });
      expect(events.at(-1)?.facts).toEqual({
        text: notes[0],
        ...(covered && { cardWaitProgress: true }),
      });
      const sends = calls.filter((call) => call.name === 'work.send').length;
      expect(await runner.proceed(todo.id, 'next')).toEqual({
        ok: false,
        reason:
          'needs_you: its session is waiting on the human; ask them to answer it there, then continue.',
      });
      expect(calls.filter((call) => call.name === 'work.send')).toHaveLength(sends);
      setStatus({ ok: true, value: { status: 'running', lastActivityAt: 3_000 } });
      await runner.refresh(warn);
      setStatus(waiting);
      await runner.refresh(warn);
      expect(told.filter((note) => note.includes('waiting on the human'))).toHaveLength(2);
    }
  );

  test('keeps a Claude Desktop needs-you report on the native link', () => {
    const link = 'claude://claude.ai/epitaxy/local_x';
    const remoteLink = 'https://claude.ai/code/session_01Stale';
    const note = neoTodoNeedsYouNote(
      { title: 'Rows' },
      { link, remoteLink },
      { adapter: 'claude-desktop', id: 'local_x' }
    );
    expect(note).toContain(link);
    expect(note).not.toContain(remoteLink);
  });

  test.each([false, true])(
    'a question the worker ended its turn on goes to Neo, and Neo can answer it (card %s)',
    async (covered) => {
      const { store, runner, told, events, calls, add, setStatus } = setup();
      const todo = add();
      await runner.start(todo.id);
      if (covered) coverTodo(store, todo);
      setStatus({
        ok: true,
        value: {
          status: 'needs_you',
          lastActivityAt: 2_000,
          waitingFor: 'Ship it?',
          turnQuestion: {
            id: 'tool-1',
            at: Date.now() + 60_000,
            text: 'Ship it?',
            actions: ['Yes', 'Not now'],
          },
          link: 'claude://claude.ai/epitaxy/local_x',
        },
      });
      await runner.refresh(warn);
      expect(told.filter((note) => note.includes('ended its turn'))).toEqual([
        `Todo "Rows": its session ended its turn with a question: Ship it? Options: Yes; Not now. If the plan, saved rules or your authority settle it, answer with neo.todo.continue. If not, relay it with neo.question.ask {kind:relay,todoId:"${todo.id}",text,options}.`,
      ]);
      expect(events.at(-1)).toMatchObject({ kind: 'turn.report', facts: { question: true } });
      const sends = calls.filter((call) => call.name === 'work.send').length;
      expect(await runner.proceed(todo.id, 'Yes, ship it')).toMatchObject({ ok: true });
      expect(calls.filter((call) => call.name === 'work.send')).toHaveLength(sends + 1);
    }
  );

  test('continue reads the session fresh, so a todo closed while it waited is not stuck', async () => {
    const { store, runner, add, setStatus } = setup();
    const todo = add();
    await runner.start(todo.id);
    setStatus({ ok: true, value: { status: 'needs_you', lastActivityAt: 2_000 } });
    await runner.refresh(warn);
    store.updateTodo(store.getTodo(todo.id)!, { state: 'done', report: 'Closed' }, 3);
    setStatus({ ok: true, value: { status: 'done', lastActivityAt: 4_000 } });
    expect(await runner.proceed(todo.id, 'next')).toMatchObject({ ok: true });
  });

  test('a worker-blocked todo whose session waits on the human tells Neo too', async () => {
    const { store, runner, told, add, setStatus } = setup();
    const todo = add();
    await runner.start(todo.id);
    store.updateTodo(
      store.getTodo(todo.id)!,
      { state: 'blocked', blockedBy: 'worker', report: 'Stopped', blockedReason: 'x' },
      3
    );
    setStatus({ ok: true, value: { status: 'needs_you', lastActivityAt: 4_000 } });
    await runner.refresh(warn);
    expect(told.filter((note) => note.includes('waiting on the human'))).toHaveLength(1);
  });
});

describe('neo todo runner uncertainty', () => {
  test('a start that may have opened a session is not retried, and a running session is stopped', async () => {
    const { db, store, add, calls } = setup();
    const todo = add();
    const sessions = new NeoTodoSessionRepository(db);
    const flaky = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions,
      invoke: async (_caller, name, input) => {
        calls.push({ name, input });
        return { kind: 'failed', code: 'execution_failed', message: 'socket hang up' } as never;
      },
      packs: () => [],
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
    });
    const result = await flaky.start(todo.id);
    expect(result.ok && result.todo.state).toBe('blocked');
    expect(await flaky.retry(todo.id)).toEqual({
      ok: false,
      reason:
        'start_uncertain: the start failed after the driver may have opened a session; find it with work.find before starting again.',
    });
    const running = add();
    sessions.recordRef(running.id, ref);
    sessions.recordLive(running.id, 'running', undefined);
    await flaky.stop(store.updateTodo(running, { state: 'done', report: 'Claimed done' }, 5));
    expect(calls.at(-1)).toMatchObject({ name: 'work.stop', input: { ref } });
    const resumed = add();
    sessions.recordRef(resumed.id, ref);
    sessions.recordLive(resumed.id, 'done', undefined);
    const before = calls.length;
    await flaky.stop(store.updateTodo(resumed, { state: 'done' }, 6));
    expect(calls).toHaveLength(before);
    await flaky.stop(store.updateTodo(resumed, { state: 'doing' }, 7));
    expect(calls.at(-1)).toMatchObject({ name: 'work.stop', input: { ref } });
    const unsupported = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions,
      invoke: async () =>
        completed({ ok: false, reason: 'unsupported', detail: 'This adapter cannot stop.' }),
      packs: () => [],
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
    });
    expect(await unsupported.stop(store.getTodo(resumed.id)!)).toBeNull();
    const refusing = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions,
      invoke: async () => completed({ ok: false, reason: 'unavailable', detail: 'Offline.' }),
      packs: () => [],
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
    });
    expect(await refusing.stop(store.getTodo(resumed.id)!)).toBe('stop_failed: Offline.');
  });
});

describe('requireNeoTodoStartable', () => {
  test('refuses daemon-checked todos and read targets', () => {
    const todo = { state: 'todo', instruction: null } as NeoTodo;
    const ask = { status: 'open' } as never;
    expect(requireNeoTodoStartable({ todo, ask, target: null })).toEqual({
      reason: {
        ok: false,
        reason: 'no_session: this todo has no instruction and target; the daemon checks it.',
      },
    });
    expect(
      requireNeoTodoStartable({
        todo: { ...todo, instruction: 'x' },
        ask,
        target: { verb: 'read', operation: 'x', input: {} } as never,
      })
    ).toEqual({
      reason: { ok: false, reason: 'unsupported_target: a todo cannot read a session.' },
    });
    expect(
      requireNeoTodoStartable({
        todo: { ...todo, instruction: 'x' },
        ask,
        target: { verb: 'adopt', ref: { adapter: 'hyperneo', id: 'w' } },
      })
    ).toEqual({
      reason: { ok: false, reason: 'unsupported_target: a todo cannot adopt a session.' },
    });
  });
});

describe('planNeoTodoSettled', () => {
  test('a stopped session keeps a todo doing with its report; a failure blocks it once', () => {
    const doing = { state: 'doing', check: { pack: 'coding' }, reason: null } as NeoTodo;
    expect(planNeoTodoSettled(doing, { status: 'reported', report: 'Opened #12' })).toEqual({
      report: 'Opened #12',
    });
    expect(
      planNeoTodoSettled({ ...doing, check: null }, { status: 'reported', report: 'Done' })
    ).toEqual({ report: 'Done' });
    const blocked = {
      state: 'blocked',
      blockedBy: 'failure',
      blockedReason: 'It stopped.',
      nextAction: 'Ask the human how to go on, or take another approach.',
    } as const;
    expect(planNeoTodoSettled(doing, { status: 'failed', report: 'It stopped.' })).toEqual(blocked);
    expect(
      planNeoTodoSettled({ ...doing, ...blocked }, { status: 'failed', report: 'It stopped.' })
    ).toBeNull();
  });
});

describe('planNeoTodoCheck', () => {
  const blocked = {
    reason: 'No progress for 2 hours',
    nextAction: 'Ask the worker what is stuck.',
  };
  test('a passing check finishes an unfinished todo; a failing one blocks it', () => {
    const doing = { state: 'doing', reason: null } as NeoTodo;
    expect(planNeoTodoCheck(doing, { done: true, evidence: 'ok' }, 1)).toMatchObject({
      state: 'done',
      evidence: 'ok',
      finishedAt: 1,
    });
    expect(planNeoTodoCheck(doing, { done: false, evidence: null }, 1)).toBeNull();
    expect(
      planNeoTodoCheck(doing, { done: false, evidence: null, failed: '#2 closed' }, 1)
    ).toMatchObject({ state: 'blocked', blockedBy: 'failure', blockedReason: '#2 closed' });
    expect(
      planNeoTodoCheck({ state: 'done' } as NeoTodo, { done: true, evidence: 'ok' }, 1)
    ).toBeNull();
  });

  test('a pack block blocks once and stays until the check passes or fails', () => {
    const doing = { state: 'doing', reason: null } as NeoTodo;
    const patch = planNeoTodoCheck(doing, { done: false, evidence: null, blocked }, 1);
    expect(patch).toEqual({
      state: 'blocked',
      blockedBy: 'check',
      blockedReason: blocked.reason,
      nextAction: blocked.nextAction,
    });
    const held = { ...doing, ...patch } as NeoTodo;
    expect(planNeoTodoCheck(held, { done: false, evidence: null, blocked }, 2)).toBeNull();
    expect(planNeoTodoCheck(held, { done: false, evidence: null }, 2)).toBeNull();
    expect(planNeoTodoCheck(held, { done: true, evidence: 'ok' }, 3)).toMatchObject({
      state: 'done',
    });
    expect(
      planNeoTodoCheck({ ...held, blockedBy: 'worker' }, { done: false, evidence: null }, 2)
    ).toBeNull();
    expect(
      planNeoTodoCheck(
        { ...held, blockedBy: 'worker' },
        { done: false, evidence: null, blocked },
        2
      )
    ).toBeNull();
  });
});

describe('neoTodoStateEvent', () => {
  const todo = (change: Partial<NeoTodo>) =>
    ({ id: 't', title: 'T', updatedAt: 7, report: 'Shipped', ...change }) as NeoTodo;

  test.each([
    ['a done todo', todo({ state: 'done', evidence: '#1 merged' }), 'todo.done'],
    ['a blocked todo', todo({ state: 'blocked', blockedBy: 'check' }), 'todo.blocked'],
    ['a report nothing checks', todo({ state: 'doing', check: null }), 'turn.report'],
  ])('%s is a %s event since its last change, carrying its note', (_name, item, kind) => {
    expect(neoTodoStateEvent(item)).toEqual({
      kind,
      subject: { type: 'todo', id: 't' },
      since: 7,
      facts: { text: neoTodoNote(item) },
    });
  });

  test.each([['a todo blocked by its failure', todo({ state: 'blocked', blockedBy: 'failure' })]])(
    "%s raises nothing: the sweep's Neo step tells it",
    (_name, item) => {
      expect(neoTodoStateEvent(item)).toBeNull();
    }
  );
});

describe('neoTodoNote', () => {
  test('passes on the report without promising Done for an unchecked close', () => {
    expect(
      neoTodoNote({
        title: 'T',
        state: 'doing',
        doneWhen: 'Lane merged',
        check: null,
        report: 'Waiting on CI',
      } as NeoTodo)
    ).toBe(
      'Todo "T" reported, and nothing checks it: record evidence for "Lane merged"; closing it without a passed outcome check leaves it blocked, never done.\nIts report:\nWaiting on CI'
    );
  });

  test('says a blocked todo with its reason, next action and last report', () => {
    expect(
      neoTodoNote({
        title: 'T',
        state: 'blocked',
        blockedReason: 'Its session finished its turn; nothing confirms the todo is done yet.',
        nextAction: 'Close it.',
        report: 'Waiting on CI',
      } as NeoTodo)
    ).toBe(
      'Todo "T" is blocked: Its session finished its turn; nothing confirms the todo is done yet.\nNext: Close it.\nIts last report:\nWaiting on CI'
    );
  });
});

describe('a todo sent to an existing session', () => {
  test('starts when its own message is confirmed there, not at the session’s last activity', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db);
    const store = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: 'm1',
      title: 'Two sends',
      request: 'Send twice',
      createdAt: 1,
    });
    const claude = { adapter: 'claude-desktop', id: 'local_fs3' };
    const lastActivity = Date.parse('2026-10-17T20:14:36Z');
    let confirmedAt = 0;
    const runner = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions,
      invoke: async (_caller, name) =>
        name === 'work.send'
          ? completed({
              ok: true,
              value: {
                delivered: true,
                receipt: { executionId: 'cli-fs3', inputId: `in-${confirmedAt}` },
                confirmedAt,
              },
            })
          : completed({ ok: true, value: { status: 'done', lastActivityAt: lastActivity } }),
      packs: () => [],
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
    });
    const sent = (id: string) => {
      const todo = store.addTodo(
        id,
        'ask',
        {
          approvedAt: 1,
          dependsOn: [],
          title: id,
          doneWhen: 'Done',
          check: null,
          instruction: `Do ${id}`,
          named: null,
        },
        1
      );
      sessions.create(todo.id, { verb: 'send', ref: claude });
      return todo;
    };
    for (const [id, at] of [
      ['first', Date.parse('2026-10-17T20:30:00Z')],
      ['second', Date.parse('2026-10-17T21:18:25Z')],
    ] as const) {
      confirmedAt = at;
      await runner.start(sent(id).id);
      expect(sessions.readStartedAt(id)).toBe(at);
    }
    confirmedAt = Date.parse('2026-10-17T21:40:00Z');
    expect(await runner.proceed('second', 'Next step')).toMatchObject({ ok: true });
    expect(sessions.readStartedAt('second')).toBe(confirmedAt);
  });
});

describe('blocked todos', () => {
  const blocked = {
    reason: 'No progress for 2 hours',
    nextAction: 'Ask the worker what is stuck.',
  };
  const warn = () => {};

  test('a pack block is stored once, survives a restart and stays until the check passes', async () => {
    const { db, store, runner, told, add, setResult } = setup();
    const todo = add({ pack: 'coding', kind: 'pr_merged', params: {} });
    await runner.start(todo.id);
    store.updateTodo(store.getTodo(todo.id)!, { startedAt: null }, 2);
    setResult({ done: false, evidence: null, blocked });
    await runner.checkNow([todo.id], warn);
    await runner.checkNow([todo.id], warn);
    expect(told).toEqual([
      expect.stringContaining('Todo "Rows" is blocked: No progress for 2 hours'),
    ]);
    expect(new NeoAskTodoRepository(db).getTodo(todo.id)).toMatchObject({
      state: 'blocked',
      blockedBy: 'check',
      blockedReason: blocked.reason,
      nextAction: blocked.nextAction,
    });
    setResult({ done: false, evidence: null });
    await runner.checkNow([todo.id], warn);
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'check' });
    setResult({ done: true, evidence: '#1 merged' });
    await runner.checkNow([todo.id], warn);
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'done', blockedReason: null });
    expect(told).toEqual([
      expect.stringContaining('is blocked:'),
      'Todo "Rows" is done: #1 merged',
    ]);
  });

  test('a failure blocks the todo each time, and continuing unblocks it', async () => {
    const { store, runner, told, add, setResult, setStatus } = setup();
    const todo = add({ pack: 'coding', kind: 'pr_merged', params: {} });
    await runner.start(todo.id);
    setResult({ done: false, evidence: null, failed: 'CI keeps failing' });
    await runner.checkNow([todo.id], warn);
    expect(store.getTodo(todo.id)).toMatchObject({
      state: 'blocked',
      blockedBy: 'failure',
      blockedReason: 'CI keeps failing',
    });
    setStatus({ ok: true, value: { delivered: true } });
    expect(await runner.proceed(todo.id, 'Fix the test.')).toMatchObject({ ok: true });
    await runner.checkNow([todo.id], warn);
    expect(store.getTodo(todo.id)).toMatchObject({
      state: 'blocked',
      blockedBy: 'failure',
      blockedReason: 'CI keeps failing',
    });
    expect(told).toEqual([]);
    await runner.proceed(todo.id, 'Try another approach.');
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
  });

  test('a session that stops again after a follow-up keeps the todo doing and reports again', async () => {
    const { store, runner, told, add, setStatus, calls } = setup();
    const todo = add();
    await runner.start(todo.id);
    const opening = { at: 1_500, role: 'user', text: String(calls[0].input.message) };
    setStatus({
      ok: true,
      value: {
        status: 'done',
        lastActivityAt: 2_000,
        lastReply: 'Opened the PR',
        inputEvidence: observed('Opened the PR', 2000),
        exchange: [opening, { at: 2_000, role: 'agent', text: 'Opened the PR' }],
      },
    });
    await runner.refresh(warn);
    store.updateTodo(store.getTodo(todo.id)!, { state: 'doing', report: 'Pushed a fix' }, 3);
    await runner.refresh(warn);
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
    expect(told.filter((note) => note.includes('nothing checks it'))).toHaveLength(2);
  });

  test.each(['response', 'empty', 'blocker'] as const)(
    'settles a worker-response Todo only on an attributed result: %s',
    async (scenario) => {
      const h = setup();
      try {
        const todo = h.add({ pack: 'core', kind: 'worker_response', params: {} });
        await h.runner.start(todo.id);
        const response =
          scenario === 'blocker'
            ? 'Blocked (needs_human): Choose an account.'
            : 'The scheduled report is ready.';
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: 2000,
            inputEvidence:
              scenario === 'empty'
                ? { ...observed(response, 2000), exchange: [] }
                : observed(response, 2000),
          },
        });
        await h.runner.refresh(warn);
        expect(h.store.getTodo(todo.id)).toMatchObject(
          scenario === 'response'
            ? {
                state: 'done',
                report: expect.stringContaining(response),
                evidence: 'The worker returned a response.',
              }
            : { state: 'doing' }
        );
        expect(h.events.filter(({ kind }) => kind === 'todo.done')).toHaveLength(
          scenario === 'response' ? 1 : 0
        );
      } finally {
        h.db.close();
      }
    }
  );

  test('start refuses an open card and succeeds once the last card closes', async () => {
    const { store, runner, add } = setup();
    const todo = add();
    const card = coverTodo(store, todo);
    expect(await runner.start(todo.id)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('question_open'),
    });
    store.answerQuestion(card, 'Proceed', 'button', card.createdAt + 1);
    expect(await runner.start(todo.id)).toMatchObject({ ok: true });
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
  });

  test('settling the ask removes a blocked todo with the rest', () => {
    const { store, add } = setup();
    const todo = add();
    store.updateTodo(todo, { state: 'blocked', blockedBy: 'worker', blockedReason: 'Stopped' }, 2);
    store.settleMatter(store.getMatter('ask')!, 'dropped', 'Not needed', 3);
    expect(store.getTodo(todo.id)).toMatchObject({
      state: 'removed',
      blockedBy: null,
      blockedReason: null,
    });
  });

  test('each failure streak gets its own two automatic retries', async () => {
    const { db, store, add } = setup();
    const todo = add();
    const sessions = new NeoTodoSessionRepository(db);
    const outcomes: boolean[] = [false, true, false, false, false, false, false, false];
    let starts = 0;
    const flaky = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions,
      invoke: async (_caller, name) => {
        if (name !== 'work.start') return completed({ ok: true, value: { status: 'failed' } });
        return outcomes[starts++]
          ? completed({ ok: true, value: { ref, receipt, lastActivityAt: 1_000 } })
          : completed({ ok: false, reason: 'unavailable', detail: 'login expired' });
      },
      packs: () => [],
      tell: async () => {},
      attend: async () => {},
      changed: () => {},
    });
    await flaky.start(todo.id);
    expect([starts, store.getTodo(todo.id)?.state]).toEqual([2, 'doing']);
    store.updateTodo(
      store.getTodo(todo.id)!,
      { state: 'blocked', blockedBy: 'failure', blockedReason: 'Worker died' },
      Date.now()
    );
    db.prepare('UPDATE neo_todo_sessions SET ref = NULL WHERE todo_id = ?').run(todo.id);
    await flaky.retry(todo.id);
    expect(starts).toBe(5);
    expect(store.listQuestions('ask')).toEqual([]);
    await flaky.retry(todo.id);
    expect(starts).toBe(8);
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'failure' });
  });

  test('a send that keeps failing after its identity is read ends failed with no card', async () => {
    const { db, store } = setup();
    const sessions = new NeoTodoSessionRepository(db);
    const todo = store.addTodo(
      'sent',
      'ask',
      {
        approvedAt: 1,
        dependsOn: [],
        title: 'Sent',
        doneWhen: 'Done',
        check: null,
        instruction: 'Do it',
        named: null,
      },
      1
    );
    sessions.create(todo.id, { verb: 'send', ref });
    const told: string[] = [];
    let sends = 0;
    const runner = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions,
      invoke: async (_caller, name) => {
        if (name !== 'work.send')
          return completed({
            ok: true,
            value: { status: 'done', lastActivityAt: 1_000, model: 'opus', effort: 'high' },
          });
        sends++;
        return completed({ ok: false, reason: 'unavailable', detail: 'login expired' });
      },
      packs: () => [],
      tell: async () => {},
      attend: async (event) => {
        told.push(String(event.facts.text));
      },
      changed: () => {},
    });
    await runner.start(todo.id);
    expect(sessions.readRef(todo.id)).toBeNull();
    expect([sends, store.getTodo(todo.id)?.state]).toEqual([3, 'blocked']);
    expect(store.listQuestions('ask')).toEqual([]);
    expect(told).toEqual([]);
  });

  test('a todo whose retries ran out starts again when Neo retries it', async () => {
    const { db, store, runner, add, told } = setup();
    const todo = add();
    const failing = createNeoTodoRunner({
      limits: () => ({ running: 99, perGroup: 99 }),
      write: gatewayFor(db).run.bind(gatewayFor(db)),
      store,
      sessions: new NeoTodoSessionRepository(db),
      invoke: async () => completed({ ok: false, reason: 'unavailable', detail: 'login expired' }),
      packs: () => [],
      tell: async () => {},
      attend: async (event) => {
        told.push(String(event.facts.text));
      },
      changed: () => {},
    });
    await failing.start(todo.id);
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'failure' });
    expect(store.listQuestions('ask')).toEqual([]);
    expect(await runner.retry(todo.id)).toMatchObject({ ok: true });
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
  });

  test('a blocked todo closed or ticked done keeps no block', () => {
    const { store, add } = setup();
    const todo = store.updateTodo(
      add(),
      { state: 'blocked', blockedBy: 'worker', blockedReason: 'Stopped', nextAction: 'Close it' },
      2
    );
    expect(store.updateTodo(todo, { state: 'done', evidence: 'Closed' }, 3)).toMatchObject({
      state: 'done',
      blockedBy: null,
      blockedReason: null,
      nextAction: null,
    });
  });

  test('a check block on a todo that never started finishes once its check passes', async () => {
    const { store, runner, told, add, setResult } = setup();
    const todo = add({ pack: 'coding', kind: 'pr_merged', params: {} });
    setResult({ done: false, evidence: null, blocked });
    await runner.checkNow([todo.id], warn);
    setResult({ done: true, evidence: '#1 merged' });
    await runner.checkNow([todo.id], warn);
    expect(store.getTodo(todo.id)).toMatchObject({ state: 'done', blockedBy: null });
    expect(told).toEqual([
      expect.stringContaining('is blocked: No progress for 2 hours'),
      'Todo "Rows" is done: #1 merged',
    ]);
  });
});

describe('a worker turn cut off by a restart', () => {
  const desktop = { adapter: 'claude-desktop', id: 'local_w' };
  const cut = (turnCutAt: number | null | undefined) => ({
    ok: true,
    value: { status: 'done', lastActivityAt: 2_000, turnCutAt },
  });

  function doing(queued = true, worker: WorkRef = desktop) {
    const queue: string[] = [];
    const h = setup(
      null,
      ':memory:',
      undefined,
      undefined,
      queued
        ? async (todoId, message, origin, target) => {
            queue.push(message);
            const id = await h.sessions.inputs.accept(
              todoId,
              origin,
              { verb: 'send', ref: target! },
              message,
              Date.now()
            );
            await h.sessions.inputs.recordOutcome(id, { ref: target! }, Date.now());
            return id;
          }
        : undefined
    );
    const todo = h.add(null, 'Build the rows.', 'claude-desktop');
    h.sessions.recordRef(todo.id, worker, 1_000);
    h.store.updateTodo(todo, { state: 'doing', startedAt: Date.now() }, 1_000);
    const messages = () => [
      ...queue,
      ...h.calls
        .filter(({ name }) => name === 'work.send')
        .map(({ input }) => String(input.message)),
    ];
    return { ...h, todo, messages };
  }

  test.each([
    ['this daemon', true, desktop],
    ['a paired daemon', false, { ...desktop, daemon: 'mini' }],
  ])('is continued once on %s, also after more restarts', async (_name, queued, worker) => {
    const h = doing(queued, worker);
    h.setStatus(cut(2_000));
    await h.runner.refresh(() => {});
    await h.restart().refresh(() => {});
    await h.restart().refresh(() => {});
    expect(h.messages()).toEqual([expect.stringContaining('cut off by a restart')]);
    expect(h.messages()[0]).toContain('worktree');
    h.setStatus(cut(Date.now() + 60_000));
    await h.restart().refresh(() => {});
    expect(h.messages()).toHaveLength(2);
    h.db.close();
  });

  test('gets one message from overlapping refreshes', async () => {
    const h = doing();
    h.setStatus(cut(2_000));
    await Promise.all([h.runner.refresh(() => {}), h.runner.refresh(() => {})]);
    expect(h.messages()).toHaveLength(1);
    h.db.close();
  });

  test('is continued once its state can be read', async () => {
    const h = doing();
    h.db
      .prepare(
        `INSERT INTO work_sessions (adapter, id, name, status, last_activity_at, updated_at)
         VALUES ('claude-desktop', 'local_w', 'Worker', 'done', 2000, 2000)`
      )
      .run();
    h.setStatus(cut(null));
    await h.runner.refresh(() => {});
    expect(h.messages()).toEqual([]);
    h.setStatus(cut(2_000));
    await h.runner.refresh(() => {});
    expect(h.messages()).toHaveLength(1);
    h.db.close();
  });

  test.each([
    ['Neo already sent it on', 3_000, true],
    ['an earlier message still waits for it', 1_500, false],
  ])('is left alone when %s', async (_name, acceptedAt, delivered) => {
    const h = doing();
    const id = await h.sessions.inputs.accept(
      h.todo.id,
      'neo',
      { verb: 'send', ref: desktop },
      'Go on',
      acceptedAt
    );
    if (delivered) await h.sessions.inputs.recordOutcome(id, { ref: desktop }, acceptedAt);
    h.setStatus(cut(2_000));
    await h.runner.refresh(() => {});
    expect(h.messages()).toEqual([]);
    h.db.close();
  });

  test.each([
    ['paused', { state: 'blocked', blockedBy: 'held', blockedReason: 'Paused' }],
    ['waiting', { state: 'blocked', blockedBy: 'waiting', wait: { since: 1 } }],
    ['done', { state: 'done', evidence: 'Merged', finishedAt: 2 }],
    ['removed', { state: 'removed', finishedAt: 2 }],
  ] as const)('is left alone when its todo is %s', async (_name, patch) => {
    const h = doing();
    h.store.updateTodo(h.store.getTodo(h.todo.id)!, patch, 2_500);
    h.setStatus(cut(2_000));
    await h.runner.refresh(() => {});
    expect(h.messages()).toEqual([]);
    h.db.close();
  });

  test('is left alone while a card covers its todo', async () => {
    const h = doing();
    coverTodo(h.store, h.todo);
    h.setStatus(cut(2_000));
    await h.runner.refresh(() => {});
    expect(h.messages()).toEqual([]);
    h.db.close();
  });

  test('is not assumed when the turn finished normally', async () => {
    const h = doing();
    h.setStatus(cut(undefined));
    await h.runner.refresh(() => {});
    expect(h.messages()).toEqual([]);
    h.db.close();
  });
});

describe('stopped worker ladder', () => {
  const MIN = 60_000;

  async function stopped(
    check: NeoTodo['check'] = { pack: 'coding', kind: 'pr_merged', params: {} },
    instruction: string | null = 'Build the rows.',
    beforeInvoke?: (name: string) => void | Promise<void>,
    beforeTell?: () => void
  ) {
    const harness = setup(null, ':memory:', beforeInvoke, beforeTell);
    const todo = harness.add(check, instruction);
    if (instruction) await harness.runner.start(todo.id);
    else {
      harness.sessions.recordRef(todo.id, { adapter: 'hyperneo', id: 'w' }, 1_000);
      harness.store.updateTodo(todo, { state: 'doing', startedAt: 1_000, report: 'Working.' }, 1);
    }
    harness.setStatus({
      ok: true,
      value: {
        status: 'done',
        lastActivityAt: 2_000,
        inputEvidence: observed('Pushed the first half.', 2000),
        exchange: [
          { at: 1_500, role: 'user', text: String(harness.calls[0]?.input.message ?? 'Hi') },
          { at: 2_000, role: 'agent', text: 'Pushed the first half.' },
        ],
      },
    });
    await harness.runner.refresh(() => {});
    const base = Date.now();
    const clock = vi.spyOn(Date, 'now');
    const warnings: string[] = [];
    const at = async (minutes: number) => {
      clock.mockReturnValue(base + minutes * MIN);
      await harness.runner.refresh((message, error) => warnings.push(`${message}: ${error}`));
    };
    const sends = () =>
      harness.calls
        .filter((call) => call.name === 'work.send')
        .map((call) => String(call.input.message));
    return { ...harness, todo, at, sends, clock, warnings };
  }

  test('overlapping refreshes send one reminder while delivery is pending', async () => {
    let entered = 0;
    let release!: () => void;
    let firstSend!: () => void;
    let secondSend!: () => void;
    const delivery = new Promise<void>((done) => {
      release = done;
    });
    const firstEntered = new Promise<void>((done) => {
      firstSend = done;
    });
    const secondEntered = new Promise<void>((done) => {
      secondSend = done;
    });
    const h = await stopped(null, 'Build the rows.', async (name) => {
      if (name !== 'work.send') return;
      if (++entered === 1) firstSend();
      else secondSend();
      await delivery;
    });
    try {
      const first = h.at(20);
      await firstEntered;
      const second = h.at(20);
      await Promise.race([second, secondEntered]);
      release();
      await Promise.all([first, second]);
      expect(h.sends()).toHaveLength(1);
      expect(h.sessions.readNudge(h.todo.id)?.nudges).toBe(1);
    } finally {
      release();
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test('a late reminder completion preserves a newer activity incident', async () => {
    let release!: () => void;
    let sending!: () => void;
    const delivery = new Promise<void>((done) => {
      release = done;
    });
    const entered = new Promise<void>((done) => {
      sending = done;
    });
    const h = await stopped(null, 'Build the rows.', async (name) => {
      if (name !== 'work.send') return;
      sending();
      await delivery;
    });
    try {
      const pending = h.at(20);
      await entered;
      const newer = { since: Date.now(), nudges: 0 };
      h.sessions.recordNudge(h.todo.id, newer);
      release();
      await pending;
      expect(h.sends()).toHaveLength(1);
      expect(h.sessions.readNudge(h.todo.id)).toEqual(newer);
    } finally {
      release();
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test('a refused stall notice for an unreachable worker releases its reservation so it can retry', async () => {
    let refused = true;
    const h = await stopped(null, 'Build the rows.', undefined, () => {
      if (refused) throw new Error('synthetic notification refusal');
    });
    try {
      h.setSend({ ok: false, reason: 'not_open', notSent: true });
      await h.at(20);
      expect(h.told).toEqual([]);
      expect(h.sessions.readNudge(h.todo.id)?.nudges).toBe(0);
      expect(h.store.getTodo(h.todo.id)?.state).toBe('doing');
      refused = false;
      await h.at(20);
      expect(h.told[0]).toContain('did not reach its worker');
      expect(h.store.getTodo(h.todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'stalled' });
      await h.at(21);
      await h.at(22);
      const raised = h.events.filter((event) =>
        String(event.facts.text).includes('has nobody working on it')
      );
      expect(new Set(raised.map((event) => JSON.stringify(event))).size).toBe(1);
      expect(h.store.listQuestions(h.todo.askId).filter((q) => q.state === 'open')).toEqual([]);
    } finally {
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test('a stopped worker is reminded at 20 and 40, then moved to a fresh worker at 60', async () => {
    const h = await stopped();
    try {
      for (const minutes of [19, 20, 39, 40, 59, 60]) await h.at(minutes);
      expect(h.warnings).toEqual([]);
      expect(h.sends()).toEqual([
        expect.stringContaining('stopped for 20 min'),
        expect.stringContaining('stopped for 40 min'),
      ]);
      expect(h.store.getTodo(h.todo.id)?.state).toBe('doing');
      expect(h.calls.filter((call) => call.name === 'work.start')).toHaveLength(2);
      expect(h.told).toEqual([expect.stringContaining('moved it to a fresh worker')]);
    } finally {
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test.each(['still_live', 'unsupported'])(
    'stall redispatch refuses an unconfirmed stop (%s)',
    async (mode) => {
      const h = await stopped(null, 'Build the rows.', async (name) => {
        if (name === 'work.stop')
          h.setStatus(
            mode === 'unsupported'
              ? { ok: false, reason: 'unsupported' }
              : { ok: true, value: { status: 'running', lastActivityAt: 2_000 } }
          );
      });
      try {
        for (const minutes of [20, 40, 60]) await h.at(minutes);
        expect(h.calls.filter((call) => call.name === 'work.stop')).toHaveLength(1);
        expect(h.calls.filter((call) => call.name === 'work.start')).toHaveLength(1);
        expect(h.sessions.readRef(h.todo.id)).toEqual(ref);
        expect(h.store.getTodo(h.todo.id)).toMatchObject({
          state: 'blocked',
          blockedBy: 'stalled',
        });
        expect(h.told.join('\n')).toContain(
          mode === 'unsupported' ? 'stop_failed: unsupported' : 'stop_unconfirmed'
        );
      } finally {
        h.clock.mockRestore();
        h.db.close();
      }
    }
  );

  test.each([
    ['unreachable', 'remote send timed out'],
    ['not_delivered', 'thread-follower-steer-turn-timeout'],
  ])(
    'a reminder whose delivery is uncertain (%s) keeps the todo going and tells Neo',
    async (reason, detail) => {
      const h = await stopped(null);
      try {
        h.setSend({ ok: false, reason, detail });
        await h.at(20);
        expect(h.store.getTodo(h.todo.id)?.state).toBe('doing');
        expect(h.told.filter((note) => note.includes('could not be reached'))).toHaveLength(1);
      } finally {
        h.clock.mockRestore();
        h.db.close();
      }
    }
  );

  test('an unreachable worker is reminded once, then the todo stalls instead of being reminded again', async () => {
    const h = await stopped(null);
    try {
      h.setSend({ ok: false, reason: 'not_open', notSent: true });
      await h.at(20);
      await h.at(40);
      expect(h.sends()).toHaveLength(1);
      expect(h.told.filter((note) => note.includes('stalled'))).toEqual([
        expect.stringContaining('did not reach its worker (not_open)'),
      ]);
      expect(h.store.getTodo(h.todo.id)?.blockedBy).toBe('stalled');
      expect(h.warnings).toEqual([]);
    } finally {
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test('a todo without a check follows the same ladder and then stalls', async () => {
    const h = await stopped(null);
    try {
      for (const minutes of [20, 40, 60, 120]) await h.at(minutes);
      expect(h.sends()).toHaveLength(2);
      expect(h.store.getTodo(h.todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'stalled' });
      expect(h.told.filter((note) => note.includes('stalled'))).toHaveLength(1);
    } finally {
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test('open PRs use ledger reminders only', async () => {
    const h = await stopped(null);
    try {
      h.setPrOpen(true);
      const count = h.told.length;
      for (const minutes of [20, 40, 60, 120]) await h.at(minutes);
      expect(h.sends()).toHaveLength(0);
      expect(h.told).toHaveLength(count);
      expect(h.store.getTodo(h.todo.id)?.state).toBe('doing');
    } finally {
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test('an asynchronous false waiting result permits the worker reminder ladder', async () => {
    const h = await stopped(null);
    try {
      h.setPrOpen(Promise.resolve(false));
      for (const minutes of [20, 40, 60]) await h.at(minutes);
      expect(h.warnings).toEqual([]);
      expect(h.sends()).toHaveLength(2);
      expect(h.told.filter((note) => note.includes('fresh worker'))).toHaveLength(1);
    } finally {
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test('a waiting decision is awaited and short-circuits later pack hooks', async () => {
    const h = await stopped(null);
    let release!: (waiting: boolean) => void;
    const waiting = new Promise<boolean>((done) => {
      release = done;
    });
    const later: string[] = [];
    h.packs.push({
      ...h.packs[0],
      id: 'later',
      todos: {
        ...h.packs[0].todos!,
        waiting: async () => {
          later.push('called');
          return new Set<string>();
        },
      },
    });
    try {
      h.setPrOpen(waiting);
      let settled = false;
      const pending = h.at(20).then(() => {
        settled = true;
      });
      await new Promise((done) => setImmediate(done));
      const beforeReply = { settled, sends: h.sends().length, later: [...later] };
      release(true);
      await pending;
      expect(beforeReply).toEqual({ settled: false, sends: 0, later: [] });
      expect(later).toEqual([]);
      expect(h.sends()).toEqual([]);
      expect(h.warnings).toEqual([]);
    } finally {
      release(true);
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test('a failed waiting read sends no worker reminder and reports the failure', async () => {
    const h = await stopped(null);
    try {
      h.packs[0].todos!.waiting = async () => {
        throw new Error('synthetic waiting read refusal');
      };
      await h.at(20);
      expect(h.sends()).toEqual([]);
      expect(h.warnings).toEqual([expect.stringContaining('synthetic waiting read refusal')]);
    } finally {
      h.clock.mockRestore();
      h.db.close();
    }
  });

  test('a todo without an instruction idle for hours stalls with no fresh worker', async () => {
    const h = await stopped(null, null);
    try {
      for (const minutes of [20, 40, 60, 120]) await h.at(minutes);
      expect(h.sends()).toEqual([]);
      expect(h.calls.filter((call) => call.name === 'work.start')).toEqual([]);
      expect(h.store.getTodo(h.todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'stalled' });
    } finally {
      h.clock.mockRestore();
      h.db.close();
    }
  });
});

describe('planNudge', () => {
  test('the single ladder reminds at 20/40, escalates at 60 and remains quiet', () => {
    const at = (minutes: number, nudges: number) =>
      planNudge({ since: 0, nudges }, minutes * 60_000);
    expect(at(19, 0)).toBeNull();
    expect(at(20, 0)).toEqual({ kind: 'remind', nudges: 1 });
    expect(at(39, 1)).toBeNull();
    expect(at(40, 1)).toEqual({ kind: 'remind', nudges: 2 });
    expect(at(60, 2)).toEqual({ kind: 'escalate', nudges: 3 });
    expect(at(300, 3)).toBeNull();
  });
});

describe('current explicit removal behavior before recompute', () => {
  const remove = (h: ReturnType<typeof setup>, todoId: string) => {
    const operation = createNeoTodoOperations(
      h.store,
      h.sessions,
      { ...h.runner, resolveTarget: async (ref) => ({ value: ref }) },
      () => [],
      () => null
    ).find((operation) => operation.name === 'neo.todo.remove')!;
    return operation.execute(operation.inputSchema.parse({ todoId, reason: 'Synthetic removal' }), {
      source: 'mcp',
      sessionId: 'neo',
      role: 'neo',
    });
  };

  test.each(['adopted', 'unsupported', 'needs_you'])(
    'removal keeps the ordinary stop semantics for %s workers',
    async (mode) => {
      const h = setup();
      try {
        const todo = h.add();
        await h.runner.start(todo.id);
        if (mode === 'adopted') h.sessions.bind(todo.id, ref, 1);
        h.setStatus(
          mode === 'unsupported'
            ? { ok: false, reason: 'unsupported' }
            : { ok: true, value: { status: 'needs_you', lastActivityAt: 2_000 } }
        );
        expect(await remove(h, todo.id)).toMatchObject({ ok: true });
        expect(h.store.getTodo(todo.id)?.state).toBe('removed');
        expect(h.calls.filter((call) => call.name === 'work.stop')).toHaveLength(
          mode === 'adopted' ? 0 : 1
        );
      } finally {
        h.db.close();
      }
    }
  );

  test('a stop refusal leaves the working todo and its complete report unchanged', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      const report = 'Complete worker result 🦊\n'.repeat(4000);
      h.store.updateTodo(h.store.getTodo(todo.id)!, { report }, Date.now());
      const before = h.store.getTodo(todo.id);
      h.setStatus({ ok: false, reason: 'synthetic_stop_refused' });
      expect(await remove(h, todo.id)).toMatchObject({
        ok: false,
        reason: expect.stringContaining('synthetic_stop_refused'),
      });
      expect(h.store.getTodo(todo.id)).toEqual(before);
      expect(h.calls.filter((call) => call.name === 'work.stop')).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('reused worker activity and restart cannot revive a removed todo or discard its report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neo-todo-removal-pin-'));
    const path = join(dir, 'synthetic.db');
    const h = setup(null, path);
    let closed = false;
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      const report = 'Complete previous result 🦊\n'.repeat(4000);
      h.store.updateTodo(h.store.getTodo(todo.id)!, { report }, Date.now());
      expect(await remove(h, todo.id)).toMatchObject({ ok: true });
      const removed = h.store.getTodo(todo.id);
      const sibling = h.add();
      await h.runner.start(sibling.id);
      expect(h.sessions.readRef(sibling.id)).toEqual(h.sessions.readRef(todo.id));
      h.setStatus({ ok: true, value: { status: 'running', lastActivityAt: Date.now() } });
      await h.runner.refresh(() => {});
      expect(h.store.getTodo(todo.id)).toEqual(removed);
      h.db.close();
      closed = true;
      const db = new Database(path);
      try {
        const store = new NeoAskTodoRepository(db),
          sessions = new NeoTodoSessionRepository(db);
        const effects: string[] = [];
        const runner = createNeoTodoRunner({
          limits: () => ({ running: 99, perGroup: 99 }),
          write: gatewayFor(db).run.bind(gatewayFor(db)),
          store,
          sessions,
          packs: () => [],
          invoke: async (_caller, name) => {
            effects.push(name);
            return completed({
              ok: true,
              value: { status: 'running', lastActivityAt: Date.now() },
            });
          },
          tell: async () => {},
          attend: async () => {},
          changed: () => {},
        });
        await runner.refresh(() => {});
        await runner.refresh(() => {});
        expect(await runner.start(todo.id)).toMatchObject({ ok: false });
        expect(await runner.proceed(todo.id, 'Stale continuation')).toMatchObject({
          ok: true,
          records: [expect.stringContaining('not_started:')],
        });
        expect(await runner.retry(todo.id)).toMatchObject({
          ok: true,
          records: [expect.stringContaining('not_retryable:')],
        });
        expect(store.getTodo(todo.id)).toEqual(removed);
        expect(store.getTodo(todo.id)?.report).toBe(report);
        expect(store.getTodo(sibling.id)?.state).toBe('doing');
        expect(
          effects.filter((name) => ['work.start', 'work.send', 'work.stop'].includes(name))
        ).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      if (!closed) h.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('failed todo retry in place', () => {
  test('reuses the todo and worker with a fresh durable input attempt', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      const original = h.sessions.inputs.list(todo.id)[0];
      h.store.updateTodo(
        h.store.getTodo(todo.id)!,
        {
          state: 'blocked',
          blockedBy: 'failure',
          blockedReason: 'Synthetic failure',
          report: 'Prior failure report',
        },
        3
      );
      h.setStatus({ ok: true, value: { status: 'failed', lastActivityAt: 2000 } });
      const result = await h.runner.retry(todo.id);
      expect(result).toMatchObject({
        ok: true,
        todo: { id: todo.id, state: 'doing' },
      });
      expect(h.store.listTodos('ask')).toHaveLength(1);
      expect(h.calls.filter((call) => call.name === 'work.start')).toHaveLength(1);
      expect(h.calls.at(-1)).toMatchObject({ name: 'work.send', input: { ref } });
      const inputs = h.sessions.inputs.list(todo.id);
      expect(inputs).toHaveLength(2);
      expect(inputs[0]).toEqual(original);
      expect(inputs[1].id).not.toBe(original.id);
      expect(h.sessions.readRetries(todo.id)).toBe(0);
    } finally {
      h.db.close();
    }
  });
});

describe('starting a queued goal step', () => {
  for (const status of ['paused', 'archived'] as const) {
    test(`does not start a worker while the goal is ${status}`, async () => {
      const h = setup();
      try {
        const goals = new SessionGoalRepository(h.db);
        const goal = goals.create('neo', { title: 'Invoice', doneTest: 'Invoice paid.' }, 1);
        await new GoalStepRepository(h.db).create({
          id: 's1',
          goalId: goal.id,
          title: 'Check',
          doneWhen: 'Read receipt.',
          instruction: 'Find receipt.',
          createdAt: 1,
        });
        const todo = h.add({ pack: 'core', kind: 'goal_step', params: { stepId: 's1' } });
        const other = h.add();
        const queued = () =>
          new NeoTodoSessionRepository(h.db).queueFacts().candidates.map((item) => item.id);
        expect(queued()).toContain(todo.id);
        goals.update(goal, { status }, 2);
        expect(queued()).not.toContain(todo.id);
        expect(queued()).toContain(other.id);
        expect(await h.runner.start(todo.id)).toMatchObject({ ok: false });
        expect(h.store.getTodo(todo.id)?.startedAt).toBeNull();
        expect(h.calls.filter(({ name }) => name === 'work.start')).toHaveLength(0);
        if (status === 'paused') {
          goals.update(goals.get(goal.id)!, { status: 'active' }, 3);
          expect(queued()).toContain(todo.id);
          expect(await h.runner.start(todo.id)).toMatchObject({ ok: true });
          expect(h.calls.filter(({ name }) => name === 'work.start')).toHaveLength(1);
        }
      } finally {
        h.db.close();
      }
    });
  }
});

describe('continuing a working goal step', () => {
  test('keeps its working status and note while sending the follow-up', async () => {
    let checkDuringSend = async () => {};
    const h = setup(null, ':memory:', async (name) => {
      if (name === 'work.send') await checkDuringSend();
    });
    try {
      const goals = new SessionGoalRepository(h.db);
      const steps = new GoalStepRepository(h.db);
      const goal = goals.create(
        'neo',
        {
          title: 'Invoice',
          doneTest: 'Invoice paid.',
          planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
        },
        1
      );
      await new GoalRoundRepository(h.db).place(goal.id, 'first', 1);
      const todo = h.add({ pack: 'core', kind: 'goal_step', params: { stepId: 's1' } });
      await h.runner.start(todo.id);
      await steps.create({
        id: 's1',
        roundId: 'first',
        goalId: goal.id,
        title: 'Check',
        doneWhen: 'Read receipt.',
        instruction: 'Find receipt.',
        createdAt: 1,
      });
      const { revision } = h.db
        .prepare('SELECT revision FROM neo_todos WHERE id = ?')
        .get(todo.id) as { revision: number };
      const working = { status: 'open' as const, working: true, note: 'Checking the receipt.' };
      await steps.saveStatus(
        's1',
        {
          ...working,
          outcome: null,
          handoff: null,
          reportRevision: revision,
          settledAt: null,
        },
        'neo'
      );
      h.setStatus({ ok: true, value: { status: 'running', lastActivityAt: 2000 } });
      const paused = goals.update(goal, { status: 'paused' }, 3);
      expect(await h.runner.proceed(todo.id, 'Read another receipt.')).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^goal_inactive:/),
      });
      expect(h.calls.filter(({ name }) => name === 'work.send')).toHaveLength(0);
      expect(await steps.get('s1')).toMatchObject({ ...working, reportRevision: revision });
      const resumed = goals.update(paused, { status: 'active' }, 4);
      checkDuringSend = async () => {
        expect(await steps.get('s1')).toMatchObject({ ...working, reportRevision: revision + 1 });
      };
      expect(await h.runner.proceed(todo.id, 'Check the invoice number as well.')).toMatchObject({
        ok: true,
      });
      goals.update(resumed, { doneTest: 'Two paid invoices.' }, 5);
      expect(await h.runner.proceed(todo.id, 'Use the previous standard.')).toMatchObject({
        ok: false,
        reason: 'goal_preview_changed',
      });
      expect(h.calls.filter(({ name }) => name === 'work.send')).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });
});

describe('retrying a goal step while a met round can complete', () => {
  const transitions = ['direct retry', 'queued retry', 'done follow-up', 'completion'];
  test.each(transitions)('%s commits first', async (first) => {
    let checkDuringSend = async () => {};
    let queued = 0;
    const h = setup(
      null,
      ':memory:',
      async (name) => {
        if (name === 'work.send') await checkDuringSend();
      },
      undefined,
      first === 'queued retry'
        ? async () => {
            await checkDuringSend();
            queued += 1;
            return 'saved-follow-up';
          }
        : undefined
    );
    try {
      const goals = new SessionGoalRepository(h.db);
      const steps = new GoalStepRepository(h.db);
      const rounds = new GoalRoundRepository(h.db);
      const goal = goals.create('neo', { title: 'Invoice', doneTest: 'Invoice paid.' }, 1);
      const todo = h.add({ pack: 'core', kind: 'goal_step', params: { stepId: 's1' } });
      await h.runner.start(todo.id);
      const done = first === 'done follow-up';
      h.store.updateTodo(
        h.store.getTodo(todo.id)!,
        done
          ? { state: 'done' }
          : {
              state: 'blocked',
              blockedBy: 'failure',
              blockedReason: 'Worker stopped.',
            },
        2
      );
      const { revision } = h.db
        .prepare('SELECT revision FROM neo_todos WHERE id = ?')
        .get(todo.id) as { revision: number };
      await steps.create({
        id: 's1',
        goalId: goal.id,
        title: 'Check',
        doneWhen: 'Read receipt.',
        instruction: 'Find receipt.',
        createdAt: 1,
      });
      await steps.saveStatus(
        's1',
        {
          status: 'settled',
          working: false,
          note: '',
          outcome: done ? 'done' : 'failed',
          handoff: done ? 'Receipt checked.' : 'Worker stopped.',
          reportRevision: revision,
          settledAt: 3,
        },
        'neo'
      );
      const reading = { observed: 'Invoice paid.', verdict: 'met', from: [2] };
      h.db
        .prepare(`INSERT INTO goal_rounds
        (id, goal_id, number, session_id, started_at, ended_at, outcome, observed_revision, event_cursor, measure)
        VALUES ('confirming', ?, 1, 'planner', 4, 5, 'ask', 1, 2, ?)`)
        .run(goal.id, JSON.stringify(reading));
      insertGoalQuestion(h.db, {
        id: 'confirm-invoice',
        goalId: goal.id,
        purpose: 'confirm',
        roundId: 'confirming',
        text: 'Was the invoice paid?',
        askedAt: 4,
      });
      const answer = createGoalAnswerOperation({ rounds, goals });
      expect(
        await answer.execute(
          { goalId: goal.id, questionId: 'confirm-invoice', answer: 'yes', answeredBy: 'button' },
          { source: 'internal', role: 'neo' }
        )
      ).toMatchObject({ accepted: true });
      const measure = { ...reading, from: [2, 3] };
      h.db
        .prepare(`INSERT INTO goal_rounds
        (id, goal_id, number, session_id, started_at, observed_revision, event_cursor)
        VALUES ('finishing', ?, 2, 'planner', 6, 1, 3)`)
        .run(goal.id);
      const op = createGoalRoundActions({ goals, rounds, steps, changed: async () => {} }).find(
        ({ name }) => name === 'goal.round.complete'
      )!;
      const complete = () =>
        op.execute(
          op.inputSchema.parse({
            roundId: 'finishing',
            revision: 1,
            note: 'Receipt read.',
            summary: 'Invoice paid.',
            measure,
          }),
          { source: 'mcp', role: 'goal_round', sessionId: 'planner' }
        );

      h.setStatus({ ok: true, value: { status: 'failed', lastActivityAt: 2000 } });
      if (first !== 'completion') {
        checkDuringSend = async () => {
          expect(await complete()).toMatchObject({
            accepted: false,
            reason: expect.stringMatching(/^steps_open:/),
          });
        };
        h.setSend({ ok: false, reason: 'worker_closed' });
        const retried = done
          ? await h.runner.proceed(todo.id, 'Read another receipt.')
          : await h.runner.retry(todo.id);
        expect(retried).toMatchObject({ ok: first === 'queued retry' });
        expect(queued).toBe(first === 'queued retry' ? 1 : 0);
        expect(h.calls.filter(({ name }) => name === 'work.send')).toHaveLength(
          first === 'queued retry' ? 0 : 1
        );
        if (first === 'queued retry') {
          expect(await steps.get('s1')).toMatchObject({
            status: 'open',
            working: false,
            reportRevision: revision + 1,
          });
          expect(await complete()).toMatchObject({
            accepted: false,
            reason: expect.stringMatching(/^steps_open:/),
          });
        } else {
          expect(await steps.get('s1')).toMatchObject({
            status: 'settled',
            outcome: done ? 'done' : 'failed',
            handoff: done ? 'Receipt checked.' : 'Worker stopped.',
            settledAt: 3,
            reportRevision: revision + 1,
          });
          expect(
            (await rounds.eventsAfter(goal.id, 0)).filter((event) => event.kind === 'settle')
          ).toHaveLength(1);
          if (done) expect(h.store.getTodo(todo.id)?.state).toBe('done');
          expect(await complete()).toMatchObject({ accepted: true });
        }
      } else {
        expect(await complete()).toMatchObject({ accepted: true });
        expect(await h.runner.proceed(todo.id, 'Retry')).toMatchObject({
          ok: false,
          reason: expect.stringMatching(/^goal_completed:/),
        });
        expect(h.calls.filter(({ name }) => name === 'work.send')).toHaveLength(0);
      }
    } finally {
      h.db.close();
    }
  });
});

describe('worker final-line blockers', () => {
  test('continues the assigned worker when its reported PR merges', async () => {
    const h = setup(false);
    const url = 'https://github.com/example/work/pull/1';
    const condition = { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } };
    const clock = vi.spyOn(Date, 'now');
    let merged = false;
    h.packs[0].todos!.wait = {
      fromWorkerReport: (reason) => (reason === url ? condition : null),
      accepts: (until) => JSON.stringify(until) === JSON.stringify(condition),
      read: async () => (merged ? { url, merged: true } : null),
    };
    const sends = () => h.calls.filter((call) => call.name === 'work.send');
    try {
      const { id } = h.add(condition);
      await h.runner.start(id);
      const at = h.sessions.inputs.list(id)[0].acceptedAt + 100;
      clock.mockReturnValue(at + 1);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: at,
          turnEnds: [{ id: 'wait-for-pr', at, message: `Blocked (waiting): ${url}` }],
        },
      });
      await h.runner.refresh(() => {});
      expect(h.store.getTodo(id)).toMatchObject({
        state: 'blocked',
        blockedBy: 'waiting',
        wait: { until: condition },
      });
      expect(sends()).toHaveLength(0);
      merged = true;
      clock.mockReturnValue(at + 1000);
      await h.runner.refresh(() => {});
      await h.runner.refresh(() => {});
      expect(h.store.getTodo(id)).toMatchObject({ state: 'doing', blockedBy: null });
      expect(sends()).toHaveLength(1);
      expect(sends()[0].input).toMatchObject({
        ref,
        todoId: id,
        message: expect.stringContaining(url),
      });
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test.each(['needs_human', 'environment'] as const)(
    'routes %s to its todo without nudging the worker',
    async (kind) => {
      const h = setup(false);
      try {
        const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
        await h.runner.start(todo.id);
        const dispatch = h.sessions.inputs.list(todo.id)[0];
        const message = `Work is unfinished.\nBlocked (${kind}): Awaiting a synthetic prerequisite${kind === 'needs_human' ? '\r\n' : ''}`;
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: dispatch.acceptedAt + 100,
            turnEnds: [{ id: 'blocker-turn', at: dispatch.acceptedAt + 100, message }],
          },
        });
        await h.runner.refresh(() => {});
        expect(h.store.getTodo(todo.id)).toMatchObject({
          state: kind === 'needs_human' ? 'doing' : 'blocked',
          blockedBy: kind === 'needs_human' ? null : 'environment',
          blockedReason: kind === 'needs_human' ? null : 'Awaiting a synthetic prerequisite',
          report: message,
        });
        const questions = h.store
          .listQuestions('ask')
          .filter((q) => q.todoId === todo.id && q.state === 'open');
        expect(questions).toHaveLength(0);
        if (kind === 'needs_human') {
          const wake = h.told.filter((text) => text.includes('If you can answer this'));
          expect(wake).toHaveLength(1);
          expect(wake[0]).toContain(`todo ${todo.id}`);
          expect(wake[0]).toContain('Awaiting a synthetic prerequisite');
          expect(wake[0]).toContain(
            'neo.question.ask (a choice with one option to confirm or several to choose, or a reply) linked to this todo.'
          );
        }
        expect(h.calls.filter((c) => c.name === 'work.send')).toHaveLength(0);
        await h.runner.refresh(() => {});
        expect(
          h.store.listQuestions('ask').filter((q) => q.todoId === todo.id && q.state === 'open')
        ).toHaveLength(questions.length);
      } finally {
        h.db.close();
      }
    }
  );
  test.each(['unchanged', 'edited', 'question', 'closed', 'new-input'] as const)(
    'opens no card after an untouched hour; the blocker stays with Neo: %s',
    async (action) => {
      const h = setup(false);
      const clock = vi.spyOn(Date, 'now');
      try {
        const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
        await h.runner.start(todo.id);
        const input = h.sessions.inputs.list(todo.id)[0];
        const start = Date.now() + 100;
        clock.mockReturnValue(start);
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: start,
            turnEnds: [
              {
                id: 'triage',
                at: start,
                message: 'Blocked (needs_human): Awaiting Neo confirmation',
              },
            ],
          },
        });
        await h.runner.refresh(() => {});
        expect(h.store.listQuestions('ask').filter((q) => q.todoId === todo.id)).toHaveLength(0);
        const waiting = h.store.getTodo(todo.id)!;
        clock.mockReturnValue(start + 1);
        await h.runner.recompute(waiting);
        expect(h.store.getTodo(todo.id)?.updatedAt).toBe(waiting.updatedAt);
        clock.mockReturnValue(start + 60 * 60_000 - 1);
        await h.runner.refresh(() => {});
        expect(h.store.listQuestions('ask').filter((q) => q.todoId === todo.id)).toHaveLength(0);
        if (action === 'edited')
          h.store.updateTodo(h.store.getTodo(todo.id)!, { title: 'Neo acted' }, Date.now());
        if (action === 'question')
          h.store.askQuestion(
            'neo-choice',
            'ask',
            {
              text: 'Approve this?',
              kind: 'yesno',
              options: null,
              multiple: false,
              noLabel: null,
              yesLabel: null,
              todoId: todo.id,
              document: null,
            },
            Date.now()
          );
        if (action === 'closed')
          h.store.updateTodo(h.store.getTodo(todo.id)!, { state: 'removed' }, Date.now());
        if (action === 'new-input')
          await h.sessions.inputs.accept(
            todo.id,
            'neo',
            { verb: 'send', ref },
            'Neo replied',
            Date.now()
          );
        clock.mockReturnValue(start + 60 * 60_000);
        await h.runner.refresh(() => {});
        const open = h.store
          .listQuestions('ask')
          .filter((q) => q.todoId === todo.id && q.state === 'open');
        expect(open).toHaveLength(action === 'question' ? 1 : 0);
        if (['edited', 'unchanged'].includes(action))
          expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
        expect(h.told.filter((note) => note.includes('still waits on'))).toHaveLength(0);
        expect(h.calls.filter((c) => c.name === 'work.send')).toHaveLength(0);
      } finally {
        clock.mockRestore();
        h.db.close();
      }
    }
  );
  test.each([
    'Blocked (needs_human): Approval\nMore text',
    '> Blocked (needs_human): Approval',
    ' Blocked (needs_human): Approval',
    'Blocked (needs_human): Approval\n\n',
    'blocked (needs_human): Approval',
    'Blocked (needs-human): Approval',
    'Blocked (environment):',
    'Blocked (environment):   ',
    'Blocked (waiting): the other step',
    'Blocked (waiting): https://github.com/example/work/issues/1',
    'Ordinary report',
  ])('leaves non-contract prose unchanged: %s', async (message) => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const dispatch = h.sessions.inputs.list(todo.id)[0];
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: dispatch.acceptedAt + 100,
          turnEnds: [{ id: 'ordinary-turn', at: dispatch.acceptedAt + 100, message }],
        },
      });
      await h.runner.refresh(() => {});
      expect(h.store.getTodo(todo.id)).toMatchObject({
        state: 'doing',
        blockedBy: null,
        report: null,
      });
      expect(h.store.listQuestions('ask').filter((q) => q.todoId === todo.id)).toHaveLength(0);
    } finally {
      h.db.close();
    }
  });
});

function askForWorker(
  h: ReturnType<typeof setup>,
  todoId: string,
  text = 'Approve it?',
  source: typeof ref | null = ref
) {
  const question = h.store.askQuestion(
    crypto.randomUUID(),
    'ask',
    {
      text,
      sourceSession: source
        ? { ...workerIdentity(source, null), provider: source.adapter, link: null }
        : undefined,
      kind: 'yesno',
      options: null,
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todoId,
      document: null,
    },
    Date.now()
  );
  h.store.questionAnswers.bind(question.id, todoId, {
    ...workerIdentity(ref, null),
    provider: ref.adapter,
    link: null,
  });
  return question;
}

describe('worker blocker ownership', () => {
  test.each(['focused', 'old-input', 'held', 'replaced'] as const)(
    'ignores a %s report',
    async (guard) => {
      const h = setup(false);
      try {
        const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
        await h.runner.start(todo.id);
        const input = h.sessions.inputs.list(todo.id)[0],
          current = h.store.getTodo(todo.id)!;
        if (guard === 'focused')
          h.store.focusMatter(
            'ask',
            { ...ref, name: null, label: 'Worker', provider: 'claude', link: null },
            Date.now()
          );
        if (guard === 'held')
          h.store.updateTodo(current, { state: 'blocked', blockedBy: 'held' }, Date.now());
        if (guard === 'replaced')
          h.sessions.recordRef(todo.id, { adapter: 'hyperneo', id: 'replacement' }, Date.now());
        const at = input.acceptedAt + (guard === 'old-input' ? -1 : 100);
        h.setStatus({
          ok: true,
          value: {
            status: 'done',
            lastActivityAt: at,
            turnEnds: [{ id: 'stale', at, message: 'Blocked (needs_human): Stale approval' }],
          },
        });
        await h.runner.refresh(() => {});
        expect(h.store.listQuestions('ask').filter((q) => q.todoId === todo.id)).toHaveLength(0);
      } finally {
        h.db.close();
      }
    }
  );
  test('releases a prior question answered after worker triage', async () => {
    const h = setup(false),
      clock = vi.spyOn(Date, 'now');
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const start = Date.now(),
        source = { ...ref, name: null, label: 'Worker', provider: 'hyperneo', link: null };
      const question = h.store.askQuestion(
        'older-card',
        'ask',
        {
          text: 'Prior approval?',
          kind: 'reply',
          options: null,
          multiple: false,
          noLabel: null,
          yesLabel: null,
          todoId: todo.id,
          sourceSession: source,
        },
        start
      );
      h.store.questionAnswers.bind(question.id, todo.id, source);
      clock.mockReturnValue(start + 100);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: start + 100,
          turnEnds: [
            {
              id: 'older-question',
              at: start + 100,
              message: 'Blocked (needs_human): Prior approval',
            },
          ],
        },
      });
      await h.runner.refresh(() => {});
      expect(h.store.getTodo(todo.id)).toMatchObject({
        blockedBy: 'waiting',
        report: 'Blocked (needs_human): Prior approval',
      });
      clock.mockReturnValue(start + 200);
      h.store.answerQuestion(question, 'Approved', 'chat', Date.now());
      await createNeoQuestionAnswerDelivery(
        h.store,
        h.sessions,
        async () => completed({ ok: true, value: { delivered: true } }),
        async () => {},
        (error) => {
          throw error;
        }
      )(question.id);
      clock.mockReturnValue(start + 61 * 60_000);
      await h.runner.refresh(() => {});
      expect(
        h.store.listQuestions('ask').filter((q) => q.todoId === todo.id && q.state === 'open')
      ).toHaveLength(0);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });
  test('a free reply to a blocker card still open from before reaches the worker once it recovers', async () => {
    const h = setup(false);
    const clock = vi.spyOn(Date, 'now');
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const start = Date.now() + 100;
      clock.mockReturnValue(start);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: start,
          turnEnds: [{ id: 'no-source', at: start, message: 'Blocked (needs_human): Which host?' }],
        },
      });
      await h.runner.refresh(() => {});
      clock.mockReturnValue(start + 60 * 60_000);
      const card = blockerCard(h.store, h.sessions, todo.id);
      h.store.answerQuestion(card, 'Use the staging host', 'chat', Date.now());
      const sent: unknown[] = [];
      const deliver = (up: boolean) =>
        createNeoQuestionAnswerDelivery(
          h.store,
          h.sessions,
          async (_caller, name, input) => {
            if (name !== 'work.send') return completed({ ok: false, reason: 'unavailable' });
            if (!up) return completed({ ok: false, reason: 'not_open' });
            sent.push(input);
            return completed({ ok: true, value: { delivered: true } });
          },
          async () => {},
          (error) => {
            throw error;
          }
        )(card.id);
      await deliver(false);
      expect(sent).toEqual([]);
      expect(h.store.questionAnswers.pending(card.id)).toHaveLength(1);
      await deliver(true);
      expect(sent).toMatchObject([{ ref }]);
      expect(h.store.questionAnswers.pending(card.id)).toEqual([]);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('does not re-ask while an answered card cannot reach the worker', async () => {
    const h = setup(false);
    const clock = vi.spyOn(Date, 'now');
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const input = h.sessions.inputs.list(todo.id)[0],
        start = Date.now() + 100;
      clock.mockReturnValue(start);
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: start,
          turnEnds: [
            { id: 'answer-pending', at: start, message: 'Blocked (needs_human): Approval needed' },
          ],
        },
      });
      await h.runner.refresh(() => {});
      clock.mockReturnValue(start + 60 * 60_000);
      const question = askForWorker(h, todo.id);
      h.store.answerQuestion(question, 'Approved', 'chat', Date.now());
      await createNeoQuestionAnswerDelivery(
        h.store,
        h.sessions,
        async () => completed({ kind: 'rejected', reason: 'Synthetic transport failure' }),
        async () => {},
        (error) => {
          throw error;
        }
      )(question.id);
      expect(h.store.questionAnswers.pending().filter((r) => r.todoId === todo.id)).toHaveLength(1);
      clock.mockReturnValue(start + 61 * 60_000);
      await h.runner.refresh(() => {});
      await h.runner.refresh(() => {});
      expect(
        h.store.listQuestions('ask').filter((q) => q.todoId === todo.id && q.state === 'open')
      ).toHaveLength(0);
      expect(
        h.store.listQuestions('ask').filter((q) => q.todoId === todo.id && q.state === 'answered')
      ).toHaveLength(1);
      expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'doing', blockedBy: null });
      expect(h.calls.filter((c) => c.name === 'work.send')).toHaveLength(0);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });
  test('keeps an answered blocker from reopening after incident reset', async () => {
    const h = setup(false);
    try {
      const todo = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      await h.runner.start(todo.id);
      const input = h.sessions.inputs.list(todo.id)[0];
      h.setStatus({
        ok: true,
        value: {
          status: 'done',
          lastActivityAt: input.acceptedAt + 100,
          turnEnds: [
            { id: 'once', at: input.acceptedAt + 100, message: 'Blocked (needs_human): Approval' },
          ],
        },
      });
      await h.runner.refresh(() => {});
      const question = askForWorker(h, todo.id);
      h.store.answerQuestion(question, 'Approved', 'chat', Date.now());
      await createNeoQuestionAnswerDelivery(
        h.store,
        h.sessions,
        async () => completed({ ok: true, value: { delivered: true } }),
        async () => {},
        (error) => {
          throw error;
        }
      )(question.id);
      h.sessions.recordNudge(todo.id, { since: Date.now(), nudges: 0 });
      await h.runner.refresh(() => {});
      expect(
        h.store.listQuestions('ask').filter((q) => q.todoId === todo.id && q.state === 'open')
      ).toHaveLength(0);
    } finally {
      h.db.close();
    }
  });
});

describe('a worker quiet after its blocker report', () => {
  const MIN = 60_000;
  const quiet = async (resume: 'delivery' | 'transcript' | null) => {
    const h = setup();
    const clock = vi.spyOn(Date, 'now');
    const base = Date.now();
    const desktop = { adapter: 'claude-desktop', id: 'local_w' };
    const todo = h.store.updateTodo(h.add(), { state: 'doing', startedAt: base }, base);
    h.sessions.recordRef(todo.id, desktop, base);
    h.db
      .prepare(
        `INSERT INTO work_sessions (adapter, id, name, status, last_activity_at, updated_at)
         VALUES ('claude-desktop', 'local_w', 'Worker', 'done', ?, ?)`
      )
      .run(base, base);
    h.sessions.recordNudge(todo.id, {
      since: base,
      nudges: 0,
      blockerReport: {
        id: 'report',
        dispatchId: 'first',
        at: base + MIN,
        triagedAt: base + MIN,
      },
    });
    const resumedAt = base + 50 * MIN;
    if (resume === 'delivery') {
      const id = await h.sessions.inputs.accept(
        todo.id,
        'neo',
        { verb: 'send', ref: desktop },
        'Go on',
        resumedAt
      );
      await h.sessions.inputs.recordOutcome(id, { ref: desktop }, resumedAt);
    }
    h.setStatus({
      ok: true,
      value: {
        status: 'done',
        lastActivityAt: resume === 'transcript' ? resumedAt : base + MIN + 5,
        recentInputs: [
          { at: base, text: 'Build the rows.' },
          ...(resume === 'transcript' ? [{ at: resumedAt, text: 'Go on' }] : []),
        ],
      },
    });
    const remindersAt = async (minutes: number) => {
      clock.mockReturnValue(base + minutes * MIN);
      await h.runner.refresh(() => {});
      return h.calls.filter((call) => call.name === 'work.send').length;
    };
    return {
      remindersAt,
      close: () => {
        clock.mockRestore();
        h.db.close();
      },
    };
  };

  test.each(['delivery', 'transcript'] as const)(
    'is reminded 20 minutes after a later %s',
    async (resume) => {
      const h = await quiet(resume);
      try {
        expect(await h.remindersAt(65)).toBe(0);
        expect(await h.remindersAt(71)).toBe(1);
      } finally {
        h.close();
      }
    }
  );

  test('is left alone while nothing follows the report', async () => {
    const h = await quiet(null);
    try {
      expect(await h.remindersAt(71)).toBe(0);
    } finally {
      h.close();
    }
  });
});

describe('a todo for a busy worker', () => {
  const MIN = 60_000;
  const waitingOn = (h: ReturnType<typeof setup>, priority?: 'high') => {
    const todo = h.add();
    h.sessions.queueOn(todo.id, ref, 'Build the rows.');
    return priority ? h.store.updateTodo(todo, { priority }, 2) : todo;
  };
  const sends = (h: ReturnType<typeof setup>) => h.calls.filter((c) => c.name === 'work.send');
  const running = { ok: true, value: { status: 'running', lastActivityAt: 1 } };
  const idle = { ok: true, value: { status: 'done', lastActivityAt: 2 } };

  test('stays todo with its reason, then goes one per turn by priority', async () => {
    const h = setup();
    try {
      const low = waitingOn(h);
      const high = waitingOn(h, 'high');
      h.setStatus(running);
      await h.runner.refresh(() => {});
      expect(sends(h)).toEqual([]);
      for (const { id } of [low, high]) {
        const todo = h.store.getTodo(id)!;
        expect(todo).toMatchObject({ state: 'todo', startedAt: null });
        expect(todo.reason).toBe(
          'Waiting for worker hyperneo:worker-1, which is working on something outside a todo.'
        );
      }

      h.setStatus(idle);
      await h.runner.refresh(() => {});
      expect(sends(h)).toHaveLength(1);
      expect(sends(h)[0].input.todoId).toBe(high.id);
      expect(h.store.getTodo(high.id)).toMatchObject({ state: 'doing', reason: null });
      h.setStatus(running);
      await h.runner.refresh(() => {});
      expect(sends(h)).toHaveLength(1);
      expect(h.store.getTodo(low.id)?.reason).toContain(`working on "${high.title}"`);
    } finally {
      h.db.close();
    }
  });

  test('queueOn says what it did with the message', () => {
    const h = setup();
    try {
      const withInstruction = h.add();
      expect(h.sessions.queueOn(withInstruction.id, ref, 'Other text')).toBe('instruction');
      expect(h.store.getTodo(withInstruction.id)?.instruction).toBe('Build the rows.');
      const empty = h.add(null, null);
      expect(h.sessions.queueOn(empty.id, ref, 'New text')).toBe('message');
      expect(h.store.getTodo(empty.id)?.instruction).toBe('New text');
      const doing = h.store.updateTodo(h.add(), { state: 'doing', startedAt: 1 }, 1);
      expect(h.sessions.queueOn(doing.id, ref, 'Lost text')).toBe('none');
    } finally {
      h.db.close();
    }
  });

  test('keeps a queued review checkout when its worker must be replaced', () => {
    const h = setup();
    try {
      const todo = h.add();
      const preparationParameters = {
        pullRequest: 7,
        head: 'a'.repeat(40),
        prerequisiteCommits: ['b'.repeat(40)],
      };
      const target = { verb: 'start', adapter: 'hyperneo', preparationParameters, sandbox: true };
      h.db
        .prepare('UPDATE neo_todo_sessions SET target = ? WHERE todo_id = ?')
        .run(JSON.stringify(target), todo.id);
      h.sessions.queueOn(todo.id, ref, 'Review the change.');
      expect(h.sessions.get(todo.id)).toMatchObject({
        verb: 'send',
        ref,
        preparationParameters,
        sandbox: true,
      });
    } finally {
      h.db.close();
    }
  });

  test('a todo counts as on its worker only while it is open there', () => {
    const h = setup();
    try {
      const todo = h.add();
      h.sessions.recordRef(todo.id, ref, 1);
      const doing = h.store.updateTodo(todo, { state: 'doing', startedAt: 1 }, 1);
      expect(h.sessions.sendsNow(doing.id, ref)).toBe(true);
      const blocked = h.store.updateTodo(doing, { state: 'blocked', blockedBy: 'check' }, 2);
      expect(h.sessions.sendsNow(blocked.id, ref)).toBe(true);
      h.store.updateTodo(blocked, { state: 'done', finishedAt: 3 }, 3);
      expect(h.sessions.sendsNow(todo.id, ref)).toBe(false);
    } finally {
      h.db.close();
    }
  });

  test('a send naming no todo is not a todo send, so it goes', () => {
    const h = setup();
    try {
      expect(h.sessions.sendsNow('https://github.com/o/r/pull/1', ref)).toBe(true);
    } finally {
      h.db.close();
    }
  });

  test('a wait keeps the mark that the todo was already moved once', async () => {
    const h = setup();
    try {
      const todo = waitingOn(h);
      h.sessions.recordNudge(todo.id, { since: 1, nudges: 0, redispatched: true });
      h.setStatus(running);
      await h.runner.refresh(() => {});
      expect(h.sessions.readNudge(todo.id)?.redispatched).toBe(true);
    } finally {
      h.db.close();
    }
  });

  test('a direct start waits too', async () => {
    const h = setup();
    try {
      const todo = waitingOn(h);
      h.setStatus(running);
      const started = await h.runner.start(todo.id);
      expect(started).toMatchObject({ ok: true, todo: { state: 'todo', startedAt: null } });
      expect(sends(h)).toEqual([]);
      expect(h.store.getTodo(todo.id)?.reason).toContain('Waiting for worker');
    } finally {
      h.db.close();
    }
  });

  test('a worker that stays busy tells Neo once, and the todo keeps waiting', async () => {
    const h = setup();
    const clock = vi.spyOn(Date, 'now');
    const base = Date.now();
    try {
      const todo = waitingOn(h);
      h.setStatus(running);
      for (const minutes of [0, 59, 60, 61]) {
        clock.mockReturnValue(base + minutes * MIN);
        await h.runner.refresh(() => {});
        expect(h.told.filter((note) => note.includes('is stalled'))).toHaveLength(
          minutes < 60 ? 0 : 1
        );
      }
      expect(h.store.getTodo(todo.id)?.state).toBe('todo');
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  const pr = 'https://github.com/acme/app/pull/12';
  const reserve = (h: ReturnType<typeof setup>, kind = 'pr_merged', bound = true) => {
    const holder = h.add({ pack: 'coding', kind, params: {} });
    if (bound) h.sessions.recordRef(holder.id, ref, 1);
    else h.sessions.queueOn(holder.id, ref, 'Build the rows.');
    h.store.updateTodo(holder, { state: 'doing', startedAt: 1, title: 'Holder' }, 1);
    h.setPrOpen(true);
    return holder;
  };

  test.each(['done', 'stopped'])(
    'a %s holder starts a fresh 60-minute wait for each candidate',
    async (status) => {
      const h = setup(false);
      const clock = vi.spyOn(Date, 'now');
      const base = Date.now();
      try {
        const holder = reserve(h);
        let open = pr;
        const pack = h.packs[0];
        pack.todos = {
          ...pack.todos!,
          openPr: async (id: string) => (id === holder.id ? open : null),
        };
        const candidate = waitingOn(h);
        const sweep = async (minutes: number) => {
          clock.mockReturnValue(base + minutes * MIN);
          await h.runner.refresh(() => {});
        };
        const stalls = () =>
          h.told.filter((note) => note.includes('is stalled: Waiting for worker'));
        h.setStatus(running);
        await sweep(0);
        await sweep(60);
        expect(stalls()).toEqual([expect.stringContaining('working on "Holder"')]);

        h.setStatus({ ok: true, value: { status, lastActivityAt: 2, lastReplyAt: 2 } });
        await sweep(61);
        expect(h.store.getTodo(candidate.id)?.reason).toContain(
          `idle but kept by "Holder" while ${pr} is open`
        );
        await sweep(120);
        expect(stalls()).toHaveLength(1);
        const late = waitingOn(h);
        await sweep(121);
        expect(stalls()).toHaveLength(2);
        expect(stalls()[1]).toContain('replacedBy');
        expect(h.store.getTodo(late.id)?.reason).toContain(pr);
        await sweep(180);
        expect(stalls()).toHaveLength(2);
        await sweep(181);
        expect(stalls()).toHaveLength(3);
        open = 'https://github.com/acme/app/pull/13';
        await sweep(182);
        await sweep(241);
        expect(stalls()).toHaveLength(3);
        await sweep(242);
        await sweep(243);
        expect(stalls().slice(3)).toEqual(Array(2).fill(expect.stringContaining(open)));
      } finally {
        clock.mockRestore();
        h.db.close();
      }
    }
  );

  test.each([
    ['running', 'pr_merged', true, pr],
    ['queued', 'pr_merged', true, pr],
    ['needs_you', 'pr_merged', true, pr],
    ['failed', 'pr_merged', true, pr],
    [null, 'pr_merged', true, pr],
    ['done', 'pr_merged', false, pr],
    ['done', 'pr_merged', true, null],
  ] as const)(
    'keeps the working text for status %s, check %s, bound %s, open PR %s',
    async (status, kind, bound, open) => {
      const h = setup(false);
      try {
        const holder = reserve(h, kind, bound);
        const pack = h.packs[0];
        pack.todos = { ...pack.todos!, openPr: async () => open };
        const candidate = waitingOn(h);
        h.setStatus(status ? { ok: true, value: { status, lastActivityAt: 2 } } : null);
        if (bound) await h.runner.refresh(() => {});
        else {
          h.sessions.recordNudge(holder.id, { since: 1, nudges: 0 });
          await h.runner.fill();
        }
        expect(h.store.getTodo(holder.id)?.state).toBe('doing');
        expect(h.store.getTodo(candidate.id)?.reason).toContain('working on "Holder"');
      } finally {
        h.db.close();
      }
    }
  );

  test('switching to a different busy target restarts the wait', async () => {
    const h = setup();
    const clock = vi.spyOn(Date, 'now');
    const base = Date.now();
    try {
      const todo = waitingOn(h);
      h.setStatus(running);
      await h.runner.fill();
      clock.mockReturnValue(base + 50 * MIN);
      h.sessions.queueOn(todo.id, { ...ref, id: 'worker-2' }, '');
      await h.runner.fill();
      expect(h.store.getTodo(todo.id)?.reason).toContain('worker-2');
      const stalls = () => h.told.filter((note) => note.includes('is stalled'));
      clock.mockReturnValue(base + 109 * MIN);
      await h.runner.fill();
      expect(stalls()).toEqual([]);
      clock.mockReturnValue(base + 110 * MIN);
      await h.runner.fill();
      expect(stalls()).toEqual([expect.stringContaining('worker-2')]);
    } finally {
      clock.mockRestore();
      h.db.close();
    }
  });

  test('a worker waiting on the human still gets its todo, as before', async () => {
    const h = setup();
    try {
      waitingOn(h);
      h.setStatus({ ok: true, value: { status: 'needs_you', lastActivityAt: 1 } });
      await h.runner.refresh(() => {});
      expect(sends(h)).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  const synced = (h: ReturnType<typeof setup>, status: string) =>
    h.db
      .prepare(
        `INSERT OR REPLACE INTO work_sessions
         (adapter, id, name, status, last_activity_at, updated_at) VALUES (?, ?, 'W', ?, 1, 0)`
      )
      .run(ref.adapter, ref.id, status);

  test.each(['needs_you', 'done'])(
    'a saved %s row holds the send while a direct read says busy',
    async (status) => {
      const h = setup();
      try {
        const todo = waitingOn(h);
        synced(h, status);
        h.setStatus({ ok: false, reason: 'busy', detail: 'Status is being reconciled.' });
        await h.runner.refresh(() => {});
        expect(sends(h)).toEqual([]);
        expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'todo', startedAt: null });

        h.setStatus(idle);
        await h.runner.refresh(() => {});
        expect(sends(h)).toHaveLength(1);
      } finally {
        h.db.close();
      }
    }
  );

  test('a saved done row releases the send when the direct read says the worker is gone', async () => {
    const h = setup();
    try {
      waitingOn(h);
      synced(h, 'done');
      h.setStatus({ ok: false, reason: 'not_found', detail: 'No such worker.' });
      await h.runner.refresh(() => {});
      expect(sends(h)).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('a failed status read is read again without new worker activity', async () => {
    const h = setup();
    try {
      const step = h.add({ pack: 'coding', kind: 'pr_merged', params: {} });
      h.sessions.recordRef(step.id, ref, 1);
      h.store.updateTodo(step, { state: 'doing', startedAt: 1, title: 'Step' }, 1);
      synced(h, 'done');
      h.setStatus({ ok: false, reason: 'busy', detail: 'Status is being reconciled.' });
      await h.runner.refresh(() => {});
      expect(h.sessions.readCardCheck(step.id)?.unchecked).toBe(true);
      h.setStatus({ ok: true, value: { status: 'running', lastActivityAt: 2 } });
      await h.runner.refresh(() => {});
      expect(h.sessions.readCardCheck(step.id)?.unchecked).toBe(false);
      expect(h.sessions.readLiveStatus(step.id)).toBe('running');
    } finally {
      h.db.close();
    }
  });
});

describe('worker progress under a card wait', () => {
  const warn = (_message: string, error: unknown) => {
    throw error;
  };

  test.each(['report', 'worker failure', 'check failure', 'check pass'] as const)(
    'records a %s while the card stays open',
    async (result) => {
      const h = setup();
      try {
        const checked = result.startsWith('check');
        const todo = h.add(checked ? { pack: 'coding', kind: 'pr_merged', params: {} } : null);
        await h.runner.start(todo.id);
        const card = coverTodo(h.store, todo);
        const at = Date.now() + 100;
        h.setStatus({
          ok: true,
          value: {
            status: result === 'worker failure' ? 'failed' : 'done',
            lastActivityAt: at,
            lastReplyAt: at,
            inputEvidence: observed('Worker report', at),
          },
        });
        if (checked)
          h.setResult(
            result === 'check pass'
              ? { done: true, evidence: 'Verified result' }
              : { done: false, evidence: null, failed: 'Check refused the result' }
          );
        await h.runner.refresh(warn);
        expect(h.store.getQuestion(card.id)?.state).toBe('open');
        if (result === 'check pass')
          expect(h.store.getTodo(todo.id)).toMatchObject({
            state: 'done',
            evidence: 'Verified result',
          });
        else
          expect(h.store.getTodo(todo.id)).toMatchObject({
            state: 'blocked',
            blockedBy: result === 'report' ? 'waiting' : 'failure',
            ...(result === 'worker failure'
              ? { blockedReason: expect.stringContaining('Worker report') }
              : { report: expect.stringContaining('Worker report') }),
          });
        if (result === 'report') expect(h.told.join()).toContain('nothing checks it');
        if (result === 'check failure') expect(h.told.join()).toContain('Check refused the result');
      } finally {
        h.db.close();
      }
    }
  );

  test('retries a settle refused after a card opened even when the synced status stays the same', async () => {
    let openDuringRead = false;
    const h = setup(null, ':memory:', (name) => {
      if (name !== 'work.status' || !openDuringRead) return;
      openDuringRead = false;
      const current = h.store.getTodo(todo.id)!;
      coverTodo(h.store, current, current.updatedAt);
    });
    const todo = h.add();
    try {
      await h.runner.start(todo.id);
      h.sessions.recordStartedAt(todo.id, 1000);
      h.db
        .prepare(
          "INSERT INTO work_sessions (adapter, id, name, status, last_activity_at, updated_at) VALUES (?, ?, 'W', 'failed', 2000, 0)"
        )
        .run(ref.adapter, ref.id);
      h.setStatus({ ok: false, reason: 'not_found', detail: 'Worker went away' });
      openDuringRead = true;
      await h.runner.refresh(warn);
      expect(h.store.getTodo(todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'waiting' });
      await h.runner.refresh(warn);
      expect(h.store.getTodo(todo.id)).toMatchObject({
        state: 'blocked',
        blockedBy: 'failure',
        blockedReason: expect.stringContaining('Worker went away'),
      });
    } finally {
      h.db.close();
    }
  });
});

describe('refresh worker status gate', () => {
  test('reads a synced worker only when it changed, and an unsynced one every time', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      const ref = h.sessions.readRef(todo.id)!;
      h.db.prepare('UPDATE neo_todo_sessions SET started_at = 1 WHERE todo_id = ?').run(todo.id);
      h.setStatus({ ok: true, value: { status: 'running', lastActivityAt: 1 } });
      const reads = () => h.calls.filter((call) => call.name === 'work.status').length;
      const sync = (at: number) =>
        h.db
          .prepare(
            `INSERT OR REPLACE INTO work_sessions
             (adapter, id, name, status, last_activity_at, updated_at) VALUES (?, ?, 'W', 'running', ?, 0)`
          )
          .run(ref.adapter, ref.id, at);

      const start = reads();
      await h.runner.refresh(() => {});
      const unsynced = reads();
      expect(unsynced).toBeGreaterThan(start);
      await h.runner.refresh(() => {});
      expect(reads()).toBeGreaterThan(unsynced);

      sync(5);
      await h.runner.refresh(() => {});
      const first = reads();
      await h.runner.refresh(() => {});
      expect(reads()).toBe(first);

      sync(6);
      await h.runner.refresh(() => {});
      expect(reads()).toBeGreaterThan(first);
    } finally {
      h.db.close();
    }
  });
});

describe('a prompt during a wait', () => {
  const warn = () => {};
  const prompt = (at: number) => ({
    id: `claude-wait:${at}`,
    at,
    wait: at,
    text: 'Claude Code is waiting for you in the app: permission prompt.',
    actions: [],
    answerInApp: true as const,
  });
  const atPrompt = (at: number) => ({
    ok: true,
    value: {
      status: 'needs_you',
      lastActivityAt: at,
      waitingFor: 'permission prompt',
      turnQuestion: prompt(at),
    },
  });
  const unnamed = {
    ok: true,
    value: { status: 'needs_you', lastActivityAt: 2_000, waitingFor: 'permission prompt' },
  };
  const waitOn = (h: ReturnType<typeof setup>, id: string) => {
    const wait = { since: Date.now(), reviewAt: Date.now() + 3_600_000 };
    h.store.updateTodo(
      h.store.getTodo(id)!,
      { state: 'blocked', blockedBy: 'waiting', wait },
      Date.now()
    );
    return wait;
  };
  const asked = (h: ReturnType<typeof setup>, id: string) =>
    h.events.filter(
      (event) => event.kind === 'turn.report' && event.subject.id === id && event.facts.question
    );
  const noticed = (h: ReturnType<typeof setup>) =>
    h.told.filter((note) => note.includes('waiting on the human'));

  test('a waiting step gets one card for its worker prompt, and the wait goes on after it', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      const wait = waitOn(h, todo.id);
      const at = Date.now();
      h.setStatus(atPrompt(at));
      await h.runner.refresh(warn);
      await h.runner.refresh(warn);
      expect(asked(h, todo.id)).toHaveLength(1);
      expect(h.sessions.readNudge(todo.id)?.workerQuestion).toMatchObject({
        title: prompt(at).text,
        answerInApp: true,
      });
      const card = h.store.askQuestion(
        crypto.randomUUID(),
        todo.askId,
        {
          text: prompt(at).text,
          kind: 'reply',
          options: null,
          multiple: false,
          noLabel: null,
          yesLabel: null,
          todoId: todo.id,
          sourceSession: { ...ref, name: 'W', label: 'W', provider: 'Claude', link: null },
        },
        at
      );
      h.sessions.recordNudge(todo.id, {
        ...h.sessions.readNudge(todo.id)!,
        workerQuestion: undefined,
        turnQuestionCard: { questionId: prompt(at).id, cardId: card.id },
      });
      expect(h.store.getTodo(todo.id)).toMatchObject({ blockedBy: 'waiting', wait });

      h.setStatus({ ok: true, value: { status: 'running', lastActivityAt: at + 1 } });
      await h.runner.refresh(warn);
      expect(h.store.getQuestion(card.id)?.state).toBe('retired');
      expect(h.store.getTodo(todo.id)).toMatchObject({ blockedBy: 'waiting', wait });
      expect(h.calls.filter(({ name }) => name === 'work.send')).toHaveLength(0);
    } finally {
      h.db.close();
    }
  });

  test('every waiting step of a shared worker is told; a held step that comes first is not', async () => {
    const h = setup();
    try {
      const [held, first, second] = [h.add(), h.add(), h.add()];
      for (const todo of [held, first, second]) await h.runner.start(todo.id);
      h.store.updateTodo(
        h.store.getTodo(held.id)!,
        { state: 'blocked', blockedBy: 'held' },
        Date.now()
      );
      waitOn(h, first.id);
      waitOn(h, second.id);
      h.setStatus(atPrompt(Date.now()));
      await h.runner.refresh(warn);
      expect(asked(h, held.id)).toHaveLength(0);
      expect(asked(h, first.id)).toHaveLength(1);
      expect(asked(h, second.id)).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  test('a prompt the adapter cannot name gives one notice and leaves the wait', async () => {
    const h = setup();
    try {
      const todo = h.add();
      await h.runner.start(todo.id);
      const wait = waitOn(h, todo.id);
      h.setStatus(unnamed);
      await h.runner.refresh(warn);
      await h.runner.refresh(warn);
      expect(noticed(h)).toHaveLength(1);
      expect(h.store.getTodo(todo.id)).toMatchObject({ blockedBy: 'waiting', wait });
      h.setStatus({ ok: true, value: { status: 'running', lastActivityAt: 3_000 } });
      await h.runner.refresh(warn);
      h.setStatus(unnamed);
      await h.runner.refresh(warn);
      expect(noticed(h)).toHaveLength(2);
    } finally {
      h.db.close();
    }
  });

  test.each([false, true])(
    'a failed read with a stored needs-you changes nothing; later reads tell Neo (notice claimed %s)',
    async (claimed) => {
      const h = setup();
      try {
        const todo = h.add();
        await h.runner.start(todo.id);
        h.sessions.recordLive(todo.id, 'needs_you', undefined);
        if (claimed) expect(h.sessions.claimNeedsYou(todo.id, Date.now())).not.toBeNull();
        const wait = waitOn(h, todo.id);
        const since = h.sessions.readNeedsYouSince(todo.id);
        const nudge = h.sessions.readNudge(todo.id);

        h.setStatus({ ok: false, reason: 'busy' });
        await h.runner.refresh(warn);
        expect(h.events).toHaveLength(0);
        expect(h.told).toHaveLength(0);
        expect(h.sessions.readNeedsYouSince(todo.id)).toBe(since);
        expect(h.sessions.readNudge(todo.id)).toEqual(nudge);
        expect(h.store.getTodo(todo.id)).toMatchObject({ blockedBy: 'waiting', wait });

        h.setStatus(unnamed);
        await h.runner.refresh(warn);
        expect(noticed(h)).toHaveLength(claimed ? 0 : 1);

        const at = Date.now();
        h.setStatus(atPrompt(at));
        await h.runner.refresh(warn);
        expect(asked(h, todo.id)).toHaveLength(1);
        expect(h.sessions.readNudge(todo.id)?.turnQuestion).toBe(prompt(at).id);
        expect(h.store.getTodo(todo.id)).toMatchObject({ blockedBy: 'waiting', wait });
      } finally {
        h.db.close();
      }
    }
  );
});
