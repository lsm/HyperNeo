import { NeoGoalAskLink } from '../../../../src/lib/neo/goal-ask-link.ts';
import { createSessionGoalOperations } from '../../../../src/lib/goals/session-goal-operations.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { approveMatter } from '../../helpers/approved-matter.ts';
import { withTodoOperationWork } from '../../helpers/todo-work.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { existingTodoTarget } from '../../helpers/todo-check-packs.ts';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';
import { describe, expect, spyOn, test } from 'bun:test';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  createNeoMatterRecordOperations,
  requireMatterSession,
  requireNeoMatterGoal,
  requireNeoMatterProject,
  requireNeoMatterSession,
} from '../../../../src/lib/neo/matter-record-operations.ts';
import { NeoMatterEntrySchema } from '../../../../src/lib/neo/matter-entries.ts';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import { neoSystemCardCodes } from '../../../../src/lib/neo/system-cards.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { listOperationSummaries } from '../../../../src/lib/operations/discovery.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';

const turn = (_messageId: string, _human = true): OperationCaller => ({
  source: 'mcp',
  sessionId: 'neo-a',
  role: 'neo',
});

type Receipt = { ok: true; matter: NeoAsk; todos: NeoTodo[] } | { ok: false; reason: string };

type ProposalReceipt =
  { ok: true; proposal: { questionId: string } } | { ok: false; reason: string };

function setup(language?: 'en' | 'zh-Hans') {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  db.exec(
    "INSERT INTO neo_concerns (id, title, summary, context, revision, created_at, updated_at) VALUES ('project-1', 'P', '', '', 1, 1, 1)"
  );
  const store = new NeoAskTodoRepository(db);
  const goals = new SessionGoalRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const started: string[] = [];
  const stopped: string[] = [];
  const refuse = { value: false };
  const stopFails = { value: false };
  const onStop: { value: ((todo: NeoTodo) => void) | null } = { value: null };
  const ops = Object.fromEntries(
    createNeoMatterRecordOperations(
      store,
      sessions,
      {
        resolveTarget: existingTodoTarget,
        desktopAppName: async (bundleId: string) =>
          bundleId === 'windows.123.456'
            ? { reason: 'desktop_busy' as const }
            : ({ 'com.google.Chrome': 'Google Chrome', 'com.apple.mail': 'Mail' }[bundleId] ??
              null),
        advance: async () => {
          if (refuse.value) return;
          for (const ask of store.listOpenMatters())
            for (const todo of store.listTodos(ask.id))
              if (todo.state === 'todo' && sessions.get(todo.id)) {
                started.push(todo.id);
                store.updateTodo(todo, { state: 'doing' }, 2);
              }
        },
        proceed: async () => ({ ok: false, reason: 'unused' }),
        retry: async () => ({ ok: false, reason: 'unused' }),
        stop: async (todo) => {
          stopped.push(todo.id);
          await onStop.value?.(todo);
          return stopFails.value ? 'stop_failed: offline' : null;
        },
      },
      (projectId) => (projectId === 'project-1' ? projectId : null),
      (sessionId) => ['neo-a', 'neo-other'].includes(sessionId),
      () => [{ id: 'project-1', title: 'P' }],
      () => createTodoCheckPacks(db),
      (id) => goals.get(id),
      undefined,
      { gateway: gatewayFor(db), changed: () => {}, language: () => language }
    ).map((op) => [op.name, op])
  );
  const call = async <T = Receipt>(name: string, input: unknown, caller: OperationCaller) =>
    (await ops[name].execute(
      ops[name].inputSchema.parse(withTodoOperationWork(name, input)),
      caller
    )) as T;
  const legacyCall = async (name: string, input: unknown, caller: OperationCaller) => {
    const draft = input as {
      title?: string;
      request?: string;
      projectId?: string | null;
      goalId?: string | null;
      todos?: unknown[];
    };
    if (
      name === 'neo.matter.propose' &&
      draft.todos?.length &&
      draft.title &&
      draft.request &&
      caller.sessionId &&
      (!draft.goalId || goals.get(draft.goalId)) &&
      (!draft.projectId || draft.projectId === 'project-1') &&
      !store.findMatter(caller.sessionId, null, draft.title, draft.goalId ?? null)
    ) {
      approveMatter(
        store,
        store.openMatter({
          id: crypto.randomUUID(),
          projectId: draft.projectId ?? null,
          goalId: draft.goalId ?? null,
          sessionId: caller.sessionId,
          originMessageId: null,
          title: draft.title,
          sourcePlan: null,
          request: draft.request,
          createdAt: 1,
        })
      );
    }
    return call(name, input, caller);
  };
  const approve = (proposal: ProposalReceipt) => {
    if (!proposal.ok) throw new Error(proposal.reason);
    const card = store.getQuestion(proposal.proposal.questionId)!;
    store.answerQuestion(card, 'yes', 'button', Date.now());
    return store.getMatter(store.matterProposals.getMatterProposal(card.id)!.matterId!)!;
  };
  return {
    db,
    store,
    goals,
    sessions,
    call,
    approve,
    legacyCall,
    started,
    stopped,
    refuse,
    stopFails,
    onStop,
    ops,
  };
}

const opening = {
  title: 'Fix login',
  sourcePlan: null,
  request: 'Fix the login bug and merge it',
  todos: [
    {
      plan: false,
      after: [],
      title: 'Fix it',
      doneWhen: 'PR merged',
      check: { pack: 'coding', kind: 'pr_merged' },
      instruction: 'Fix the login bug.',
      target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'dev-1' } },
    },
    {
      plan: false,
      after: [],
      check: pendingTodoCheck,
      title: 'Deploy',
      instruction: 'Do the step.',
      doneWhen: 'Both daemons run it',
    },
  ],
};

