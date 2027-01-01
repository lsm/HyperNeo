import { isDeepStrictEqual } from 'node:util';
import { neoToolDescription } from '@hyperneo/prompts';
import { coreTodoPolicy } from './core-todo-checks.ts';
import { planNeoTodoDraft, type NeoTodoPolicy } from './todo-operations.ts';
import { NEO_SETTING_PROPOSAL } from './preference-proposal.ts';
import { openHumanCard, replaceHumanCard, requireHumanCard } from './human-card.ts';
import { neoDerivedId } from './derived-id.ts';
import { neoMatterKey } from './proposal.ts';
import { NeoStatusCodesSchema } from './status-codes.ts';
import { WorkerOpenSourceSchema } from '../drivers/worker-identity-schema.ts';
import { WorkRefSchema, type WorkRef } from '../drivers/types.ts';
import { DesktopApprovalSnapshot } from '../desktop/approval-snapshot.ts';
import {
  DesktopSiteRequest,
  NEO_DESKTOP_SITE,
  SITE_WITH_ACTION,
  withAddedSite,
} from '../desktop/app-scope.ts';
import {
  ClipboardActionSnapshot,
  DeleteDialog,
  PaymentFacts,
  PaymentStated,
  paymentMethod,
  StepPlan,
  WorkerActionBase,
  WorkerActionSchema,
  type WorkerAction,
} from '../desktop/worker-action.ts';
import type { NeoQuestionSource } from '@hyperneo/shared/types/neo-ask';
import type {
  NeoAnswerProvenance,
  NeoAsk,
  NeoQuestion,
  NeoQuestionAnswer,
  NeoQuestionAction,
  NeoQuestionClipboardSnapshot,
  NeoTodo,
} from '@hyperneo/shared/types/neo-ask';
import { neoLabelledOptions, isAgentResolvedQuestion } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { MediaFields } from './card-media.ts';
import type {
  NeoAskTodoRepository,
  NeoQuestionDraft,
  NeoCardReplyContext,
} from '../../storage/repositories/neo-ask-todo-repository.ts';
import { DeadLetterImmediatelyError } from '../../storage/job-queue-processor.ts';
import type { Job } from '../../storage/repositories/job-queue-repository.ts';
import { requireLocalUser } from '../operations/caller.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { TodoCheck, requireNeoOpenAsk } from './todo-operations.ts';
import {
  neoHumanMessageRef,
  neoInputWords,
  noNeoInputReads,
  resolveNeoInputMatter,
  type NeoInputBinding,
  type NeoInputReads,
} from './input-matter.ts';
import { NeoGoal } from './matter-goal.ts';
import { ArtifactRefSchema } from '../artifacts/file-contracts.ts';
import { readCardArtifactFacts, unverifiedCardArtifact } from './card-artifact-admission.ts';
import { PublicHandoffReference } from '../handoffs/outbox.ts';
import type { ArtifactRefReader } from '../artifacts/read-operations.ts';
import type { LanguageSetting } from '@hyperneo/shared/types/settings';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import type { StagedWorkerQuestion, TurnQuestionStage } from '../work-queue/follow-through.ts';
import { isNeoButtonOnlyCard, NEO_CARD_BUTTON_ONLY } from './button-only-card.ts';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import { neoAskText } from './intake.ts';
import type { NeoCardPolicyDecision, NeoPack } from './pack-contract.ts';
import { canDiscardNeoQuestion, neoCardPolicy, projectNeoCardActions } from './card-policy.ts';
import {
  matchesPlanSubject,
  neoPlanRefusal,
  NEO_PLAN_SIGNOFF,
  samePlanSteps,
  type PlanFacts,
} from './todo-follow-up.ts';
import { NEO_PLAN_DESIGN_SCOPE, neoDesignScopeCard } from './plan-design-scope.ts';
import { decideCardsAfterHumanMessage, quotesHumanWords } from './stale-card-decision.ts';
import { neoSystemCardCodes, neoSystemCardTold } from './system-cards.ts';

const ReportLine = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\r\n]+$/);
const WorkerQuestion = z.strictObject({
  todoId: z.string().min(1),
  kind: z.enum(['question', 'blocked']),
  title: ReportLine,
  options: z.array(ReportLine).min(2).max(6),
  language: z.enum(['en', 'zh-Hans']),
  action: WorkerActionSchema.optional(),
  site: DesktopSiteRequest.optional(),
  report: z
    .string()
    .min(1)
    .refine((text) => text.trim().length > 0),
});

type ActionFacts = NonNullable<NeoQuestionAction['snapshot']>;

function siteCard(
  { app, site }: z.infer<typeof DesktopSiteRequest>,
  apps: NeoAsk['desktopApps'],
  title: string,
  zh: boolean
): { text: string; options: string[]; confirmText?: string } {
  const name = apps?.find(({ bundleId }) => bundleId.toLowerCase() === app.toLowerCase())?.name;
  return {
    text: [`${zh ? '添加网站' : 'Add a site'} · ${name ?? app}`, site, title].join('\n'),
    options: zh ? ['批准', '不批准'] : ['Approve', "Don't approve"],
  };
}

function clipboardCardText(facts: NeoQuestionClipboardSnapshot, zh: boolean) {
  const size = `${facts.type}, ${facts.byte_length ?? '?'} ${zh ? '字节' : 'bytes'}`;
  const lines = zh
    ? [
        facts.file ? '保存并清空剪贴板' : '清空剪贴板',
        facts.type === null ? '剪贴板为空。' : `剪贴板现有内容：${size}。`,
        facts.file
          ? `保存到新文件 ${facts.file}，然后清空剪贴板。工作者可以读取这个文件。`
          : '清空剪贴板一次，以便复制机密内容。',
        `任务应用：${facts.bundle}（不能证明内容由它写入）`,
      ]
    : [
        facts.file ? 'Save and clear clipboard' : 'Clear clipboard',
        facts.type === null ? 'The clipboard is empty.' : `The clipboard holds ${size}.`,
        facts.file
          ? `Save it to the new file ${facts.file}, then clear the clipboard. The worker can read this file.`
          : 'Clear the clipboard once for a secret copy.',
        `Task app: ${facts.bundle} (not proof of who wrote the contents)`,
      ];
  return lines.join('\n');
}

function workerActionCard(
  action: NeoQuestionAction,
  language: z.infer<typeof WorkerQuestion>['language']
) {
  const zh = language === 'zh-Hans';
  const options = zh ? ['批准', '不批准'] : ['Approve', "Don't approve"];
  if (action.kind === 'clipboard' && action.snapshot && 'change_count' in action.snapshot)
    return { text: clipboardCardText(action.snapshot, zh), options };
  if (action.kind === 'step') {
    const { site, steps } = action.plan!;
    const heading = zh ? '\u8868\u5355\u6b65\u9aa4 · 10 \u5206\u949f' : 'Form steps · 10 min';
    const input = zh
      ? { click: '\u70b9\u51fb', press_key: '\u6309\u56de\u8f66\u952e' }
      : { click: 'Click', press_key: 'Return' };
    return {
      options,
      text: [
        heading,
        `${site} · ${action.app} #${action.call.args.window_id}`,
        ...steps.map(
          ({ page, tool, label, leadsTo }, i) =>
            `${i + 1}. ${page} · ${input[tool]} “${label}” → ${leadsTo}`
        ),
      ].join('\n'),
    };
  }
  if (action.kind === 'delete' && action.confirm) {
    const { item, texts, buttons, press } = action.confirm;
    const prompt = zh
      ? `删除“${item}”并点击“${press}”确认`
      : `Delete “${item}” and confirm with “${press}”`;
    const choices = buttons.map((label) => `[${label}]`).join(' ');
    return {
      text: [prompt, action.app, ...texts, choices].join('\n'),
      options,
      confirmText: prompt,
    };
  }
  const kind = {
    payment: ['Payment', '付款'],
    account: ['Submission or account change', '\u63d0\u4ea4\u6216\u8d26\u6237\u66f4\u6539'],
    send: ['Send', '发送'],
    delete: ['Delete', '删除'],
    clipboard: ['Clipboard', '剪贴板'],
    unclear: ['Unclear button', '作用不明的按钮'],
  }[action.kind];
  const lines = [`${kind[zh ? 1 : 0]} · ${action.app}`, ...paymentCardLines(action, zh)];
  const snapshot = action.snapshot && 'window' in action.snapshot ? action.snapshot : undefined;
  if (action.kind === 'unclear' && snapshot) {
    const { window, target, payment } = snapshot;
    const site = payment?.address ? URL.parse(payment.address)?.origin : undefined;
    const where = [window, site].filter(Boolean).join(' · ');
    lines.push(
      zh
        ? `在 ${where} 按下“${target.label}”可能会下单，并从已保存的付款方式扣款。`
        : `Pressing “${target.label}” on ${where} may place the order and charge a saved payment method.`
    );
  }
  return { text: [...lines, action.summary].join('\n'), options };
}

function paymentCardLines({ snapshot, app }: NeoQuestionAction, zh: boolean) {
  const facts = snapshot && 'window' in snapshot ? snapshot.payment : undefined;
  if (!facts?.amount) return [];
  const url = facts.address ? URL.parse(facts.address) : null;
  const selected = paymentMethod(facts);
  const method =
    ('value' in selected && selected.value) || (zh ? '页面未显示' : 'not shown on the page');
  const [amount, payee, shown] = zh
    ? ['金额：', '收款方：', '付款方式：']
    : ['Amount: ', 'Payee: ', 'Method: '];
  return [
    url?.origin ?? app,
    `${amount}${facts.amount.join(' ')}`,
    `${payee}${[url?.hostname ?? app, ...facts.payee].join(' · ')}`,
    `${shown}${method}`,
  ];
}

