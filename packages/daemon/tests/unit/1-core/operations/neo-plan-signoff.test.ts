import { describe, expect, test } from 'vitest';
import type { NeoPlanAttempt, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  NEO_PLAN_SIGNOFF,
  neoPlanConsent,
  neoPlanFrozen,
  neoPlanSigned,
  neoPlanSubject,
  planNeoSignoffCard,
  signoffReviewOutdated,
} from '../../../../src/lib/neo/todo-follow-up.ts';
import { neoSystemCardCodes } from '../../../../src/lib/neo/system-cards.ts';
import { previewNeoAnsweredCard } from '../../../../src/lib/neo/answered-cards.ts';
import { codingSignoffReview } from '../../../../src/lib/neo/packs/coding/signoff-review.ts';

const step: NeoTodo = {
  id: 'step',
  askId: 'ask',
  position: 1,
  title: 'Build expiry',
  instruction: 'Preserve keys',
  doneWhen: 'Keys expire',
  state: 'todo',
  dependsOn: ['plan'],
  check: null,
  named: null,
  reason: null,
  blockedReason: null,
  nextAction: null,
  blockedBy: null,
  priority: 'normal',
  replacedBy: null,
  addedAfterStart: false,
  report: null,
  evidence: null,
  createdAt: 0,
  updatedAt: 0,
  startedAt: null,
  finishedAt: null,
  approvedAt: 0,
  approvalQuestionId: null,
};

const plan: NeoTodo = {
  ...step,
  position: 0,
  id: 'plan',
  askId: 'ask',
  title: 'Design expiry',
  instruction: 'Design expiry',
  doneWhen: 'The design merges',
  state: 'todo',
  plan: true,
  deliveryScope: 'implementation',
  dependsOn: [],
  check: null,
};

const revision = 'revision-a';
const subject = neoPlanSubject(plan, [step], revision)!;
const attempt: NeoPlanAttempt = {
  id: 'attempt',
  key: subject,
  outcome: 'pass',
  at: 2,
  n: 1,
  startedAt: 1,
  notes: null,
};
const card = {
  id: 'card',
  askId: 'ask',
  todoId: plan.id,
  cause: NEO_PLAN_SIGNOFF,
  subject: { ...subject, attempt: attempt.id },
  todos: [step.id],
  state: 'answered',
  kind: 'choice',
  options: ['Sign'],
  answer: 'Sign',
  answeredBy: 'button',
} as NeoQuestion;
const facts = {
  plan: true,
  todo: { ...plan, planCheck: { attempt } },
  steps: [step],
  cards: [card],
};

describe('neoPlanConsent', () => {
  test('holds until the checked revision and steps receive a button signature', () => {
    expect(neoPlanConsent(facts, revision)).toBe(true);
    expect(neoPlanConsent({ ...facts, cards: [{ ...card, state: 'open' }] }, revision)).toBe(false);
    expect(neoPlanConsent({ ...facts, cards: [{ ...card, answeredBy: 'chat' }] }, revision)).toBe(
      false
    );
    expect(neoPlanConsent({ ...facts, cards: [{ ...card, subject: undefined }] }, revision)).toBe(
      false
    );
    expect(neoPlanConsent(facts, 'revision-b')).toBe(false);
    expect(
      neoPlanConsent({ ...facts, steps: [{ ...step, instruction: 'Replace keys' }] }, revision)
    ).toBe(false);
    expect(neoPlanConsent({ ...facts, todo: { ...facts.todo, state: 'removed' } }, revision)).toBe(
      false
    );
    expect(
      neoPlanConsent(
        { ...facts, todo: { ...plan, planCheck: { attempt: { ...attempt, outcome: 'fail' } } } },
        revision
      )
    ).toBe(false);
  });

  test('design-only consent covers no steps and needs no check', () => {
    const todo = { ...plan, deliveryScope: 'design' as const };
    const design = {
      ...facts,
      todo,
      steps: [],
      cards: [{ ...card, todos: [], subject: neoPlanSubject(todo, [], revision)! }],
    };
    expect(neoPlanConsent(design, revision)).toBe(true);
    expect(neoPlanConsent({ ...design, steps: [step] }, revision)).toBe(false);
    expect(neoPlanConsent({ ...design, todo: plan }, revision)).toBe(false);
  });
});