describe('neo.matter.propose and neo.matter.settle', () => {
  test('rejects oversized proposal cards before creating an ask', async () => {
    const { call, store } = setup();
    const result = await call(
      'neo.matter.propose',
      { sourcePlan: null, title: 'Long', request: 'x'.repeat(401) },
      turn('long')
    );
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('card_too_long') });
    expect(store.listOpenMatters()).toEqual([]);
  });

  test('proposal cards follow the human language and hide internal identifiers', async () => {
    const { call, store } = setup('zh-Hans');
    expect(
      await call(
        'neo.matter.propose',
        { sourcePlan: null, title: 'Language', request: 'Please improve login' },
        turn('language')
      )
    ).toMatchObject({ ok: false, reason: expect.stringContaining('card_language') });
    expect(
      await call(
        'neo.matter.propose',
        { sourcePlan: null, title: 'Identifier', request: '处理任务 abc12345' },
        turn('identifier')
      )
    ).toMatchObject({ ok: false, reason: expect.stringContaining('card_internal_id') });
    expect(store.listOpenMatters()).toEqual([]);
    expect(
      (
        await call(
          'neo.matter.propose',
          { sourcePlan: null, title: 'Chinese', request: '改善登录体验' },
          turn('chinese')
        )
      ).ok
    ).toBe(true);
  });

  test('a proposal opens a human decision card and refuses todos until approved', async () => {
    const { call, store } = setup();
    const result = await call<ProposalReceipt>(
      'neo.matter.propose',
      {
        sourcePlan: null,
        title: 'Improve login',
        request: 'Improve login because users get stuck',
      },
      turn('proposal')
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect([store.getQuestion(result.proposal.questionId)]).toMatchObject([
      { state: 'open', kind: 'yesno', yesLabel: null, noLabel: null },
    ]);
    const retry = await call('neo.matter.propose', opening, turn('retry'));
    expect(retry.ok).toBe(false);
  });

  test('a proposal card shows its source plan or that there is none', async () => {
    const { call, store } = setup();
    const linked = await call<ProposalReceipt>(
      'neo.matter.propose',
      {
        title: 'Ship the plan',
        request: 'Carry out the plan',
        sourcePlan: 'https://example.test/plan',
      },
      turn('linked')
    );
    const none = await call<ProposalReceipt>(
      'neo.matter.propose',
      { title: 'Tidy up', request: 'Tidy the folder', sourcePlan: null },
      turn('none')
    );
    if (!linked.ok || !none.ok) throw new Error('proposal refused');
    expect(store.getQuestion(linked.proposal.questionId)?.text).toBe(
      'Carry out the plan\n\nSource plan: https://example.test/plan'
    );
    expect(store.getQuestion(none.proposal.questionId)?.text).toBe(
      'Tidy the folder\n\nNo source plan.'
    );
    const codes = (questionId: string) =>
      neoSystemCardCodes(store.getQuestion(questionId)!, []).textCodes;
    expect(codes(linked.proposal.questionId)).toEqual([
      {
        code: 'question.proposalSourcePlan',
        params: { request: 'Carry out the plan', plan: 'https://example.test/plan', apps: '' },
      },
    ]);
    expect(codes(none.proposal.questionId)).toEqual([
      { code: 'question.proposalNoSourcePlan', params: { request: 'Tidy the folder', apps: '' } },
    ]);
    const permalink = `https://github.com/example/project/blob/${'a1'.repeat(20)}/plan.md`;
    const pinned = await call<ProposalReceipt>(
      'neo.matter.propose',
      { title: 'Pinned plan', request: 'Carry out the pinned plan', sourcePlan: permalink },
      turn('pinned')
    );
    if (!pinned.ok) throw new Error(pinned.reason);
    expect(store.getQuestion(pinned.proposal.questionId)?.text).toBe(
      `Carry out the pinned plan\n\nSource plan: ${permalink}`
    );
    expect(
      await call(
        'neo.matter.propose',
        { title: 'Id', request: 'Carry out a1b2c3d4e5', sourcePlan: permalink },
        turn('id')
      )
    ).toMatchObject({ ok: false, reason: expect.stringContaining('card_internal_id') });
    const again = { title: 'Ship the plan', request: 'Carry out the plan' };
    expect(
      await call('neo.matter.propose', { ...again, sourcePlan: null }, turn('linked'))
    ).toMatchObject({ ok: false, reason: expect.stringContaining('source_plan_fixed') });
    expect(
      await call(
        'neo.matter.propose',
        { ...again, sourcePlan: 'https://example.test/plan' },
        turn('linked')
      )
    ).toMatchObject({ ok: true, proposal: linked.proposal });
    await expect(
      call(
        'neo.matter.propose',
        { title: 'Unstated', request: 'No source stated' },
        turn('unstated')
      )
    ).rejects.toThrow();
    const long = `https://example.test/${'p'.repeat(279)}`;
    expect(
      await call(
        'neo.matter.propose',
        { title: 'Long source', request: 'x'.repeat(100), sourcePlan: long },
        turn('long-source')
      )
    ).toMatchObject({ ok: false, reason: expect.stringContaining('card_too_long') });
    await expect(
      call(
        'neo.matter.propose',
        { title: 'Too long', request: 'Ship it', sourcePlan: `${long}p` },
        turn('too-long')
      )
    ).rejects.toThrow();
  });

  test('a proposal card shows the button labels Neo wrote', async () => {
    const { call, store } = setup();
    const result = await call<ProposalReceipt>(
      'neo.matter.propose',
      {
        sourcePlan: null,
        title: 'Send the reply',
        request: 'Send the drafted reply',
        yesLabel: '发出去',
        noLabel: '先不做',
      },
      turn('labels')
    );
    if (!result.ok) throw new Error(result.reason);
    expect([store.getQuestion(result.proposal.questionId)]).toMatchObject([
      { kind: 'yesno', yesLabel: '发出去', noLabel: '先不做' },
    ]);
  });

  test('a proposal card lists the system names of the apps and the ask keeps them', async () => {
    const { call, store, approve } = setup();
    const result = await call<ProposalReceipt>(
      'neo.matter.propose',
      {
        sourcePlan: null,
        title: 'Find the invoice',
        request: 'Find the March invoice',
        desktopApps: ['com.google.Chrome'],
      },
      turn('apps')
    );
    if (!result.ok) throw new Error(result.reason);
    const matter = approve(result);
    const chrome = { bundleId: 'com.google.Chrome', name: 'Google Chrome', seen: 'all' as const };
    expect(store.getMatter(matter.id)).toMatchObject({
      request: 'Find the March invoice',
      desktopApps: [chrome],
    });
    expect([store.getQuestion(result.proposal.questionId)]).toMatchObject([
      {
        text: 'Find the March invoice\n\nNo source plan.\n\n🖥 Google Chrome, 1Password. The worker and its model will see everything these apps show, on every page.',
      },
    ]);
    const planned = await call<ProposalReceipt>(
      'neo.matter.propose',
      {
        title: 'Pay the invoice',
        request: 'Pay the March invoice',
        sourcePlan: 'https://example.test/plan',
        desktopApps: ['com.google.Chrome'],
      },
      turn('planned-apps')
    );
    if (!planned.ok) throw new Error(planned.reason);
    const codes = (questionId: string) =>
      neoSystemCardCodes(store.getQuestion(questionId)!, []).textCodes;
    const appNames = 'Google Chrome, 1Password';
    expect(codes(result.proposal.questionId)).toEqual([
      {
        code: 'question.proposalNoSourcePlanApps',
        params: { request: 'Find the March invoice', appNames },
      },
    ]);
    expect(codes(planned.proposal.questionId)).toEqual([
      {
        code: 'question.proposalSourcePlanApps',
        params: { request: 'Pay the March invoice', plan: 'https://example.test/plan', appNames },
      },
    ]);
    const apps = '\n\n🖥 Google Chrome. Sentence stored by an older daemon.';
    const stored = { request: 'Find the March invoice', apps };
    const card = store.getQuestion(result.proposal.questionId)!;
    expect(neoSystemCardCodes({ ...card, subject: { params: stored } }, []).textCodes).toEqual([
      { code: 'question.proposalNoSourcePlan', params: stored },
    ]);
    const later = await call(
      'neo.matter.propose',
      {
        sourcePlan: null,
        title: 'Find the invoice',
        request: 'Find the March invoice',
        desktopApps: ['com.apple.mail'],
      },
      turn('apps-again')
    );
    expect(later).toMatchObject({
      ok: false,
      reason: expect.stringContaining('desktop_apps_need_new_card'),
    });
    const busy = await call(
      'neo.matter.propose',
      {
        sourcePlan: null,
        title: 'Check the report',
        request: 'Check the report',
        desktopApps: ['windows.123.456'],
      },
      turn('apps-busy')
    );
    expect(busy).toMatchObject({ ok: false, reason: 'desktop_busy' });
    const unknown = await call(
      'neo.matter.propose',
      {
        sourcePlan: null,
        title: 'Other',
        request: 'Something else',
        desktopApps: ['com.example.missing'],
      },
      turn('apps-unknown')
    );
    expect(unknown).toMatchObject({ ok: false, reason: expect.stringContaining('app_not_found') });
    expect(store.getMatter(matter.id)?.desktopApps).toEqual([chrome]);
  });

  test('a proposal records its sites on the browser entry and the card lists them', async () => {
    const { call, store, approve } = setup();
    const input = {
      sourcePlan: null,
      title: 'Order the paper',
      request: 'Order printer paper',
      desktopApps: ['com.google.Chrome', 'com.apple.mail'],
      desktopSites: ['https://shop.example', 'https://pay.example', 'https://shop.example'],
    };
    const result = await call<ProposalReceipt>('neo.matter.propose', input, turn('sites'));
    if (!result.ok) throw new Error(result.reason);
    expect(store.getQuestion(result.proposal.questionId)?.text).toBe(
      'Order printer paper\n\nNo source plan.\n\n🖥 Google Chrome (https://shop.example, https://pay.example), Mail, 1Password. The worker and its model will see everything these apps show, on every page.'
    );
    const reordered = { ...input, desktopSites: ['https://pay.example', 'https://shop.example'] };
    expect(
      await call<ProposalReceipt>('neo.matter.propose', reordered, turn('sites-same'))
    ).toEqual(result);
    for (const retry of [
      { ...input, desktopSites: ['https://shop.example'] },
      { ...input, desktopSites: undefined },
      { sourcePlan: null, title: input.title, request: input.request },
    ])
      expect(await call('neo.matter.propose', retry, turn('sites-other'))).toMatchObject({
        ok: false,
        reason: expect.stringContaining('desktop_apps_need_new_card'),
      });
    const matter = approve(result);
    expect(store.getMatter(matter.id)?.desktopApps).toEqual([
      {
        bundleId: 'com.google.Chrome',
        name: 'Google Chrome',
        seen: 'all',
        sites: ['https://shop.example', 'https://pay.example'],
      },
      { bundleId: 'com.apple.mail', name: 'Mail', seen: 'all' },
    ]);
    const { sourcePlan, title, request, desktopSites } = input;
    expect(
      await call(
        'neo.matter.propose',
        { sourcePlan, title, request, desktopSites },
        turn('sites-only-open')
      )
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('desktop_apps_need_new_card'),
    });
    const reused = await call('neo.matter.propose', { sourcePlan, title, request }, turn('reuse'));
    if (!reused.ok) throw new Error(reused.reason);
    expect(NeoMatterEntrySchema.shape.ask.parse(reused.matter)).toMatchObject({
      desktopApps: [{ sites: ['https://shop.example', 'https://pay.example'] }, { name: 'Mail' }],
    });
  });

  test('neo.question.answer stores Whole task on every app of the matter it opens', async () => {
    const { call, store } = setup();
    const op = createNeoQuestionOperations(store, async () => {}).find(
      ({ name }) => name === 'neo.question.answer'
    )!;
    const answer = (input: object) =>
      op.execute(op.inputSchema.parse(input), { source: 'rpc', principal: 'local' });
    const open = async (title: string, desktopInputs?: 'task' | 'step') => {
      const proposal = await call<ProposalReceipt>(
        'neo.matter.propose',
        {
          sourcePlan: null,
          title,
          request: title,
          desktopApps: ['com.google.Chrome', 'com.apple.mail'],
          desktopSites: ['https://shop.example'],
        },
        turn(title)
      );
      if (!proposal.ok) throw new Error(proposal.reason);
      const { questionId } = proposal.proposal;
      expect(await answer({ questionId, answer: 'yes', desktopInputs })).toMatchObject({
        ok: true,
      });
      const matterId = store.matterProposals.getMatterProposal(questionId)!.matterId!;
      return store.getMatter(matterId)!.desktopApps!.map((app) => app.inputs);
    };
    expect(await open('Order paper', 'task')).toEqual(['task', 'task']);
    expect(await open('Order ink', 'step')).toEqual([undefined, undefined]);
    expect(await open('Order pens')).toEqual([undefined, undefined]);
  });

  test('a proposal refuses sites without a browser or that are not HTTPS origins', async () => {
    const { call } = setup();
    const base = { sourcePlan: null, title: 'Send mail', request: 'Send the note' };
    expect(
      await call(
        'neo.matter.propose',
        { ...base, desktopApps: ['com.apple.mail'], desktopSites: ['https://shop.example'] },
        turn('no-browser')
      )
    ).toMatchObject({ ok: false, reason: expect.stringContaining('desktop_sites_need_browser') });
    expect(
      await call(
        'neo.matter.propose',
        { ...base, desktopSites: ['https://shop.example'] },
        turn('no-apps')
      )
    ).toMatchObject({ ok: false, reason: expect.stringContaining('desktop_sites_need_browser') });
    for (const site of ['http://shop.example', 'https://shop.example/cart', 'https://Shop.example'])
      await expect(
        call(
          'neo.matter.propose',
          { ...base, desktopApps: ['com.google.Chrome'], desktopSites: [site] },
          turn('bad-site')
        )
      ).rejects.toThrow();
  });

  test('a settled proposal retry records that no new todo was added', async () => {
    const { call, store, approve } = setup();
    const input = {
      title: 'Settled proposal',
      sourcePlan: null,
      request: 'Review the finished work',
    };
    const matter = approve(
      await call<ProposalReceipt>('neo.matter.propose', input, turn('proposal'))
    );
    store.openMatter({
      ...matter,
      id: 'settled-proposal-child',
      parentId: matter.id,
    });
    store.settleMatter(store.getMatter(matter.id)!, 'done', 'Finished', 3);
    const retry = await call(
      'neo.matter.propose',
      { ...input, todos: opening.todos },
      turn('retry')
    );
    expect(retry).toMatchObject({ ok: true, records: [expect.stringContaining('ask_settled:')] });
    expect(store.listTodos(matter.id)).toEqual([]);
  });
  test('ask retries read each repository scope once and refresh facts on the next operation', async () => {
    const { db, legacyCall: call, store } = setup();
    const base = {
      title: 'Repository query budget',
      sourcePlan: null,
      request: 'Reuse recorded work',
    };
    const draft = {
      plan: false,
      after: [],
      title: 'Recorded work',
      instruction: 'Do the step.',
      check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic' } },
      named: { repository: 'synthetic/one' },
    };
    const opened = await call('neo.matter.propose', { ...base, todos: [draft] }, turn('initial'));
    if (!opened.ok) throw new Error(opened.reason);
    const prepare = db.prepare.bind(db);
    const statements: string[] = [];
    const spy = spyOn(db, 'prepare').mockImplementation((...args) => {
      if (/^SELECT repo FROM (neo_matters|pack_coding_todos)|^SELECT DISTINCT p.repo/.test(args[0]))
        statements.push(args[0]);
      return prepare(...args);
    });
    try {
      for (const repository of ['synthetic/one', 'synthetic/two']) {
        db.prepare('UPDATE pack_coding_todos SET repo = ? WHERE todo_id = ?').run(
          `github.com/${repository}`,
          opened.todos[0].id
        );
        statements.length = 0;
        const retried = await call(
          'neo.matter.propose',
          {
            ...base,
            todos: Array.from({ length: 20 }, () => ({ ...draft, named: { repository } })),
          },
          turn('retry')
        );
        expect(retried.ok).toBe(true);
        expect(store.listTodos(opened.matter.id).map((todo) => todo.id)).toEqual([
          opened.todos[0].id,
        ]);
        expect(statements).toHaveLength(3);
      }
    } finally {
      spy.mockRestore();
    }
  });

  test('ask retries keep duplicate matching stable while new sibling repositories are added', async () => {
    const { legacyCall: call, store } = setup();
    const base = {
      title: 'Synthetic repository work',
      sourcePlan: null,
      request: 'Keep the recorded work',
    };
    const opened = await call(
      'neo.matter.propose',
      {
        ...base,
        todos: [
          {
            plan: false,
            after: [],
            title: 'Repeated',
            instruction: 'Do the step.',
            check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic' } },
            named: { repository: 'synthetic/one' },
          },
        ],
      },
      turn('first')
    );
    if (!opened.ok) throw new Error(opened.reason);
    const original = opened.todos[0].id;
    const retried = await call(
      'neo.matter.propose',
      {
        ...base,
        todos: [
          {
            plan: false,
            after: [],
            title: 'New sibling',
            instruction: 'Do the step.',
            check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic' } },
            named: { repository: 'synthetic/two' },
          },
          {
            plan: false,
            after: [],
            title: 'Repeated',
            check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic' } },
            instruction: 'Keep working',
            target: { verb: 'send', ref: { adapter: 'hyperneo', id: 'worker' } },
          },
        ],
      },
      turn('retry')
    );
    expect(retried.ok).toBe(true);
    const rows = store.listTodos(opened.matter.id);
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.title === 'Repeated').map((row) => row.id)).toEqual([original]);
  });

  test('worker roles discover ask opening in the default operation list', () => {
    const { ops } = setup();
    const registry = createOperationRegistry(Object.values(ops));
    for (const role of ['workflow_worker', 'direct_task_worker', 'long_term_agent'] as const)
      expect(
        listOperationSummaries(registry, { source: 'mcp', sessionId: 'worker-1', role }).map(
          (item) => item.name
        )
      ).toContain('neo.matter.propose');
    expect(
      listOperationSummaries(registry, {
        source: 'mcp',
        sessionId: 'worker-1',
        role: 'universal_read',
      }).map((item) => item.name)
    ).not.toContain('neo.matter.outcome');
  });
  const openPlan = async (h: ReturnType<typeof setup>, title: string) => {
    const opened = await h.legacyCall(
      'neo.matter.propose',
      {
        title,
        sourcePlan: null,
        request: 'Plan the cache layer',
        todos: [
          {
            plan: false,
            after: [],
            check: pendingTodoCheck,
            title: 'Write the plan',
            instruction: 'Do the step.',
            doneWhen: 'Written',
            producesFollowUp: true,
          },
        ],
      },
      turn('m1')
    );
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.todos[0].producesFollowUp).toBe(true);
    h.store.updateTodo(h.store.getTodo(opened.todos[0].id)!, { state: 'done' }, 2);
    return opened;
  };
  const laterTodo = (h: ReturnType<typeof setup>, askId: string, id: string) => {
    h.store.addTodo(
      id,
      askId,
      {
        title: 'Build it',
        doneWhen: 'Merged',
        check: null,
        named: null,
        instruction: null,
        dependsOn: [h.store.listTodos(askId)[0].id],
      },
      3
    );
    h.store.updateTodo(h.store.getTodo(id)!, { state: 'done' }, 4);
  };

  test('refuses to settle done while a todo that produces work has no later todo', async () => {
    const h = setup();
    const opened = await openPlan(h, 'Cache plan');
    const settle = (status: 'done' | 'dropped') =>
      h.legacyCall(
        'neo.matter.settle',
        { matterId: opened.matter.id, status, outcome: 'Settled' },
        turn('m2')
      );
    const refused = await settle('done');
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toContain('follow_up_missing');
    expect(h.store.getMatter(opened.matter.id)?.status).toBe('open');
    laterTodo(h, opened.matter.id, 'todo-build');
    expect((await settle('done')).ok).toBe(true);
  });

  test('refuses done when the later todo is removed while settle stops sessions', async () => {
    const h = setup();
    const opened = await openPlan(h, 'Cache plan race');
    laterTodo(h, opened.matter.id, 'todo-race');
    h.onStop.value = () => {
      const current = h.store.getTodo('todo-race')!;
      if (current.state !== 'removed')
        h.store.updateTodo(current, { state: 'removed', reason: 'Not needed' }, 5);
    };
    const settled = await h.legacyCall(
      'neo.matter.settle',
      { matterId: opened.matter.id, status: 'done', outcome: 'Planned' },
      turn('m2')
    );
    expect(settled.ok).toBe(false);
    expect(!settled.ok && settled.reason).toContain('follow_up_missing');
    expect(h.store.getMatter(opened.matter.id)?.status).toBe('open');
  });

  test('records a settled discussion decision and links while execution stays open', async () => {
    const h = setup();
    const opened = await h.legacyCall(
      'neo.matter.propose',
      {
        sourcePlan: null,
        title: 'Choose positioning',
        request: 'Discuss then implement',
        todos: [
          {
            plan: false,
            after: [],
            check: pendingTodoCheck,
            title: 'Implement the chosen option',
            instruction: 'Do the step.',
            doneWhen: 'PR merged',
          },
        ],
      },
      turn('m1')
    );
    if (!opened.ok) throw new Error(opened.reason);
    h.store.focusMatter(
      opened.matter.id,
      {
        adapter: 'hyperneo',
        id: 'discussion',
        name: 'Discussion',
        label: 'Discussion',
        provider: 'Anthropic',
        link: '/session/discussion',
      },
      2
    );
    const todos = h.store.listTodos(opened.matter.id);
    const outcome =
      'Decision: prioritize beginner gardeners.\nDocument: [Positioning](https://example.test/positioning.md)\nPR: https://github.com/example/project/pull/8';
    expect(
      await h.legacyCall('neo.matter.outcome', { matterId: opened.matter.id, outcome }, turn('m2'))
    ).toMatchObject({
      ok: true,
      matter: { outcome, status: 'open', settledAt: null, focusedSession: { id: 'discussion' } },
    });
    expect(h.store.listTodos(opened.matter.id)).toEqual(todos);
    expect(h.stopped).toEqual([]);
    expect(h.started).toEqual([]);
    expect(
      await h.legacyCall(
        'neo.matter.propose',
        {
          sourcePlan: null,
          title: 'Choose positioning',
          request: 'Discuss then implement',
          todos: [
            {
              plan: false,
              after: [],
              check: pendingTodoCheck,
              title: 'Deploy after implementation',
              instruction: 'Do the step.',
              doneWhen: 'Build readback matches',
            },
          ],
        },
        turn('m4')
      )
    ).toMatchObject({ ok: true, matter: { id: opened.matter.id, outcome } });
    expect(h.store.listTodos(opened.matter.id)).toHaveLength(2);
    expect(
      await h.legacyCall(
        'neo.matter.settle',
        { matterId: opened.matter.id, status: 'done', outcome: 'Done' },
        turn('m3')
      )
    ).toMatchObject({ ok: false, reason: expect.stringContaining('todos_unfinished:') });
    expect(h.store.getMatter(opened.matter.id)).toMatchObject({ status: 'open', outcome });
  });

  test('refuses recording by a worker, another Neo, or on an unfocused or settled ask', async () => {
    const h = setup();
    const proposal = await h.call<ProposalReceipt>(
      'neo.matter.propose',
      { sourcePlan: null, title: 'Discussion', request: 'Choose a direction' },
      turn('m1')
    );
    const matter = h.approve(proposal);
    const input = { matterId: matter.id, outcome: 'Claimed approval' };
    expect(await h.legacyCall('neo.matter.outcome', input, turn('m2'))).toMatchObject({
      ok: false,
    });
    h.store.focusMatter(
      matter.id,
      {
        adapter: 'hyperneo',
        id: 'discussion',
        name: null,
        label: 'Discussion',
        provider: 'Anthropic',
        link: '/session/discussion',
      },
      2
    );
    for (const caller of [
      { source: 'mcp', role: 'worker', sessionId: 'discussion' },
      { source: 'mcp', role: 'neo', sessionId: 'neo-other' },
      { source: 'rpc', principal: 'local' },
    ] as OperationCaller[])
      expect(await h.legacyCall('neo.matter.outcome', input, caller)).toMatchObject({ ok: false });
    expect(h.store.getMatter(matter.id)?.outcome).toBeNull();
    h.store.settleMatter(h.store.getMatter(matter.id)!, 'done', 'Finished', 3);
    expect(await h.legacyCall('neo.matter.outcome', input, turn('m3'))).toMatchObject({
      ok: false,
    });
    expect(h.store.getMatter(matter.id)?.outcome).toBe('Finished');
  });

  test('an ask links any existing goal; retries and repo splits retain that goal', async () => {
    const { store, goals, legacyCall: call, started } = setup();
    const mine = goals.create('neo-a', { title: 'Ship', doneTest: 'Released' }, 1);
    const other = goals.create('neo-other', { title: 'Other', doneTest: 'Released' }, 1);
    expect(
      await call('neo.matter.propose', { ...opening, goalId: 'missing' }, turn('m1'))
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('goal_not_found'),
    });
    expect(store.listMatters(undefined, 100)).toEqual([]);
    expect(started).toEqual([]);
    const foreign = await call('neo.matter.propose', { ...opening, goalId: other.id }, turn('m1'));
    expect(foreign.ok && foreign.matter.goalId).toBe(other.id);
    const result = await call('neo.matter.propose', { ...opening, goalId: mine.id }, turn('m1'));
    if (!result.ok) throw new Error(result.reason);
    expect(result.matter.goalId).toBe(mine.id);
    expect(
      await call('neo.matter.propose', { ...opening, goalId: mine.id }, turn('m1'))
    ).toMatchObject({
      ok: true,
      matter: { id: result.matter.id },
    });
    const independent = await call('neo.matter.propose', { ...opening, todos: [] }, turn('m1'));
    expect(independent).toMatchObject({ ok: true, proposal: { questionId: expect.any(String) } });
    const child = store.openMatter({
      ...result.matter,
      id: 'historical-child',
      parentId: result.matter.id,
    });
    expect(child.goalId).toBe(mine.id);
    expect(store.listGoalMatters(mine.id).map((ask) => ask.id)).toEqual(
      expect.arrayContaining([result.matter.id, child.id])
    );
  });
  test('a legacy ask keeps its todos on retry and starts the ones with work', async () => {
    const { legacyCall: call, started, sessions } = setup();
    const first = await call('neo.matter.propose', opening, turn('m1'));
    if (!first.ok) throw new Error(first.reason);
    expect(first.matter).toMatchObject({
      projectId: null,
      sessionId: 'neo-a',
      originMessageId: null,
      status: 'open',
    });
    expect(first.todos.map((todo) => [todo.title, !!sessions.get(todo.id)])).toEqual([
      ['Fix it', true],
      ['Deploy', false],
    ]);
    expect(started).toEqual([first.todos[0].id]);
    const retry = await call('neo.matter.propose', opening, turn('m1'));
    expect(retry.ok && retry.matter.id).toBe(first.matter.id);
    expect(retry.ok && retry.todos).toHaveLength(2);
    expect(started).toHaveLength(1);
  });

  test('a queue with no free slot leaves the todos queued and the ask open', async () => {
    const { legacyCall: call, refuse, started, store } = setup();
    refuse.value = true;
    const opened = await call('neo.matter.propose', opening, turn('m3'));
    if (!opened.ok) throw new Error(opened.reason);
    expect(store.listTodos(opened.matter.id).map((todo) => todo.state)).toEqual(['todo', 'todo']);
    expect(store.listQuestions(opened.matter.id)).toEqual([]);
    expect(started).toEqual([]);
  });

  test('a todo on a legacy accepted ask still starts', async () => {
    const { legacyCall: call, started } = setup();
    const opened = await call('neo.matter.propose', opening, turn('m2', false));
    if (!opened.ok) throw new Error(opened.reason);
    expect(started).toEqual([opened.todos[0].id]);
  });

  test.each([false, true])(
    'settlement prevents a concurrent goal change during stops (linked: %s)',
    async (linked) => {
      const { legacyCall, db, store, goals, onStop, stopFails } = setup();
      const goal = goals.create('neo-a', { title: 'Ship', doneTest: 'Released' }, 1);
      goals.update(goal, { status: 'archived' }, 2);
      const opened = await legacyCall(
        'neo.matter.propose',
        { ...opening, goalId: linked ? goal.id : null },
        turn('m6')
      );
      if (!opened.ok) throw new Error(opened.reason);
      const ops = createSessionGoalOperations({
        goals,
        cardSync: { store, jobs: new JobQueueRepository(db), db },
        askLink: new NeoGoalAskLink(store, (id) => id),
        sessionExists: () => true,
        parentProblem: async () => null,
        canReturn: () => true,
        startSession: async () => 'unused',
        releaseSession: async () => {},
        audit: () => {},
      });
      const op = ops.find(
        (o) => o.name === (linked ? 'goal.session.update' : 'goal.session.create')
      )!;
      const change = () =>
        op.execute(
          op.inputSchema.parse(
            linked
              ? { goalId: goal.id, status: 'active' }
              : {
                  askId: opened.matter.id,
                  title: 'Ship',
                  doneTest: 'Released',
                  planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
                  sink: { id: 'neo.todo', settings: {} },
                }
          ),
          turn('m6')
        );
      let result: unknown;
      onStop.value = async () => {
        result = await change();
      };
      stopFails.value = true;
      const settled = await legacyCall(
        'neo.matter.settle',
        { matterId: opened.matter.id, status: 'dropped', outcome: 'x' },
        turn('m6')
      );
      expect(result).toMatchObject({
        accepted: false,
        reason: expect.stringContaining('matter_settling'),
      });
      expect(settled).toMatchObject({ ok: false, reason: expect.stringContaining('stop_failed') });
      expect(await change()).toMatchObject({ accepted: true });
    }
  );

  test('a start that lands while settle stops other sessions is stopped after the ask settles', async () => {
    const { legacyCall: call, sessions, stopped, onStop } = setup();
    const opened = await call('neo.matter.propose', opening, turn('m6'));
    if (!opened.ok) throw new Error(opened.reason);
    const [first, second] = opened.todos;
    onStop.value = (todo) => {
      if (todo.id === second.id) sessions.recordRef(first.id, { adapter: 'hyperneo', id: 'late' });
    };
    const settled = await call(
      'neo.matter.settle',
      { matterId: opened.matter.id, status: 'dropped', outcome: 'x' },
      turn('m6')
    );
    expect(settled.ok).toBe(true);
    expect(stopped).toEqual([first.id, second.id, first.id]);
  });

  test.each(['done', 'dropped'] as const)(
    'a %s settle whose stop fails leaves the ask open and says so',
    async (status) => {
      const { legacyCall: call, store, stopFails } = setup();
      const opened = await call('neo.matter.propose', opening, turn('m5'));
      if (!opened.ok) throw new Error(opened.reason);
      if (status === 'done')
        for (const todo of store.listTodos(opened.matter.id))
          store.updateTodo(todo, { state: 'done', evidence: 'Observed' }, 2);
      stopFails.value = true;
      const settled = await call(
        'neo.matter.settle',
        { matterId: opened.matter.id, status, outcome: 'x' },
        turn('m5')
      );
      expect(settled.ok).toBe(false);
      expect(!settled.ok && settled.reason).toContain('the ask is still open');
      expect(store.getMatter(opened.matter.id)?.status).toBe('open');
      expect(store.listTodos(opened.matter.id).map((todo) => todo.state)).toEqual(
        status === 'done' ? ['done', 'done'] : ['doing', 'todo']
      );
    }
  );

  test.each(['rpc', 'mcp'] as const)(
    '%s cannot mark an ask done with unfinished coding todos',
    async (source) => {
      const { legacyCall: call, store, stopped } = setup();
      const opened = await call('neo.matter.propose', opening, turn('early-done'));
      if (!opened.ok) throw new Error(opened.reason);
      const before = store.listTodos(opened.matter.id);
      expect(
        await call(
          'neo.matter.settle',
          {
            matterId: opened.matter.id,
            status: 'done',
            outcome: 'Too soon',
          },
          { source, principal: 'local', role: 'neo', sessionId: 'neo' }
        )
      ).toMatchObject({
        ok: false,
        reason: expect.stringContaining('todos_unfinished:'),
      });
      expect(store.getMatter(opened.matter.id)?.status).toBe('open');
      expect(store.listTodos(opened.matter.id)).toEqual(before);
      expect(stopped).toEqual([]);
    }
  );

  test('settling stops running sessions, retires open questions and ends the ask', async () => {
    const { legacyCall: call, store, stopped } = setup();
    const opened = await call('neo.matter.propose', opening, turn('m3'));
    if (!opened.ok) throw new Error(opened.reason);
    store.askQuestion(
      'q',
      opened.matter.id,
      {
        text: 'Deploy now?',
        kind: 'reply',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
      },
      1
    );
    const settled = await call(
      'neo.matter.settle',
      { matterId: opened.matter.id, status: 'dropped', outcome: 'The human dropped it.' },
      { source: 'rpc', principal: 'local' }
    );
    expect(settled.ok && settled.matter).toMatchObject({
      status: 'dropped',
      outcome: 'The human dropped it.',
      settledAt: expect.any(Number),
    });
    expect(stopped).toHaveLength(2);
    expect(store.getQuestion('q')?.state).toBe('retired');
    expect(store.listTodos(opened.matter.id).map((todo) => [todo.state, todo.reason])).toEqual([
      ['removed', 'The ask was settled dropped.'],
      ['removed', 'The ask was settled dropped.'],
    ]);
    expect(
      await call(
        'neo.matter.settle',
        { matterId: opened.matter.id, status: 'done', outcome: 'x' },
        turn('m4')
      )
    ).toEqual({ ok: false, reason: 'ask_settled: this ask is dropped.' });
  });
});