export const expectedReportLanguage = (configured: LanguageSetting | undefined) =>
  configured === 'system' || !configured
    ? Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh')
      ? 'zh-Hans'
      : 'en'
    : configured;

const APPROVAL_WAITING =
  'approval_waiting: your approval request still waits for its card, and this question would replace it. End the turn and wait, or report again without question and options.';

const sameRef = (found: WorkRef | null | undefined, ref: WorkRef) =>
  found?.adapter === ref.adapter && found.id === ref.id && found.daemon === ref.daemon;

export async function stageNeoWorkerQuestion(
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  ref: WorkRef,
  raw: unknown,
  language: LanguageSetting | undefined,
  readAction: (todoId: string, action: WorkerAction) => Promise<string | { snapshot: ActionFacts }>,
  staged: (todo: NeoTodo, question: StagedWorkerQuestion, reportId: string) => void
): Promise<{ ok: true } | Rejection> {
  const expected = expectedReportLanguage(language);
  const parsed = WorkerQuestion.safeParse({ language: expected, ...(raw as object) });
  if (!parsed.success)
    return { ok: false, reason: 'invalid_report: use a short title and 2–6 short options.' };
  const { todoId, ...question } = parsed.data;
  if (question.language !== expected)
    return { ok: false, reason: `report_language: provide the card in ${expected}.` };
  const assignedTodo = () => {
    const todo = store.getTodo(todoId);
    const assigned = sessions.readRef(todoId);
    return todo &&
      store.getMatter(todo.askId)?.status === 'open' &&
      ['doing', 'blocked'].includes(todo.state) &&
      sameRef(assigned, ref)
      ? todo
      : null;
  };
  const unassigned = {
    ok: false,
    reason: 'report_assignment: choose a current todo assigned to this worker.',
  } as const;
  if (question.site) {
    const todo = assignedTodo();
    if (!todo) return unassigned;
    if (question.action) return { ok: false, reason: SITE_WITH_ACTION };
    const added = withAddedSite(
      store.getMatter(todo.askId)?.desktopApps ?? [],
      question.site,
      todo.desktopApps
    );
    if ('reason' in added) return { ok: false, reason: added.reason };
  }
  let snapshot: ActionFacts | undefined;
  if (question.action) {
    if (!assignedTodo()) return unassigned;
    const observed = await readAction(todoId, question.action);
    if (typeof observed === 'string') return { ok: false, reason: observed };
    snapshot = observed.snapshot;
    if ('confirm' in question.action && question.action.confirm && !('deleteItem' in snapshot))
      return {
        ok: false,
        reason:
          'delete_row_unverified: the list row that owns this button and shows confirm.item could not be proved. Resubmit without confirm; the dialog button then needs its own card.',
      };
  }
  const stagedQuestion = snapshot ? { ...question, snapshot } : question;
  const now = Date.now();
  return store.inTransaction(() => {
    const todo = assignedTodo();
    if (!todo) return unassigned;
    const waiting = sessions.readNudge(todoId)?.workerQuestion;
    if ((waiting?.action || waiting?.site) && !question.action && !question.site)
      return { ok: false, reason: APPROVAL_WAITING };
    const dispatchId = sessions.inputs.list(todoId).at(-1)?.id ?? '';
    const recorded = store.updateTodo(todo, { report: question.report }, now);
    const reportId = neoDerivedId(
      JSON.stringify([
        dispatchId,
        question.title,
        question.options,
        ...(question.action ? [question.action] : []),
        ...(question.site ? [question.site] : []),
      ])
    );
    sessions.recordNudge(todoId, {
      ...(sessions.readNudge(todoId) ?? { since: now, nudges: 0 }),
      blockerReport: {
        id: reportId,
        dispatchId,
        at: now,
        triagedAt: recorded.updatedAt,
      },
      workerQuestion: stagedQuestion,
    });
    staged(recorded, stagedQuestion, reportId);
    return { ok: true };
  });
}

export const NO_STAGED_WORKER_QUESTION =
  'no_worker_question: this todo has no worker question to relay.';

async function checkCard(
  packs: readonly Pick<NeoPack, 'checkCard'>[],
  input: Parameters<NonNullable<NeoPack['checkCard']>>[0]
) {
  for (const pack of packs) {
    const reason = await pack.checkCard?.(input);
    if (reason) return reason;
  }
  return null;
}

export function createNeoWorkerQuestionWriter(
  store: NeoAskTodoRepository,
  sessions: NeoTodoSessionRepository,
  language: () => LanguageSetting | undefined,
  readSource: (ref: WorkRef) => Promise<NeoQuestionSource | null>,
  stored: (question: NeoQuestion) => void = () => {},
  cause?: string,
  answerInApp = false,
  turnStage?: TurnQuestionStage,
  snapshot?: ActionFacts,
  packs: readonly Pick<NeoPack, 'checkCard'>[] = []
) {
  const schema = answerInApp
    ? WorkerQuestion.extend({ options: z.array(ReportLine).max(6) })
    : WorkerQuestion;
  const write = (superpipe({})('neo.question.storeWorkerReport') as PipelineAPI)
    .input(['ref', 'raw'])
    .pipe(
      (raw: unknown) => {
        const parsed = schema.safeParse(raw);
        return parsed.success
          ? { value: parsed.data }
          : fail('invalid_report: use a short title and 2–6 short options.');
      },
      'raw',
      'result:outcome'
    )
    .pipe(
      (input: z.infer<typeof WorkerQuestion>) => {
        const expected = expectedReportLanguage(language());
        return input.language === expected
          ? { value: input }
          : fail(`report_language: provide the card in ${expected}.`);
      },
      'outcome',
      'result:outcome'
    )
    .pipe((input: z.infer<typeof WorkerQuestion>) => input, 'outcome', 'input')
    .pipe(
      async (ref: WorkRef) => {
        const source = await readSource(ref);
        return source && sameRef(source, ref)
          ? { value: source }
          : fail('source_session_unavailable: no readable reporting worker.');
      },
      'ref',
      'result:outcome'
    )
    .pipe(
      async (input: z.infer<typeof WorkerQuestion>, ref: WorkRef, source: NeoQuestionSource) => {
        const inChinese = input.language === 'zh-Hans';
        const action: NeoQuestionAction | undefined = input.action && {
          ...input.action,
          ...(snapshot && { snapshot }),
        };
        const cardText = action
          ? workerActionCard(action, input.language)
          : input.site
            ? siteCard(
                input.site,
                [
                  ...(store.getMatter(store.getTodo(input.todoId)?.askId ?? '')?.desktopApps ?? []),
                  ...(store.getTodo(input.todoId)?.desktopApps ?? []),
                ],
                input.title,
                inChinese
              )
            : answerInApp
              ? {
                  text: `${input.title} ${inChinese ? '请在应用中回答。' : 'Answer in the app.'}`,
                  options: [inChinese ? '已在应用中回答' : 'I answered in the app'],
                }
              : { text: input.title, options: input.options };
        const { text, options } = cardText;
        if (action && 'confirmText' in cardText) action.confirmText = cardText.confirmText;
        const document =
          action || input.site
            ? null
            : answerInApp
              ? [input.report, ...input.options.map((option) => `- ${option}`)].join('\n')
              : input.report;
        const reason = await checkCard(packs, {
          kind: 'choice',
          text,
          options,
          document: document ?? undefined,
          retireWhen: store.getTodo(input.todoId)?.check ?? undefined,
        });
        if (reason) return fail(reason).reason;
        let rejection = 'report_assignment: choose a current todo assigned to this worker.';
        const id = crypto.randomUUID();
        const question = store.writeCardReply(null, id, () => {
          if (turnStage && !sessions.matchesTurnQuestionStage(input.todoId, turnStage)) {
            rejection = NO_STAGED_WORKER_QUESTION;
            return null;
          }
          const todo = store.getTodo(input.todoId);
          const assigned = sessions.readRef(input.todoId);
          if (!todo || !['doing', 'blocked'].includes(todo.state) || !sameRef(assigned, ref))
            return null;
          if (store.getMatter(todo.askId)?.status !== 'open') {
            rejection = 'ask_settled: this ask is no longer open.';
            return null;
          }
          const open = store
            .listQuestions(todo.askId)
            .filter((q) => q.todoId === todo.id && q.state === 'open');
          const existing =
            open.find(
              (q) =>
                q.text === text &&
                q.document === document &&
                JSON.stringify(q.action) === JSON.stringify(action) &&
                JSON.stringify(q.options) === JSON.stringify(options) &&
                (answerInApp
                  ? q.sourceSession?.id === source.id &&
                    q.sourceSession.adapter === source.adapter &&
                    q.sourceSession.daemon === source.daemon
                  : store.questionAnswers.list(q.id).some((route) => route.todoId === todo.id))
            ) ?? null;
          if (!existing && open.length) {
            rejection = `card_open: card ${open[0].id} is already open on this todo; wait for its answer.`;
            return null;
          }
          const allowed =
            existing || action || input.site
              ? null
              : requireHumanCard({ text, kind: 'choice' as const }, language());
          if (allowed && 'reason' in allowed) {
            rejection = allowed.reason.reason;
            return null;
          }
          const card =
            existing ??
            openHumanCard(
              store,
              id,
              todo.askId,
              {
                text,
                kind: 'choice',
                options,
                multiple: false,
                noLabel: null,
                yesLabel: null,
                todoId: todo.id,
                sourceSession: source,
                document,
                cause: input.site ? NEO_DESKTOP_SITE : cause,
                ...(input.site ? { subject: input.site } : {}),
                ...(action ? { action } : {}),
              },
              Date.now()
            );
          store.updateTodo(todo, { report: input.report }, Date.now());
          if (!answerInApp) store.questionAnswers.bind(card.id, todo.id, source);
          stored(card);
          return card;
        });
        return question
          ? { ok: true as const, question }
          : { ok: false as const, reason: rejection };
      },
      ['input', 'ref', 'outcome'],
      'outcome'
    )
    .endAsync('outcome') as (ref: WorkRef, raw: unknown) => Promise<QuestionReceipt | Rejection>;
  return write;
}

