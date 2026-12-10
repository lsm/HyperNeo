import { z } from 'zod';
import { replyMessageBodyLength } from '../messaging/session-reply.ts';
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
const DELIVERY_LINES = /^(?:(?:\[worker-answer:[^\]\n]*\]|Worker delivery: [^\n]*)\n)*/;
const ANSWERED = /^(?:The human answered|Neo resolved) "[\s\S]*": /;
const APPROVE = /^(?:\d+ \()?(?:approved?|allow|yes)\b/i;
const DECISION = /^(?:approved?|allow|yes|deny|denied|reject|no|cancel)\.?$/i;
const PERMISSION_QUESTION = 'permission:';
export const ACP_PERMISSION_CANCELLED = { outcome: { outcome: 'cancelled' } };

export type AcpPermissionAsk = { allowId: string; question: WorkTurnQuestion };
type Held = AcpPermissionAsk & { respond: (result: unknown) => void };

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
      id: `${PERMISSION_QUESTION}${at}:${rpcId}`,
      at,
      text: `The agent asks permission: ${title ?? kind ?? 'a tool call'}.${input} Its choices: ${choices}. Answer approve to allow it once or deny to cancel it.`,
      actions: ['approve', 'deny'],
    },
  };
}

export const ACP_PERMISSION_HELD = 'A permission request is waiting for an approve or deny answer.';

export function acpPermissionDecision(message: string): 'approve' | 'deny' | null {
  const body = message.slice(0, replyMessageBodyLength(message)).trim().replace(DELIVERY_LINES, '');
  const answer = body.replace(ANSWERED, '');
  if (answer === body && !DECISION.test(body)) return null;
  return APPROVE.test(answer) ? 'approve' : 'deny';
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

export class AcpPermissionHolds {
  private readonly held = new Map<string, Held[]>();

  hold(sessionId: string, ask: AcpPermissionAsk, respond: Held['respond']) {
    this.held.set(sessionId, [...(this.held.get(sessionId) ?? []), { ...ask, respond }]);
  }

  head(sessionId: string): AcpPermissionAsk | undefined {
    return this.held.get(sessionId)?.[0];
  }

  answer(sessionId: string, approve: boolean): boolean {
    const [first, ...rest] = this.held.get(sessionId) ?? [];
    if (!first) return false;
    if (rest.length) this.held.set(sessionId, rest);
    else this.held.delete(sessionId);
    first.respond(
      approve
        ? { outcome: { outcome: 'selected', optionId: first.allowId } }
        : ACP_PERMISSION_CANCELLED
    );
    return true;
  }

  cancel(sessionId: string) {
    const held = this.held.get(sessionId) ?? [];
    this.held.delete(sessionId);
    for (const entry of held) entry.respond(ACP_PERMISSION_CANCELLED);
  }
}

export const isAcpPermissionQuestion = (question: Pick<WorkTurnQuestion, 'id'>) =>
  question.id.startsWith(PERMISSION_QUESTION);