describe('requireNeoMatterProject', () => {
  test('keeps no project by default and refuses an unknown id', () => {
    const resolve = (id: string) => (id === 'old' ? 'kept' : null);
    expect(requireNeoMatterProject({}, resolve)).toEqual({ value: null });
    expect(requireNeoMatterProject({ projectId: null }, resolve)).toEqual({ value: null });
    expect(requireNeoMatterProject({ projectId: 'old' }, resolve)).toEqual({ value: 'kept' });
    expect(requireNeoMatterProject({ projectId: 'nope' }, resolve)).toEqual({
      reason: { ok: false, reason: 'unknown_project: no project nope.' },
    });
  });

  test('caps the listed projects at 50', () => {
    const known = () => Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, title: `T${i}` }));
    const refused = requireNeoMatterProject({ projectId: 'x' }, () => null, known);
    const reason = 'reason' in refused ? refused.reason.reason : '';
    expect(reason).toContain('p49 (T49)');
    expect(reason).not.toContain('p50 (T50)');
  });

  test('lists the known projects when an id matches none', () => {
    const known = () => [
      { id: 'project:a', title: 'Alpha' },
      { id: 'b', title: 'Beta' },
    ];
    expect(requireNeoMatterProject({ projectId: 'nope' }, () => null, known)).toEqual({
      reason: {
        ok: false,
        reason: 'unknown_project: no project nope. Projects: project:a (Alpha); b (Beta).',
      },
    });
  });
});

