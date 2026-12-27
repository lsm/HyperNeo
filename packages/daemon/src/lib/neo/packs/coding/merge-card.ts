import { NEO_PLAN_SIGNOFF } from '../../todo-follow-up.ts';
import type { NeoQuestion, NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import { NEO_BUTTON_ONLY, NEO_CARD_BUTTON_ONLY } from '../../button-only-card.ts';
import type { NeoCardPolicyDecision, NeoCardPolicyRequest } from '../../pack-contract.ts';
import { runCodingGh } from './ledger-quota.ts';
import { codingApprovalUrl } from './pr-approved.ts';
import { codingMergeGithubSchemas } from './merge-operation.ts';
import { codingNamedPrKeys } from './turn-owner.ts';
import { codingPrKey } from './pr-key.ts';
import { comparisonKey, incompleteMergePreview } from './merge-signoff.ts';
import { CODING_MERGE_SIGNOFF } from './merge-signoff-text.ts';
import type { CodingTodoPrRepository } from './todo-prs.ts';
import { z } from 'zod';

const isMergeCheck = (check?: NeoTodoCheck): check is NeoTodoCheck =>
  check?.pack === 'coding' && check.kind === 'pr_merged';

function mergeUrl(check: NeoTodoCheck) {
  const urls = check.params.urls;
  return Array.isArray(urls) && urls.length === 1 && typeof urls[0] === 'string'
    ? codingPrKey(urls[0])
    : null;
}

function mergeCardCheck(question: NeoQuestion) {
  const check = question.retireWhen;
  if (
    question.kind !== 'choice' ||
    question.confirm ||
    question.archive ||
    question.action ||
    !isMergeCheck(check)
  )
    return undefined;

  const exactHead =
    [NEO_CARD_BUTTON_ONLY, NEO_BUTTON_ONLY, NEO_PLAN_SIGNOFF, CODING_MERGE_SIGNOFF].includes(
      question.cause ?? ''
    ) && Object.hasOwn(check.params, 'head');
  const legacyApproval =
    question.cause === NEO_BUTTON_ONLY &&
    question.askId !== undefined &&
    !question.todoId &&
    !question.multiple &&
    question.options?.length === 1 &&
    mergeUrl(check);
  return exactHead || legacyApproval ? check : undefined;
}

type Scope = { askId: string; todoId: string };
type Rejection = Extract<NeoCardPolicyDecision, { kind: 'reject' }>;
const reject = (reason: string): Rejection => ({ kind: 'reject', reason });

function uniqueScope(
  scopes: readonly Scope[]
): Extract<NeoCardPolicyDecision, { kind: 'scope' }> | Rejection {
  if (!scopes.length)
    return reject(
      'merge_card_untracked: no open matter tracks this pull request at this head. Add its URL to the correct coding todo with neo.todo.edit addUrls, then wait for tracking to record the current head before reissuing.'
    );
  if (new Set(scopes.map(({ askId }) => askId)).size !== 1)
    return reject(
      'merge_card_ambiguous: multiple open matters track this pull request at this head.'
    );
  return { kind: 'scope', ...scopes[0] };
}

const fullHead = /^[a-f0-9]{40}$/;
type MergeConfirmation = { url: string; head: string };

function mergeConfirmation(check: NeoTodoCheck): MergeConfirmation | null {
  const { head } = check.params;
  const url = mergeUrl(check);
  return url && typeof head === 'string' && fullHead.test(head) ? { url, head } : null;
}

const missingIdentity = reject(
  'merge_card_identity: supply one pull request URL and its full head SHA in retireWhen.params.'
);

const superseded = {
  ...reject(
    'question_superseded: the pull request head changed or it is closed. Ask again only for an open pull request at its current head.'
  ),
  retire: true as const,
};
const standaloneConflict = reject(
  'merge_card_scope_conflict: standalone approvals cannot use an explicit matter or todo, or bypass existing tracking. Resolve the scope and ask again.'
);

const PullRequestHead = codingMergeGithubSchemas.Head.extend({
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
});

const consent =
  /\b(?:merg(?:e[ds]?|ing)|approv(?:e[ds]?|als?|ing)|sign(?:s|ed|ing)?[ -]?off|ship(?:s|ped|ping)?|green[ -]?light(?:s|ed|ing)?|go[ -]ahead)\b|\u5408[\u5e76\u4f75]|\u6279\u51c6/iu;

function requestsRevision(reply: string) {
  const words = reply.trim();
  const beforeMerge = /\bbefore\s+(?:the\s+)?merg(?:e|ing)\b|\u5408[\u5e76\u4f75]\u524d/giu;
  if (/[?\uff1f]/u.test(words) || consent.test(words.replace(beforeMerge, ' '))) return false;
  const english =
    /^(?:please[,\s]+)?(?:first[,\s]+)?(?:change|fix|revise|update|replace|remove|add|adjust|rename|redesign|rework|correct)\s+(\S+)/iu;
  const object = english.exec(words)?.[1];
  if (object)
    return !/^(?:is|was|has|had|will|would|can|could|should|does|did|looks|sounds|seems|works|worked|passed|failed|landed|merged|done|ready|complete|completed|already|still|now|approved)\b/iu.test(
      object
    );
  const chinese =
    /^(?:(?:\u8bf7|\u8acb)\s*(?:\u5148)?|\u5148|(?=\u628a)|(?=(?:\u6539|\u6362|\u63db)\u4e00\u4e0b))\s*(?:\u628a[^,\uff0c\u3002\n]+)?(?:\u6539|\u6362|\u63db|\u4fee|\u8c03\u6574|\u8abf\u6574|\u66f4\u65b0|\u5220\u9664|\u522a\u9664|\u6dfb\u52a0)\s*\S/u;
  const completed = /^[^,\uff0c\u3002!;\uff01\uff1b\n]*\u4e86/u;
  return chinese.test(words) && !completed.test(words);
}

function matchApproval(identity: MergeConfirmation, question: NeoQuestion) {
  if (question.cause !== NEO_BUTTON_ONLY && question.cause !== NEO_CARD_BUTTON_ONLY) return null;
  const check = mergeCardCheck(question);
  const previous = check && mergeConfirmation(check);
  if (previous?.url !== identity.url) return null;
  return previous.head === identity.head ? 'reuse' : 'retire';
}

function verifyApproval(identity: MergeConfirmation, answer: boolean, observation: unknown) {
  const parsed = PullRequestHead.safeParse(observation);
  if (!parsed.success || !fullHead.test(parsed.data.headRefOid))
    return reject(
      'merge_card_head_unreadable: the current pull request head could not be verified.'
    );
  if (codingPrKey(parsed.data.url) !== identity.url)
    return reject('merge_card_scope_conflict: GitHub returned a different pull request.');
  if (parsed.data.headRefOid !== identity.head || parsed.data.state !== 'OPEN')
    return answer
      ? superseded
      : reject('merge_card_stale_head: ask only for an open pull request at its current head.');
  return null;
}

function standalone(identity: MergeConfirmation, answer: boolean): NeoCardPolicyDecision {
  if (!codingApprovalUrl(identity.url)) return missingIdentity;
  return {
    kind: 'standalone',
    match: (question) => matchApproval(identity, question),
    verify: async () => {
      const result = await runCodingGh(
        ['gh', 'pr', 'view', identity.url, '--json', 'url,headRefOid,state'],
        'graphql'
      );
      return verifyApproval(identity, answer, result.ok ? result.data : null);
    },
  };
}

type Proposal = Extract<NeoCardPolicyRequest, { kind: 'open' }>['proposal'];
type ReadHold = (url: string, label?: string) => Promise<boolean | null>;

const labelPages = z.array(z.array(z.object({ name: z.string() }))).min(1);

const readHold: ReadHold = async (url, label = 'human-merge') => {
  const pr = codingApprovalUrl(url);
  if (
    !pr ||
    ![pr.owner, pr.repo].every((part) => /^[\w.-]+$/.test(part) && !/^\.{1,2}$/.test(part))
  )
    return null;
  const result = await runCodingGh(
    [
      'gh',
      'api',
      '--hostname',
      pr.host,
      '--paginate',
      '--slurp',
      `repos/${pr.owner}/${pr.repo}/issues/${pr.number}/labels`,
    ],
    'core'
  );
  const pages = labelPages.safeParse(result.ok ? result.data : null);
  return pages.success
    ? pages.data.some((page) => page.some(({ name }) => name.toLowerCase() === label))
    : null;
};

export async function checkMergeApproval(proposal: Proposal) {
  if (proposal.intent?.pack !== 'coding' || proposal.intent.kind !== 'merge_approval') return null;
  const url = isMergeCheck(proposal.retireWhen) && mergeUrl(proposal.retireWhen);
  if (!url) return missingIdentity.reason;
  const held = await readHold(url);
  if (held === null) return 'merge_card_labels_unreadable: retry when PR labels can be verified.';
  return held
    ? 'merge_signoff_is_daemon_owned: use the daemon Merge card for this human-merge head once review and checks pass.'
    : null;
}

function ordinaryRefusal(held: boolean | null) {
  if (held === null)
    return reject(
      'merge_card_labels_unreadable: retry when PR labels can be verified. For a separate decision, declare nonApprovalPurpose and omit approval wording.'
    );
  return held
    ? reject(
        'merge_card_intent: use the daemon Merge card for human-merge sign-off. A separate merge_approval cannot clear this gate. For other choices declare nonApprovalPurpose and omit consent wording from the question and options.'
      )
    : null;
}

function ordinaryChoice(
  proposal: Proposal,
  linked: string[],
  read: ReadHold
): NeoCardPolicyDecision | null {
  const { retireWhen, nonApprovalPurpose } = proposal;
  const wording = [
    proposal.text,
    proposal.document,
    ...(proposal.options ?? []),
    ...Object.values(proposal.details ?? {}),
  ].join('\n');
  const prLink = /https?:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+/gi;
  const urls = [
    ...new Set(
      [
        ...linked,
        ...(retireWhen?.pack === 'coding' ? codingNamedPrKeys({ check: retireWhen }) : []),
        ...(wording.match(prLink) ?? []).filter((url) => codingApprovalUrl(url.toLowerCase())),
      ].flatMap((url) => codingPrKey(url.toLowerCase()) ?? [])
    ),
  ].sort();
  if (!urls.length) return null;
  if (
    nonApprovalPurpose &&
    !consent.test(nonApprovalPurpose) &&
    !consent.test(wording.replace(prLink, ''))
  )
    return null;
  return {
    kind: 'verify',
    key: JSON.stringify(urls),
    verify: async () => {
      for (const url of urls) {
        const refusal = ordinaryRefusal(await read(url));
        if (refusal) return refusal;
      }
      return null;
    },
  };
}

export function codingMergeCardPolicy(
  tracking: Pick<
    CodingTodoPrRepository,
    'mergeCardReceipts' | 'hasMergeCardTracking' | 'stageFacts' | 'choiceUrls'
  > &
    Partial<
      Pick<
        CodingTodoPrRepository,
        'planUrls' | 'plansForPr' | 'planPrMerged' | 'hasMergeSignoffCard'
      >
    >,
  request: NeoCardPolicyRequest,
  read: ReadHold = readHold
): NeoCardPolicyDecision | null {
  if (request.kind === 'planSignoff') {
    const url = tracking.planUrls?.(request.todo)[0];
    return url
      ? {
          kind: 'planSignoff',
          retireWhen: {
            pack: 'coding',
            kind: 'pr_merged',
            params: { urls: [url], head: request.revision },
          },
          design: `[Design at the checked revision](${url.split('/pull/')[0]}/tree/${request.revision})`,
        }
      : null;
  }
  if (request.kind === 'open') {
    const { proposal } = request;
    const { intent, retireWhen } = proposal;
    if (!intent) {
      if (isMergeCheck(retireWhen) && Object.hasOwn(retireWhen.params, 'head'))
        return reject(
          'merge_card_intent: use intent {pack: "coding", kind: "merge_approval"} to request approval.'
        );
      if (
        proposal.kind !== 'choice' ||
        proposal.signoff ||
        proposal.designScope ||
        proposal.confirm ||
        proposal.archive
      )
        return null;
      return ordinaryChoice(
        proposal,
        request.todos?.length ? tracking.choiceUrls(request.todos) : [],
        read
      );
    }
    if (intent.pack !== 'coding' || intent.kind !== 'merge_approval') return null;
    if (proposal.nonApprovalPurpose)
      return reject('card_intent_conflict: an approval cannot declare nonApprovalPurpose.');
    if (proposal.kind !== 'choice' || !proposal.buttonOnly || proposal.confirm || proposal.archive)
      return reject('button_required: a pull request approval needs a plain button-only choice.');
    const identity = isMergeCheck(retireWhen) && mergeConfirmation(retireWhen);
    if (!identity) return missingIdentity;
    if (tracking.plansForPr?.(identity.url).length) return reject('plan_signoff_is_daemon_owned');
    if (tracking.hasMergeSignoffCard?.(identity.url, identity.head))
      return reject(
        'merge_signoff_is_daemon_owned: the daemon already asked the human to sign this head. Point at that card instead of asking again.'
      );
    const receipts = tracking.mergeCardReceipts(identity.url, identity.head);
    if (receipts.length || tracking.hasMergeCardTracking(identity.url))
      return uniqueScope(receipts);
    if (proposal.askId || proposal.todoId || proposal.input) return standaloneConflict;
    return standalone(identity, false);
  }

  const { question } = request;
  const check = mergeCardCheck(question);
  if (!check) return null;
  const identity = mergeConfirmation(check);
  if (request.kind === 'withdraw') {
    if (question.cause === CODING_MERGE_SIGNOFF) return { kind: 'withdraw' };
    return identity &&
      question.cause === NEO_CARD_BUTTON_ONLY &&
      question.sessionId &&
      !question.askId &&
      request.reply &&
      requestsRevision(request.reply)
      ? { kind: 'withdraw' }
      : null;
  }
  if (!identity) return request.kind === 'answer' ? missingIdentity : null;
  if (question.cause !== NEO_PLAN_SIGNOFF && tracking.plansForPr?.(identity.url).length)
    return { ...reject('plan_signoff_is_daemon_owned'), retire: true };
  if (question.sessionId !== undefined)
    return request.kind !== 'sweep' && tracking.hasMergeCardTracking(identity.url)
      ? standaloneConflict
      : standalone(identity, true);
  const current = tracking.stageFacts.readHead(identity.url)?.head;
  if (current && fullHead.test(current) && current !== identity.head) return superseded;
  if (question.cause === NEO_PLAN_SIGNOFF)
    return tracking.planPrMerged?.(identity.url, question.todoId) ? superseded : null;
  if (incompleteMergePreview(question))
    return {
      ...reject('question_superseded: wait for the daemon to recheck the merge previews.'),
      retire: true,
    };
  if (request.kind === 'sweep') return null;
  const scope = uniqueScope(tracking.mergeCardReceipts(identity.url, identity.head));
  if (scope.kind === 'reject') return scope;
  if (scope.askId !== question.askId)
    return reject(
      'merge_card_scope_conflict: this approval belongs to another matter. Discard and reissue it.'
    );
  if (question.cause !== CODING_MERGE_SIGNOFF) return null;
  const comparison = check.params.comparison;
  return {
    kind: 'verify',
    key: JSON.stringify([identity, comparison]),
    verify: async () => {
      if (comparison) {
        const result = await runCodingGh(
          ['gh', 'pr', 'view', identity.url, '--json', 'url,headRefOid,state,body'],
          'graphql'
        );
        const live = PullRequestHead.extend({ body: z.string() }).safeParse(
          result.ok ? result.data : null
        );
        if (!live.success)
          return reject('merge_card_body_unreadable: retry when screenshots can be verified.');
        return (
          verifyApproval(identity, true, live.data) ??
          (comparisonKey(identity.url, live.data.body) === comparison
            ? null
            : {
                ...reject(
                  'question_superseded: comparison screenshots changed. Wait for a new card.'
                ),
                retire: true,
              })
        );
      }
      const ui = await read(identity.url, 'ui');
      if (ui === null)
        return reject('merge_card_labels_unreadable: retry when PR labels can be verified.');
      return ui
        ? {
            ...reject('question_superseded: UI approval requires screenshot previews.'),
            retire: true,
          }
        : null;
    },
  };
}
