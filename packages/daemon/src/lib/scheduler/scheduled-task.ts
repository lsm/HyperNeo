import { neoDerivedId } from '../neo/derived-id.ts';

export type ScheduledTodoClaim = { scheduleId: string; jobId: string; claimToken: string };

export const scheduledMatterId = (id: string) => neoDerivedId('schedule:matter:' + id);

export const scheduledTodoId = (id: string, dueAt: number) =>
  neoDerivedId(JSON.stringify(['schedule:todo', id, dueAt]));

export function reminderTitle(note: string) {
  return Array.from(note.trim().split(/[\r\n]/, 1)[0])
    .slice(0, 60)
    .join('');
}

export const planScheduledTodo = (
  id: string,
  note: string,
  place?: { machine: string; folder: string; name: string }
) => ({
  askId: scheduledMatterId(id),
  title: reminderTitle(note),
  instruction: note,
  check: { pack: 'core', kind: 'worker_response', params: {} },
  target: { verb: 'start', adapter: 'hyperneo', place },
  after: [],
  plan: false,
});