describe('requireNeoMatterSession', () => {
  test('needs a Neo session', () => {
    const refused = {
      reason: { ok: false, reason: 'no_session: only a Neo session opens an ask.' },
    };
    expect(requireNeoMatterSession({ source: 'rpc' }, () => true)).toEqual(refused);
    expect(requireNeoMatterSession({ source: 'mcp', sessionId: 'worker-1' }, () => false)).toEqual(
      refused
    );
  });
});

describe('requireMatterSession and requireNeoMatterGoal', () => {
  test('any agent session opens an ask and may name a goal another session owns', () => {
    expect(
      requireMatterSession({ source: 'mcp', role: 'direct_task_worker', sessionId: 'worker-1' })
    ).toEqual({ value: 'worker-1' });
    expect(requireMatterSession({ source: 'mcp', sessionId: 'worker-1' })).toMatchObject({
      reason: { ok: false, reason: 'no_session: opening an ask needs an agent session.' },
    });
    expect(
      requireMatterSession({ source: 'mcp', role: 'universal_read', sessionId: 'chat-1' })
    ).toMatchObject({
      reason: { ok: false, reason: 'no_session: opening an ask needs an agent session.' },
    });
    expect(requireMatterSession({ source: 'rpc', principal: 'local' })).toMatchObject({
      reason: { ok: false, reason: 'no_session: opening an ask needs an agent session.' },
    });
    const goal = { ownerSessionId: 'neo:root' } as unknown as Parameters<
      typeof requireNeoMatterGoal
    >[2];
    expect(requireNeoMatterGoal('goal-1', 'worker-1', goal)).toEqual({ value: 'goal-1' });
  });
});

