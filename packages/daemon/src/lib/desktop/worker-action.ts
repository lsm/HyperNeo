import type {
  DeleteFollowup,
  NeoPaymentFacts,
  NeoQuestionAction,
  NeoQuestionClipboardSnapshot,
} from '@hyperneo/shared/types/neo-ask';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { CreateMcpAuditLogParams } from '../../storage/repositories/mcp-audit-log-repository.ts';
import { readDesktopAppBuild } from './app-build.ts';
import { HttpsOrigin } from './app-scope.ts';
import { type ApprovedAttempt, decideApprovedRetry } from './approved-retry.ts';
import {
  actionPoint,
  approvalSnapshot,
  CARD_VIEW_KINDS,
  dialogButton,
  sameActionCard,
} from './approval-snapshot.ts';
import { dispatchAuditedDesktopCall, type DesktopQueued } from './call-audit.ts';
import { DesktopCallInput } from './call-input.ts';
import { ClipboardStatus } from './clipboard-evidence.ts';
import { desktopApps, desktopConsent, desktopRowTaskGrant, type DesktopTodoRow } from './opt-in.ts';

const APPROVAL_HOST_BUDGET_MS = 5000;

export const WorkerActionBase = z.strictObject({
  kind: z.enum(['payment', 'account', 'send', 'delete', 'clipboard', 'step', 'unclear']),
  app: z.string().min(1),
  summary: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^\r\n\u2028\u2029]+$/),
});
export const ClipboardActionSnapshot = ClipboardStatus.extend({
  bundle: z.string(),
  file: z.string().optional(),
}).strict();
const Pid = z.number().int();
const SaveName = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,255}$/)
  .refine((name) => name !== '.' && name !== '..');
const LiteralLine = z.string().regex(/^[^\r\n\u2028\u2029]+$/);
export const DeleteDialog = z
  .strictObject({
    item: LiteralLine.max(200),
    texts: z.array(LiteralLine),
    buttons: z.array(LiteralLine),
    press: LiteralLine,
  })
  .refine(
    ({ item, texts, buttons, press }) =>
      buttons.includes(press) && texts.some((text) => text.includes(item))
  );
const Detail = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
export const PaymentStated = z.strictObject({
  amount: Detail,
  currency: Detail,
  method: Detail,
  payee: Detail.optional(),
});
export const PaymentFacts = z.strictObject({
  address: z.string().nullable(),
  button: z.tuple([z.string(), z.string()]),
  amount: z.tuple([z.string(), z.string()]).nullable(),
  numbers: z.array(z.string()),
  payee: z.array(z.string()),
  method: z.array(z.string()),
  choices: z.array(z.tuple([z.string(), z.unknown()])),
});
const CURRENCIES: Record<string, string[]> = {
  $: ['usd', 'cad', 'aud', 'nzd', 'hkd', 'sgd'],
  '€': ['eur'],
  '£': ['gbp'],
  '¥': ['cny', 'jpy'],
  '￥': ['cny', 'jpy'],
  '₹': ['inr'],
  元: ['cny'],
};
const amountValue = (text: string) =>
  Number(
    text
      .replace(/[^\d.,]/g, '')
      .replace(/[.,](?=\d{1,2}$)/, '#')
      .replace(/[.,]/g, '')
      .replace('#', '.')
  );

export function paymentMethod({
  method,
  choices,
}: NeoPaymentFacts): { value?: string } | { reason: string } {
  const names = (text: string) => !!text && method.some((shown) => shown.includes(text));
  const offered = choices.flatMap(([label, state]) => {
    const value = String(state ?? '').toLowerCase();
    const toggle = /^(0|1|true|false|)$/.test(value);
    if (!toggle) return names(value) ? [{ name: value, selected: true }] : [];
    return names(label) ? [{ name: label, selected: value === '1' || value === 'true' }] : [];
  });
  if (!offered.length) return { value: new Set(method).size === 1 ? method[0] : undefined };
  const selected = new Set(offered.filter((one) => one.selected).map(({ name }) => name));
  if (selected.size !== 1) return { reason: 'the page does not show one selected payment method' };
  return { value: [...selected][0] };
}

