import { describe, expect, test } from 'vitest';
import { decidePlanCheck } from '../../../../src/lib/neo/todo-follow-up.ts';

const checker = { adapter: 'hyperneo', id: 'checker' };
const author = { adapter: 'hyperneo', id: 'author' };
const stepIds = ['build', 'verify'];
const delivery = { todoId: 'plan', model: 'checker-model', stepIds };
const facts = {
  delivery,
  todo: { projectId: null },
  doer: { ref: author, model: 'author-model' },
  sender: checker.id,
  ref: checker,
  stepIds,
  anotherModelUsable: true,
};

describe('decidePlanCheck', () => {
  test.each<[string, Partial<Parameters<typeof decidePlanCheck>[0]>, string]>([
    ['no recorded checker delivery', { delivery: null, todo: null }, 'no_check_delivery'],
    [
      'a closed todo with an unknown checker model',
      { todo: null, delivery: { ...delivery, model: null } },
      'todo_gone',
    ],
    [
      'neither model was recorded',
      { delivery: { ...delivery, model: null }, doer: { ref: author } },
      'checker_model_unknown',
    ],
    [
      'an unknown author model with the wrong steps',
      { doer: { ref: author }, stepIds: ['wrong'] },
      'doer_model_unknown',
    ],
    ['a missing step', { stepIds: ['build'] }, 'steps_differ: expected build, verify'],
    ['duplicate steps', { stepIds: ['build', 'build'] }, 'steps_differ: expected build, verify'],
    [
      'an author checking their own work',
      { doer: { ref: checker, model: delivery.model } },
      'checker_is_doer',
    ],
    [
      'the same model with a usable alternative',
      { doer: { ref: author, model: delivery.model } },
      'same_model_as_doer',
    ],
  ])('refuses %s', (_label, changes, reason) => {
    expect(decidePlanCheck({ ...facts, ...changes })).toEqual({
      reason: { kind: 'rejected', reason },
    });
  });

  test.each<[string, Partial<Parameters<typeof decidePlanCheck>[0]>]>([
    ['a checker with no recorded author', { doer: null }],
    [
      'the same model with no usable alternative',
      { doer: { ref: author, model: delivery.model }, anotherModelUsable: false },
    ],
    [
      'the same session ID on a different daemon',
      { doer: { ref: { ...checker, daemon: 'other-daemon' }, model: 'author-model' } },
    ],
  ])('records reordered step IDs from %s', (_label, changes) => {
    const reversed = [...stepIds].reverse();
    expect(decidePlanCheck({ ...facts, ...changes, stepIds: reversed })).toEqual({
      value: {
        todoId: delivery.todoId,
        check: {
          session: checker.id,
          model: delivery.model,
          stepIds: reversed,
          anotherModelUsable: changes.anotherModelUsable ?? true,
        },
      },
    });
  });
});