describe('ask topics', () => {
  test('neo.matter.propose records a trimmed topic and leaves it null when omitted', async () => {
    const h = setup();
    const labelled = h.approve(
      await h.call<ProposalReceipt>(
        'neo.matter.propose',
        {
          sourcePlan: null,
          title: 'Screen time',
          request: 'Limit the tablet',
          topic: '  家长控制 ',
        },
        turn('m1')
      )
    );
    const plain = h.approve(
      await h.call<ProposalReceipt>(
        'neo.matter.propose',
        { sourcePlan: null, title: 'Inbox', request: 'Sort the inbox' },
        turn('m2')
      )
    );
    expect(labelled.topic).toBe('家长控制');
    expect(plain.topic).toBeNull();
    expect(h.store.getMatter(labelled.id)?.topic).toBe('家长控制');
    for (const topic of ['', '   ', 'Thirteen char'])
      expect(() => h.ops['neo.matter.propose'].inputSchema.parse({ ...opening, topic })).toThrow();
  });

  test('rejects a topic edit when the matter settles after the ownership check', async () => {
    const h = setup();
    const opened = h.approve(
      await h.call<ProposalReceipt>(
        'neo.matter.propose',
        { sourcePlan: null, title: 'Review', request: 'Review the draft' },
        turn('m1')
      )
    );
    const edit = h.store.editMatter.bind(h.store);
    h.store.editMatter = (...args) => {
      h.store.settleMatter(opened, 'done', 'Reviewed', 4);
      return edit(...args);
    };
    const result = await h.call(
      'neo.matter.topic',
      { matterId: opened.id, topic: 'Draft' },
      turn('m2')
    );
    expect(result).toEqual({ ok: false, reason: 'ask_settled: this ask is done.' });
    expect(h.store.getMatter(opened.id)?.topic).toBe(opened.topic);
  });

  test('neo.matter.topic sets and changes an open ask topic and refuses a settled ask', async () => {
    const h = setup();
    const opened = h.approve(
      await h.call<ProposalReceipt>(
        'neo.matter.propose',
        { sourcePlan: null, title: 'Apply', request: 'Apply to universities' },
        turn('m1')
      )
    );
    const listTodos = h.store.listTodos;
    h.store.listTodos = () => {
      throw new Error('Unexpected direct topic receipt read');
    };
    const set = await h.call(
      'neo.matter.topic',
      { matterId: opened.id, topic: ' 大学申请 ' },
      turn('m2')
    );
    expect(set).toMatchObject({ ok: true, matter: { id: opened.id, topic: '大学申请' } });
    h.store.listTodos = listTodos;
    await h.call('neo.matter.topic', { matterId: opened.id, topic: 'OAP' }, turn('m3'));
    expect(h.store.getMatter(opened.id)?.topic).toBe('OAP');
    expect(
      await h.call(
        'neo.matter.topic',
        { matterId: opened.id, topic: 'Mail' },
        { source: 'mcp', role: 'neo', sessionId: 'neo-other' }
      )
    ).toMatchObject({ ok: false });
    h.store.settleMatter(h.store.getMatter(opened.id)!, 'done', 'Sent', 4);
    expect(
      await h.call('neo.matter.topic', { matterId: opened.id, topic: '邮件' }, turn('m4'))
    ).toEqual({ ok: false, reason: 'ask_settled: this ask is done.' });
    expect(h.store.getMatter(opened.id)?.topic).toBe('OAP');
    expect(h.ops['neo.matter.topic'].policy?.roles).toEqual(['neo']);
  });

  test('neo.matter.doneWhen sets and clears what an open matter works toward', async () => {
    const h = setup();
    const opened = h.approve(
      await h.call<ProposalReceipt>(
        'neo.matter.propose',
        { sourcePlan: null, title: 'Grow', request: 'Grow the channel' },
        turn('m1')
      )
    );
    const set = (doneWhen: string | null, id: string) =>
      h.call('neo.matter.doneWhen', { matterId: opened.id, doneWhen }, turn(id));
    expect(await set(' 100 users ', 'm2')).toMatchObject({
      ok: true,
      matter: { id: opened.id, topic: opened.topic, doneWhen: '100 users' },
    });
    expect(await set(null, 'm3')).toMatchObject({ ok: true, matter: { doneWhen: null } });
    expect(h.store.getMatter(opened.id)?.doneWhen).toBeNull();
    h.store.settleMatter(h.store.getMatter(opened.id)!, 'done', 'Grown', 4);
    expect(await set('200 users', 'm4')).toEqual({
      ok: false,
      reason: 'ask_settled: this ask is done.',
    });
  });

  test('neo.topic.merge rewrites every ask picked under the old name and drops it from the list', async () => {
    const h = setup();
    const open = async (topic: string, id: string) => {
      const opened = h.approve(
        await h.call<ProposalReceipt>(
          'neo.matter.propose',
          { sourcePlan: null, title: id, request: id, topic },
          turn(id)
        )
      );
      return opened;
    };
    const kids = await open('Kids', 'm1');
    const lower = await open('k ids', 'm2');
    const settled = await open('Kids', 'm3');
    const home = await open('Home', 'm4');
    h.store.settleMatter(h.store.getMatter(settled.id)!, 'done', 'Done', 5);
    const before = h.store.getMatter(settled.id)!.updatedAt;

    expect(
      await h.ops['neo.topic.merge'].execute({ from: 'kids', to: '孩子' }, turn('m5'))
    ).toEqual({
      ok: true,
      merged: 3,
    });
    expect([kids, lower, settled, home].map((ask) => h.store.getMatter(ask.id)?.topic)).toEqual([
      '孩子',
      '孩子',
      '孩子',
      'Home',
    ]);
    expect(h.store.getMatter(settled.id)?.updatedAt).toBe(before);
    expect(h.store.planContext().topics).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ topic: 'Kids' })])
    );
    expect(
      await h.ops['neo.topic.merge'].execute(
        { from: 'Home', to: '家' },
        { source: 'mcp', role: 'neo', sessionId: 'stranger' }
      )
    ).toMatchObject({ ok: false });
    expect(h.store.getMatter(home.id)?.topic).toBe('Home');
    expect(h.ops['neo.topic.merge'].policy?.roles).toEqual(['neo']);
  });
});