export function checkPaymentFacts(
  stated: NeoQuestionAction['payment'],
  facts: NeoPaymentFacts | undefined
): { value: NeoPaymentFacts } | { reason: string } {
  const unverified = (what: string) => ({
    reason: `payment_not_verified: ${what}. Hand the final press to the human.`,
  });
  if (!facts?.amount) return unverified('the page shows no single amount due');
  const method = paymentMethod(facts);
  if ('reason' in method) return unverified(method.reason);
  if (!stated) return { value: facts };
  const [amount, unit] = facts.amount;
  const currency = stated.currency.toLowerCase();
  if (amountValue(stated.amount) !== amountValue(amount))
    return unverified(`the page shows ${amount} ${unit}`);
  if (
    currency !== unit &&
    !CURRENCIES[unit]?.includes(currency) &&
    !CURRENCIES[currency]?.includes(unit)
  )
    return unverified(`the page shows the currency ${unit}`);
  const shows = (list: string[], text: string) =>
    list.some((shown) => shown.includes(text.toLowerCase()));
  const methods = method.value ? [method.value] : facts.method;
  if (methods.length && !shows(methods, stated.method))
    return unverified(`the page shows the method ${methods.join(', ')}`);
  const host = facts.address ? (URL.parse(facts.address)?.hostname ?? '') : '';
  if (stated.payee && !shows([...facts.payee, host], stated.payee))
    return unverified(`the page names the payee ${[host, ...facts.payee].join(', ')}`);
  return { value: facts };
}

const approvedPayment = ({ snapshot }: Pick<NeoQuestionAction, 'snapshot'>) =>
  snapshot && 'window' in snapshot ? snapshot.payment : undefined;

const normalizeStepText = (text: string) => text.normalize('NFKC').replaceAll('_', ' ');
const commitment =
  /\b(pay(?:ment|now)?|buy(?:now)?|purchase|(?:place)?order|delete|remove|send|transfer|final|checkout|terms|agree|subscribe|cancel|save)\b/i;
export const StepPlan = z.strictObject({
  site: HttpsOrigin,
  steps: z
    .array(
      z.strictObject({
        tool: z.enum(['click', 'press_key']),
        label: Detail.refine((label) => {
          const text = normalizeStepText(label);
          return (
            /^[\x20-\x7e]+$/.test(text) &&
            !commitment.test(text) &&
            (!/\b(book|confirm|submit|accept)\b/i.test(text) ||
              /^(book now|confirm|submit|accept)$/i.test(text))
          );
        }),
        page: Detail,
        leadsTo: Detail.refine((text) => !commitment.test(normalizeStepText(text))),
      })
    )
    .min(1)
    .max(5),
});

export const WorkerActionSchema = z.discriminatedUnion('kind', [
  WorkerActionBase.extend({
    kind: z.enum(['payment', 'account', 'send', 'delete', 'step', 'unclear']),
    plan: StepPlan.optional(),
    payment: PaymentStated.optional(),
    confirm: DeleteDialog.optional(),
    call: DesktopCallInput.refine(
      (call) => !call.tool.startsWith('clipboard_') && call.args.repeatable !== true,
      {
        message: 'An action that needs approval cannot request repeat or use a clipboard tool.',
      }
    ),
  }).refine(({ confirm, kind, plan, payment, call: { tool, args } }) => {
    if (payment && kind !== 'payment') return false;
    if (kind !== 'step') return !plan && (!confirm || (kind === 'delete' && tool === 'click'));
    return (
      !confirm &&
      tool === plan?.steps[0]?.tool &&
      typeof args.element_token === 'string' &&
      args.x === undefined &&
      args.y === undefined &&
      args.action === undefined &&
      (!args.button || args.button === 'left') &&
      (tool === 'click' || (args.key === 'Return' && args.modifiers === undefined))
    );
  }),
  WorkerActionBase.extend({
    kind: z.literal('clipboard'),
    call: z.discriminatedUnion('tool', [
      z.strictObject({
        tool: z.literal('clipboard_clear'),
        args: z.strictObject({ pid: Pid, secret_copy: z.literal(true) }),
      }),
      z.strictObject({
        tool: z.literal('clipboard_save'),
        args: z.strictObject({ pid: Pid, filename: SaveName }),
      }),
    ]),
  }),
]);
export type WorkerAction = z.infer<typeof WorkerActionSchema>;

