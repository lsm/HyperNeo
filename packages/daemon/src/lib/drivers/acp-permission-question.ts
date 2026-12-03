import { z } from 'zod';
import type { WorkDetail, WorkTurnQuestion } from './types.ts';

const PermissionRequest = z.object({
  toolCall: z.object({
    title: z.string().nullish(),
    kind: z.string().nullish(),
    rawInput: z.unknown().optional(),
  }),
  options: z.array(
    z.object({ optionId: z.string(), name: z.string().nullish(), kind: z.string() })
  ),
});
const ANSWER_FRAME =
  /^(?:\[worker-answer:[^\]\n]*\]\n)?(?:(?:The human answered|Neo resolved) "[\s\S]*": )?/;
export const ACP_PERMISSION_CANCELLED = { outcome: { outcome: 'cancelled' } };

export type AcpPermissionAsk = { allowId: string; question: WorkTurnQuestion };
type Held = AcpPermissionAsk & { respond: (result: unknown) => void };

/** The question for a permission request the policy did not approve; null without an allow-once choice. */
export function acpPermissionAsk(
  rpcId: number | string | null,
  params: unknown,
  at: number
): AcpPermissionAsk | null {
  const request = PermissionRequest.safeParse(params).data;
  const allow = request?.options.find((option) => option.kind === 'allow_once');
  if (!request || !allow) return null;
  const { title, kind, rawInput } = request.toolCall;
  const input = rawInput === undefined ? '' : ` Input: ${JSON.stringify(rawInput).slice(0, 500)}.`;
  const choices = request.options.map((option) => option.name ?? option.optionId).join('; ');
  return {
    allowId: allow.optionId,
    question: {
      id: `permission:${at}:${rpcId}`,
      at,
      text: `The agent asks permission: ${title ?? kind ?? 'a tool call'}.${input} Its choices: ${choices}. Answer approve to allow it once; any other answer cancels it.`,
      actions: ['approve', 'deny'],
    },
  };
}

/** Approve selects the allow-once choice; any other answer cancels. */
export function acpPermissionOutcome(ask: Pick<AcpPermissionAsk, 'allowId'>, message: string) {
  const answer = message.trim().replace(ANSWER_FRAME, '');
  return /^(?:\d+ \()?approve\b/i.test(answer)
    ? { outcome: { outcome: 'selected', optionId: ask.allowId } }
    : ACP_PERMISSION_CANCELLED;
}

export function withPermissionQuestion(work: WorkDetail, ask?: AcpPermissionAsk): WorkDetail {
  return ask && work.status === 'running'
    ? {
        ...work,
        status: 'needs_you',
        waitingFor: ask.question.text.slice(0, 200),
        turnQuestion: ask.question,
      }
    : work;
}

/** Permission requests kept pending per session until an answer or the end of the turn. */
export class AcpPermissionHolds {
  private readonly held = new Map<string, Held[]>();

  hold(sessionId: string, ask: AcpPermissionAsk, respond: Held['respond']) {
    this.held.set(sessionId, [...(this.held.get(sessionId) ?? []), { ...ask, respond }]);
  }

  head(sessionId: string): AcpPermissionAsk | undefined {
    return this.held.get(sessionId)?.[0];
  }

  answer(sessionId: string, message: string): boolean {
    const [first, ...rest] = this.held.get(sessionId) ?? [];
    if (!first) return false;
    if (rest.length) this.held.set(sessionId, rest);
    else this.held.delete(sessionId);
    first.respond(acpPermissionOutcome(first, message));
    return true;
  }

  cancel(sessionId: string) {
    const held = this.held.get(sessionId) ?? [];
    this.held.delete(sessionId);
    for (const entry of held) entry.respond(ACP_PERMISSION_CANCELLED);
  }
}
