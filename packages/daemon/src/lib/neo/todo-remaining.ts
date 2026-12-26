import { createHash } from 'node:crypto';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../drivers/types.ts';
import { repliesByCommand } from '../messaging/session-reply.ts';
import { neoWorkerKey } from '../../storage/repositories/neo-todo-session-repository.ts';

export type NeoRemainingReport = { at: number; session: string; items: string[]; text?: string };

type NeoRemainingAsked = {
  at: number;
  key: string;
  input: string | null;
  doer: string;
  again?: true;
  id?: string;
  pending?: string;
};

export type NeoRemaining =
  | { legacy: true }
  | {
      asked?: NeoRemainingAsked;
      report?: Omit<NeoRemainingReport, 'items'> & { items?: string[] };
      bare?: number;
    };

export function planNeoRemainingRecord(
  todo: { remaining: NeoRemaining | null; doer: WorkRef | null },
  sender: { session: string; ref: WorkRef },
  report: { items: string[]; text: string },
  now: number
): NeoRemainingReport | null {
  const { doer, remaining } = todo;
  if (
    !doer ||
    (remaining && 'legacy' in remaining) ||
    doer.adapter !== sender.ref.adapter ||
    doer.id !== sender.ref.id ||
    doer.daemon !== sender.ref.daemon ||
    !report.text.trim()
  )
    return null;
  return { at: now, session: sender.session, items: report.items, text: report.text.trim() };
}

export const neoRemainingKey = (todo: Pick<NeoTodo, 'instruction' | 'doneWhen'>) =>
  createHash('sha256')
    .update(JSON.stringify([todo.instruction, todo.doneWhen]))
    .digest('hex');

export type NeoDoerDecision =
  | { kind: 'wait' }
  | { kind: 'done'; report?: string }
  | { kind: 'unsent'; reason: string }
  | { kind: 'unanswered'; reason: string; asked: NeoRemainingAsked }
  | {
      kind: 'ask' | 'continue';
      asked: { key: string; doer: string; again?: true };
      message: string;
    };

export function neoDoneByDoer(facts: {
  todo: Pick<NeoTodo, 'id' | 'instruction' | 'doneWhen'> & Partial<Pick<NeoTodo, 'blockedBy'>>;
  remaining: NeoRemaining | null;
  doer: WorkRef | null;
  input: { failure: string | null } | null;
  confirmed?: boolean;
}): NeoDoerDecision {
  const { todo, remaining, doer, input } = facts;
  const accepted = facts.confirmed || todo.blockedBy === 'worktree';
  if (!doer || (remaining && 'legacy' in remaining)) return { kind: 'done' };
  const { asked, report, bare = 0 } = remaining ?? {};
  const done = { kind: 'done' as const, ...(report?.text && { report: report.text }) };
  if (accepted) return done;
  const current = { key: neoRemainingKey(todo), doer: neoWorkerKey(doer)! };
  const byCommand = repliesByCommand(doer.adapter);
  const ask = (again?: true) => ({
    kind: 'ask' as const,
    asked: { ...current, ...(again && { again }) },
    message: `${again ? 'Your done reply had no remaining field, so it did not answer.' : 'Your check passed.'} ${
      byCommand
        ? `Reply with hyperneo send <Neo id> --remaining '${JSON.stringify({ todoId: todo.id, items: [] })}' "<text>", taking <Neo id> and any --from from your reply command below. Write any apostrophe in items as \\u0027, so it does not end the quotes. In items, list`
        : `Reply with the report tool, kind done and remaining: items. Without that tool, use message.send, kind done and remaining {todoId: ${JSON.stringify(todo.id)}, items}. In items, list`
    } what in your instruction is still not done, or [] if all of it is. In ${byCommand ? '<text>' : 'text'}, write the result for whoever does the next step, who sees nothing else of your work: what you did, what came of it with exact numbers, and the state now. Your instruction:\n\n${todo.instruction ?? ''}`,
  });
  if (!asked || asked.key !== current.key || asked.doer !== current.doer) return ask();
  if (input?.failure)
    return {
      kind: 'unsent',
      reason: `remaining_unsent: the question to its doer was not delivered (${input.failure}).`,
    };
  if (!report?.items || report.at < asked.at) {
    if (bare < asked.at)
      return asked.pending
        ? {
            kind: 'ask',
            asked: { ...current, ...(asked.again && { again: asked.again }) },
            message: asked.pending,
          }
        : { kind: 'wait' };
    if (asked.again)
      return {
        kind: 'unanswered',
        asked: { ...asked, again: undefined },
        reason:
          'remaining_unanswered: its doer twice replied done without saying what remains. Ask it again, or close the todo with a reason.',
      };
    return ask(true);
  }
  if (!report.items.length) return done;
  return {
    kind: 'continue',
    asked: current,
    message: `Not done yet. Continue with: ${report.items.join('; ')}. When you finish, reply with ${byCommand ? 'hyperneo send --remaining' : 'report or message.send, kind done and remaining'}, as before.`,
  };
}
