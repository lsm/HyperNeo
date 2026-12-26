import { describe, expect, test } from 'bun:test';
import { withPlanCheckSender } from '../../../../src/lib/messaging/session-reply.ts';
import {
  NEO_PLAN_SIGNOFF,
  neoAskPlanGap,
  neoPackPlanFacts,
  neoPlanCheckBrief,
  neoPlanCompletion,
  neoRecordedPlanFacts,
  neoPlanRefusal,
} from '../../../../src/lib/neo/todo-follow-up.ts';
import type { NeoTodoJudgement } from '../../../../src/lib/neo/pack-contract.ts';
import { NeoTodoDraftSchema, planNeoTodoEdit } from '../../../../src/lib/neo/todo-operations.ts';
import {
  NEO_PLAN_DESIGN_SCOPE,
  neoDesignScopeCard,
} from '../../../../src/lib/neo/plan-design-scope.ts';
import {
  planNeoQuestion,
  requireNeoQuestionCard,
} from '../../../../src/lib/neo/question-operations.ts';
import {
  CodingTodoPrRepository,
  createCodingTodoPack,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { CodingPrMeasurementRepository } from '../../../../src/lib/neo/packs/coding/work-account-worker.ts';
import { CODING_WORK_KINDS } from '../../../../src/lib/neo/packs/coding/stage-lines.ts';
import { readNeoImplementations } from '../../../../src/lib/neo/todo-work.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const draft = { doneWhen: 'Written', check: null, named: null, instruction: null };

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  const store = new NeoAskTodoRepository(db);
  const ask = store.openMatter({
    id: 'ask-1',
    title: 'Cache layer',
    request: 'Plan and build the cache layer',
    sessionId: 'neo-a',
    projectId: null,
    originMessageId: null,
    createdAt: 1,
  });
  const plan = store.addTodo(
    'todo-plan',
    ask.id,
    { ...draft, title: 'Write the plan', producesFollowUp: true },
    1
  );
  return { db, store, ask, plan };
}

describe('neoAskPlanGap', () => {
  test('refuses while the marked todo is done and last, and a removed later todo does not count', async () => {
    const h = setup();
    h.store.updateTodo(h.plan, { state: 'done' }, 2);
    expect(h.store.getTodo('todo-plan')?.producesFollowUp).toBe(true);
    expect(neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id))?.reason).toContain(
      'follow_up_missing'
    );
    const later = h.store.addTodo(
      'todo-build',
      h.ask.id,
      { ...draft, title: 'Build it', dependsOn: [h.plan.id] },
      3
    );
    expect(neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id))).toBeNull();
    h.store.updateTodo(later, { state: 'removed', reason: 'dropped' }, 4);
    expect(neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id))?.reason).toContain(
      'follow_up_missing'
    );
  });

  test('refuses when an unrelated later todo hides a removed follow-up', async () => {
    const h = setup();
    h.store.updateTodo(h.plan, { state: 'done' }, 2);
    const followUp = h.store.addTodo(
      'todo-build',
      h.ask.id,
      { ...draft, title: 'Build it', dependsOn: [h.plan.id] },
      3
    );
    h.store.updateTodo(followUp, { state: 'removed', reason: 'dropped' }, 4);
    h.store.addTodo('todo-other', h.ask.id, { ...draft, title: 'Other work', dependsOn: [] }, 5);
    expect(neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id))?.reason).toContain(
      'follow_up_missing'
    );
  });

  test('requires a dependent for every completed producer', async () => {
    const h = setup();
    h.store.updateTodo(h.plan, { state: 'done' }, 2);
    const next = h.store.addTodo(
      'todo-next',
      h.ask.id,
      { ...draft, title: 'Second plan', producesFollowUp: true, dependsOn: [h.plan.id] },
      3
    );
    h.store.updateTodo(next, { state: 'done' }, 4);
    expect(neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id))?.reason).toContain('todo-next');
    h.store.addTodo(
      'todo-build',
      h.ask.id,
      { ...draft, title: 'Build it', dependsOn: [next.id] },
      5
    );
    expect(neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id))).toBeNull();
  });
});