type Rejection = { ok: false; reason: string };
type Gate<T> = { value: T } | { reason: Rejection };
type QuestionReceipt = { ok: true; question: NeoQuestion; records?: string[] };

const fail = (reason: string): { reason: Rejection } => ({ reason: { ok: false, reason } });
const QUESTION_CLOSED = 'question_closed: this question is no longer open.';
const QUESTION_HELD =
  'question_held: the human put this card aside; leave it until they answer it or take it back.';

const Text = z.string().trim().min(1);

const ArchiveRefs = z.object({ refs: z.array(WorkRefSchema).min(1).max(50) });
const Artifacts = z
  .array(z.union([ArtifactRefSchema, PublicHandoffReference]))
  .max(16)
  .readonly()
  .optional();
const questionPolicies = () => [{ id: 'core', todos: coreTodoPolicy }];
const Asked = {
  intent: z
    .strictObject({ pack: Text, kind: Text })
    .optional()
    .describe('The pack and kind of the approval this card asks for.'),
  retireWhen: TodoCheck.optional().describe(
    'Pack check that retires this card when satisfied. Defaults to the linked todo check; required without a linked todo check.'
  ),
  focused: z.boolean().optional(),
  sourceSession: WorkRefSchema.optional(),
  artifacts: Artifacts,
  document: Text.optional().describe('Full detail shown apart from the short card text.'),
  todoId: Text.optional().describe('The todo this card belongs to.'),
  askId: Text.optional().describe(
    'For a human request, pass input. When a plain human message continues an open matter you own, also pass its askId. For a request from another session, pass the ask on its `<session-message>` tag.'
  ),
  input: Text.optional().describe(
    'The id on the `<human-message>` tag this question serves. A question on an unbound message stands alone unless the draft needs a matter.'
  ),
  goal: NeoGoal,
  sourcePlan: Text.max(300)
    .nullable()
    .optional()
    .describe(
      'For a draft that opens a matter, give the source plan link or null. A non-null source plan needs a matter. Leave it out for an existing matter or an ordinary standalone question.'
    ),
  text: Text,
  replyTo: z.array(z.uuid()).max(100).optional(),
  replaces: Text.optional(),
  buttonOnly: z.literal(true).optional().describe('Require a button answer on a choice card.'),
  archive: ArchiveRefs.optional().describe(
    'Sessions this one-option card asks the human to archive. Show every title in text; pressing the option archives them.'
  ),
};

const AskKinds = z.discriminatedUnion('kind', [
  z.object({
    ...Asked,
    kind: z.literal('choice'),
    options: z.array(Text).min(1).max(6),
    nonApprovalPurpose: Text.optional().describe(
      'What this choice checks without granting approval, such as release timing. Phone QA requires screenshot evidence.'
    ),
    signoff: z.literal(true).optional().describe('Ask the human to sign off on a plan.'),
    designScope: z
      .literal(true)
      .optional()
      .describe(
        'Ask the human whether sign-off for the plan todoId covers only its design. The daemon supplies the card text and option. The matter still requires implementation.'
      ),
    todos: z.array(Text).min(1).optional().describe('Exact live step IDs for a plan sign-off.'),
    details: z
      .record(Text, Text)
      .optional()
      .describe("One short line shown under an option, keyed by that option's exact text."),
    recommended: Text.optional().describe(
      'The exact text of the option you recommend; the card tags it without selecting it.'
    ),
    multiple: z.boolean().default(false),
  }),
  z.object({ ...Asked, kind: z.literal('reply') }),
]);
const Ask = AskKinds.refine(
  (input) => input.askId || input.input || (input.buttonOnly && input.retireWhen),
  {
    message: 'Pass input for a human request, or askId for follow-up work.',
  }
).refine((input) => ('todoId' in input && input.todoId) || input.retireWhen, {
  message: 'retireWhen is required without a linked todo; supply {pack, kind, params}.',
  path: ['retireWhen'],
});
const RelayAsk = z
  .strictObject({
    kind: z.literal('relay'),
    todoId: Text.optional(),
    session: Text.optional().describe('The notice key of a session with no todo.'),
    text: ReportLine,
    options: z.array(ReportLine).max(6),
  })
  .refine((input) => !input.todoId !== !input.session, {
    message: 'Pass todoId, or session for a session with no todo.',
  });

type StandaloneInput = { sessionId: string; inputMessageId: string };
type Bound = z.infer<typeof Ask> & { standalone?: StandaloneInput };

function questionNeedsMatter(input: z.infer<typeof Ask>) {
  return (
    input.todoId ||
    input.archive ||
    input.sourceSession ||
    input.sourcePlan != null ||
    (input.kind === 'choice' && (input.todos || input.signoff || input.designScope))
  );
}

const Discard = z.strictObject({ questionId: Text, reason: Text });
const Retire = z.object({ questionId: Text, reason: Text, messageId: Text.optional() });
const DiscardResult = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
const Hold = z.object({ questionId: Text, held: z.boolean(), requestId: z.uuid() });
type Relay = { todoId?: string; session?: string; title: string; options: string[] };

const Answer = z.object({
  confirmedCombined: z.boolean().optional(),
  questionId: Text,
  answer: z.union([z.string(), z.array(z.string())]),
});

const RecordReply = Answer.omit({ confirmedCombined: true })
  .extend({
    answer: Answer.shape.answer.optional(),
    messageId: z.uuid(),
  })
  .strict();
type RecordReply = z.infer<typeof RecordReply>;
const RecordReplyResult = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({ ok: z.literal(true), answer: Answer.shape.answer, words: z.string() }),
]);
type ReplyPlan = {
  question: NeoQuestion;
  answer: NeoQuestionAnswer;
  provenance: NeoAnswerProvenance;
};

const buttonRequired = () => fail('button_required: the human must use the card button.');

function planRecordedReply(
  question: NeoQuestion,
  input: RecordReply,
  message: NeoConversationAsk | null,
  sessionId: string,
  routed: boolean
): Gate<ReplyPlan> {
  if (
    !message ||
    message.askOrigin.sessionId !== sessionId ||
    message.askOrigin.messageId !== input.messageId ||
    message.replyTo?.kind !== 'question' ||
    message.replyTo.id !== question.id
  )
    return fail('unrelated_message: cite a human message replying to this card.');
  const words = neoAskText(message.content, '\n');
  const useWords = question.kind === 'reply' || (question.kind === 'choice' && routed);
  const answer = useWords ? words : input.answer;
  if (
    !words.trim() ||
    answer === undefined ||
    (Array.isArray(answer) && !answer.length) ||
    (useWords && input.answer !== undefined)
  )
    return fail('invalid_answer: give a card option or omit the answer on a free reply card.');
  const planned = useWords ? { value: { answer } } : planNeoQuestionAnswer(question, answer);
  if ('reason' in planned) return fail('invalid_answer: use one of the answers on this card.');
  const at = Date.parse(message.createdAt);
  return {
    value: {
      question,
      answer: planned.value.answer,
      provenance: {
        words,
        via: 'neo-chat',
        viaName: 'Neo',
        where: input.messageId,
        when: message.createdAt,
        at,
      },
    },
  };
}

const Get = z.object({
  questionId: z
    .string()
    .trim()
    .min(1)
    .meta({ aliases: ['id'] }),
});

const AnswerDelivery = z.object({
  id: z.string(),
  questionId: z.string(),
  todoId: z.string(),
  sourceSession: WorkerOpenSourceSchema,
  answer: z.union([z.string(), z.array(z.string())]).nullable(),
  answeredBy: z.enum(['button', 'chat', 'agent']).nullable(),
  answeredAt: z.number().nullable(),
  receipt: z.string().nullable(),
  acceptedAt: z.number().nullable(),
  state: z.enum(['waiting', 'pending', 'accepted']),
});

const Followup = z
  .union([z.enum(['done', 'uncertain']), z.templateLiteral(['refused:', z.string()])])
  .optional();

export const NeoQuestionSchema = z.object({
  ...MediaFields,
  discardAction: z.literal(true).optional(),
  retireWhen: TodoCheck.optional(),
  sourceSession: WorkerOpenSourceSchema.optional(),
  artifacts: Artifacts,
  todoId: z.string().nullable().optional(),
  document: z.string().nullable().optional(),
  replyTo: z.array(z.uuid()).optional(),
  cause: z.string().nullable().optional(),
  heldAt: z.number().nullable().optional(),
  id: z.string(),
  askId: z.string(),
  text: z.string(),
  kind: z.enum(['yesno', 'choice', 'reply']),
  options: z.array(z.string()).nullable(),
  optionDetails: z.record(z.string(), z.string()).optional(),
  recommended: z.string().optional(),
  multiple: z.boolean(),
  noLabel: z.string().nullable(),
  yesLabel: z.string().nullable(),
  todos: z.array(z.string()),
  confirm: z.object({ path: z.string(), sha256: z.string() }).nullable().optional(),
  archive: ArchiveRefs.nullable().optional(),
  action: WorkerActionBase.extend({
    plan: StepPlan.optional(),
    confirm: DeleteDialog.optional(),
    confirmText: z.string().optional(),
    payment: PaymentStated.optional(),
    snapshot: z
      .union([
        DesktopApprovalSnapshot.extend({ payment: PaymentFacts.optional() }),
        ClipboardActionSnapshot,
      ])
      .optional(),
    call: z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()) }),
    outcome: z
      .union([
        z.literal('pending'),
        z.object({ refused: z.string() }),
        z.object({ done: z.string(), followup: Followup }),
        z.object({ not_done: z.string(), followup: Followup }),
        z.object({ unknown: z.string(), followup: Followup }),
      ])
      .optional(),
  }).optional(),
  state: z.enum(['open', 'answered', 'retired']),
  answer: z.union([z.string(), z.array(z.string())]).nullable(),
  answerProvenance: z
    .object({
      words: z.string(),
      via: z.string(),
      viaName: z.string(),
      where: z.string(),
      when: z.string(),
      at: z.number(),
    })
    .optional(),
  answeredBy: z.enum(['button', 'chat']).nullable(),
  answeredAt: z.number().nullable(),
  retiredReason: z.string().nullable(),
  replacedBy: z.string().nullable(),
  createdAt: z.number(),
});

