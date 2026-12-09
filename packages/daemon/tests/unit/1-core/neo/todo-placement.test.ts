import type { NeoAsk, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { describe, expect, test } from 'vitest';
import {
  planNeoTodoPlacement,
  type NeoTodoPlacementFacts,
} from '../../../../src/lib/neo/todo-placement.ts';
import { proposalQuestionId } from '../../../../src/lib/neo/proposal.ts';
import { NeoMatterRepository } from '../../../../src/storage/repositories/neo-matter-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const day = 24 * 60 * 60 * 1000;
const now = 4 * day;
const request = { sessionId: 'neo', title: 'Follow up' };
type MatterFacts = NeoTodoPlacementFacts['matters'][number];

function matter(
  id: string,
  patch: Partial<NeoAsk> = {},
  facts: Partial<MatterFacts> = {}
): MatterFacts {
  return {
    ask: {
      id,
      sessionId: 'neo',
      title: id,
      projectId: 'project',
      parentId: null,
      topic: 'Topic',
      request: id,
      originMessageId: 'human-message',
      status: 'open',
      outcome: null,
      createdAt: 0,
      updatedAt: 0,
      settledAt: null,
      ...patch,
    },
    questions: [],
    consumedHumanOrigin: true,
    ...facts,
  };
}

function todo(id: string, askId = 'a', patch: Partial<NeoTodo> = {}): NeoTodo {
  return {
    id,
    askId,
    position: 0,
    title: id,
    doneWhen: 'Finished',
    check: null,
    instruction: null,
    named: null,
    state: 'todo',
    reason: null,
    blockedReason: null,
    nextAction: null,
    blockedBy: null,
    priority: 'normal',
    dependsOn: null,
    replacedBy: null,
    addedAfterStart: false,
    report: null,
    evidence: null,
    createdAt: 0,
    updatedAt: 0,
    startedAt: null,
    finishedAt: null,
    approvedAt: null,
    approvalQuestionId: null,
    ...patch,
  };
}

function finished(id: string, askId = 'a', patch: Partial<NeoTodo> = {}) {
  return todo(id, askId, { state: 'done', startedAt: 1, finishedAt: now - 2 * day, ...patch });
}

function question(patch: Partial<Omit<NeoQuestion, 'sessionId' | 'askId'>> = {}): NeoQuestion {
  return {
    id: proposalQuestionId('a'),
    askId: 'a',
    kind: 'yesno',
    text: 'Proceed?',
    options: null,
    multiple: false,
    yesLabel: null,
    noLabel: null,
    state: 'answered',
    answer: 'yes',
    answeredBy: 'button',
    createdAt: 0,
    answeredAt: 1,
    todos: [],
    retiredReason: null,
    replacedBy: null,
    ...patch,
  };
}

type Input = Partial<Parameters<typeof planNeoTodoPlacement>[0]>;
const a = matter('a');
const b = matter('b');
const foreign = matter('b', { sessionId: 'other' });
const origin = matter('origin', { originMessageId: 'todo:old' }, { consumedHumanOrigin: false });
const key = matter('key');
const old = finished('old');
const oldB = finished('old-b', 'b');
const live = todo('live');
const liveB = todo('live-b', 'b');
const afterOld = { after: ['old'] };
const named = { askId: 'a' };
const desktop = { ...afterOld, desktopApps: ['browser'] };
const research = { ...old, producesFollowUp: true } as const;
const successor = todo('successor', 'a', { position: 1, dependsOn: ['old'] });
const implementation = finished('old', 'a', { plan: true, finishedAt: now - 3 * day });

function scenario(
  input: Input,
  todos: readonly NeoTodo[],
  matters = [a],
  extra: Partial<NeoTodoPlacementFacts> = {}
) {
  return [
    { ...request, ...input },
    { matters, todos, targetedTodos: new Set<string>(), ...extra },
    now,
  ] as const;
}

const join = (matterId: string, after: string[] = []) => ({ kind: 'join', matterId, after });
const refuse = (reason: string) => ({
  kind: 'refuse',
  reason: expect.stringContaining(`${reason}:`),
});
const open = {
  kind: 'open',
  matter: expect.objectContaining({
    originMessageId: 'todo:old',
    projectId: 'project',
    topic: 'Topic',
  }),
  after: [],
};

describe('planNeoTodoPlacement', () => {
  test.each([
    ['unknown after', ['absent'], live, 'dependency_not_found'],
    ['removed after', ['live'], { ...live, state: 'removed' } as const, 'dependency_not_found'],
    ['repeated after', ['live', 'live'], live, 'duplicate_dependency'],
  ] as const)('%s', (_, after, step, reason) => {
    expect(planNeoTodoPlacement(...scenario({ after }, [step]))).toEqual(refuse(reason));
  });

  test.each([
    ['named matter', { askId: 'b' }, []],
    ['finished prerequisite', { after: ['live', 'old-b'] }, [live, oldB]],
  ] as const)('refuses a foreign %s', (_, input, steps) => {
    expect(planNeoTodoPlacement(...scenario(input, [...steps], [a, foreign]))).toEqual(
      refuse('not_owned')
    );
  });

  test.each([
    ['first step', [], [], []],
    ['add, claim, add', [], [{ ...live, state: 'doing', startedAt: now }], []],
    ['own live step', ['live'], [live], ['live']],
    ['own live step plus old step elsewhere', ['live', 'old-b'], [live, oldB], ['live']],
  ] satisfies [string, string[], NeoTodo[], string[]][])(
    'joins a named matter for %s',
    (_, after, steps, kept) => {
      expect(planNeoTodoPlacement(...scenario({ ...named, after }, steps, [a, b]))).toEqual(
        join('a', kept)
      );
    }
  );

  test.each([
    ['already has finished work', [], [old]],
    ['has live anchors in different matters', ['live', 'live-b'], [live, liveB]],
    ['only names an old step elsewhere', ['old-b'], [oldB]],
  ] satisfies [string, string[], NeoTodo[]][])(
    'refuses a named matter that %s',
    (_, after, steps) => {
      expect(planNeoTodoPlacement(...scenario({ ...named, after }, steps, [a, b]))).toEqual(
        refuse('not_in_matter')
      );
    }
  );

  test('requires a proposal with no ask or after', () => {
    expect(planNeoTodoPlacement(...scenario({}, []))).toEqual(refuse('proposal_required'));
  });

  test.each([
    ['no todos', []],
    ['an unfinished todo removed at settlement', [{ ...live, state: 'removed' }]],
  ] satisfies [string, NeoTodo[]][])(
    'refuses an explicitly named done matter with %s',
    (_, todos) => {
      const settled = matter('a', { status: 'done', settledAt: now - 1 });
      expect(planNeoTodoPlacement(...scenario(named, todos, [settled]))).toEqual(
        refuse('ask_settled')
      );
    }
  );

  test('infers one live matter and keeps only its dependencies', () => {
    expect(
      planNeoTodoPlacement(
        ...scenario({ after: ['live', 'old', 'old-b'] }, [live, old, oldB], [a, b])
      )
    ).toEqual(join('a', ['live', 'old']));
  });

  test.each([
    ['matters', ['live', 'live-b'], [live, liveB], b],
    ['projects', ['old', 'old-b'], [old, oldB], matter('b', { projectId: 'other' })],
  ] satisfies [string, string[], NeoTodo[], MatterFacts][])(
    'refuses prerequisites spanning %s',
    (scope, after, steps, other) => {
      expect(planNeoTodoPlacement(...scenario({ after }, steps, [a, other]))).toEqual(
        refuse(`after_spans_${scope}`)
      );
    }
  );

  test.each([
    ['two days ago', now - 2 * day, open],
    ['just within 24 hours', now - day + 1, join('a', ['old'])],
    ['exactly 24 hours ago', now - day, join('a', ['old'])],
    ['just outside 24 hours', now - day - 1, open],
  ] as const)('places a step finished %s', (_, finishedAt, result) => {
    expect(planNeoTodoPlacement(...scenario(afterOld, [{ ...old, finishedAt }]))).toEqual(result);
  });

  test.each([
    ['started target', 1, ['old'], open],
    ['target that never started', null, ['old'], refuse('not_authorized')],
    ['no target and no start', null, [], open],
  ] as const)('checks whether the step ran with %s', (_, startedAt, targets, result) => {
    expect(
      planNeoTodoPlacement(
        ...scenario(afterOld, [{ ...old, startedAt }], [a], { targetedTodos: new Set(targets) })
      )
    ).toEqual(result);
  });

  test('joins the open origin before considering the matter key or desktop apps', () => {
    expect(
      planNeoTodoPlacement(
        ...scenario(desktop, [old], [a, origin, key], { matterKeyMatchId: 'key' })
      )
    ).toEqual(join('origin'));
  });

  test.each(['done', 'dropped'] as const)(
    'refuses a %s origin before considering the key',
    (status) => {
      const settled = { ...origin, ask: { ...origin.ask, status } };
      expect(
        planNeoTodoPlacement(
          ...scenario(afterOld, [old], [a, settled, key], { matterKeyMatchId: 'key' })
        )
      ).toEqual(refuse('follow_up_settled'));
    }
  );

  test.each([
    ['agreed', key, join('key')],
    ['unagreed', { ...key, consumedHumanOrigin: false }, refuse('not_authorized')],
  ] as const)('checks agreement before joining a %s key match', (_, match, result) => {
    expect(
      planNeoTodoPlacement(...scenario(afterOld, [old], [a, match], { matterKeyMatchId: 'key' }))
    ).toEqual(result);
  });

  test('requires a proposal when opening for desktop apps', () => {
    expect(planNeoTodoPlacement(...scenario(desktop, [old]))).toEqual(refuse('proposal_required'));
  });

  const unagreed = { consumedHumanOrigin: false };
  const legacyPending = question({ state: 'open', answer: null, answeredBy: null });
  const humanTrack = matter('a', { originMessageId: 'neo-track:session' }, unagreed);
  test.each([
    ['dropped', matter('a', { status: 'dropped' }), refuse('not_authorized')],
    [
      'legacy proposal still unanswered',
      { ...a, questions: [legacyPending] },
      refuse('not_authorized'),
    ],
    ['legacy button yes', { ...a, ...unagreed, questions: [question()] }, open],
    ['standalone button yes', { ...a, ...unagreed, standaloneProposal: question() }, open],
    [
      'standalone chat yes',
      { ...a, ...unagreed, standaloneProposal: question({ answeredBy: 'chat' }) },
      refuse('not_authorized'),
    ],
    ['human Track', humanTrack, open],
  ] as const)('checks agreement before opening from %s', (_, source, result) => {
    expect(planNeoTodoPlacement(...scenario(afterOld, [old], [source]))).toEqual(result);
  });

  test('a goal link gives no placement authority', () => {
    const goal = matter('a', { goalId: 'goal', originMessageId: null }, unagreed);
    expect(planNeoTodoPlacement(...scenario({ after: ['live'] }, [live], [goal]))).toEqual(
      refuse('not_authorized')
    );
  });

  test('a session request gives no placement authority', () => {
    expect(
      planNeoTodoPlacement(...scenario(afterOld, [{ ...old, named: { requestFrom: 'worker' } }]))
    ).toEqual(refuse('not_authorized'));
  });

  test('joins a human-tracked matter while its step is live', () => {
    expect(planNeoTodoPlacement(...scenario({ after: ['live'] }, [live], [humanTrack]))).toEqual(
      join('a', ['live'])
    );
  });

  test.each([
    ['research with no successor', [research], a, join('a', ['old'])],
    ['research with a successor', [research, successor], a, open],
    ['implementation plan without a successor', [implementation], a, join('a', ['old'])],
    [
      'done source plan with a successor',
      [implementation, successor],
      matter('a', { sourcePlan: 'design' }),
      join('a', ['old']),
    ],
  ] satisfies [string, NeoTodo[], MatterFacts, unknown][])(
    'places a done %s',
    (_, steps, source, result) => {
      expect(planNeoTodoPlacement(...scenario(afterOld, steps, [source]))).toEqual(result);
    }
  );

  test.each(['yes', 'no'])('relay button %s grants no placement authority', (answer) => {
    const relay = question({ id: 'relay', cause: 'relay-session-proposal', answer });
    const tracked = { ...humanTrack, questions: [relay] };
    expect(planNeoTodoPlacement(...scenario(afterOld, [old], [tracked]))).toEqual(
      refuse('not_authorized')
    );
    expect(planNeoTodoPlacement(...scenario({ after: ['live'] }, [live], [tracked]))).toEqual(
      refuse('not_authorized')
    );
    expect(planNeoTodoPlacement(...scenario(named, [live], [tracked]))).toEqual(
      refuse('not_authorized')
    );
  });

  test('followers of the same steps share an origin regardless of after order', () => {
    const facts = {
      matters: [a, matter('b', { topic: 'Other topic' })],
      todos: [old, finished('older', 'b')],
      targetedTodos: new Set<string>(),
    };
    const first = planNeoTodoPlacement({ ...request, after: ['older', 'old'] }, facts, now);
    expect(first).toEqual({
      kind: 'open',
      matter: {
        sessionId: 'neo',
        originMessageId: 'todo:old',
        projectId: 'project',
        topic: 'Other topic',
        title: 'Follow up',
        request: expect.stringMatching(/older.*old/),
      },
      after: [],
    });
    expect(
      planNeoTodoPlacement(
        { ...request, after: ['old', 'older'] },
        {
          ...facts,
          matters: [...facts.matters, origin],
        },
        now
      )
    ).toEqual(join('origin'));
  });
});

describe('findMatterByOrigin', () => {
  test.each(['open', 'done', 'dropped'] as const)(
    'reads a %s matter by session and exact origin',
    async (status) => {
      const db = new Database(':memory:');
      try {
        runMigrations(db, () => {});
        createTables(db);
        const store = new NeoMatterRepository(db);
        for (const [id, sessionId, originMessageId] of [
          ['wrong-session', 'other', 'todo:step'],
          ['wrong-origin', 'neo', 'todo:other'],
          ['match', 'neo', 'todo:step'],
        ]) {
          store.openMatter({
            id,
            sessionId,
            originMessageId,
            title: id,
            request: id,
            projectId: null,
            createdAt: 1,
          });
        }
        db.prepare('UPDATE neo_matters SET status = ? WHERE id = ?').run(status, 'match');
        expect(await store.findMatterByOrigin('neo', 'todo:step')).toMatchObject({
          id: 'match',
          status,
        });
        expect(await store.findMatterByOrigin('neo', 'todo:missing')).toBeNull();
      } finally {
        db.close();
      }
    }
  );
});