export type WorkerActionScope = {
  todo: DesktopTodoRow | undefined;
  workDir: string | null;
  liveTodos: string[];
  dataDir: string;
  humanPays: boolean;
  onQueued?: DesktopQueued;
  recordAudit: (entry: CreateMcpAuditLogParams) => Promise<void>;
};

function planActionRead(
  action: NeoQuestionAction,
  { todo, workDir, liveTodos, humanPays }: WorkerActionScope,
  session: string,
  stored?: NeoQuestionAction['snapshot']
) {
  if (!todo) return { reason: stored ? 'todo_not_active' : 'action_app_not_approved' };
  const app = desktopApps(todo).find((id) => id.toLowerCase() === action.app.toLowerCase());
  if (!app) return { reason: stored ? 'desktop_not_enabled' : 'action_app_not_approved' };
  const consent = desktopConsent(todo);
  if (consent) return { reason: consent };
  if (humanPays && (action.kind === 'payment' || action.kind === 'unclear'))
    return { reason: 'payment_left_to_human: the human presses this button' };
  if (!workDir || !liveTodos.includes(todo.id)) return { reason: 'desktop_not_enabled' };
  const { tool, args } = action.call;
  const { element_token, pid, window_id, ui_tree_revision } = args;
  const scope = {
    worker: todo.worker,
    workDir,
    apps: [app],
    todo: todo.id,
    todos: liveTodos,
    taskGrant: desktopRowTaskGrant(todo),
  };
  if (action.kind === 'clipboard')
    return typeof pid === 'number'
      ? { value: { ...scope, tool: 'clipboard_status', arguments: { pid } } }
      : { reason: 'target_unverified' };
  if (typeof element_token !== 'string' && !actionPoint(action.call))
    return { reason: 'action_target_required' };
  if (tool !== 'zoom' && typeof ui_tree_revision !== 'number')
    return { reason: 'action_ui_tree_revision_required' };
  if (typeof pid !== 'number' || typeof window_id !== 'number')
    return { reason: 'target_unverified' };
  return {
    value: {
      ...scope,
      tool: 'get_window_state',
      arguments: {
        pid,
        window_id,
        session,
        tree_format: 'elements',
        max_elements: 600,
        ...(action.confirm && { verbose: true }),
        ...(typeof element_token === 'string' &&
          (!stored || approvedPayment({ snapshot: stored })) && {
            locate: { element_token, session: args.session },
          }),
      },
    },
  };
}

type ReadPlan = NonNullable<ReturnType<typeof planActionRead>['value']>;
type Reply = Awaited<ReturnType<typeof dispatchAuditedDesktopCall>>;
type SnapshotRead = NonNullable<ReturnType<typeof approvalSnapshot>['value']> & {
  plan: ReadPlan;
  session: string;
};
type ClipboardRead = { snapshot: NeoQuestionClipboardSnapshot; plan: ReadPlan };

async function clipboardSnapshot(
  { call }: NeoQuestionAction,
  plan: ReadPlan,
  bundle: string,
  structured: unknown
) {
  const status = ClipboardStatus.safeParse(structured);
  if (!status.success) return { reason: 'clipboard_unavailable' };
  const snapshot = { bundle, ...status.data };
  if (call.tool !== 'clipboard_save') return { value: { snapshot, plan } };
  const dir = await realpath(plan.workDir).catch(() => null);
  if (!dir || typeof call.args.filename !== 'string') return { reason: 'destination_unavailable' };
  const file = join(dir, call.args.filename);
  const taken = await lstat(file).then(
    () => 'destination_exists',
    (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : 'destination_unavailable')
  );
  return taken ? { reason: taken } : { value: { snapshot: { ...snapshot, file }, plan } };
}

function clipboardDrift(
  stored: NeoQuestionAction['snapshot'],
  { change_count, file }: NeoQuestionClipboardSnapshot
) {
  if (!stored || !('change_count' in stored)) return 'context_incomplete';
  if (stored.change_count !== change_count) return 'clipboard_changed';
  return stored.file === file ? null : 'target_changed';
}

