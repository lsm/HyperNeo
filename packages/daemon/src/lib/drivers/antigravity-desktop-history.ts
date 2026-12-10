import { z } from 'zod';
import { readTurnUrls } from '../../storage/hyperneo-turn-facts-read.ts';
import type { WorkTurnPage } from '../../storage/work-turn-page.ts';
import {
  ANTIGRAVITY_DESKTOP_UNAVAILABLE,
  callAntigravityDesktop,
  readAntigravityDesktopEndpoint,
} from './antigravity-desktop-channel.ts';
import { AntigravityDesktopId, AntigravityDesktopRuns } from './antigravity-desktop-control.ts';
import type { AntigravityDesktopSession } from './antigravity-desktop-discovery.ts';
import { replayWindow } from './antigravity-history.ts';
import type { WorkAdapter, WorkStatus, WorkSummary, WorkTurnFact } from './types.ts';
import { reject } from './work-operations.ts';

const USER_STEP = 'CORTEX_STEP_TYPE_USER_INPUT';
const PLANNER_STEP = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';
const ERROR_STEP = 'CORTEX_STEP_TYPE_ERROR_MESSAGE';
const IDLE = 'CASCADE_RUN_STATUS_IDLE';
const ENDED: Record<string, WorkStatus> = {
  CORTEX_STEP_STATUS_DONE: 'done',
  CORTEX_STEP_STATUS_CANCELED: 'stopped',
};
const NOT_FOUND = 'Antigravity Desktop conversation not found.';
const unavailable: WorkTurnPage = { turns: [], availability: 'reply_unavailable' };
const Steps = z.object({
  steps: z
    .array(
      z.looseObject({
        type: z.string(),
        status: z.string().default(''),
        metadata: z
          .looseObject({ createdAt: z.string().optional(), completedAt: z.string().optional() })
          .default({}),
        userInput: z
          .looseObject({
            userResponse: z.string().optional(),
            clientMessageId: z.string().optional(),
          })
          .optional(),
        plannerResponse: z
          .looseObject({
            response: z.string().optional(),
            modifiedResponse: z.string().optional(),
          })
          .optional(),
      })
    )
    .default([]),
});
export type AntigravityStep = z.infer<typeof Steps>['steps'][number];
type Step = AntigravityStep;
type Turn = { fact: Omit<WorkTurnFact, 'cursor'>; start: number; reply: string; finished: boolean };

const time = (value: string | undefined) => {
  const at = value === undefined ? Number.NaN : Date.parse(value);
  return Number.isFinite(at) ? at : 0;
};

const Cursor = z.object({ seq: z.number().int().nonnegative().safe() });

export function readTurnCursor(cursor: string | undefined) {
  if (cursor === undefined) return { seq: -1 };
  try {
    return Cursor.safeParse(JSON.parse(cursor)).data;
  } catch {
    return undefined;
  }
}

const replyText = (step: Step) =>
  step.plannerResponse?.modifiedResponse || step.plannerResponse?.response || '';

function groupTurns(steps: readonly Step[], offset: number, idle: boolean): Turn[] {
  const turns: Turn[] = [];
  let open: { start: number; steps: Step[] } | undefined;
  const close = (last: boolean) => {
    if (!open) return;
    const [input, ...rest] = open.steps;
    const replies = rest.filter((step) => step.type === PLANNER_STEP);
    const final = replies.at(-1);
    const ended = final && ENDED[final.status];
    const id = `step-${open.start}`;
    turns.push({
      fact: {
        id,
        startedAt: time(input.metadata.createdAt),
        endedAt: time(final?.metadata.completedAt ?? final?.metadata.createdAt),
        ended: ended ?? 'running',
        inputs: [input.userInput?.clientMessageId ?? id],
        urls: readTurnUrls(replies.map(replyText)),
        finalUrls: readTurnUrls([final ? replyText(final) : '']),
        complete: true,
      },
      start: open.start,
      reply: final ? replyText(final) : '',
      finished: !!ended && (!last || (idle && open.steps.at(-1)?.type !== ERROR_STEP)),
    });
  };
  steps.forEach((step, index) => {
    if (step.type === USER_STEP) {
      close(false);
      open = { start: offset + index, steps: [step] };
    } else open?.steps.push(step);
  });
  close(true);
  return turns;
}

export const finishedTurns = (
  steps: readonly Step[],
  after: number,
  idle: boolean,
  limit: number
): WorkTurnFact[] =>
  groupTurns(steps, after + 1, idle)
    .filter((turn) => turn.finished)
    .slice(0, limit)
    .map(({ fact, start }) => ({ ...fact, cursor: JSON.stringify({ seq: start, consumed: 0 }) }));

