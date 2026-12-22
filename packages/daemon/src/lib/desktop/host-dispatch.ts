import type { NeoPaymentFacts, NeoQuestionAction } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { invokeOperation } from '../operations/invoke.ts';
import type { OperationCaller, OperationRegistry } from '../operations/registry.ts';
import type { DesktopEffect } from './call-input.ts';
import { ClipboardChange } from './clipboard-evidence.ts';
import { requestFormPlan } from './form-planner.ts';
import { connectDesktopHost } from './host-transport.ts';

const formRead = Symbol('formRead');
export const isFormRead = (caller: OperationCaller) => formRead in caller;
const windows = process.platform === 'win32';
const formSnapshot = z.object({
  pid: z.number().int().min(2),
  window_id: z.number().int().positive(),
  ui_tree_revision: z.number().int().nonnegative(),
  truncated: z.literal(false).nullish(),
  depth_truncated: z.literal(false).nullish(),
  observations_truncated: z.literal(false).nullish(),
  degraded: z.literal(false).nullish(),
  degraded_reason: z.null().optional(),
  nodes_pending: z.literal(0).nullish(),
  ...(windows && { tree_markdown: z.string(), elements_complete: z.literal(true) }),
  elements: z.array(z.record(z.string(), z.unknown())).max(4096),
});
const emptyField = z.object({
  role: z.literal(windows ? 'Edit' : 'AXTextField'),
  ...(windows && { is_password: z.literal(false), in_web_content: z.literal(false).optional() }),
  label: z.string().trim().min(1),
  enabled: z.literal(true),
  value: z.literal(''),
  subrole: z.string().optional(),
  element_token: z.string().regex(/^s[0-9a-f]{8}:[0-9]+$/),
});

const formScope = z.strictObject({
  worker: z.string().min(1),
  todo: z.string().min(1),
  bundle: z.string().min(1),
  pid: z.number().int().min(2),
  window_id: z.number().int().positive(),
});

export class DesktopTurn {
  private scope?: z.infer<typeof formScope> & { primary: { provider: string; model: string } };
  static forSession(
    worker: string,
    profile: unknown,
    primary: { provider: string; model: string },
    grant = process.platform === 'darwin' ? process.env.HYPERNEO_REVERSIBLE_FORM : undefined
  ) {
    const turn = new DesktopTurn();
    if (profile !== 'desktop' || !grant) return turn;
    try {
      const scope = formScope.parse(JSON.parse(grant));
      if (scope.worker === worker) turn.scope = { ...scope, primary };
    } catch {
      return turn;
    }
    return turn;
  }

  matchesForm(todo: string, args: Record<string, unknown>) {
    const s = this.scope;
    return (
      !!s &&
      s.todo === todo &&
      s.pid === args.pid &&
      s.window_id === args.window_id &&
      args.capture_mode === 'ax' &&
      args.query === undefined &&
      args.since === undefined &&
      args.session === undefined
    );
  }

  async formHints(
    dataDir: string,
    caller: OperationCaller,
    reply: z.infer<typeof DesktopDispatchReply>
  ) {
    const scope = this.scope;
    if (!scope || this.stopped || caller.desktopTurn !== this || caller.sessionId !== scope.worker)
      return;
    if (
      reply.bundle_id !== scope.bundle ||
      !reply.dispatched ||
      reply.payment_seen ||
      reply.decision !== 'allowed' ||
      reply.reason !== null
    )
      return;
    const snapshot = formSnapshot.safeParse(reply.structuredContent).data;
    if (!snapshot || snapshot.pid !== scope.pid || snapshot.window_id !== scope.window_id) return;
    const elements = [];
    const tokens = new Set<string>();
    for (const row of snapshot.elements) {
      if (typeof row.element_token === 'string') {
        if (tokens.has(row.element_token)) return;
        tokens.add(row.element_token);
      }
      const field = emptyField.safeParse(row).data;
      if (
        field &&
        !field.subrole?.includes('Secure') &&
        row.is_password !== true &&
        !row.in_web_content
      )
        elements.push(field);
    }
    if (!elements.length) return;
    const { worker, todo, primary } = scope;
    const bound = new DesktopTurn({ worker, todo });
    const plan = await bound.planForm(
      dataDir,
      { ...caller, desktopTurn: bound },
      {
        primary,
        chain: [primary],
        windows: [{ id: String(scope.window_id), writable: true, elements }],
      },
      () => !this.stopped && caller.desktopTurn === this && caller.sessionId === worker
    );
    if ('kind' in plan && plan.kind === 'plan' && !this.stopped)
      return elements.map((e) => e.element_token);
  }