describe('neoPlanSigned', () => {
  test('finds the signature at the merged revision even after a different check replaces it', () => {
    const todo = {
      ...plan,
      planCheck: { attempt: { ...attempt, key: { ...subject, revision: 'revision-b' } } },
    };
    expect(neoPlanConsent({ ...facts, todo }, revision)).toBe(false);
    expect(neoPlanSigned({ ...facts, todo }, revision)).toBe(true);
    expect(neoPlanSigned({ ...facts, todo }, 'revision-b')).toBe(false);
  });
});

describe('neoPlanFrozen', () => {
  const attached = { ...step, id: 'another' };
  const detached = { ...attached, dependsOn: [] };
  const edit = { ...step, title: 'Change expiry' };
  const remove = { ...step, state: 'removed' as const };
  const removePlan = { ...plan, state: 'removed' as const };
  const done = { ...plan, state: 'done' as const };
  const ref = 'plan_step_signed';

  test('refuses edits, adds, attachments and removals while the plan is active', () => {
    for (const after of [
      [plan, edit],
      [plan, step, attached],
      [plan, remove],
      [removePlan, step],
    ]) {
      expect(neoPlanFrozen([plan, step], after, [card])).toContain(ref);
    }
    expect(neoPlanFrozen([plan, step, detached], [plan, step, attached], [card])).toContain(ref);
    expect(neoPlanFrozen([plan, step], [plan, edit], [{ ...card, state: 'open' }])).toBeNull();
  });

  test('freezes signed indirect steps without claiming later follow-ups after completion', () => {
    const verify = { ...step, id: 'verify', dependsOn: [step.id] };
    const signed = { ...card, todos: [step.id, verify.id] };
    const changed = { ...verify, title: 'Different work' };
    expect(neoPlanFrozen([plan, step], [plan, step, verify], [card])).toContain(ref);
    expect(neoPlanFrozen([done, step], [done, step, verify], [card])).toBeNull();
    expect(neoPlanFrozen([done, step, verify], [done, step, changed], [signed])).toContain(ref);
    expect(neoPlanFrozen([done, step, verify], [done, remove, verify], [signed])).toBeNull();
    expect(neoPlanFrozen([done, remove, verify], [done, remove, changed], [signed])).toContain(ref);
  });

  test('allows adding implementation after a finished plan signed for design only', () => {
    const design = { ...done, deliveryScope: 'design' as const };
    expect(neoPlanFrozen([design], [design, step], [{ ...card, todos: [] }])).toBeNull();
    const implementation = { ...attached, named: { workKind: 'operate' } };
    expect(neoPlanFrozen([done, step], [done, step, implementation], [card])).toBeNull();
    expect(neoPlanFrozen([done, step], [done, edit, implementation], [card])).toContain(ref);
  });

  test('allows removing or restoring unchanged steps after completion and releases the freeze when the plan fails', () => {
    expect(neoPlanFrozen([done, step], [done, remove], [card])).toBeNull();
    expect(neoPlanFrozen([done, step], [done, edit], [card])).toContain(ref);
    expect(neoPlanFrozen([done, step], [done, step, attached], [card])).toContain(ref);
    expect(neoPlanFrozen([done, step, detached], [done, step, attached], [card])).toContain(ref);
    expect(neoPlanFrozen([done, remove], [done, step], [card])).toBeNull();
    expect(neoPlanFrozen([done, remove], [done, edit], [card])).toContain(ref);
    expect(neoPlanFrozen([done, step], [done, { ...step, dependsOn: [] }], [card])).toContain(ref);
    const failed = { ...plan, state: 'blocked' as const, blockedBy: 'failure' as const };
    expect(neoPlanFrozen([failed, step], [failed, edit], [card])).toBeNull();
  });
});