async function approvalReadFailure(reason: string, dataDir: string) {
  const build = await readDesktopAppBuild(dataDir);
  const desktop = build?.version ? `${build.version} (${build.commit?.slice(0, 8)})` : 'unknown';
  return {
    reason: `${reason}. HyperNeo Desktop ${desktop}, driver ${build?.driverVersion ?? 'unknown'}. Report this build to Neo. Update the app if outdated.`,
  };
}

async function reviewRead(
  action: NeoQuestionAction,
  plan: ReadPlan,
  reply: Reply,
  session: string,
  stored: NeoQuestionAction['snapshot'],
  { dataDir }: WorkerActionScope,
  byLabel?: boolean
) {
  if (reply.reason === 'driver_error' && 'locate' in plan.arguments)
    return approvalReadFailure('driver_error: window read with element_token failed', dataDir);
  if (reply.reason) return { reason: reply.reason };
  if (reply.decision !== 'allowed') return { reason: 'target_unverified' };
  if (!reply.bundle_id || reply.bundle_id.toLowerCase() !== action.app.toLowerCase())
    return { reason: stored ? 'app_not_in_todo_scope' : 'target_unverified' };
  if (action.kind === 'clipboard')
    return clipboardSnapshot(action, plan, reply.bundle_id, reply.structuredContent);
  if (stored && !('window' in stored)) return { reason: 'context_incomplete' };
  const approved = approvedPayment({ snapshot: stored });
  const read = approvalSnapshot(
    reply.structuredContent,
    action.call,
    stored,
    action.confirm,
    byLabel || !!approved
  );
  if (read.reason === 'context_incomplete: unreadable ui_tree_revision')
    return approvalReadFailure(read.reason, dataDir);
  if (!read.value) return { reason: read.reason };
  const shown = z
    .object({ payment_facts: PaymentFacts.optional().catch(undefined) })
    .safeParse(reply.structuredContent).data?.payment_facts;
  if (
    approved &&
    stored &&
    (!sameActionCard(action.kind, stored, read.value.snapshot) ||
      (shown &&
        !isDeepStrictEqual({ ...shown, address: shown.address ?? approved.address }, approved)))
  )
    return { reason: 'context_changed' };
  if (
    action.kind === 'payment' &&
    !stored &&
    (await readDesktopAppBuild(dataDir))?.features.includes('paymentRead')
  ) {
    const payment = checkPaymentFacts(action.payment, shown);
    if ('reason' in payment)
      return action.payment ? payment : { value: { ...read.value, plan, session } };
    const snapshot = { ...read.value.snapshot, payment: payment.value };
    return { value: { ...read.value, snapshot, plan, session } };
  }
  if (action.kind === 'unclear' && !stored) {
    if (!shown) return { reason: 'context_incomplete: the window read shows no page facts' };
    const snapshot = { ...read.value.snapshot, payment: shown };
    return { value: { ...read.value, snapshot, plan, session } };
  }
  if (action.kind === 'step') {
    const first = action.plan?.steps[0];
    if (
      !first ||
      first.page !== read.value.snapshot.window ||
      first.label !== read.value.snapshot.target.label
    )
      return { reason: 'target_changed' };
  }
  return { value: { ...read.value, plan, session } };
}

export const readWorkerActionSnapshot = (
  superpipe({})('desktop.readWorkerActionSnapshot') as PipelineAPI
)
  .input(['action', 'scope', 'stored', 'deadline', 'byLabel'])
  .pipe(() => `hyperneo-approval-${randomUUID()}`, undefined, 'session')
  .pipe(planActionRead, ['action', 'scope', 'session', 'stored'], 'result:read')
  .pipe((plan: ReadPlan) => plan, 'read', 'plan')
  .pipe(
    (plan: ReadPlan, { dataDir, recordAudit, onQueued }: WorkerActionScope, deadline?: number) =>
      dispatchAuditedDesktopCall(dataDir, { ...plan, deadline, onQueued }, recordAudit, {
        bundle_id: plan.apps[0],
        class: 'observe',
      }),
    ['plan', 'scope', 'deadline'],
    'reply'
  )
  .pipe(
    reviewRead,
    ['action', 'plan', 'reply', 'session', 'stored', 'scope', 'byLabel'],
    'result:read'
  )
  .endAsync('read') as (
  action: NeoQuestionAction,
  scope: WorkerActionScope,
  stored?: NeoQuestionAction['snapshot'],
  deadline?: number,
  byLabel?: boolean
) => Promise<SnapshotRead | ClipboardRead | string>;