  constructor(readonly form?: Readonly<{ worker: string; todo: string }>) {}
  async planForm(
    dataDir: string,
    caller: OperationCaller,
    args: Record<string, unknown>,
    live = () => true
  ) {
    const { worker, todo } = this.form ?? {};
    const current = () =>
      live() &&
      !this.stopped &&
      caller.desktopTurn === this &&
      caller.sessionId === worker &&
      this.form?.worker === worker &&
      this.form?.todo === todo;
    if (!worker || !todo || !current()) return { error: 'turn_stopped' } as const;
    const frame = JSON.stringify({ action: 'planForm', worker, arguments: args }) + '\n';
    const result = await requestFormPlan(dataDir, frame, current);
    return current() ? result : ({ error: 'turn_stopped' } as const);
  }

  async formView(
    registry: OperationRegistry,
    caller: OperationCaller,
    pid: number,
    window_id: number
  ) {
    if (
      !this.form ||
      this.stopped ||
      caller.desktopTurn !== this ||
      caller.sessionId !== this.form.worker
    )
      return null;
    const bound = { ...caller, [formRead]: true };
    const call = async (tool: string, args: Record<string, unknown>) =>
      (await formCall(registry, bound, { tool, args })) ?? null;
    const read = await call('get_window_state', { pid, window_id, capture_mode: 'ax' });
    const parsed = formSnapshot.safeParse(read?.structuredContent);
    if (!parsed.success || parsed.data.pid !== pid || parsed.data.window_id !== window_id)
      return null;
    const { elements, ui_tree_revision } = parsed.data;
    const tokens = new Map<string, number>();
    for (const e of elements)
      if (typeof e.element_token === 'string')
        tokens.set(e.element_token, (tokens.get(e.element_token) ?? 0) + 1);
    const eligible = new Set<string>();
    for (const row of elements) {
      const field = emptyField.safeParse(row);
      if (
        field.success &&
        !field.data.subrole?.includes('Secure') &&
        tokens.get(field.data.element_token) === 1
      )
        eligible.add(field.data.element_token);
    }
    const target = (element_token: string) => ({ pid, window_id, ui_tree_revision, element_token });
    let spent = false;
    return {
      elements,
      async focus(element_token: string) {
        if (spent || !eligible.has(element_token)) return null;
        spent = true;
        return call('click', target(element_token));
      },
      async propose(element_token: string, value: string) {
        if (
          spent ||
          !eligible.has(element_token) ||
          typeof value !== 'string' ||
          !/^[A-Za-z0-9]{1,32}$/.test(value)
        )
          return null;
        spent = true;
        return windows
          ? call('type_text', { ...target(element_token), text: value })
          : call('set_value', { ...target(element_token), value });
      },
    };
  }

  readonly calls = new Set<string>();
  stopped = false;