describe('planNeoSignoffCard', () => {
  const policy = {
    kind: 'planSignoff' as const,
    retireWhen: { pack: 'coding', kind: 'pr_merged', params: { head: revision } },
    artifacts: [
      {
        daemonId: 'daemon',
        artifactId: 'file',
        kind: 'markdown' as const,
        title: 'design.md',
        byteLength: 800,
      },
    ],
    design: '[Read the design](https://example.org/design)',
  };
  const unsigned = { ...facts, subject, cards: [] };

  test('does not repost a declined sign-off for the same plan or count it as consent', () => {
    const removed = {
      ...card,
      state: 'retired' as const,
      answer: null,
      answeredBy: null,
      retiredReason: 'The human declined to answer: Discard requested from the card',
    };
    const declined = { ...unsigned, cards: [removed] };
    expect(planNeoSignoffCard(declined, policy, false)).toBeNull();
    expect(neoPlanConsent(declined, revision)).toBe(false);
    const prior = { ...removed, subject: { ...subject, revision: 'prior' } };
    expect(planNeoSignoffCard({ ...unsigned, cards: [prior] }, policy, false)).toBeTruthy();
    const stale = { ...removed, retiredReason: 'Plan changed' };
    expect(planNeoSignoffCard({ ...unsigned, cards: [stale] }, policy, false)).toBeTruthy();
  });

  test('describes the checked work and offers one button', () => {
    const draft = planNeoSignoffCard(unsigned, policy, false);
    expect(draft).toMatchObject({
      todos: [step.id],
      options: ['Sign'],
      retireWhen: policy.retireWhen,
      artifacts: policy.artifacts,
      subject: { ...subject, attempt: attempt.id },
    });
    expect(draft?.text).toBe('Sign to merge the design. The steps start after it merges.');
    const shown = {
      cause: NEO_PLAN_SIGNOFF,
      todoId: plan.id,
      todos: [step.id],
      text: draft?.text ?? '',
      options: ['Sign'],
      subject: draft?.subject,
    };
    expect(neoSystemCardCodes(shown, [plan, step] as NeoTodo[])).toEqual({
      textCodes: [{ code: 'question.planSignoff', params: { steps: '' } }],
      optionCodes: [{ code: 'question.planSign', params: {} }],
    });
    expect(neoSystemCardCodes({ ...shown, subject }, [plan, step] as NeoTodo[])).toEqual({
      optionCodes: [{ code: 'question.planSign', params: {} }],
    });
    const manual = planNeoSignoffCard(unsigned, policy, true)!;
    expect(
      neoSystemCardCodes({ ...shown, subject: manual.subject }, [plan, step] as NeoTodo[]).textCodes
    ).toEqual([{ code: 'question.planSignoffManual', params: { steps: '' } }]);
    const answered = previewNeoAnsweredCard(
      {
        ...shown,
        id: 'q1',
        askId: 'a1',
        yesLabel: null,
        noLabel: null,
        answer: 'Sign',
        kind: 'choice',
        answeredAt: 1,
        answeredBy: 'button',
      },
      [plan, step] as NeoTodo[]
    );
    expect(answered.text).toBe('Sign to merge the design. The steps start after it merges.');
    expect(answered.textCodes).toEqual([{ code: 'question.planSignoff', params: { steps: '' } }]);
    expect(answered.picked).toEqual([
      { value: 'Sign', index: 1, code: { code: 'question.planSign', params: {} } },
    ]);
    expect(planNeoSignoffCard(unsigned, policy, true)?.text).toMatch(
      /^Sign, then merge the design pull request\./
    );
    expect(draft?.document).toContain(
      '## Build expiry\n\nPreserve keys\n\nDone when Keys expire\n\nCheck none\n\nAfter Design expiry'
    );
    expect(draft?.document).toContain(policy.design);
    expect(planNeoSignoffCard({ ...unsigned, cards: [card] }, policy, false)).toBeNull();
    expect(planNeoSignoffCard({ ...unsigned, todo: plan }, policy, false)).toBeNull();
  });

  test.each(['open', 'answered'] as const)('posts despite a legacy %s card', (state) => {
    const legacy = { ...card, state, subject: undefined };
    expect(planNeoSignoffCard({ ...unsigned, cards: [legacy] }, policy, false)?.subject).toEqual({
      ...subject,
      attempt: attempt.id,
      manual: false,
    });
  });

  test('prompts for a manual merge and omits implementation for a design-only plan', () => {
    const todo = { ...plan, deliveryScope: 'design' as const };
    const design = { ...unsigned, todo, steps: [], subject: neoPlanSubject(todo, [], revision) };
    expect(planNeoSignoffCard(design, policy, true)).toMatchObject({
      text: 'Sign, then merge the design pull request. The matter still needs an implementation todo.',
      options: ['Sign'],
      todos: [],
      document: policy.design,
      artifacts: policy.artifacts,
      subject: design.subject,
    });
  });
});