export const StandaloneQuestionSchema = NeoQuestionSchema.omit({ askId: true }).extend({
  sessionId: z.string(),
  textCodes: NeoStatusCodesSchema,
  optionCodes: NeoStatusCodesSchema,
});

const CardFields = NeoQuestionSchema.pick({
  id: true,
  text: true,
  kind: true,
  state: true,
  replacedBy: true,
  options: true,
  optionDetails: true,
  multiple: true,
  yesLabel: true,
  noLabel: true,
  answer: true,
  answerProvenance: true,
  answeredBy: true,
  answeredAt: true,
  retiredReason: true,
  confirm: true,
  document: true,
  replyTo: true,
  todoId: true,
  artifacts: true,
  sourceSession: true,
  retireWhen: true,
  heldAt: true,
  discardAction: true,
});
const cardFields = Object.keys(CardFields.shape) as (keyof typeof CardFields.shape)[];
const omittedWhenEmpty = new Set<keyof typeof CardFields.shape>([
  'optionDetails',
  'answerProvenance',
  'artifacts',
  'sourceSession',
  'retireWhen',
  'replyTo',
  'todoId',
  'heldAt',
  'discardAction',
]);

const QuestionReadResult = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({
    ok: z.literal(true),
    question: CardFields.extend({
      textCodes: NeoStatusCodesSchema,
      optionCodes: NeoStatusCodesSchema,
    }),
    answeredByHuman: z.boolean(),
    resolvedByAgent: z.boolean(),
    answerDelivery: z.array(AnswerDelivery).optional(),
  }),
]);

export function readNeoQuestion(
  question: NeoQuestion | null,
  packs: Parameters<typeof neoSystemCardCodes>[2]
): z.infer<typeof QuestionReadResult> {
  if (!question) return { ok: false, reason: 'not_found: no such question.' };
  const fields = Object.fromEntries(
    cardFields.flatMap((key) =>
      omittedWhenEmpty.has(key) && !question[key] ? [] : [[key, question[key]]]
    )
  ) as z.infer<typeof CardFields>;
  return {
    ok: true,
    question: { ...fields, ...neoSystemCardCodes(question, [], packs) },
    answeredByHuman: question.state === 'answered',
    resolvedByAgent: isAgentResolvedQuestion(question),
  };
}

const QuestionRejected = z.object({ ok: z.literal(false), reason: z.string() });
const QuestionAccepted = z.object({
  ok: z.literal(true),
  question: NeoQuestionSchema,
  records: z.array(z.string()).optional(),
});
const AskResult = z.union([
  QuestionRejected,
  QuestionAccepted.extend({
    question: NeoQuestionSchema.extend({
      askId: NeoQuestionSchema.shape.askId.optional(),
      sessionId: StandaloneQuestionSchema.shape.sessionId.optional(),
    }).refine(({ askId, sessionId }) => (askId === undefined) !== (sessionId === undefined)),
  }),
]);
const QuestionResult = z.union([
  QuestionRejected,
  QuestionAccepted.extend({ question: z.union([NeoQuestionSchema, StandaloneQuestionSchema]) }),
]);
type StandaloneCardPolicy = Extract<NeoCardPolicyDecision, { kind: 'standalone' }>;

function planStandaloneReplacement(
  matching: readonly NeoQuestion[],
  before: ReadonlySet<string>,
  match: StandaloneCardPolicy['match'],
  draft: NeoQuestionDraft
) {
  const existing = matching.find(
    (question) =>
      match(question) === 'reuse' &&
      question.text === draft.text &&
      (question.document ?? null) === (draft.document ?? null) &&
      question.multiple === draft.multiple &&
      question.recommended === draft.recommended &&
      isDeepStrictEqual(question.options, draft.options) &&
      isDeepStrictEqual(question.optionDetails, draft.optionDetails)
  );
  const outdated = matching.filter((question) => question !== existing);
  return outdated.some(({ id }) => !before.has(id)) ? null : { existing, outdated };
}

function planStandaloneCard(input: z.infer<typeof Ask>, caller: OperationCaller) {
  if (caller.source !== 'mcp' || caller.role !== 'neo' || !caller.sessionId)
    return fail('standalone_owner_required: only a Neo session can open this card.');
  if (
    input.kind !== 'choice' ||
    !input.buttonOnly ||
    input.signoff ||
    input.designScope ||
    input.todos ||
    input.archive ||
    input.askId ||
    input.input ||
    input.todoId ||
    input.focused ||
    input.sourceSession ||
    input.artifacts?.length ||
    input.replyTo?.length ||
    input.replaces
  )
    return fail('standalone_scope: use an independent button-only choice for this approval.');
  const draft = planQuestionDraft(input);
  return 'reason' in draft ? draft : { value: { sessionId: caller.sessionId, draft: draft.value } };
}

type QuestionPlan = {
  ask: NeoAsk | null;
  draft: NeoQuestionDraft;
  records?: string[];
};

export function requireNeoQuestionCard(
  draft: NeoQuestionDraft,
  language: Parameters<typeof requireHumanCard>[1]
) {
  return draft.cause === NEO_PLAN_DESIGN_SCOPE
    ? { value: draft }
    : requireHumanCard(draft, language);
}

export function planNeoQuestion(
  ask: NeoAsk | null,
  questions: readonly NeoQuestion[],
  input: z.infer<typeof Ask>,
  todo?: NeoTodo | null,
  sourceSession?: NeoQuestionSource,
  policies: readonly NeoTodoPolicy[] = questionPolicies(),
  planFacts?: PlanFacts
): Gate<QuestionPlan> {
  if (input.focused && !sourceSession)
    return fail('source_session_unavailable: focused discussion needs one readable session.');
  const requestedTodoId = 'todoId' in input ? input.todoId : undefined;
  const todoId =
    requestedTodoId &&
    todo?.id === requestedTodoId &&
    todo.askId === ask?.id &&
    (input.kind === 'choice' && input.designScope
      ? todo.state !== 'removed'
      : !['done', 'removed'].includes(todo.state))
      ? requestedTodoId
      : undefined;
  const signoff = input.kind === 'choice' && input.signoff === true;
  const designScope = input.kind === 'choice' && input.designScope === true;
  if (designScope) {
    if (!todoId || !todo?.plan) return fail('plan_required: designScope needs a plan todoId.');
    if (todo.deliveryScope === 'design') return fail('already_design: the plan is design-only.');
    if (
      signoff ||
      input.multiple ||
      input.retireWhen ||
      input.buttonOnly ||
      input.details ||
      input.recommended ||
      input.archive ||
      input.replaces
    )
      return fail(
        'design_scope_kind: a designScope card decides only the scope; leave out signoff, buttonOnly (it is button-only already), archive, replaces, retireWhen, multiple, details and recommended.'
      );
  }
  if (input.buttonOnly && (signoff || input.kind === 'reply'))
    return fail('button_only_kind: buttonOnly needs a choice card without plan sign-off.');
  if (input.kind === 'choice' && input.todos && !signoff)
    return fail('signoff_required: pass todos only for plan sign-off.');
  if (signoff) {
    if (!todoId || !planFacts?.plan || !todo)
      return fail('plan_required: sign-off requires a current plan.');
    if (input.options.length !== 1 || input.multiple || input.retireWhen)
      return fail('signoff_kind: use a single option without retireWhen.');
    if (planFacts.managed) return fail('plan_signoff_is_daemon_owned');
    const missing = neoPlanRefusal(planFacts, 'steps');
    if (missing) return fail(missing);
    if (!input.todos || !samePlanSteps(input.todos, planFacts.steps))
      return fail('plan_steps_changed: Name exactly the current plan steps.');
    const unchecked = neoPlanRefusal(planFacts, 'check');
    if (unchecked) return fail(unchecked);
    if (!planFacts.subject)
      return fail(
        'plan_revision_missing: wait for the current design revision before asking for sign-off.'
      );
  }
  if (!signoff && !designScope && !input.retireWhen && (!todoId || !todo?.check))
    return fail(
      'retire_when_required: no linked todo check; supply retireWhen {pack, kind, params}.'
    );
  let checkRecords: string[] | undefined;
  if (input.retireWhen) {
    const checked = planNeoTodoDraft(
      { check: input.retireWhen, instruction: todoId ? todo!.instruction : null },
      policies
    );
    if ('reason' in checked) return checked;
    const check = input.retireWhen;
    if (
      !ask &&
      !policies.find((pack) => pack.id === check.pack)?.todos?.supportsStandaloneCheck?.(check)
    )
      return fail(
        'retire_when_needs_matter: pick a check that can run without a matter, or attach the question to an open matter.'
      );
    checkRecords = checked.value.records;
  }
  const records =
    requestedTodoId && !todoId
      ? {
          records: [
            ...(checkRecords ?? []),
            'todo_closed: the todo reference is not current; this question is recorded on the ask without linking that todo.',
          ],
        }
      : checkRecords
        ? { records: checkRecords }
        : {};
  const draft = planQuestionDraft(input);
  return 'reason' in draft
    ? draft
    : {
        value: {
          ask,
          draft: {
            ...draft.value,
            ...(signoff
              ? {
                  cause: NEO_PLAN_SIGNOFF,
                  todos: input.todos,
                  subject: planFacts?.subject
                    ? {
                        ...planFacts.subject,
                        ...(planFacts.todo.planCheck && 'attempt' in planFacts.todo.planCheck
                          ? { attempt: planFacts.todo.planCheck.attempt.id }
                          : {}),
                      }
                    : undefined,
                }
              : {}),
            ...(designScope ? { cause: NEO_PLAN_DESIGN_SCOPE } : {}),
            ...(sourceSession ? { sourceSession } : {}),
            ...(todoId ? { todoId } : {}),
            ...(designScope && todo ? neoDesignScopeCard(todo) : {}),
          },
          ...records,
        },
      };
}

