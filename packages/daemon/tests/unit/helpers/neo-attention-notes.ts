import {
  NEO_ATTENTION_KINDS,
  type NeoAttentionEvent,
  type NeoAttentionKind,
} from '../../../src/lib/neo/attention/decide.ts';
import { createNeoAttention, neoAttentionDelivery } from '../../../src/lib/neo/attention/tell.ts';
import { neoTodoCovered } from '../../../src/lib/neo/todo-state.ts';
import type { NeoAskTodoRepository } from '../../../src/storage/repositories/neo-ask-todo-repository.ts';
import type { Database } from '../../../src/storage/sqlite-compat.ts';

export function neoAttentionNotes(
  db: Database,
  store: NeoAskTodoRepository,
  sink: (text: string) => void = () => {},
  packKinds: readonly NeoAttentionKind[] = []
) {
  const dropped: string[] = [];
  const texts = (level?: number) =>
    (
      db.prepare("SELECT payload FROM job_queue WHERE queue = 'neo_notes'").all() as {
        payload: string;
      }[]
    )
      .map(
        ({ payload }) =>
          JSON.parse(payload) as {
            neoAttention: { level: number };
            message: { message: { content: unknown } };
          }
      )
      .filter((entry) => level === undefined || entry.neoAttention.level === level)
      .map((entry) => String(entry.message.message.content));
  const delivery = neoAttentionDelivery(db, () => 'neo');
  const hasNote = (uuid: string) =>
    !!db
      .prepare(
        "SELECT 1 FROM job_queue WHERE queue = 'neo_notes' AND json_extract(payload, '$.messageUuid') = ?"
      )
      .get(uuid);
  const tell = createNeoAttention({
    kinds: () => [...NEO_ATTENTION_KINDS, ...packKinds],
    read: ({ subject, facts }) => {
      const todo = subject.type === 'todo' ? store.getTodo(subject.id) : null;
      return {
        covered: !!todo && neoTodoCovered(todo, store.todoCards(todo)),
        latestReportAt: typeof facts.latestAt === 'number' ? facts.latestAt : null,
      };
    },
    hold: async (message, event) => {
      const alreadyHeld = hasNote(message.uuid);
      const held = await delivery.hold(message, event);
      if (!alreadyHeld && hasNote(message.uuid)) sink(message.text);
      return held;
    },
    dropped: (event, reason) => dropped.push(`${event.kind} ${event.subject.id}: ${reason}`),
  });
  return {
    tell,
    attend: (event: NeoAttentionEvent) => tell(event, Date.now()),
    dropped,
    urgent: () => texts(1),
    progress: () => texts(2),
    stuck: () => texts(3),
    told: () => texts(),
  };
}