export function createAntigravityDesktopHistory(
  homeDir: string,
  find: (id: string) => Promise<AntigravityDesktopSession | undefined>,
  summarize: (session: AntigravityDesktopSession) => WorkSummary,
  connect = async () => readAntigravityDesktopEndpoint(homeDir)
): Required<Pick<WorkAdapter, 'readTurns' | 'status' | 'turns'>> {
  const read = async (id: string, stepOffset = 0) => {
    const session = AntigravityDesktopId.safeParse(id).success
      ? await find(id).catch(() => undefined)
      : undefined;
    if (session?.id !== id) return reject('not_found', NOT_FOUND);
    const endpoint = await connect();
    if (!endpoint) return reject('unreachable', ANTIGRAVITY_DESKTOP_UNAVAILABLE);
    const steps = await callAntigravityDesktop(
      endpoint,
      'GetCascadeTrajectorySteps',
      { cascadeId: id, stepOffset },
      Steps
    );
    if (!steps.ok) return steps;
    const runs = await callAntigravityDesktop(
      endpoint,
      'GetAllCascadeTrajectories',
      {},
      AntigravityDesktopRuns
    );
    if (!runs.ok) return runs;
    const run = runs.value.trajectorySummaries[id];
    return {
      ok: true as const,
      value: {
        session,
        steps: steps.value.steps,
        idle: run?.status === IDLE,
        archived: run?.annotations.archived === true,
      },
    };
  };

  return {
    async readTurns(sessionId, around, before, after, cursor) {
      if (!AntigravityDesktopId.safeParse(sessionId).success) return null;
      if ((await find(sessionId).catch(() => undefined))?.id !== sessionId) return null;
      const window = replayWindow('agd', sessionId, around, before, after, cursor);
      const endpoint = window && (await connect());
      if (!window || !endpoint) return unavailable;
      const steps = await callAntigravityDesktop(
        endpoint,
        'GetCascadeTrajectorySteps',
        { cascadeId: sessionId },
        Steps
      );
      if (!steps.ok) return unavailable;
      steps.value.steps.forEach((step, index) => {
        const text =
          step.type === USER_STEP
            ? step.userInput?.userResponse
            : step.type === PLANNER_STEP
              ? replyText(step)
              : undefined;
        if (text)
          window.accept({
            sessionId,
            update: {
              sessionUpdate: step.type === USER_STEP ? 'user_message_chunk' : 'agent_message_chunk',
              messageId: String(index),
              content: { type: 'text', text },
            },
          });
      });
      return window.page();
    },

    async turns(ref, cursor, limit = 10) {
      const position = readTurnCursor(cursor);
      if (!position) return reject('not_found', 'Invalid Antigravity Desktop turn cursor.');
      const found = await read(ref.id, position.seq + 1);
      if (!found.ok) return found;
      const { steps, idle } = found.value;
      return { ok: true, value: { turns: finishedTurns(steps, position.seq, idle, limit) } };
    },

    async status(ref, since, receipt) {
      if (receipt && receipt.executionId !== ref.id)
        return reject('not_found', 'Receipt belongs to another Antigravity Desktop conversation.');
      const found = await read(ref.id);
      if (!found.ok) return found;
      const { session, steps, idle, archived } = found.value;
      const turns = groupTurns(steps, 0, idle);
      const last = turns.at(-1);
      const status: WorkStatus = !idle
        ? 'running'
        : steps.at(-1)?.type === ERROR_STEP
          ? 'failed'
          : last?.finished
            ? (last.fact.ended as WorkStatus)
            : 'done';
      const replied = turns.findLast((turn) => turn.finished && turn.reply);
      const observed = receipt && turns.find((turn) => turn.fact.inputs.includes(receipt.inputId));
      return {
        ok: true,
        value: {
          ...summarize(session),
          ...(archived ? { archived: true } : {}),
          status,
          ...(replied ? { lastReply: replied.reply, lastReplyAt: replied.fact.endedAt } : {}),
          ...(since === undefined
            ? {}
            : {
                turnEnds: turns
                  .filter((turn) => turn.finished && turn.fact.endedAt > since)
                  .map(({ fact, reply }) => ({
                    id: fact.id,
                    startedAt: fact.startedAt,
                    at: fact.endedAt,
                    message: reply,
                  })),
              }),
          ...(receipt
            ? {
                inputEvidence: observed
                  ? {
                      receipt,
                      state: 'observed' as const,
                      exchange: [],
                      exchangeCut: true,
                      ...(observed.finished
                        ? {
                            replyAvailability: 'complete' as const,
                            replyReport: observed.reply,
                            replyAt: observed.fact.endedAt,
                          }
                        : {}),
                    }
                  : { receipt, state: 'pending' as const },
              }
            : {}),
        },
      };
    },
  };
}