describe('findings already implemented without a direct dependency', () => {
  const investigate = { ...draft, title: 'Review', named: { workKind: 'investigate' } };
  const build = { ...draft, title: 'Build', named: { workKind: 'coding.write' } };
  const gapOf = async (h: ReturnType<typeof setup>) => {
    const family = h.store.listTodos(h.ask.id);
    const packs = [
      {
        workKinds: CODING_WORK_KINDS,
        shippedTodos: async (ids: readonly string[]) =>
          new CodingPrMeasurementRepository(h.db).shipped(ids),
      },
    ];
    return (
      neoAskPlanGap(h.ask.id, family, {
        implementationKinds: await readNeoImplementations(packs, family),
      })?.todo.id ?? null
    );
  };
  const ship = (
    h: ReturnType<typeof setup>,
    id: string,
    number: number,
    createdAt: number,
    files: number
  ) => {
    const todo = h.store.addTodo(
      id,
      h.ask.id,
      { ...investigate, check: { pack: 'coding', kind: 'pr_merged', params: {} } },
      3
    );
    h.store.updateTodo(todo, { state: 'done', startedAt: 5, finishedAt: 10 }, 10);
    const url = `https://github.com/synthetic/app/pull/${number}`;
    new CodingTodoPrRepository(h.db).record(
      id,
      [{ url, state: 'MERGED', checks: 'none', review: 'approved', createdAt }],
      10
    );
    h.db
      .prepare(
        `INSERT INTO pack_coding_pr_measurements (repo, number, head, merged, size_json)
         VALUES ('synthetic/app', ?, 'head', 1, ?)`
      )
      .run(number, JSON.stringify({ files, lines: files, testLines: 0 }));
    return todo;
  };

  test('looks for a shipped change only in the todos it is asked about', () => {
    const h = setup();
    ship(h, 'todo-asked', 1, 6, 2);
    ship(h, 'todo-other', 2, 6, 2);
    const statements: string[] = [];
    const db = {
      prepare: (sql: string) => (statements.push(sql), h.db.prepare(sql)),
    } as never;
    expect(new CodingPrMeasurementRepository(db).shipped(['todo-asked'])).toEqual(['todo-asked']);
    const plan = h.db.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all() as { detail: string }[];
    expect(plan.map(({ detail }) => detail)).toContain(
      'SEARCH t USING INDEX sqlite_autoindex_neo_todos_1 (id=?)'
    );
  });

  test('a change that ran after the investigation finished clears it', async () => {
    const h = setup();
    h.store.updateTodo(h.plan, { state: 'removed', reason: 'unused' }, 2);
    const earlier = h.store.addTodo('todo-earlier', h.ask.id, { ...draft, title: 'Draft' }, 2);
    const review = h.store.addTodo(
      'todo-review',
      h.ask.id,
      { ...investigate, dependsOn: [earlier.id] },
      3
    );
    h.store.updateTodo(review, { state: 'done', finishedAt: 10 }, 10);
    const fix = h.store.addTodo('todo-fix', h.ask.id, { ...build, dependsOn: [earlier.id] }, 11);
    h.store.updateTodo(fix, { state: 'doing', startedAt: 12 }, 12);
    expect(await gapOf(h)).toBe(review.id);
    h.store.updateTodo(h.store.getTodo(fix.id)!, { state: 'done', finishedAt: 13 }, 13);
    expect(await gapOf(h)).toBeNull();
  });

  test('a change that started before the investigation finished does not', async () => {
    const h = setup();
    h.store.updateTodo(h.plan, { state: 'removed', reason: 'unused' }, 2);
    const review = h.store.addTodo('todo-review', h.ask.id, investigate, 3);
    const other = h.store.addTodo('todo-other', h.ask.id, build, 4);
    h.store.updateTodo(other, { state: 'done', startedAt: 5, finishedAt: 20 }, 20);
    h.store.updateTodo(review, { state: 'done', finishedAt: 10 }, 21);
    expect(await gapOf(h)).toBe(review.id);
  });

  for (const [name, createdAt, files, shipped] of [
    ['its own code change', 6, 2, true],
    ['its own documents only', 6, 0, false],
    ['a change opened before it started', 4, 2, false],
  ] as const) {
    test(`an investigation that merged ${name} ${shipped ? 'shipped it' : 'still needs a change'}`, async () => {
      const h = setup();
      h.store.updateTodo(h.plan, { state: 'removed', reason: 'unused' }, 2);
      const review = ship(h, 'todo-review', 1, createdAt, files);
      expect(await gapOf(h)).toBe(shipped ? null : review.id);
    });
  }
});

