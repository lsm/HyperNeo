import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoAsk, NeoReplyTo } from '@hyperneo/shared/types/neo-ask';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import type { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';
import type { OperationCaller } from '../operations/registry.ts';
import { NEO_GOAL_REQUIRED, NEO_GOAL_UNUSED } from './matter-goal.ts';
import { readNeoReply } from './reply-facts.ts';
import type { HumanMessageRef } from './stale-card-decision.ts';

export type NeoInputReads = {
  input(
    caller: OperationCaller,
    id: string
  ): NeoConversationAsk | null | Promise<NeoConversationAsk | null>;
  publication(id: string): NeoPublication | null | Promise<NeoPublication | null>;
};

export const noNeoInputReads: NeoInputReads = { input: () => null, publication: () => null };

export type NeoInputBinding<T = never> =
  | { value: { matterId: string; doneWhen?: string } | T }
  | { reason: { ok: false; reason: string } };

export const neoInputWords = (content: NeoConversationAsk['content']) =>
  typeof content === 'string'
    ? content
    : content
        .flatMap((block: { type: string; text?: string }) =>
          block.type === 'text' && block.text ? [block.text] : []
        )
        .join('\n');

async function quotedMessageMatterId(
  store: Pick<NeoMatterRepository, 'findMatter'>,
  reads: NeoInputReads,
  sessionId: string,
  replyTo: Pick<NeoReplyTo, 'id' | 'author'>
): Promise<string | null> {
  if (replyTo.author === 'user') return store.findMatter(sessionId, replyTo.id, null)?.id ?? null;
  const told = await reads.publication(replyTo.id);
  const origin =
    told?.askOrigin && store.findMatter(told.askOrigin.sessionId, told.askOrigin.messageId, null);
  return told?.cardReply?.askId ?? origin?.id ?? null;
}

type Request = {
  input?: string;
  matterId?: string;
  sessionId: string;
  statesSourcePlan?: boolean;
  sourcePlan?: string | null;
  goal?: string | false;
  unstartedMatterId?: string;
  standaloneQuestion?: boolean;
};
type Plan =
  { use: string } | { bind: string } | { open: true } | { standalone: true } | { refuse: string };
const mismatch = (input: string | undefined, owner: string, target: string) =>
  `ask_mismatch: input ${input} belongs to ask ${owner}, not ${target}. Use the owning ask.`;
const settled = 'ask_settled: this ask is no longer open. Omit askId to open a new card.';

export function planNeoInputMatter(
  facts: {
    standaloneCardReply?: boolean;
    servedInput?: string | null;
    replyOwner: string | null;
    originMatter: NeoAsk | null;
    boundMatterId: string | null;
    target: NeoAsk | null;
  },
  request: Request
): Plan {
  if (facts.standaloneCardReply)
    return {
      refuse: `card_reply: this message answered a card; it opens no work.${facts.servedInput ? ` Use the input this card served: ${facts.servedInput}.` : ''}`,
    };
  const owner = facts.replyOwner ?? facts.originMatter?.id ?? facts.boundMatterId;
  if (owner && request.matterId && request.matterId !== owner)
    return { refuse: mismatch(request.input, owner, request.matterId) };
  if (!request.matterId) {
    if (owner) return { use: owner };
    return request.standaloneQuestion ? { standalone: true } : { open: true };
  }
  if (!facts.target || facts.target.sessionId !== request.sessionId)
    return { refuse: 'not_owned: this ask is unknown or belongs to another session.' };
  if (facts.target.status !== 'open') return { refuse: settled };
  return owner ? { use: owner } : { bind: request.matterId };
}

export async function neoHumanMessageRef(
  store: Parameters<typeof readNeoReply>[1] &
    Pick<NeoMatterRepository, 'findMatter' | 'findInputMatter'>,
  reads: NeoInputReads,
  human: NeoConversationAsk
): Promise<HumanMessageRef> {
  const { sessionId, messageId } = human.askOrigin;
  const { replyTo } = human;
  const reply = replyTo?.kind === 'message' ? null : readNeoReply(replyTo, store);
  const owner =
    replyTo?.kind === 'message'
      ? await quotedMessageMatterId(store, reads, sessionId, replyTo)
      : (reply?.ask?.id ?? null);
  return {
    id: human.requestId,
    createdAt: Date.parse(human.createdAt),
    questionId: replyTo?.kind === 'question' ? replyTo.id : null,
    matterId:
      owner ??
      store.findMatter(sessionId, messageId, null)?.id ??
      (await store.findInputMatter(sessionId, messageId)),
  };
}

export const NEO_INPUT_REQUIRED =
  'input_required: pass input, the id on the `<human-message>` tag of the human message this serves.';

const SOURCE_PLAN_FIXED =
  'source_plan_fixed: this ask already states its source plan; leave sourcePlan out.';

function neoInputSourcePlan(plan: Plan, request: Request): Plan {
  if (!request.statesSourcePlan || 'refuse' in plan || 'standalone' in plan) return plan;
  if (!('open' in plan))
    return request.sourcePlan === undefined ? plan : { refuse: SOURCE_PLAN_FIXED };
  return request.sourcePlan === undefined
    ? {
        refuse:
          'source_plan_required: this input opens a new ask; pass sourcePlan, a link to the plan it carries out or null.',
      }
    : plan;
}

const neoInputOpens = (plan: Plan, request: Request) =>
  'open' in plan || ('use' in plan && plan.use === request.unstartedMatterId);

function neoInputGoal(plan: Plan, request: Request): Plan {
  if (!request.statesSourcePlan || 'refuse' in plan) return plan;
  if (neoInputOpens(plan, request))
    return request.goal === undefined ? { refuse: NEO_GOAL_REQUIRED } : plan;
  return typeof request.goal === 'string' ? { refuse: NEO_GOAL_UNUSED } : plan;
}

const neoInputMatter = (superpipe({})('neo.input.matter') as PipelineAPI)
  .input(['facts', 'request', 'claim'])
  .pipe(planNeoInputMatter, ['facts', 'request'], 'plan')
  .pipe(neoInputSourcePlan, ['plan', 'request'], 'plan')
  .pipe(neoInputGoal, ['plan', 'request'], 'plan')
  .pipe(
    (plan: Plan, claim: (plan: Plan) => Promise<NeoInputBinding<unknown>>) => claim(plan),
    ['plan', 'claim'],
    'binding'
  )
  .endAsync('binding');

export async function resolveNeoInputMatter<T = never>(
  store: Parameters<typeof readNeoReply>[1] &
    Pick<NeoMatterRepository, 'findMatter' | 'findInputMatter' | 'claimNeoInputMatter' | 'read'>,
  reads: NeoInputReads,
  caller: OperationCaller,
  request: Omit<Request, 'sessionId' | 'standaloneQuestion'> & {
    topic?: string;
    standaloneQuestion?: (human: NeoConversationAsk) => T;
  },
  title: string
): Promise<NeoInputBinding<T>> {
  if (!request.input)
    return request.matterId && request.statesSourcePlan && request.sourcePlan !== undefined
      ? { reason: { ok: false, reason: SOURCE_PLAN_FIXED } }
      : request.matterId && typeof request.goal === 'string'
        ? { reason: { ok: false, reason: NEO_GOAL_UNUSED } }
        : request.matterId
          ? { value: { matterId: request.matterId } }
          : {
              reason: {
                ok: false,
                reason: NEO_INPUT_REQUIRED,
              },
            };
  const human = await reads.input(caller, request.input);
  if (!human)
    return {
      reason: {
        ok: false,
        reason: `unknown_input: "${request.input.slice(0, 80)}" is not the id of a human message you received. Pass the id attribute of its <human-message id="..."> tag, not the message text.`,
      },
    };
  const { sessionId, messageId } = human.askOrigin;
  const reply = human.replyTo?.kind === 'message' ? null : readNeoReply(human.replyTo, store);
  const facts = {
    standaloneCardReply: reply?.question?.sessionId !== undefined,
    servedInput: reply?.question?.inputMessageId,
    replyOwner:
      human.replyTo?.kind === 'message'
        ? await quotedMessageMatterId(store, reads, sessionId, human.replyTo)
        : (reply?.ask?.id ?? null),
    originMatter: store.findMatter(sessionId, messageId, null),
    boundMatterId: await store.findInputMatter(sessionId, messageId),
    target: request.matterId ? store.getMatter(request.matterId) : null,
  };
  const started =
    request.statesSourcePlan && facts.originMatter
      ? await store.read('matterFacts', { matterId: facts.originMatter.id })
      : null;
  const unstartedMatterId =
    started && !started.todos.length && !started.questions.length
      ? facts.originMatter?.id
      : undefined;
  const { standaloneQuestion, ...binding } = request;
  const decision = {
    ...binding,
    sessionId,
    unstartedMatterId,
    standaloneQuestion: !!standaloneQuestion,
  };
  return neoInputMatter(facts, decision, async (plan: Plan) => {
    if ('refuse' in plan) return { reason: { ok: false, reason: plan.refuse } };
    const goal =
      typeof request.goal === 'string' && neoInputOpens(plan, decision)
        ? { doneWhen: request.goal }
        : {};
    if ('use' in plan) return { value: { matterId: plan.use, ...goal } };
    if ('standalone' in plan) return { value: standaloneQuestion!(human) };
    const winner = await store.claimNeoInputMatter({
      sessionId,
      messageId,
      ...('bind' in plan ? { matterId: plan.bind } : {}),
      title:
        title
          .split('\n')[0]
          .replace(/^[#*\s]+|\*+/g, '')
          .slice(0, 120) || title,
      ...(request.topic ? { topic: request.topic } : {}),
      sourcePlan: request.sourcePlan ?? null,
      request: neoInputWords(human.content) || title,
    });
    if (typeof winner !== 'string') return { reason: { ok: false, reason: winner.reason } };
    if ('bind' in plan && winner !== plan.bind)
      return { reason: { ok: false, reason: mismatch(request.input, winner, plan.bind) } };
    return { value: { matterId: winner, ...goal } };
  }) as Promise<NeoInputBinding<T>>;
}
