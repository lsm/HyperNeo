import type { NeoAskEntry, NeoTodoEntry } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskHistoryPage } from '@hyperneo/shared/types/neo-snapshot';
import type { NeoDoneTodosPage } from './neo-asks.ts';

type MatterOwned<T extends { askId: string }> = Omit<T, 'askId'> & { matterId: string };

export type MatterEntry = Omit<NeoAskEntry, 'ask' | 'todos' | 'questions'> & {
  matter: NeoAskEntry['ask'];
  todos: MatterOwned<NeoTodoEntry>[];
  questions: MatterOwned<NeoAskEntry['questions'][number]>[];
};

export type MatterHistoryPage = Omit<NeoAskHistoryPage, 'entries'> & { entries: MatterEntry[] };
export type MatterDoneTodosPage =
  | (Omit<Extract<NeoDoneTodosPage, { ok: true }>, 'todos'> & {
      todos: MatterOwned<NeoTodoEntry>[];
    })
  | Extract<NeoDoneTodosPage, { ok: false }>;

export function fromMatterOwner<T extends { matterId: string }>({ matterId, ...item }: T) {
  return { ...item, askId: matterId };
}

export function fromMatterEntry({ matter, todos, questions, ...entry }: MatterEntry): NeoAskEntry {
  return {
    ...entry,
    ask: matter,
    todos: todos.map(fromMatterOwner),
    questions: questions.map(fromMatterOwner),
  };
}