describe('codingSignoffReview', () => {
  const head = 'a'.repeat(40);
  const author = 'Agent: claude-opus-5-5 (effort: high) via Claude';
  const merge = {
    ok: true as const,
    head,
    body: `Design.\n\n${author}`,
    state: 'OPEN',
    draft: false,
    mergeable: 'MERGEABLE',
    passingCommitStatus: true,
    requiredCi: { head, green: true, count: 12 },
    threads: { head, unresolved: 0 },
    reviews: [
      { login: 'review-bot[bot]', type: 'Bot', head: 'b'.repeat(40), state: 'CHANGES_REQUESTED' },
      {
        login: 'review-bot[bot]',
        type: 'Bot',
        head,
        state: 'APPROVED',
        body: 'Approved.\n\nEngine `claude-code` (glm-5.3) · Reviewed commit `aaaaaaa`',
      },
      { login: 'someone', type: 'User', head, state: 'CHANGES_REQUESTED' },
    ],
    files: null,
    labels: null,
  };
  const review = (verdict: 'pass' | 'fail', model: string, at = head) => ({
    url: 'https://github.com/o/r/pull/7',
    head: at,
    stage: 'review' as const,
    actor: { kind: 'agent' as const, id: 'r', model, harness: 'Codex' },
    verdict,
    acceptanceContract: 'design',
    evidence: ['read'],
  });

  test('states the bot verdict with its engine, no cross-model review and CI on this head', () => {
    const line = codingSignoffReview(merge, { reviewBot: 'review-bot' });
    expect(line.status).toBe(
      ' Review bot review-bot approved this commit (claude-code, glm-5.3); no cross-model review on this commit; required checks pass (12).'
    );
    const text = planNeoSignoffCard(
      { ...facts, subject, cards: [] },
      {
        kind: 'planSignoff',
        retireWhen: { pack: 'coding', kind: 'pr_merged', params: { head: revision } },
        design: '[Read the design](https://example.org/design)',
      },
      false,
      line
    );
    expect(text?.text).toBe(
      'Sign to merge the design. The steps start after it merges. Review bot review-bot approved this commit (claude-code, glm-5.3); no cross-model review on this commit; required checks pass (12).'
    );
    const shown = {
      cause: NEO_PLAN_SIGNOFF,
      todoId: plan.id,
      todos: [step.id],
      text: text?.text ?? '',
      options: ['Sign'],
      subject: text?.subject,
    };
    expect(neoSystemCardCodes(shown, [plan, step] as NeoTodo[]).textCodes).toEqual([
      { code: 'question.planSignoff', params: { steps: '' } },
      ...line.statusCodes,
    ]);
  });

  test('replaces an open card only when its displayed review facts changed', () => {
    const line = codingSignoffReview(merge, { reviewBot: 'review-bot' });
    const changed = codingSignoffReview(
      { ...merge, requiredCi: { head, green: false, count: 12 } },
      { reviewBot: 'review-bot' }
    );
    const policy = {
      kind: 'planSignoff' as const,
      retireWhen: { pack: 'coding', kind: 'pr_merged', params: { head: revision } },
      design: 'design',
    };
    const open = {
      ...card,
      state: 'open' as const,
      answer: null,
      answeredBy: null,
      subject: { ...card.subject, review: line.statusCodes },
    } as NeoQuestion;
    const current = { ...facts, subject, cards: [open] };
    expect(planNeoSignoffCard(current, policy, false, line)).toBeNull();
    expect(planNeoSignoffCard(current, policy, false, changed)?.text).toContain(
      'required checks are not green (12).'
    );
    expect(signoffReviewOutdated(open, null)).toBe(true);
    expect(signoffReviewOutdated(open, undefined)).toBe(false);
    expect(signoffReviewOutdated({ ...open, state: 'answered' }, changed)).toBe(false);
  });

  test('reports a recorded review without claiming independence when the author is unknown', () => {
    const line = codingSignoffReview(
      { ...merge, body: 'Design.', stageFacts: [review('fail', 'gpt-6.3-terra')] },
      { reviewBot: 'review-bot' }
    );
    expect(line.status).toContain('; review by gpt-6.3-terra failed, cross-model unknown; ');
  });

  test('names a cross-model review on this head and never claims what was not read', () => {
    const line = codingSignoffReview(
      {
        ...merge,
        reviews: [],
        requiredCi: { head, green: true, count: 0 },
        stageFacts: [
          review('pass', 'gpt-6.3-terra', 'c'.repeat(40)),
          review('pass', 'claude-opus-5-5'),
          review('fail', 'gpt-6.3-terra'),
        ],
      },
      { reviewBot: 'review-bot' }
    );
    expect(line.status).toBe(
      ' No review bot verdict on this commit; cross-model review by gpt-6.3-terra failed; no required checks.'
    );
    expect(
      codingSignoffReview(
        { ...merge, requiredCi: { head: 'c'.repeat(40), green: true, count: 3 } },
        {}
      ).statusCodes.map(({ code }) => code)
    ).toEqual([
      'question.planSignoffBotNone',
      'question.planSignoffCrossNone',
      'question.planSignoffCiNotGreen',
    ]);
  });
});
