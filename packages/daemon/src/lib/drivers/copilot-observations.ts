import { createHash } from 'node:crypto';
import type { SessionEvent } from '@github/copilot-sdk';
import { z } from 'zod';
import { readCopilotHistory, type CopilotJournalEvent } from './copilot-history.ts';
import { projectCopilotEvent } from './copilot-worker.ts';
import { recentWorkInputs, workInput, TURN_REPLIES } from './work-messages.ts';
import { readTurnUrls } from '../../storage/hyperneo-turn-facts-read.ts';
import { reject } from './work-operations.ts';
import type { WorkInput, WorkDetail, WorkTurnFact, WorkTurnQuestion, Result } from './types.ts';

type State = Parameters<typeof projectCopilotEvent>[0];
const TurnPosition = z.object({
  seq: z.number().int().nonnegative(),
  consumed: z.number().int().nonnegative(),
  anchor: z.string().optional(),
});

function readTurnPosition(cursor: string) {
  try {
    const parsed = TurnPosition.safeParse(JSON.parse(cursor));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

type Prompt = { turnQuestion: WorkTurnQuestion; waitingFor?: string };
const AskUser = z.object({
  question: z.string().trim().min(1),
  choices: z.array(z.string()).optional(),
});
const PermissionPrompt = z.object({ intention: z.string().trim().min(1) });

function projectPrompt(event: CopilotJournalEvent) {
  if (event.checkpoint) return;
  const { type, data } = event;
  if (
    (type === 'session.idle' && data.aborted) ||
    ['abort', 'session.error', 'session.shutdown', 'session.resume'].includes(type)
  )
    return { clear: true };
  if (type === 'tool.execution_complete' && data.toolCallId)
    return { remove: `ask:${data.toolCallId}` };
  if (type === 'permission.completed' && data.requestId)
    return { remove: `permission:${data.requestId}` };
  const at = Date.parse(event.timestamp);
  if (type === 'tool.execution_start' && data.toolName === 'ask_user' && data.toolCallId) {
    const parsed = AskUser.safeParse(data.arguments);
    if (parsed.success)
      return {
        prompt: {
          turnQuestion: {
            id: `ask:${data.toolCallId}`,
            at,
            text: parsed.data.question,
            actions: parsed.data.choices ?? [],
            answerInApp: true,
          },
        } satisfies Prompt,
      };
  }
  if (type === 'permission.requested' && data.requestId && !data.resolvedByHook) {
    const parsed = PermissionPrompt.safeParse(data.promptRequest ?? data.permissionRequest);
    const waitingFor = parsed.success ? parsed.data.intention.slice(0, 200) : 'tool approval';
    return {
      prompt: {
        waitingFor,
        turnQuestion: {
          id: `permission:${data.requestId}`,
          at,
          text: parsed.success
            ? `Copilot approval requested: ${waitingFor}`
            : 'Review the Copilot approval request.',
          actions: [],
          answerInApp: true,
        },
      } satisfies Prompt,
    };
  }
}

export function readCopilotJournal(
  file: string,
  id: string,
  inputs: State['inputs'],
  known: (inputId: string) => boolean
) {
  const pending = new Map<string, Prompt>();
  let state: State = { status: 'queued', inputs: {} };
  readCopilotHistory(file, id, undefined, 10, 10, undefined, undefined, (event) => {
    const change = projectPrompt(event);
    if (change?.clear) pending.clear();
    if (change?.prompt) pending.set(change.prompt.turnQuestion.id, change.prompt);
    if (
      change?.remove &&
      pending.delete(change.remove) &&
      event.type === 'permission.completed' &&
      state.status === 'needs_you' &&
      !Array.from(pending.values()).some((prompt) => prompt.waitingFor)
    )
      state.status = 'running';
    if (event.type === 'permission.requested' && event.data.resolvedByHook) return;
    const inputId = event.type === 'user.message' ? event.data.messageId : undefined;
    if (
      !event.agentId &&
      inputId &&
      !Object.hasOwn(state.inputs, inputId) &&
      ['done', 'failed', 'stopped'].includes(state.status)
    )
      state.status = 'queued';
    if (!event.agentId && inputId && !Object.hasOwn(state.inputs, inputId) && known(inputId))
      state.inputs[inputId] = {
        state: 'pending',
        replyReport: '',
        replyAvailability: 'incomplete',
        human: false,
      };
    state = projectCopilotEvent(state, {
      ...event,
      id: event.id ?? event.timestamp,
      parentId: null,
    } as SessionEvent);
    const retained = Object.keys(state.inputs);
    if (retained.length > 64) delete state.inputs[retained[0]];
  });
  const observations = { ...state.inputs };
  for (const [inputId, input] of Object.entries(inputs))
    observations[inputId] = { ...observations[inputId], ...input };
  return { inputs: observations, prompt: Array.from(pending.values()).at(-1) };
}

export function readCopilotInputs(
  file: string,
  id: string,
  inputs: State['inputs'],
  known: (inputId: string) => boolean
) {
  return readCopilotJournal(file, id, inputs, known).inputs;
}

export function readCopilotTurnFacts(
  file: string,
  id: string,
  cursor?: string,
  limit = 10,
  inputs: State['inputs'] = {}
): Result<{ turns: WorkTurnFact[] }> {
  const previous = cursor ? readTurnPosition(cursor) : undefined;
  if (cursor && !previous) return reject('not_found', 'Invalid Copilot turn cursor.');
  const turns: Omit<WorkTurnFact, 'cursor'>[] = [];
  for (const [inputId, input] of Object.entries(readCopilotInputs(file, id, inputs, () => false))) {
    const { at, endedAt, outcome } = input;
    if (
      input.state !== 'observed' ||
      at === undefined ||
      endedAt === undefined ||
      !outcome ||
      !Number.isFinite(at) ||
      !Number.isFinite(endedAt) ||
      endedAt < 0
    )
      continue;
    const finalUrls = readTurnUrls([input.replyReport]);
    turns.push({
      id: inputId,
      startedAt: at,
      endedAt,
      ended: outcome,
      inputs: [inputId],
      urls: finalUrls,
      finalUrls,
      complete: input.replyAvailability === 'complete',
    });
  }
  turns.sort((a, b) => a.endedAt - b.endedAt || a.id.localeCompare(b.id));
  const candidates = turns
    .filter((turn) => turn.endedAt >= (previous?.seq ?? 0))
    .map((turn) => ({
      turn,
      anchor: createHash('sha256').update(turn.id).digest('base64url'),
    }));
  const offset =
    candidates.findIndex(
      ({ turn, anchor }) => turn.endedAt === previous?.seq && anchor === previous.anchor
    ) + 1;
  let seq = previous?.seq ?? -1;
  let consumed = previous?.consumed ?? 0;
  const page = candidates.slice(offset, offset + limit).map(({ turn, anchor }) => {
    consumed = turn.endedAt === seq ? consumed + 1 : 0;
    seq = turn.endedAt;
    return { ...turn, cursor: JSON.stringify({ seq, consumed, anchor }) };
  });
  return { ok: true, value: { turns: page } };
}

export function readCopilotObservations(
  file: string,
  id: string,
  inputs: State['inputs'],
  known: (inputId: string) => boolean,
  since?: number
) {
  return copilotObservations(readCopilotInputs(file, id, inputs, known), since);
}

export function copilotObservations(
  observations: State['inputs'],
  since?: number,
  receiptInputId?: string
) {
  const recentInputs: WorkInput[] = [];
  const turnEnds: NonNullable<WorkDetail['turnEnds']> = [];
  for (const [inputId, input] of Object.entries(observations)) {
    if (input.state !== 'observed' || input.at === undefined || !Number.isFinite(input.at))
      continue;
    const human = inputId === receiptInputId ? false : input.human;
    const entry = workInput(input.at, input.text ?? '', human, inputId);
    if (entry) recentInputs.push(entry);
    if (since !== undefined && input.endedAt !== undefined && input.endedAt > since)
      turnEnds.push({
        id: inputId,
        startedAt: input.at,
        at: input.endedAt,
        message: input.replyReport,
      });
  }
  recentInputs.sort((a, b) => a.at - b.at);
  const ends = turnEnds.sort((a, b) => a.at - b.at).slice(-TURN_REPLIES);
  const ended = new Set(ends.map((turn) => turn.id));
  const selected = new Set(
    since === undefined
      ? recentWorkInputs(recentInputs)
      : recentWorkInputs(
          [
            ...recentInputs.filter((input) => ended.has(input.inputId!)),
            ...recentInputs.filter((input) => !ended.has(input.inputId!)).reverse(),
          ],
          since
        )
  );
  return {
    recentInputs: recentInputs.filter((input) => selected.has(input)),
    turnEnds: ends,
  };
}
