import type { NeoQuestionDraft } from '../../../src/storage/repositories/neo-ask-todo-repository.ts';

export const stepCardDraft = (
  todos: readonly { id: string }[],
  text = 'Go on with this step?'
): NeoQuestionDraft => ({
  text,
  kind: 'choice',
  options: ['Go on', 'Stop'],
  multiple: false,
  noLabel: null,
  yesLabel: null,
  todos: todos.map((todo) => todo.id),
});
