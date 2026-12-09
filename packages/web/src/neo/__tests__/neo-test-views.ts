import type { NeoAskEntry, NeoTodoEntry } from '@hyperneo/shared/types/neo-ask';
import type { MatterEntry } from '../matter-client.ts';

export function testMatterOwner<T extends { askId: string }>({ askId, ...item }: T) {
  return { ...item, matterId: askId };
}

export function testMatterEntry({ ask, todos, questions, ...entry }: NeoAskEntry): MatterEntry {
  return {
    ...entry,
    matter: ask,
    todos: todos.map(testMatterOwner),
    questions: questions.map(testMatterOwner),
  };
}

export function testTodo(id: string, patch: Partial<NeoTodoEntry> = {}): NeoTodoEntry {
  return {
    id,
    desktopApps: [{ bundleId: 'com.google.Chrome', name: 'Chrome' }],
    askId: 'ask',
    position: 0,
    priority: 'normal',
    dependsOn: null,
    title: `Todo ${id}`,
    doneWhen: 'Merged',
    check: null,
    instruction: 'Do it',
    named: null,
    state: 'todo',
    reason: null,
    blockedReason: null,
    nextAction: null,
    blockedBy: null,
    replacedBy: null,
    addedAfterStart: false,
    approvedAt: null,
    approvalQuestionId: null,
    report: null,
    evidence: null,
    createdAt: 1,
    updatedAt: 1,
    startedAt: null,
    finishedAt: null,
    status: '没开始',
    link: null,
    remoteLink: null,
    ...patch,
  };
}

export function testAskEntry(
  id: string,
  title: string,
  patch: Partial<Omit<NeoAskEntry, 'ask'>> = {}
): NeoAskEntry {
  return {
    ask: {
      id,
      projectId: null,
      parentId: null,
      sessionId: 'neo',
      originMessageId: null,
      topic: null,
      title,
      request: title,
      status: 'open',
      outcome: null,
      createdAt: 1,
      updatedAt: 1,
      settledAt: null,
    },
    state: 'todo',
    todos: [],
    doneCount: 0,
    questions: [],
    ...patch,
  };
}
