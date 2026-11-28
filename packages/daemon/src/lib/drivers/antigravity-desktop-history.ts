import { z } from 'zod';
import type { WorkTurnPage } from '../../storage/work-turn-page.ts';
import {
  callAntigravityDesktop,
  readAntigravityDesktopEndpoint,
} from './antigravity-desktop-channel.ts';
import { AntigravityDesktopId } from './antigravity-desktop-control.ts';
import type { AntigravityDesktopSession } from './antigravity-desktop-discovery.ts';
import { replayWindow } from './antigravity-history.ts';
import type { WorkAdapter } from './types.ts';

const USER_STEP = 'CORTEX_STEP_TYPE_USER_INPUT';
const PLANNER_STEP = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';
const unavailable: WorkTurnPage = { turns: [], availability: 'reply_unavailable' };
const Steps = z.object({
  steps: z
    .array(
      z.looseObject({
        type: z.string(),
        userInput: z.looseObject({ userResponse: z.string().optional() }).optional(),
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

export function createAntigravityDesktopHistory(
  homeDir: string,
  find: (id: string) => Promise<AntigravityDesktopSession | undefined>
): NonNullable<WorkAdapter['readTurns']> {
  return async (sessionId, around, before, after, cursor) => {
    if (!AntigravityDesktopId.safeParse(sessionId).success) return null;
    if ((await find(sessionId).catch(() => undefined))?.id !== sessionId) return null;
    const window = replayWindow('agd', sessionId, around, before, after, cursor);
    const endpoint = window && readAntigravityDesktopEndpoint(homeDir);
    if (!window || !endpoint) return unavailable;
    const read = await callAntigravityDesktop(
      endpoint,
      'GetCascadeTrajectorySteps',
      { cascadeId: sessionId },
      Steps
    );
    if (!read.ok) return unavailable;
    read.value.steps.forEach((step, index) => {
      const text =
        step.type === USER_STEP
          ? step.userInput?.userResponse
          : step.type === PLANNER_STEP
            ? step.plannerResponse?.modifiedResponse || step.plannerResponse?.response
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
  };
}