  async cancel(dataDir: string, worker: string): Promise<boolean> {
    this.stopped = true;
    const callIds = [...this.calls];
    const client = connectDesktopHost(dataDir, AbortSignal.timeout(18_000));
    client.once('connect', () =>
      client.write(`${JSON.stringify({ action: 'cancelTurn', worker, callIds })}\n`)
    );
    try {
      let text = '';
      for await (const chunk of client) {
        text += chunk.toString();
        const newline = text.indexOf('\n');
        if (newline !== -1) {
          const reply = JSON.parse(text.slice(0, newline));
          const unsupported =
            reply?.ok === false &&
            typeof reply.error === 'string' &&
            reply.error.startsWith('unknown field `callIds`,');
          return unsupported || (reply?.ok === true && reply.result?.state === 'stopped');
        }
        if (text.length > 4096) return false;
      }
      return false;
    } catch (error) {
      return ['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '');
    } finally {
      client.destroy();
    }
  }
}

export const DesktopDispatchReply = z.object({
  call_id: z.string(),
  bundle_id: z.string().nullable(),
  class: z.string().nullable(),
  decision: z.enum(['allowed', 'refused']),
  reason: z.string().nullable(),
  dispatched: z.boolean(),
  occupied: z.number().int().min(1).max(4).optional(),
  clipboard_changed: z.boolean().optional(),
  payment_seen: z.literal(true).optional(),
  commitment: z
    .object({ card: z.string().nullable(), label: z.string() })
    .optional()
    .catch(undefined),
  clipboard: ClipboardChange.optional().catch('unverifiable'),
  content: z
    .array(z.looseObject({ type: z.string() }))
    .optional()
    .catch(undefined),
  structuredContent: z.unknown().optional(),
});
const HOST_REFUSALS = {
  desktop_busy: 'desktop_busy',
  'Desktop worker is stopped': 'desktop_worker_stopped',
} as const;
const HostRefusal = z.object({
  ok: z.literal(false),
  error: z.enum(['desktop_busy', 'Desktop worker is stopped']),
});
const Envelope = z.object({ ok: z.literal(true), result: DesktopDispatchReply });
const OlderHost = z.object({
  ok: z.literal(false),
  error: z.string().startsWith('unknown field `cardKind`'),
});

export function dispatchDesktopCall(
  dataDir: string,
  {
    deadline,
    turn,
    onSent,
    onReply,
    ...request
  }: {
    worker: string;
    workDir: string;
    apps: string[];
    todo: string;
    todos: string[];
    tool: string;
    arguments: Record<string, unknown>;
    callId: string;
    approvedCard?: string;
    stepPlan?: NeoQuestionAction['plan'];
    cardCompare?: 'view' | 'values';
    paymentFacts?: NeoPaymentFacts;
    effect?: z.infer<typeof DesktopEffect>;
    cardKind?: NeoQuestionAction['kind'];
    expectedChangeCount?: number;
    destination?: string;
    matter?: string;
    paymentSeen?: string[];
    taskGrant?: Record<string, string[]>;
    deadline?: number;
    dispatchByMs?: number;
    turn?: DesktopTurn;
    onSent?: () => void;
    onReply?: () => void;
  }
): Promise<z.infer<typeof DesktopDispatchReply>> {
  return new Promise((resolve, reject) => {
    const timeoutMs =
      deadline === undefined ? 105000 : Math.min(105000, deadline - performance.now());
    const timeoutError = new Error('Desktop host timed out.');
    if (timeoutMs <= 0) return reject(timeoutError);
    const client = connectDesktopHost(dataDir);
    client.setEncoding('utf8');
    let text = '';
    let reachedHost = false;
    let timer = setTimeout(() => fail(timeoutError), timeoutMs);
    function fail(error: Error) {
      clearTimeout(timer);
      client.destroy();
      reject(Object.assign(error, { reachedHost }));
    }
    function finish(reply: z.infer<typeof DesktopDispatchReply>) {
      turn?.calls.delete(request.callId);
      clearTimeout(timer);
      client.destroy();
      onReply?.();
      resolve(reply);
    }
    function refuse(reason: string) {
      finish({
        call_id: request.callId,
        bundle_id: null,
        class: null,
        decision: 'refused',
        reason,
        dispatched: false,
      });
    }
    client.once('connect', () => {
      if (deadline !== undefined && performance.now() >= deadline) return fail(timeoutError);
      if (turn?.stopped) return refuse('turn_stopped');
      turn?.calls.add(request.callId);
      client.write(JSON.stringify({ action: 'dispatch', ...request }) + '\n');
      reachedHost = true;
      if (onSent) {
        onSent();
        clearTimeout(timer);
        timer = setTimeout(() => fail(timeoutError), 105000);
      }
    });
    client.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') return fail(error);
      refuse('desktop_app_not_connected');
    });
    client.once('end', () => fail(new Error('Desktop host closed without a reply.')));
    client.on('data', (chunk) => {
      text += chunk.toString();
      if (Buffer.byteLength(text) > 9 << 20)
        return fail(new Error('Desktop host reply too large.'));
      if (!text.includes('\n')) return;
      try {
        const envelope: unknown = JSON.parse(text.slice(0, text.indexOf('\n')));
        const refusal = HostRefusal.safeParse(envelope);
        if (refusal.success) return refuse(HOST_REFUSALS[refusal.data.error]);
        if (OlderHost.safeParse(envelope).success) return refuse('desktop_update_required');
        const { result } = Envelope.parse(envelope);
        if (result.call_id !== request.callId)
          return fail(new Error('Desktop host reply does not match this call.'));
        finish(result);
      } catch {
        fail(new Error('Invalid desktop host reply.'));
      }
    });
  });
}

const formCall = (superpipe({})('desktop.form.call') as PipelineAPI)
  .input(['registry', 'caller', 'input'])
  .pipe(
    (registry: OperationRegistry, caller: OperationCaller, input: Record<string, unknown>) =>
      invokeOperation(registry, 'desktop.call', input, caller),
    ['registry', 'caller', 'input'],
    'result'
  )
  .pipe(
    (result: Awaited<ReturnType<typeof invokeOperation>>) => {
      if (!('value' in result)) return null;
      const reply = DesktopDispatchReply.safeParse(result.value).data;
      return reply?.dispatched && reply.decision === 'allowed' && reply.reason === null
        ? reply
        : null;
    },
    'result',
    'reply'
  )
  .endAsync('reply') as (
  registry: OperationRegistry,
  caller: OperationCaller,
  input: Record<string, unknown>
) => Promise<z.infer<typeof DesktopDispatchReply> | null | undefined>;
