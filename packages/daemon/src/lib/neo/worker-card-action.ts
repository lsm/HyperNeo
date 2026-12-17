import type {
  DeleteFollowup,
  NeoQuestion,
  NeoQuestionActionResult,
} from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { DesktopDispatchReply } from '../desktop/host-dispatch.ts';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { neoCardActionWrites } from '../../storage/repositories/neo-card-action-worker.ts';

type Reply = z.infer<typeof DesktopDispatchReply> & { followup?: DeleteFollowup };
type ApprovedCard = NeoQuestion & { action: NonNullable<NeoQuestion['action']> };
type Preparation = { refused: string } | { perform: () => Promise<Reply> };
type Prepare = (card: ApprovedCard) => Preparation | Promise<Preparation>;
const Effect = z.object({ effect: z.string(), reason: z.string().nullish() });

function approvedAction(card: NeoQuestion) {
  const [answer] = [card.answer].flat();
  if (
    card.action &&
    card.state === 'answered' &&
    card.answeredBy === 'button' &&
    card.actionsAppliedAt == null &&
    answer === card.options?.[0]
  )
    return { value: { ...card, action: card.action } };
  return { reason: 'not_an_unspent_approval' };
}

const Saved = z.object({ byte_length: z.number() });

function clipboardResult(tool: string, reply: Reply): NeoQuestionActionResult {
  if (reply.decision === 'refused')
    return { not_done: reply.reason ?? 'Desktop host refused the action.' };
  if (reply.reason === 'clipboard_saved_not_cleared')
    return { done: 'Saved the file, but the clipboard was not cleared.' };
  if (reply.reason) return { unknown: reply.reason };
  if (tool === 'clipboard_clear') return { done: 'Cleared the clipboard.' };
  const saved = Saved.safeParse(reply.structuredContent).data;
  return saved
    ? { done: `Saved ${saved.byte_length} bytes and cleared the clipboard.` }
    : { unknown: 'unverifiable' };
}

function actionResult(reply: Reply | undefined, card: ApprovedCard): NeoQuestionActionResult {
  if (!reply) return { unknown: 'Desktop host did not return a usable reply.' };
  const { followup } = reply;
  if (followup === 'uncertain')
    return { unknown: 'Confirmation uncertain. Check the app.', followup };
  if (followup === 'done') return { done: 'Confirmed deletion.', followup };
  if (followup) return { not_done: 'Delete clicked. Confirmation refused.', followup };
  if (card.action.kind === 'clipboard') return clipboardResult(card.action.call.tool, reply);
  const { data } = Effect.safeParse(reply.structuredContent);
  if (reply.decision === 'refused' || data?.effect === 'refused')
    return { not_done: reply.reason ?? data?.reason ?? 'Desktop host refused the action.' };
  if (data?.effect === 'confirmed') {
    const text = reply.content
      ?.flatMap((block) =>
        block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
      )
      .join('\n');
    return { done: text || 'Desktop host confirmed the action.' };
  }
  return { unknown: data?.effect ?? 'Desktop host did not confirm the action.' };
}

export const applyWorkerCardAction = (
  superpipe({})('neo.question.applyWorkerAction') as PipelineAPI
)
  .input(['card', 'gateway', 'prepare'])
  .pipe(approvedAction, 'card', 'result:approval')
  .pipe(
    (card: ApprovedCard, prepare: Prepare) => prepare(card),
    ['approval', 'prepare'],
    'prepared'
  )
  .pipe(
    async (card: ApprovedCard, prepared: Preparation, gateway: DbGateway) => {
      const claimed = await gateway.call(
        neoCardActionWrites,
        'claimCardAction',
        card.id,
        Date.now(),
        'refused' in prepared ? prepared : 'pending'
      );
      return claimed && 'perform' in prepared
        ? { value: { id: card.id, perform: prepared.perform } }
        : { reason: claimed ? 'refused' : 'already_spent' };
    },
    ['approval', 'prepared', 'gateway'],
    'result:claim'
  )
  .pipe(
    async ({ perform }: { perform: () => Promise<Reply> }) => {
      try {
        return await perform();
      } catch {
        return undefined;
      }
    },
    'claim',
    'reply'
  )
  .pipe(actionResult, ['reply', 'approval'], 'result')
  .pipe(
    ({ id }: { id: string }, result: NeoQuestionActionResult, gateway: DbGateway) =>
      gateway.call(neoCardActionWrites, 'finishCardAction', id, result),
    ['claim', 'result', 'gateway'],
    'recorded'
  )
  .endAsync('recorded') as (
  card: NeoQuestion,
  gateway: DbGateway,
  prepare: Prepare
) => Promise<void>;
