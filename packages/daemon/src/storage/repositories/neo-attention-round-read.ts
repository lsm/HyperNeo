import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { neoTodoCovered } from '../../lib/neo/todo-state.ts';
import { NeoAskTodoRepository } from './neo-ask-todo-repository.ts';
import { readHeldNeoNotes } from './neo-wake-queue-repository.ts';

export const heldNeoNotes = defineDbOp({
  name: 'neo.attention.heldNotes',
  mode: 'read',
  run: (db: Database, { sessionId, legacyOnly }: { sessionId: string; legacyOnly: boolean }) => {
    const store = new NeoAskTodoRepository(db);
    return readHeldNeoNotes(db, sessionId, legacyOnly).map((row) => {
      const { type, id } = row.subject;
      const todo =
        type === 'todo' || type === 'step' || type === 'request_reply' ? store.getTodo(id) : null;
      const matterId =
        type === 'ask' ? id : type === 'question' ? store.getQuestion(id)?.askId : todo?.askId;
      return {
        ...row,
        matterId,
        covered: type === 'todo' && !!todo && neoTodoCovered(todo, store.todoCards(todo)),
      };
    });
  },
});