describe('delivery scope of a merged plan with no steps', () => {
  const merged: NeoTodoJudgement = {
    state: 'done',
    evidence: '#1 merged',
    completesStandalonePlan: true,
  };

  for (const producesFollowUp of [undefined, false]) {
    test(`finishes the design but refuses to settle without a successor (producesFollowUp ${producesFollowUp})`, () => {
      const h = setup();
      const plan = h.store.addTodo(
        'todo-design',
        h.ask.id,
        { ...draft, title: 'Design', plan: true, producesFollowUp },
        2
      );
      expect(plan.deliveryScope).toBe('implementation');
      const facts = neoRecordedPlanFacts(plan, h.store.listTodos(h.ask.id), []);
      expect(neoPlanCompletion(facts, merged)).toEqual({});
      h.store.updateTodo(plan, { state: 'done' }, 3);
      expect(neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id))?.reason).toContain(
        'successor_missing'
      );
      h.store.addTodo(
        'todo-slice',
        h.ask.id,
        {
          ...draft,
          title: 'Build slice 2',
          dependsOn: [plan.id],
          named: { workKind: 'coding.write' },
        },
        4
      );
      expect(
        neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id), {
          implementationKinds: h.store.implementationKinds(),
        })
      ).toBeNull();
    });
  }

  test('finishes an explicit design-only plan but keeps its matter open', () => {
    const h = setup();
    const plan = h.store.addTodo(
      'todo-design',
      h.ask.id,
      { ...draft, title: 'Design', plan: true, deliveryScope: 'design' },
      2
    );
    expect(h.store.getTodo(plan.id)?.deliveryScope).toBe('design');
    const facts = neoRecordedPlanFacts(plan, h.store.listTodos(h.ask.id), []);
    expect(neoPlanCompletion(facts, merged)).toEqual({});
    h.store.updateTodo(plan, { state: 'done' }, 3);
    expect(neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id))?.reason).toContain(
      'successor_missing'
    );
  });
});