function planQuestionDraft(input: z.infer<typeof Ask>): Gate<NeoQuestionDraft> {
  if (input.kind === 'choice') {
    const unknown = [...Object.keys(input.details ?? {}), input.recommended ?? []]
      .flat()
      .filter((option) => !input.options.includes(option));
    if (unknown.length)
      return fail(
        `option_unknown: details and recommended must name an option exactly; not options: ${unknown.join(', ')}.`
      );
  }
  return {
    value: {
      ...(input.buttonOnly ? { cause: NEO_CARD_BUTTON_ONLY } : {}),
      ...(input.retireWhen ? { retireWhen: input.retireWhen } : {}),
      text: input.text,
      ...(input.artifacts ? { artifacts: input.artifacts } : {}),
      ...('document' in input && input.document ? { document: input.document } : {}),
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      kind: input.kind,
      options: input.kind === 'choice' ? input.options : null,
      ...(input.kind === 'choice' && input.details && Object.keys(input.details).length
        ? { optionDetails: input.details }
        : {}),
      ...(input.kind === 'choice' && input.recommended ? { recommended: input.recommended } : {}),
      multiple: input.kind === 'choice' && input.multiple,
      noLabel: null,
      yesLabel: null,
      ...(input.archive ? { archive: input.archive } : {}),
    },
  };
}

export function requireArchiveProposal(
  input: z.infer<typeof Ask>,
  sources: readonly (NeoQuestionSource | null)[]
): { reason: Rejection } | null {
  if (!input.archive) return null;
  if (input.kind !== 'choice' || input.multiple || input.options.length !== 1)
    return fail('archive_kind: only a one-option choice archives sessions.');
  const remote = input.archive.refs.filter((ref) => ref.daemon);
  if (remote.length)
    return fail(
      `archive_remote: an approval cannot reach another daemon; ask Neo there for ${remote.map((ref) => `${ref.daemon}:${ref.id}`).join(', ')}.`
    );
  const unreadable = input.archive.refs.filter((_, index) => !sources[index]);
  if (unreadable.length)
    return fail(
      `source_session_unavailable: cannot read ${unreadable.map((ref) => `${ref.adapter}:${ref.id}`).join(', ')}; leave it off the card.`
    );
  const shown = `${input.text}\n${('document' in input && input.document) || ''}`
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])?\s*/, '').trim());
  const wanted = new Map<string, number>();
  input.archive.refs.forEach((ref, index) => {
    const title = sources[index]?.name ?? ref.id;
    wanted.set(title, (wanted.get(title) ?? 0) + 1);
  });
  const hidden = [...wanted].flatMap(([title, count]) =>
    shown.filter((line) => line === title).length >= count ? [] : [title]
  );
  return hidden.length
    ? fail(
        `archive_body: list each session's title on its own line in the question text or document, once per session; missing: ${hidden.join(', ')}.`
      )
    : null;
}

export function requireNeoQuestionReplaceable(
  replaced: NeoQuestion | null,
  sameScope: boolean,
  replaces: string | undefined,
  buttonOnly: boolean
): Gate<NeoQuestion | null> {
  if (replaces === undefined) return { value: null };
  if (!replaced) return fail(`not_found: no question ${replaces}.`);
  if (!sameScope)
    return fail(`other_ask: question ${replaces} belongs to another ask; replace only this ask's.`);
  if (replaced.state === 'open' && (buttonOnly || replaced.cause === NEO_PLAN_SIGNOFF))
    return fail('human_decision_required: the human must answer this card.');
  return { value: replaced.state === 'open' ? replaced : null };
}

export function planNeoQuestionAnswer(
  question: NeoQuestion | null,
  answer: NeoQuestionAnswer
): Gate<{ question: NeoQuestion; answer: NeoQuestionAnswer }> {
  if (!question) return fail('not_found: no such question.');
  if (question.state !== 'open')
    return fail(`question_closed: this question is ${question.state}.`);
  const picked = [answer].flat();
  const allowed =
    question.kind === 'yesno'
      ? typeof answer === 'string' && (answer === 'no' || answer === 'yes')
      : question.kind === 'reply'
        ? typeof answer === 'string' && answer.trim().length > 0
        : picked.every((value) => question.options?.includes(value)) &&
          (question.kind !== 'choice' || question.multiple || picked.length === 1);
  if (!allowed)
    return fail(`answer_invalid: that is not an answer to this ${question.kind} question.`);
  return {
    value: {
      question,
      answer: question.kind === 'choice' ? picked : answer,
    },
  };
}

export function requireNeoQuestionAnswered(written: {
  question: NeoQuestion | null;
  owner: string | null;
}): Gate<{ question: NeoQuestion; owner: string }> {
  return written.question && written.owner
    ? { value: { question: written.question, owner: written.owner } }
    : fail('question_closed: this question was answered already.');
}

export function neoQuestionAnsweredNote(question: NeoQuestion, matterId?: string | null): string {
  if (
    question.action?.kind === 'payment' &&
    !question.action.outcome &&
    question.answeredBy === 'button'
  ) {
    const summary = question.action.summary;
    return [question.answer].flat()[0] === question.options?.[0]
      ? `The human approved "${summary}". No input was sent. Read the current page and match the amount, currency and payee to the card. Confirm no charge has been made. If anything differs, stop and ask again. Use ask_permission for action_needs_card. If already charged or uncertain, do not pay. Otherwise use the current control once.`
      : `The human declined "${summary}". Do not pay.`;
  }
  if (question.action)
    return `The human pressed ${[question.answer].flat().join(', ')} for "${question.action.summary}". Read the card for the action outcome.`;
  const answer = question.answer ?? '';
  const label = answer === 'yes' ? question.yesLabel : question.noLabel;
  const said =
    question.kind === 'yesno'
      ? label
        ? `${answer} (${label})`
        : `${answer}`
      : neoLabelledOptions(question.options ?? [], [answer].flat()) || 'none';
  if (question.answeredBy === 'chat') {
    const words = question.answerProvenance?.words;
    return words === undefined
      ? `The human replied in chat to "${question.text}"; it was recorded as ${said}.`
      : `The human replied in chat to "${question.text}": ${words} (read as ${said}).`;
  }
  if (isAgentResolvedQuestion(question))
    return `Neo resolved "${question.text}": ${said}. ${question.retiredReason}`;
  const next = neoSystemCardTold(question);
  return next
    ? `The human pressed ${said} on "${question.text}". ${next}`
    : `The human answered "${question.text}": ${said}.${matterId ? ` Matter ${matterId} is open. Add its todos with neo.todo.add using that id as askId.` : ''}`;
}

export type NeoAnswerJob = (
  job: Job,
  told: (owner: string, question: NeoQuestion, note: string) => Promise<void>
) => Promise<void>;