export async function prepareWorkerAction(
  action: NeoQuestionAction,
  approvedCard: string,
  expiresAt: number,
  readScope: () => Promise<WorkerActionScope>
) {
  const nextDeadline = () =>
    performance.now() + Math.min(APPROVAL_HOST_BUDGET_MS, expiresAt - Date.now());
  let deadline = nextDeadline();
  let workDir: string | undefined;
  let staleRetried = false;
  let marker: string | undefined;
  const scoped = async () => {
    const scope = await readScope();
    marker = join(scope.dataDir, 'desktop', 'approved-retry.off');
    return scope;
  };
  const retry = async (attempt: ApprovedAttempt) => {
    const wait = decideApprovedRetry(
      action.call.tool,
      attempt,
      staleRetried,
      expiresAt,
      Date.now()
    );
    if (typeof wait !== 'number' || !marker) return false;
    const disabled = await lstat(marker).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== 'ENOENT'
    );
    if (disabled) return false;
    staleRetried ||= attempt.reason === 'stale_revision';
    await delay(wait);
    deadline = nextDeadline();
    return true;
  };
  const prepare = async () => {
    for (;;) {
      if (Date.now() >= expiresAt) return { refused: 'approval_expired' };
      const attempt = await prepareWorkerActionAttempt(
        action,
        approvedCard,
        expiresAt,
        scoped,
        deadline,
        workDir
      );
      workDir ??= attempt.workDir;
      if (attempt.perform) return attempt;
      const refusal = { decision: 'refused' as const, reason: attempt.refused, dispatched: false };
      if (!(await retry(refusal))) return attempt;
    }
  };
  const prepared = await prepare();
  if (!prepared.perform) return prepared;
  const first = prepared.perform;
  return {
    perform: async () => {
      let reply = await first();
      while (await retry(reply)) {
        const fresh = await prepare();
        if (!fresh.perform) return { ...reply, reason: fresh.refused };
        reply = await fresh.perform();
      }
      return reply;
    },
  };
}

const confirmed = (reply: Reply) =>
  reply.decision === 'allowed' &&
  reply.dispatched &&
  !reply.reason &&
  z.object({ effect: z.literal('confirmed') }).safeParse(reply.structuredContent).success;

async function followDelete(
  action: NeoQuestionAction,
  approvedCard: string,
  expiresAt: number,
  readScope: () => Promise<WorkerActionScope>,
  before: SnapshotRead,
  deadline: number
): Promise<DeleteFollowup> {
  let sent = false;
  try {
    const { item } = before;
    if (!item?.element_token) return 'refused:item_unverified';
    const session = `hyperneo-approval-${randomUUID()}`;
    const scope = await readScope();
    const { value: plan } = planActionRead(action, scope, session, action.snapshot);
    if (!plan || plan.workDir !== before.plan.workDir) return 'refused:scope_changed';
    const locate = { element_token: item.element_token, session: before.session };
    const { dataDir, recordAudit } = scope;
    const bundle_id = plan.apps[0];
    const request = { ...plan, arguments: { ...plan.arguments, locate }, deadline };
    const read = await dispatchAuditedDesktopCall(dataDir, request, recordAudit, {
      bundle_id,
      class: 'observe',
    });
    if (
      read.reason ||
      read.decision !== 'allowed' ||
      read.bundle_id?.toLowerCase() !== action.app.toLowerCase()
    )
      return 'refused:read_failed';
    const button = dialogButton(read.structuredContent, action, item);
    if (!button) return 'refused:dialog_mismatch';
    const { value: current } = planActionRead(action, await readScope(), session, action.snapshot);
    if (!current || current.workDir !== plan.workDir) return 'refused:scope_changed';
    const now = Date.now();
    const remaining = deadline - performance.now();
    if (now >= expiresAt || remaining <= 0) return 'refused:expired';
    const { pid, window_id } = action.call.args;
    const onSent = () => {
      sent = true;
    };
    const click = {
      ...current,
      tool: 'click',
      approvedCard,
      cardKind: action.kind,
      deadline,
      dispatchByMs: Math.min(expiresAt, now + Math.floor(remaining)),
      onSent,
      arguments: { pid, window_id, session, ...button },
    };
    const reply = await dispatchAuditedDesktopCall(dataDir, click, recordAudit, {
      bundle_id,
      class: null,
    });
    if (reply.decision === 'refused' && !reply.dispatched)
      return `refused:${reply.reason ?? 'host'}`;
    return confirmed(reply) ? 'done' : 'uncertain';
  } catch {
    return sent ? 'uncertain' : 'refused:desktop_host_error';
  }
}