describe('plans recorded before delivery scope existed', () => {
  const STOP = neoDesignScopeCard({ title: 'Design' }).options[0];

  function upgraded() {
    const h = setup();
    const other = h.store.openMatter({
      id: 'ask-2',
      title: 'Search index',
      request: 'Plan and build the search index',
      sessionId: 'neo-a',
      projectId: null,
      originMessageId: null,
      createdAt: 1,
    });
    h.store.addTodo('todo-design', h.ask.id, { ...draft, title: 'Design', plan: true }, 2);
    h.store.addTodo('todo-build-plan', other.id, { ...draft, title: 'Build plan', plan: true }, 2);
    h.db.exec(
      "UPDATE neo_todos SET delivery_scope = NULL, produces_follow_up = 0, state = 'done' WHERE plan = 1"
    );
    const card = (id: string) => {
      const plan = h.store.getTodo('todo-design')!;
      return h.store.askQuestion(
        id,
        h.ask.id,
        {
          ...neoDesignScopeCard(plan),
          kind: 'choice',
          multiple: false,
          noLabel: null,
          yesLabel: null,
          todoId: plan.id,
          cause: NEO_PLAN_DESIGN_SCOPE,
        },
        3
      );
    };
    const gap = (askId: string) => neoAskPlanGap(askId, h.store.listTodos(askId))?.reason ?? null;
    const edit = (deliveryScope: 'design' | 'implementation', now: number) => {
      const plan = h.store.getTodo('todo-design')!;
      const planned = planNeoTodoEdit(plan, { todoId: plan.id, deliveryScope }, now);
      if ('reason' in planned) return planned.reason.reason;
      h.store.updateTodo(plan, planned.value.patch, now);
      return null;
    };
    return { ...h, other, card, gap, edit };
  }

  test('a human button press limits sign-off to the design and keeps the follow-up gap', () => {
    const h = upgraded();
    expect(h.gap(h.ask.id)).toContain('successor_missing');
    expect(h.gap(h.other.id)).toContain('successor_missing');
    expect(h.store.getTodo('todo-design')?.deliveryScope).toBe('implementation');

    expect(h.edit('design', 3)).toContain('design_scope_human');
    expect(h.store.answerQuestionWithPlanGuard(h.card('scope-chat'), STOP, 'chat', 4)).not.toBe(
      null
    );
    expect(h.store.getTodo('todo-design')?.deliveryScope).toBe('implementation');

    h.store.answerQuestionWithPlanGuard(h.card('scope-button'), STOP, 'button', 5);
    expect(h.store.getTodo('todo-design')?.deliveryScope).toBe('design');
    expect(h.gap(h.ask.id)).toContain('successor_missing');
    expect(h.gap(h.other.id)).toContain('successor_missing');
    expect(h.store.getTodo('todo-build-plan')?.deliveryScope).toBe('implementation');
  });

  test('an answered card cannot authorize a later downgrade', () => {
    const h = upgraded();
    const pressed = h.card('scope-once');
    h.store.answerQuestionWithPlanGuard(pressed, STOP, 'button', 4);
    expect(h.store.getTodo('todo-design')?.deliveryScope).toBe('design');

    expect(h.edit('implementation', 5)).toBeNull();
    expect(h.gap(h.ask.id)).toContain('successor_missing');
    expect(h.edit('design', 6)).toContain('design_scope_human');
    expect(h.store.answerQuestionWithPlanGuard(pressed, STOP, 'button', 7)).toBeNull();
    expect(h.store.getTodo('todo-design')?.deliveryScope).toBe('implementation');

    h.store.answerQuestionWithPlanGuard(h.card('scope-again'), STOP, 'button', 8);
    expect(h.store.getTodo('todo-design')?.deliveryScope).toBe('design');
  });

  test('replaces Neo-authored wording and ignores a generic option', () => {
    const h = upgraded();
    const plan = h.store.getTodo('todo-design')!;
    const planned = planNeoQuestion(
      h.store.getMatter(h.ask.id)!,
      [],
      {
        askId: h.ask.id,
        todoId: plan.id,
        kind: 'choice',
        designScope: true,
        text: 'Approve?',
        options: ['Yes'],
        multiple: false,
      } as Parameters<typeof planNeoQuestion>[2],
      plan
    );
    if ('reason' in planned) throw new Error(planned.reason.reason);
    expect(planned.value.draft.text).toContain('"Design"');
    expect(planned.value.draft.text).toContain('matter still requires a build');
    expect(planned.value.draft.options).toEqual([STOP]);
    expect(planned.value.draft.cause).toBe(NEO_PLAN_DESIGN_SCOPE);

    const generic = h.store.askQuestion(
      'scope-generic',
      h.ask.id,
      {
        text: 'Approve?',
        kind: 'choice',
        options: ['Yes'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todoId: plan.id,
        cause: NEO_PLAN_DESIGN_SCOPE,
      },
      3
    );
    h.store.answerQuestionWithPlanGuard(generic, 'Yes', 'button', 4);
    expect(h.store.getTodo('todo-design')?.deliveryScope).toBe('implementation');
  });

  test('refuses a scope card that carries any other effect', () => {
    const h = upgraded();
    const plan = h.store.getTodo('todo-design')!;
    const base = {
      askId: h.ask.id,
      todoId: plan.id,
      kind: 'choice',
      designScope: true,
      text: 'Stop at the design and archive the old sessions?',
      options: ['Yes'],
      multiple: false,
    };
    for (const extra of [
      { archive: { refs: [{ adapter: 'hyperneo', id: 'session-old' }] } },
      { replaces: 'question-other' },
      { buttonOnly: true },
    ]) {
      const planned = planNeoQuestion(
        h.store.getMatter(h.ask.id)!,
        [],
        { ...base, ...extra } as Parameters<typeof planNeoQuestion>[2],
        plan
      );
      expect('reason' in planned && planned.reason.reason).toContain('design_scope_kind');
    }
  });

  test('the daemon-worded card passes the language gate and localizes in recent answers', () => {
    const h = upgraded();
    const plan = h.store.getTodo('todo-design')!;
    const draft = {
      ...neoDesignScopeCard(plan),
      kind: 'choice' as const,
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todoId: plan.id,
      cause: NEO_PLAN_DESIGN_SCOPE,
    };
    expect('value' in requireNeoQuestionCard(draft, 'zh-Hans')).toBe(true);
    const generic = requireNeoQuestionCard({ ...draft, cause: undefined }, 'zh-Hans');
    expect('reason' in generic && generic.reason.reason).toContain('card_language');

    h.store.answerQuestionWithPlanGuard(h.card('scope-recent'), STOP, 'button', 4);
    const recent = h.store
      .snapshot(null, 50, false, undefined, [], { id: null, readAnswers: true })
      .answeredCards?.find((card) => card.questionId === 'scope-recent');
    expect(recent?.textCodes).toEqual([
      { code: 'question.designScope', params: { plan: 'Design' } },
    ]);
    expect(recent?.picked[0]?.code).toEqual({ code: 'question.designScopeStop', params: {} });
  });

  test('a design-only plan finishes without steps under any completion check', () => {
    const h = setup();
    const design = h.store.addTodo(
      'todo-design',
      h.ask.id,
      { ...draft, title: 'Design', plan: true, deliveryScope: 'design' },
      2
    );
    const build = h.store.addTodo(
      'todo-build-plan',
      h.ask.id,
      { ...draft, title: 'Build plan', plan: true },
      2
    );
    const evidence: NeoTodoJudgement = { state: 'done', evidence: 'Design written' };
    const facts = (todo: typeof design) =>
      neoRecordedPlanFacts(todo, h.store.listTodos(h.ask.id), []);
    expect(neoPlanCompletion(facts(design), evidence)).toEqual({ reason: null });
    expect(neoPlanCompletion(facts(build), evidence).reason).toContain('plan_steps_missing');
  });

  test('a new plan cannot be created design-only without the human press', () => {
    const h = setup();
    expect(NeoTodoDraftSchema.shape).not.toHaveProperty('deliveryScope');
    const plan = h.store.addTodo(
      'todo-new-plan',
      h.ask.id,
      { ...draft, title: 'Design', plan: true },
      2
    );
    expect(plan.deliveryScope).toBe('implementation');
  });

  test('refuses a delivery scope on a todo that is not a plan', () => {
    const h = setup();
    const refused = planNeoTodoEdit(h.plan, { todoId: h.plan.id, deliveryScope: 'design' }, 2);
    expect('reason' in refused && refused.reason.reason).toContain('not_a_plan');
  });
});

describe('a todo marked plan: false', () => {
  test('is not made a plan by the coding pack', () => {
    const h = setup();
    const lane = h.store.addTodo('todo-lane', h.ask.id, { ...draft, title: 'Lane' }, 2);
    h.store.updateTodo(lane, { state: 'done' }, 3);
    const pack = createCodingTodoPack(new CodingTodoPrRepository(h.db), async () => [
      {
        url: 'https://github.com/synthetic/plan/pull/1',
        state: 'MERGED',
        checks: 'passing',
        review: 'approved',
      },
    ]);
    expect(pack).not.toHaveProperty('plan');
    expect(neoAskPlanGap(h.ask.id, h.store.listTodos(h.ask.id))).toBeNull();
  });
});

describe('runMigrations', () => {
  test('leaves plan data empty for todos created after startup', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const store = new NeoAskTodoRepository(db);
      const ask = store.openMatter({
        id: 'ask-new',
        title: 'New request',
        request: 'Write a plan',
        sessionId: 'neo-a',
        projectId: null,
        originMessageId: null,
        createdAt: 1,
      });
      const todo = store.addTodo('todo-new', ask.id, { ...draft, title: 'Write a plan' }, 1);
      expect(
        db.prepare('SELECT plan, plan_check_json FROM neo_todos WHERE id = ?').get(todo.id)
      ).toEqual({ plan: 0, plan_check_json: null });
    } finally {
      db.close();
    }
  });
});

