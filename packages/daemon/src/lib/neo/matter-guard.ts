import type { WorkRef } from '../drivers/types.ts';
import { isLocalUser } from '../operations/caller.ts';
import type { OperationCaller, OperationGuard } from '../operations/registry.ts';
import type { createNeoMatterHolds, MatterChanger } from './matter-holds.ts';
import { isNeoHelper } from './session-policy.ts';
import { sessionWorkerRef } from './worker-identity.ts';

type Holds = ReturnType<typeof createNeoMatterHolds>;
type MatterId = string | null | undefined;
type MatterLookups = {
  todo(id: string): Promise<MatterId>;
  question(id: string): Promise<MatterId>;
  input(sessionId: string, messageId: string): Promise<MatterId>;
  worker(ref: WorkRef): Promise<MatterId>;
};

function changerOf(caller: OperationCaller): MatterChanger | null {
  if (isNeoHelper(caller)) return { by: 'helper', sessionId: caller.cloneSessionId! };
  if (caller.source === 'internal' && caller.scheduledTodo) return { by: 'neo' };
  if (caller.source === 'mcp' && caller.role === 'neo')
    return { by: caller.cloneSessionId ? 'human' : 'neo' };
  return isLocalUser(caller) && (!caller.device || caller.device.kind === 'human')
    ? { by: 'human' }
    : null;
}

async function mattersNamedIn(input: unknown, caller: OperationCaller, find: MatterLookups) {
  const fields = (input ?? {}) as Record<string, unknown>;
  const id = (field: string) =>
    typeof fields[field] === 'string' ? (fields[field] as string) : undefined;
  const [todoId, questionId, messageId, sessionId] = [
    id('todoId'),
    id('questionId'),
    id('input'),
    id('sessionId'),
  ];
  const after = Array.isArray(fields.after) ? (fields.after as string[]) : [];
  const named = [
    id('matterId'),
    id('askId'),
    ...(await Promise.all([todoId, ...after].map((todo) => todo && find.todo(todo)))),
    questionId && (await find.question(questionId)),
  ].filter((matter) => !!matter);
  if (!named.length && messageId && caller.sessionId)
    named.push(await find.input(caller.sessionId, messageId));
  const ref =
    (fields.ref as WorkRef | undefined) ?? (sessionId && sessionWorkerRef(sessionId, false));
  if (!named.length && ref) named.push(await find.worker(ref));
  return [...new Set(named.filter((matter) => typeof matter === 'string'))];
}

export function createNeoMatterGuard(holds: Holds, find: MatterLookups): OperationGuard {
  const changing = new WeakSet<OperationCaller>();
  return async (operation, input, caller, run) => {
    const changer = changerOf(caller);
    const reads = operation.policy?.safetyClass === 'read';
    if (
      !changer ||
      changing.has(caller) ||
      operation.name === 'neo.helper.report' ||
      (reads && changer.by !== 'neo')
    )
      return { value: await run() };
    caller.onAnswerStage?.('lookup');
    const matters = await mattersNamedIn(input, caller, find);
    caller.onAnswerStage?.('wait');
    if (reads) {
      for (const id of matters) holds.read(id);
      return { value: await run() };
    }
    changing.add(caller);
    try {
      return await holds.change(changer, matters, run);
    } finally {
      changing.delete(caller);
    }
  };
}

export async function helperHolder(
  holds: Pick<Holds, 'holder'>,
  matterId: string,
  caller: OperationCaller,
  said: () => Promise<string[]> = async () => []
): Promise<{ heldBy?: string; helperSaid?: string[] }> {
  if (isNeoHelper(caller)) return {};
  const hold = holds.holder(matterId);
  const helperSaid = await said();
  return {
    ...(hold?.by === 'helper' && {
      heldBy: `The helper has had this since ${new Date(hold.since).toISOString()}.`,
    }),
    ...(helperSaid.length && { helperSaid }),
  };
}