async function prepareWorkerActionAttempt(
  action: NeoQuestionAction,
  approvedCard: string,
  expiresAt: number,
  readScope: () => Promise<WorkerActionScope>,
  deadline: number,
  expectedWorkDir?: string
) {
  if (!action.snapshot) return { refused: 'context_incomplete' };
  const scope = await readScope();
  if (expectedWorkDir !== undefined && scope.workDir !== expectedWorkDir)
    return { refused: 'target_changed' };
  const { tool, args } = action.call;
  const paymentFacts = approvedPayment(action);
  const byView = CARD_VIEW_KINDS.has(action.kind) && typeof args.element_token === 'string';
  const stored = action.snapshot;
  const read = await readWorkerActionSnapshot(action, scope, stored, deadline, byView).catch(
    () => 'desktop_host_error'
  );
  if (typeof read === 'string') return { refused: read, workDir: scope.workDir ?? undefined };
  if (
    byView &&
    'token' in read &&
    'window' in stored &&
    !sameActionCard(action.kind, stored, read.snapshot)
  )
    return { refused: 'context_changed' };
  const cardCompare = paymentFacts
    ? 'values'
    : byView &&
        tool === 'click' &&
        (await readDesktopAppBuild(scope.dataDir))?.features.includes('approvedCardView')
      ? action.kind === 'step'
        ? 'view'
        : 'values'
      : undefined;
  const drift = 'token' in read ? null : clipboardDrift(action.snapshot, read.snapshot);
  if (drift) return { refused: drift };
  const session = 'session' in read ? read.session : '';
  const { value: plan, reason } = planActionRead(
    action,
    await readScope(),
    session,
    action.snapshot
  );
  if (!plan) return { refused: reason };
  if (plan.workDir !== read.plan.workDir) return { refused: 'target_changed' };
  if (Date.now() >= expiresAt) return { refused: 'approval_expired' };
  if (performance.now() >= deadline) return { refused: 'desktop_host_error' };
  const call =
    'token' in read
      ? {
          arguments: {
            ...args,
            ...(typeof args.element_token === 'string' && { element_token: read.token }),
            ...(tool !== 'zoom' && { ui_tree_revision: read.revision }),
            session,
          },
        }
      : {
          arguments: args,
          expectedChangeCount: read.snapshot.change_count,
          destination: read.snapshot.file,
        };
  return {
    workDir: plan.workDir,
    perform: async () => {
      let followDeadline = 0;
      const onReply = () => {
        followDeadline = performance.now() + APPROVAL_HOST_BUDGET_MS;
      };
      const reply = await dispatchAuditedDesktopCall(
        scope.dataDir,
        {
          ...plan,
          tool,
          approvedCard,
          ...(action.kind !== 'clipboard' && { cardKind: action.kind }),
          ...(action.kind === 'step' && { stepPlan: action.plan }),
          ...(cardCompare && { cardCompare }),
          ...(paymentFacts && { paymentFacts }),
          deadline,
          dispatchByMs: expiresAt,
          ...call,
          onQueued: scope.onQueued,
          onReply,
        },
        scope.recordAudit,
        { bundle_id: read.plan.apps[0], class: null }
      );
      if (action.kind !== 'delete' || tool !== 'click' || !action.confirm) return reply;
      if (!('token' in read) || !confirmed(reply)) return reply;
      return {
        ...reply,
        followup: await followDelete(
          action,
          approvedCard,
          expiresAt,
          readScope,
          read,
          followDeadline
        ),
      };
    },
  };
}