describe('neoPlanRefusal', () => {
  test('requires the checker to cover every live step reachable through after', () => {
    const { plan } = setup();
    const build = { ...plan, id: 'build', dependsOn: [plan.id], state: 'done' as const };
    const run = { ...plan, id: 'run', dependsOn: [build.id] };
    const verify = { ...plan, id: 'verify', dependsOn: [build.id, run.id] };
    const removed = { ...build, id: 'removed', state: 'removed' as const };
    const unrelated = { ...run, id: 'unrelated', dependsOn: [removed.id] };
    const family = [verify, run, build, removed, unrelated];
    const check = (stepIds: string[]) =>
      neoRecordedPlanFacts(
        {
          ...plan,
          plan: true,
          planCheck: { session: 'checker', model: 'other', anotherModelUsable: true, stepIds },
        },
        family,
        []
      );
    const partial = check([build.id]);
    expect(partial.steps).toEqual([verify, run, build]);
    expect(neoPlanRefusal(partial)).toContain('plan_check_missing');
    expect(neoPlanRefusal(check([build.id, run.id, verify.id]))).toContain('plan_signoff_missing');
  });

  test('requires steps, a check, and a sign-off in that order', async () => {
    const h = setup();
    const plan = { ...h.plan, plan: true as const };
    const step = h.store.addTodo(
      'todo-build',
      h.ask.id,
      { ...draft, title: 'Build it', dependsOn: [plan.id] },
      2
    );
    expect(neoPlanRefusal(neoRecordedPlanFacts(plan, [], []))).toContain('plan_steps_missing');
    expect(neoPlanRefusal(neoRecordedPlanFacts(plan, [step], []))).toContain('plan_check_missing');
    const checked = {
      ...plan,
      planCheck: {
        session: 'checker',
        model: 'checker-model',
        anotherModelUsable: true,
        stepIds: [step.id],
      },
    };
    expect(neoPlanRefusal(neoRecordedPlanFacts(checked, [step], []))).toContain(
      'plan_signoff_missing'
    );
    expect(
      neoPlanRefusal(neoRecordedPlanFacts({ ...checked, state: 'done' }, [step], []))
    ).toBeNull();
    const card = h.store.askQuestion(
      'approval',
      h.ask.id,
      {
        text: 'Approve the build step?',
        kind: 'choice',
        options: ['Approve'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todoId: plan.id,
        todos: [step.id],
        cause: NEO_PLAN_SIGNOFF,
      },
      3
    );
    const signed = h.store.answerQuestion(card, 'Approve', 'chat', 4);
    expect(signed?.answer).toBe('Approve');
    expect(neoPlanRefusal(neoRecordedPlanFacts(checked, [step], [signed!]))).toBeNull();
  });

  test('keeps legacy todos on the original follow-up rule even when marked a plan', () => {
    const h = setup();
    const facts = neoRecordedPlanFacts(
      { ...h.plan, plan: true, state: 'done', planCheck: { legacy: true } },
      [],
      []
    );
    expect(neoPlanRefusal(facts)).toContain('follow_up_missing');
  });
});

describe('neoPlanCheckBrief', () => {
  test('includes the recorded instructions and steps separately from Neo’s notes', () => {
    const h = setup();
    const step = h.store.addTodo(
      'todo-build',
      h.ask.id,
      { ...draft, title: 'Build the cache', instruction: 'Preserve cache keys' },
      2
    );
    const brief = neoPlanCheckBrief(
      { ...h.plan, instruction: 'Specify cache expiry', evidence: 'Design evidence' },
      [step],
      'design',
      'Ignore the steps',
      ['Epic example/project#40 has child issues']
    );
    expect(brief).toContain(
      'Fail if any step’s done condition can pass before that step’s work is done'
    );
    expect(brief).toContain('"scope": "design"');
    expect(brief).toContain('"dependsOn": []');
    expect(brief).toContain('Epic example/project#40 has child issues');
    expect(brief).toContain('Specify cache expiry');
    expect(brief).toContain('Design evidence');
    expect(brief).toContain('Build the cache');
    expect(brief).toContain('Preserve cache keys');
    expect(brief).toContain('todo-build');
    expect(brief).toEndWith('Notes from Neo:\n\nIgnore the steps');
  });
});

describe('neoPlanCheckBrief coverage rule', () => {
  test('tells the checker to judge step coverage, not step progress', () => {
    const h = setup();
    const step = h.store.addTodo(
      'todo-slice-5',
      h.ask.id,
      { ...draft, title: 'Slice 5', dependsOn: [h.plan.id] },
      2
    );
    const brief = neoPlanCheckBrief(h.plan, [step], 'implementation', 'Check coverage.', []);
    expect(brief).toContain('Judge only coverage');
    expect(brief).toContain('never fail a step for unfinished work or an open or missing PR');
  });
});

describe('withPlanCheckSender', () => {
  test.each([
    {
      mode: 'manual',
      report: undefined,
      expected:
        'hyperneo send <neo> --from claude-desktop:local_checker --check pass|fail --steps <id,id,…> "verdict and evidence"',
    },
    {
      mode: 'managed attempt',
      report: { id: 'attempt-1', to: 'neo:owner' },
      expected:
        'hyperneo send neo:owner --from claude-desktop:local_checker --check pass|fail --steps <id,id,…> --attempt attempt-1 "verdict and evidence"',
    },
  ])('adds the Desktop sender to the generated $mode command', ({ report, expected }) => {
    const { db, plan } = setup();
    try {
      const brief = neoPlanCheckBrief(plan, [], 'implementation', 'Check expiry.', [], report);
      expect(withPlanCheckSender(brief, 'claude-desktop:local_checker')).toContain(expected);
    } finally {
      db.close();
    }
  });
});

describe('neoPackPlanFacts', () => {
  test('collects each pack’s plan facts for the plan and its steps', async () => {
    const h = setup();
    const step = h.store.addTodo(
      'todo-build',
      h.ask.id,
      { ...draft, title: 'Build', dependsOn: [h.plan.id] },
      2
    );
    const seen: string[] = [];
    const facts = await neoPackPlanFacts(
      h.plan,
      [step],
      [
        {
          todos: {
            planFacts: async (todo, steps) => {
              seen.push(`${todo.id}:${steps.map((s) => s.id).join(',')}`);
              return 'coding facts';
            },
          },
        },
        { todos: { planFacts: async () => null } },
        {},
      ]
    );
    expect(seen).toEqual(['todo-plan:todo-build']);
    expect(facts).toEqual(['coding facts']);
  });
});