export function createNeoQuestionOperations(
  store: NeoAskTodoRepository,
  registerAnswer: (run: NeoAnswerJob) => void,
  receivedHumanInputs: (
    caller: OperationCaller,
    messageIds: readonly string[]
  ) => readonly string[] | Promise<readonly string[]> = () => [],
  artifact: ArtifactRefReader = () => null,
  readSource: (ref: WorkRef) => Promise<NeoQuestionSource | null> = async () => null,
  replyContext: (
    caller: OperationCaller,
    ids: readonly string[] | undefined,
    askId: string | undefined
  ) => NeoCardReplyContext | null | Promise<NeoCardReplyContext | null> = () => null,
  publicationChanged: (conversationId: string) => void = () => {},
  deliverAnswers: (questionId: string) => Promise<void> = async () => {},
  inputs: NeoInputReads = noNeoInputReads,
  policies: () => readonly (NeoTodoPolicy &
    Pick<NeoPack, 'checkCard' | 'cardPolicy' | 'matterKey' | 'systemCards'>)[] = questionPolicies,
  relay: (input: Relay, caller: OperationCaller) => Promise<unknown> = async () => ({
    ok: false,
    reason: 'no_worker_question: this todo has no worker question to relay.',
  }),
  language: () => LanguageSetting | undefined = () => undefined,
  buttonOnlyCard: (question: NeoQuestion) => boolean | Promise<boolean> = (question) =>
    isNeoButtonOnlyCard(question, store),
  readReply: (
    messageId: string
  ) => NeoConversationAsk | null | Promise<NeoConversationAsk | null> = () => null,
  waitingSource: (todoId: string) => Promise<NeoQuestionSource | null> | null = () => null
) {
  type AskInput = z.infer<typeof Ask> | z.infer<typeof RelayAsk>;
  const isRelay = (input: AskInput): input is z.infer<typeof RelayAsk> => input.kind === 'relay';
  const cardScope = (input: z.infer<typeof Ask>, matterId?: string) => {
    const decision = neoCardPolicy(policies(), {
      kind: 'open',
      proposal: input,
      todos:
        matterId && input.kind === 'choice' && !input.intent
          ? store
              .listTodos(matterId)
              .filter((todo) => todo.state !== 'done' && todo.state !== 'removed')
          : undefined,
    });
    return (
      decision ??
      (input.intent
        ? {
            kind: 'reject' as const,
            reason:
              'card_intent_unsupported: choose an approval intent supported by an installed pack.',
          }
        : null)
    );
  };
  const openStandalone = async (
    input: z.infer<typeof Ask>,
    caller: OperationCaller,
    decision: StandaloneCardPolicy
  ): Promise<{ reason: QuestionReceipt | Rejection }> => {
    const plan = planStandaloneCard(input, caller);
    if ('reason' in plan) return plan;
    const { draft, sessionId } = plan.value;
    const card = requireHumanCard(draft, language());
    if ('reason' in card) return card;
    const candidates = () =>
      store
        .standaloneQuestions()
        .filter((question) => question.sessionId === sessionId && decision.match(question));
    const before = new Set(candidates().map(({ id }) => id));
    const invalid = await decision.verify();
    if (invalid) return fail(invalid.reason);
    return store.inTransaction(() => {
      const current = cardScope(input);
      if (current?.kind !== 'standalone')
        return fail('card_scope_changed: retry with current tracking.');
      const replacement = planStandaloneReplacement(candidates(), before, decision.match, draft);
      if (!replacement) return fail('card_scope_changed: retry with the current card.');
      const { existing, outdated } = replacement;
      const now = Date.now();
      for (const old of outdated)
        store.retireCheckedQuestion(
          old,
          old.retireWhen ?? null,
          'Superseded by the current card.',
          now
        );
      const question =
        existing ?? openHumanCard(store, crypto.randomUUID(), { sessionId }, draft, now);
      return { reason: { ok: true, question: projectNeoCardActions(question) } };
    });
  };
  const replayed = <T>(
    reply: { context: NeoCardReplyContext | null; mutationId: string },
    value: T
  ) => {
    const existing = reply.context
      ? store.cardReplyQuestion(reply.context.conversationId, reply.mutationId)
      : null;
    return existing ? { reason: { ok: true, question: existing } } : { value };
  };
  const ask = (superpipe({ isRelay })('neo.question.ask') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: AskInput, caller: OperationCaller) =>
        isRelay(input)
          ? relay(
              {
                ...(input.todoId ? { todoId: input.todoId } : { session: input.session }),
                title: input.text,
                options: input.options,
              },
              caller
            )
          : null,
      ['input', 'caller'],
      'outcome'
    )
    .pipe('!isRelay', 'input')
    .pipe(
      async (input: z.infer<typeof Ask>, caller: OperationCaller) => {
        const decision = cardScope(input);
        if (decision?.kind === 'reject') return fail(decision.reason);
        if (decision?.kind === 'standalone') {
          const reason = await checkCard(policies(), input);
          return reason ? fail(reason) : openStandalone(input, caller, decision);
        }
        const scope = decision?.kind === 'scope' ? decision : null;
        if (
          scope &&
          store.getMatter(scope.askId)?.sessionId !== caller.sessionId &&
          caller.source !== 'rpc'
        )
          return fail('not_owned: the tracked matter belongs to another session.');
        const binding = await resolveNeoInputMatter(
          store,
          inputs,
          caller,
          {
            ...input,
            matterId: scope?.askId ?? input.askId,
            statesSourcePlan: true,
            ...(questionNeedsMatter(input)
              ? {}
              : {
                  standaloneQuestion: (human: NeoConversationAsk) => ({
                    standalone: {
                      sessionId: human.askOrigin.sessionId,
                      inputMessageId: human.requestId,
                    },
                  }),
                }),
          },
          input.text
        );
        if ('reason' in binding) return binding;
        if (scope && (!('matterId' in binding.value) || binding.value.matterId !== scope.askId))
          return fail('ask_mismatch: the input belongs to a different matter than this approval.');
        return { value: { ...binding.value, todoId: scope?.todoId ?? input.todoId } };
      },
      ['input', 'caller'],
      'binding'
    )
    .pipe(
      (binding: NeoInputBinding<{ standalone: StandaloneInput }> | { reason: QuestionReceipt }) =>
        'reason' in binding ? binding : { value: null },
      'binding',
      'result:outcome'
    )
    .pipe(
      async (
        input: z.infer<typeof Ask>,
        caller: OperationCaller,
        {
          value,
        }: { value: ({ matterId: string } | { standalone: StandaloneInput }) & { todoId?: string } }
      ): Promise<Bound> => ({
        ...input,
        ...('standalone' in value ? { standalone: value.standalone } : { askId: value.matterId }),
        todoId: value.todoId,
        replyTo: input.replyTo && [...(await receivedHumanInputs(caller, input.replyTo))],
      }),
      ['input', 'caller', 'binding'],
      'input'
    )
    .pipe(
      async (input: Bound, caller: OperationCaller) => {
        const context = await replyContext(
          caller,
          input.standalone
            ? caller.consumedInputIds?.includes(input.standalone.inputMessageId)
              ? undefined
              : [input.standalone.inputMessageId]
            : input.replyTo,
          input.askId
        );
        return {
          context,
          mutationId: context
            ? neoDerivedId(
                JSON.stringify([
                  'card-reply',
                  context.conversationId,
                  [...context.sourceMessageIds].sort(),
                  { ...input, replyTo: [...new Set(context.sourceMessageIds)].sort() },
                ])
              )
            : crypto.randomUUID(),
        };
      },
      ['input', 'caller'],
      'reply'
    )
    .pipe(
      (reply: { context: NeoCardReplyContext | null; mutationId: string }) => replayed(reply, null),
      'reply',
      'result:outcome'
    )
    .pipe(
      (input: Bound) =>
        input.standalone ? { value: null } : requireNeoOpenAsk(store.getMatter(input.askId)),
      'input',
      'result:outcome'
    )
    .pipe(
      (input: z.infer<typeof Ask>, caller: OperationCaller) =>
        readCardArtifactFacts(input.artifacts ?? [], caller, artifact),
      ['input', 'caller'],
      'artifactFacts'
    )
    .pipe(
      (
        owned: NeoAsk | null,
        input: z.infer<typeof Ask>,
        facts: Awaited<ReturnType<typeof readCardArtifactFacts>>
      ) => {
        const unknown = unverifiedCardArtifact(input.artifacts ?? [], facts);
        return unknown
          ? fail(
              `invalid_artifact_reference: artifact "${unknown.artifactId}" is not one you can attach as given.`
            )
          : { value: owned };
      },
      ['outcome', 'input', 'artifactFacts'],
      'result:outcome'
    )
    .pipe(
      async (owned: NeoAsk | null, input: Bound) => {
        const source = input.sourceSession ? await readSource(input.sourceSession) : undefined;
        if (input.sourceSession && !source)
          return fail('source_session_unavailable: choose one readable source session.');
        const archived =
          input.archive && !input.archive.refs.some((ref) => ref.daemon)
            ? await Promise.all(input.archive.refs.map(readSource))
            : [];
        const archive = requireArchiveProposal(input, archived);
        if (archive) return archive;
        const current = owned ? requireNeoOpenAsk(store.getMatter(owned.id)) : { value: null };
        if ('reason' in current) return current;
        const todo = input.todoId ? store.getTodo(input.todoId) : null;
        const waiting =
          !input.sourceSession && !input.focused && todo && todo.askId === owned?.id
            ? await waitingSource(todo.id)
            : null;
        const installed = policies();
        const facts =
          input.kind === 'choice' && input.signoff && todo ? store.planFacts(todo) : undefined;
        const plan = planNeoQuestion(
          current.value,
          owned ? store.listQuestions(owned.id) : [],
          input,
          todo,
          source ?? waiting ?? undefined,
          installed,
          facts
        );
        if ('reason' in plan) return plan;
        const inherited = plan.value.draft.todoId && !input.retireWhen && todo?.check;
        const reason = await checkCard(
          installed,
          inherited ? { ...input, retireWhen: inherited } : input
        );
        return reason ? fail(reason) : plan;
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (plan: QuestionPlan, reply: { context: NeoCardReplyContext | null; mutationId: string }) =>
        replayed(reply, plan),
      ['outcome', 'reply'],
      'result:outcome'
    )
    .pipe(
      async (plan: QuestionPlan, input: Bound, reply: { context: NeoCardReplyContext | null }) => {
        const current = input.replaces ? store.getQuestion(input.replaces) : null;
        const replaced = requireNeoQuestionReplaceable(
          current,
          input.standalone
            ? current?.sessionId === input.standalone.sessionId &&
                current.inputMessageId === input.standalone.inputMessageId
            : current?.askId === plan.ask?.id,
          input.replaces,
          !!current && current.state === 'open' && (await buttonOnlyCard(current))
        );
        if ('reason' in replaced) return replaced;
        const replyTo = reply.context
          ? [...new Set(reply.context.sourceMessageIds)]
          : plan.draft.replyTo?.length
            ? plan.draft.replyTo
            : replaced.value?.replyTo;
        return {
          value: {
            ...plan,
            draft: { ...plan.draft, ...(replyTo ? { replyTo } : {}) },
            replaced: replaced.value,
          },
        };
      },
      ['outcome', 'input', 'reply'],
      'result:outcome'
    )
    .pipe(
      async (plan: QuestionPlan & { replaced: NeoQuestion | null }, input: Bound) => {
        const decision = cardScope(input, plan.ask?.id);
        if (decision?.kind !== 'verify') return { value: { ...plan, verified: null } };
        const refusal = await decision.verify();
        return refusal ? fail(refusal.reason) : { value: { ...plan, verified: decision.key } };
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (
        plan: QuestionPlan & { replaced: NeoQuestion | null; verified: string | null },
        reply: { context: NeoCardReplyContext | null; mutationId: string },
        input: Bound,
        binding: NeoInputBinding<{ standalone: StandaloneInput }>
      ): QuestionReceipt | Rejection => {
        const goal =
          'value' in binding && 'matterId' in binding.value ? binding.value.doneWhen : undefined;
        const recheck = (): string | null => {
          const decision = cardScope(input, plan.ask?.id);
          if (decision?.kind === 'reject') return decision.reason;
          if (
            (decision?.kind === 'verify' ? decision.key : null) !== plan.verified ||
            (decision?.kind === 'scope' &&
              (decision.askId !== plan.ask?.id || decision.todoId !== plan.draft.todoId))
          )
            return 'card_scope_changed: retry with current tracking.';
          if (
            plan.ask &&
            plan.draft.todoId &&
            store
              .listQuestions(plan.ask.id)
              .some(
                (q) =>
                  q.state === 'open' &&
                  q.cause === NEO_SETTING_PROPOSAL &&
                  q.todoId === plan.draft.todoId
              )
          )
            return 'plan_settings_pending: wait for the settings answer.';
          if (plan.draft.subject) {
            const todo = store.getCheckable(plan.draft.todoId ?? '');
            const facts = todo && store.planFacts(todo);
            if (!facts || !matchesPlanSubject(plan.draft.subject, facts.subject))
              return 'plan_steps_changed: ask for sign-off on the current design and steps.';
            const refusal = neoPlanRefusal(facts, 'check');
            if (refusal) return refusal;
          }
          const card = requireNeoQuestionCard(plan.draft, language());
          if ('reason' in card) return card.reason.reason;
          if (plan.replaced && store.getQuestion(plan.replaced.id)?.heldAt) return QUESTION_HELD;
          return goal ? store.matterGoalRefusal(plan.ask!.id, goal) : null;
        };
        let reason = 'question_closed: the question to replace is no longer open.';
        const question = store.writeCardReply(reply.context, reply.mutationId, () => {
          const refused = recheck();
          if (refused) {
            reason = refused;
            return null;
          }
          const id = reply.mutationId;
          const draft = input.standalone
            ? { ...plan.draft, inputMessageId: input.standalone.inputMessageId }
            : plan.draft;
          const written = plan.replaced
            ? replaceHumanCard(store, plan.replaced, id, draft, Date.now())
            : openHumanCard(store, id, input.standalone ?? plan.ask!.id, draft, Date.now());
          if (written && goal)
            store.commitMatterEdit(
              plan.ask!.id,
              plan.ask!.sessionId,
              'done_when',
              goal,
              Date.now()
            );
          return written;
        });
        if (question && reply.context) publicationChanged(reply.context.conversationId);
        return question
          ? {
              ok: true,
              question: projectNeoCardActions(question),
              ...(plan.records ? { records: plan.records } : {}),
            }
          : { ok: false, reason };
      },
      ['outcome', 'reply', 'input', 'binding'],
      'outcome'
    )
    .pipe(
      (result: QuestionReceipt | Rejection, input: z.infer<typeof Ask>) => {
        if (result.ok && input.focused && result.question.askId && result.question.sourceSession)
          store.focusMatter(result.question.askId, result.question.sourceSession, Date.now());
        return result;
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: AskInput,
    caller: OperationCaller
  ) => Promise<QuestionReceipt | Rejection>;

  const retire = (superpipe({})('neo.question.retire') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: z.infer<typeof Retire>): Gate<NeoQuestion> => {
        const question = store.getQuestion(input.questionId);
        if (!question) return fail('not_found: no such question.');
        return { value: question };
      },
      'input',
      'result:outcome'
    )
    .pipe(
      (
        question: NeoQuestion,
        caller: OperationCaller
      ): Gate<NeoQuestion> | { reason: QuestionReceipt } => {
        if (question.sessionId !== undefined && question.sessionId !== caller.sessionId)
          return fail('other_session: only the Neo session that owns the card can retire it.');
        if (question.state !== 'open') return { reason: { ok: true, question } };
        if (question.heldAt) return fail(QUESTION_HELD);
        if (question.sessionId !== undefined) return { value: question };
        const open = requireNeoOpenAsk(store.getMatter(question.askId));
        return 'reason' in open ? open : { value: question };
      },
      ['outcome', 'caller'],
      'result:outcome'
    )
    .pipe(
      async (
        question: NeoQuestion,
        input: z.infer<typeof Retire>,
        caller: OperationCaller
      ): Promise<Gate<{ question: NeoQuestion; reply?: string }>> => {
        if (!input.messageId) return { value: { question } };
        const consumed = caller.consumedInputIds ?? [caller.consumedInputId];
        const human = consumed.includes(input.messageId)
          ? await inputs.input(caller, input.messageId)
          : null;
        if (!human)
          return fail(
            `unknown_message: "${input.messageId.slice(0, 80)}" is not a human message you received this turn. Pass the id of its <human-message> tag.`
          );
        const matches = decideCardsAfterHumanMessage(
          [{ ...question, askId: 'askId' in question ? question.askId : undefined }],
          [await neoHumanMessageRef(store, inputs, human)]
        );
        if (!matches.length)
          return fail('message_mismatch: that message does not refer to this card or its matter.');
        const words = neoInputWords(human.content);
        return quotesHumanWords(input.reason, words)
          ? { value: { question, reply: human.replyTo?.kind === 'question' ? words : undefined } }
          : fail('quote_missing: quote the human words from that message in reason.');
      },
      ['outcome', 'input', 'caller'],
      'result:outcome'
    )
    .pipe(
      async ({
        question,
        reply,
      }: {
        question: NeoQuestion;
        reply?: string;
      }): Promise<Gate<NeoQuestion>> => {
        if (
          (question.cause === NEO_PLAN_SIGNOFF || (await buttonOnlyCard(question))) &&
          neoCardPolicy(policies(), { kind: 'withdraw', question, reply })?.kind !== 'withdraw'
        )
          return fail('human_decision_required: the human must answer this card.');
        return { value: question };
      },
      'outcome',
      'result:outcome'
    )
    .pipe(
      (question: NeoQuestion): Gate<NeoQuestion> => {
        const todo = question.todoId ? store.getTodo(question.todoId) : null;
        const onlyThisCard =
          !!todo &&
          ['todo', 'doing', 'blocked'].includes(todo.state) &&
          !todo.instruction?.trim() &&
          !todo.check;
        return onlyThisCard
          ? fail(
              'todo_waiting: this card is what its todo waits on. Settle the todo first: neo.todo.remove when it is no longer needed, neo.todo.continue to send its worker on, or neo.question.ask with replaces to ask differently. Finished work needs nothing: its passing check closes both.'
            )
          : { value: question };
      },
      'outcome',
      'result:outcome'
    )
    .pipe(
      (question: NeoQuestion, input: z.infer<typeof Retire>): QuestionReceipt | Rejection => {
        const retired = store.retireQuestion(question, input.reason, null, Date.now(), true);
        if (retired) return { ok: true, question: retired };
        const held = store.getQuestion(question.id)?.heldAt;
        return { ok: false, reason: held ? QUESTION_HELD : QUESTION_CLOSED };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof Retire>,
    caller: OperationCaller
  ) => Promise<QuestionReceipt | Rejection>;

  const discard = (superpipe({})('neo.question.discard') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(requireLocalUser, 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof Discard>): Gate<NeoQuestion> => {
        const question = store.getQuestion(input.questionId);
        return question && canDiscardNeoQuestion(question)
          ? { value: question }
          : fail(QUESTION_CLOSED);
      },
      'input',
      'result:outcome'
    )
    .pipe(
      (question: NeoQuestion, input: z.infer<typeof Discard>): z.infer<typeof DiscardResult> => {
        const discarded = store.discardQuestion(question, input.reason, Date.now());
        return discarded ? { ok: true } : { ok: false, reason: QUESTION_CLOSED };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .end('outcome') as (
    input: z.infer<typeof Discard>,
    caller: OperationCaller
  ) => z.infer<typeof DiscardResult>;

  const saveAnswer = (question: NeoQuestion, answer: NeoQuestionAnswer) => {
    const written = store.answerQuestionWithPlanGuard(
      question,
      answer,
      'button',
      Date.now(),
      undefined,
      false,
      neoMatterKey(policies())
    );
    return typeof written === 'string'
      ? fail(written)
      : requireNeoQuestionAnswered({
          question: written,
          owner: written && store.questionOwner(written),
        });
  };

  const followUp = (superpipe({})('neo.question.followup') as PipelineAPI)
    .input(['job', 'told'])
    .pipe(
      async ({ payload }: Job) => {
        const id = Text.parse(payload.questionId);
        let question = store.getQuestion(id);
        if (!question) throw new Error('Missing card for saved answer');
        if (question.state === 'open' && payload.answer !== undefined) {
          const pending = Answer.parse(payload);
          const read = isDeepStrictEqual(payload.check, question.retireWhen)
            ? neoCardPolicy(policies(), { kind: 'answer', question })
            : null;
          const invalid = read && 'verify' in read ? await read.verify() : null;
          question = store.inTransaction(() => {
            const current = store.getQuestion(id);
            if (current?.state !== 'open') return null;
            const policy = neoCardPolicy(policies(), { kind: 'answer', question: current });
            const refusal = policy?.kind === 'reject' ? policy : invalid;
            if (refusal?.retire) {
              store.retireCheckedQuestion(
                current,
                current.retireWhen ?? null,
                refusal.reason,
                Date.now()
              );
              return null;
            }
            if (refusal) throw new Error(refusal.reason);
            if (
              !read ||
              !('verify' in read) ||
              policy?.kind !== read.kind ||
              (read.kind === 'verify' && (policy.kind !== 'verify' || policy.key !== read.key)) ||
              !isDeepStrictEqual(current.retireWhen, payload.check)
            )
              throw new DeadLetterImmediatelyError(
                'card_policy_changed: retry with the current policy.'
              );
            const saved = saveAnswer(current, pending.answer);
            if ('reason' in saved) throw new Error(saved.reason.reason);
            return saved.value.question;
          });
        }
        return question;
      },
      'job',
      'question'
    )
    .pipe(
      async (question: NeoQuestion | null, told: Parameters<NeoAnswerJob>[1]) => {
        if (question?.state !== 'answered' || question.answeredBy !== 'button') return;
        const id = question.id;
        const owner = store.questionOwner(question);
        if (!owner) throw new Error('Missing owner for saved answer');
        if (question.action) await deliverAnswers(id);
        const current = question.action ? (store.getQuestion(id) ?? question) : question;
        const matterId = current.sessionId && store.matterProposals.getMatterProposal(id)?.matterId;
        await told(owner, current, neoQuestionAnsweredNote(current, matterId));
        if (!question.action) await deliverAnswers(id);
      },
      ['question', 'told']
    )
    .endAsync() as NeoAnswerJob;
  registerAnswer(followUp);

  const answer = (superpipe({})('neo.question.answer') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe((caller: OperationCaller) => requireLocalUser(caller), 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof Answer>, caller: OperationCaller) => {
        caller.onAnswerStage?.('lookup');
        const question = store.getQuestion(input.questionId);
        caller.onAnswerStage?.('other');
        if (question) caller.onQuestionKind?.(question.kind);
        const approving =
          question?.action?.confirm && [input.answer].flat()[0] === question.options?.[0];
        if (approving && question.state === 'open' && !input.confirmedCombined)
          return fail('needs_second_confirmation');
        return planNeoQuestionAnswer(question, input.answer);
      },
      ['input', 'caller'],
      'result:outcome'
    )
    .pipe(
      (
        { question, answer }: { question: NeoQuestion; answer: NeoQuestionAnswer },
        caller: OperationCaller
      ) => {
        caller.onAnswerStage?.('write');
        try {
          return store.inTransaction(() => {
            const decision = neoCardPolicy(policies(), { kind: 'answer', question });
            if (decision?.kind === 'reject') {
              if (decision.retire)
                store.retireCheckedQuestion(
                  question,
                  question.retireWhen ?? null,
                  decision.reason,
                  Date.now()
                );
              return fail(decision.reason);
            }
            let receipt = question;
            const pending = decision !== null && 'verify' in decision;
            if (pending) {
              if (store.getQuestion(question.id)?.state !== 'open') return fail(QUESTION_CLOSED);
            } else {
              const saved = saveAnswer(question, answer);
              if ('reason' in saved) return saved;
              receipt = saved.value.question;
            }
            const job = store.questionAnswers.enqueue(
              question.id,
              pending ? { answer, check: question.retireWhen } : undefined
            );
            if (!job) return fail('answer_pending: this card is already being checked.');
            return { value: { ok: true, accepted: true, jobId: job.id, question: receipt } };
          });
        } finally {
          caller.onAnswerStage?.('other');
        }
      },
      ['outcome', 'caller'],
      'result:outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof Answer>,
    caller: OperationCaller
  ) => Promise<QuestionReceipt | Rejection>;

  const recordReply = (superpipe({})('neo.question.recordReply') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: RecordReply, caller: OperationCaller): Gate<NeoQuestion> => {
        const question = store.getQuestion(input.questionId);
        if (!question) return fail('not_found: no such question.');
        if (
          caller.source !== 'mcp' ||
          caller.role !== 'neo' ||
          !caller.sessionId ||
          store.questionOwner(question) !== caller.sessionId
        )
          return fail('other_session: only the Neo session that owns the card can record a reply.');
        if (question.state !== 'open') return fail(QUESTION_CLOSED);
        if (question.heldAt != null) return fail(QUESTION_HELD);
        return { value: question };
      },
      ['input', 'caller'],
      'result:outcome'
    )
    .pipe(
      async (question: NeoQuestion) =>
        (await buttonOnlyCard(question)) ? buttonRequired() : { value: question },
      'outcome',
      'result:outcome'
    )
    .pipe(
      async (question: NeoQuestion, input: RecordReply, caller: OperationCaller) =>
        planRecordedReply(
          question,
          input,
          await readReply(input.messageId),
          caller.sessionId!,
          store.questionAnswers.list(question.id).length > 0
        ),
      ['outcome', 'input', 'caller'],
      'result:outcome'
    )
    .pipe(
      (plan: ReplyPlan) => {
        const { question, answer, provenance } = plan;
        const written = store.answerQuestionWithPlanGuard(
          question,
          answer,
          'chat',
          Date.now(),
          provenance,
          true
        );
        if (typeof written === 'string') return fail(written);
        if (!written)
          return fail(
            store.getQuestion(question.id)?.heldAt != null ? QUESTION_HELD : QUESTION_CLOSED
          );
        return { value: plan };
      },
      'outcome',
      'result:outcome'
    )
    .pipe(
      async ({ question, answer, provenance }: ReplyPlan) => {
        await deliverAnswers(question.id);
        return { ok: true as const, answer, words: provenance.words };
      },
      'outcome',
      'outcome'
    )
    .endAsync('outcome') as (
    input: RecordReply,
    caller: OperationCaller
  ) => Promise<z.infer<typeof RecordReplyResult>>;

  const readSnapshot = (input: z.infer<typeof Get>) =>
    store.questionAnswers.snapshot(input.questionId, () => store.getQuestion(input.questionId));
  const get = (superpipe({})('neo.question.get') as PipelineAPI)
    .input('input')
    .pipe(readSnapshot, 'input', 'snapshot')
    .pipe(
      ({ question, answerDelivery }: ReturnType<typeof readSnapshot>) => ({
        ...readNeoQuestion(question && projectNeoCardActions(question), policies()),
        ...(question ? { answerDelivery } : {}),
      }),
      'snapshot',
      'result'
    )
    .endAsync('result') as (
    input: z.infer<typeof Get>
  ) => Promise<z.infer<typeof QuestionReadResult>>;

  const hold = (superpipe({})('neo.question.hold') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(requireLocalUser, 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof Hold>): Gate<NeoQuestion> => {
        const question = store.getQuestion(input.questionId);
        return question?.state === 'open' ? { value: question } : fail(QUESTION_CLOSED);
      },
      'input',
      'result:outcome'
    )
    .pipe(
      (question: NeoQuestion, input: z.infer<typeof Hold>): QuestionReceipt | Rejection => {
        const held = store.holdQuestion(question.id, input.held, input.requestId, Date.now());
        return held ? { ok: true, question: held } : { ok: false, reason: QUESTION_CLOSED };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .end('outcome') as (
    input: z.infer<typeof Hold>,
    caller: OperationCaller
  ) => QuestionReceipt | Rejection;

  return [
    defineOperation({
      name: 'neo.question.ask',
      description: neoToolDescription('neo.question.ask'),
      inputSchema: z.union([RelayAsk, Ask]),
      resultSchema: AskResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: (input, caller) => ask(input, caller),
    }),
    defineOperation({
      name: 'neo.question.retire',
      description: neoToolDescription('neo.question.retire'),
      inputSchema: Retire,
      resultSchema: QuestionResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async (input, caller) => retire(input, caller),
    }),
    defineOperation({
      name: 'neo.question.discard',
      description: 'Retire an open question without answering and notify its owner.',
      inputSchema: Discard,
      resultSchema: DiscardResult,
      policy: { safetyClass: 'human_only', caller: 'local_user' },
      execute: async (input, caller) => discard(input, caller),
    }),
    defineOperation({
      name: 'neo.question.get',
      description: neoToolDescription('neo.question.get'),
      inputSchema: Get,
      resultSchema: QuestionReadResult,
      policy: { safetyClass: 'read' },
      execute: get,
    }),
    defineOperation({
      name: 'neo.question.answer',
      description: neoToolDescription('neo.question.answer'),
      inputSchema: Answer,
      resultSchema: z.union([
        QuestionRejected,
        QuestionResult.options[1].extend({
          accepted: z.literal(true).optional(),
          jobId: z.string().optional(),
        }),
      ]),
      policy: { safetyClass: 'human_only' },
      execute: async (input, caller) => {
        caller.onAnswerStage?.('other');
        return answer(input, caller);
      },
    }),
    defineOperation({
      name: 'neo.question.recordReply',
      description: neoToolDescription('neo.question.recordReply'),
      inputSchema: RecordReply,
      resultSchema: RecordReplyResult,
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: (input, caller) => recordReply(input, caller),
    }),
    defineOperation({
      name: 'neo.question.hold',
      description: neoToolDescription('neo.question.hold'),
      inputSchema: Hold,
      resultSchema: QuestionResult,
      policy: { safetyClass: 'human_only' },
      execute: async (input, caller) => hold(input, caller),
    }),
  ];
}
