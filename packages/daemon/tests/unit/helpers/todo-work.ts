export const todoWork = {
  named: { workKind: 'general' },
  estimate: { steps: 1, by: 'neo' },
} as const;

function withTodoWork(input: unknown) {
  const draft = input as { named?: Record<string, unknown> | null };
  return { ...todoWork, ...draft, named: { ...todoWork.named, ...draft.named } };
}

export function withTodoOperationWork(name: string, input: unknown): unknown {
  if (name === 'neo.todo.add') return { goal: false, ...withTodoWork(input) };
  if (name === 'neo.matter.propose') {
    const proposal = input as { todos?: unknown[] };
    return { goal: false, ...proposal, todos: proposal.todos?.map(withTodoWork) };
  }
  return input;
}
