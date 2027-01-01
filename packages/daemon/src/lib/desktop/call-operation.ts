import { isDeepStrictEqual } from 'node:util';
import { readWorkerActionSnapshot, type WorkerActionScope } from './worker-action.ts';
import type { Session } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { withBrowserHelpers } from '@hyperneo/shared/types/neo-desktop-apps';
import { z } from 'zod';
import type { Database } from '../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { getDataDir } from '../data-dir.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import {
  desktopCallAuditWrite,
  dispatchAuditedDesktopCall,
  type DesktopQueued,
} from './call-audit.ts';
import { readDesktopAppBuild } from './app-build.ts';
import { DESKTOP_TOOL_NAMES, DesktopCallInput as Input } from './call-input.ts';
import { noteDesktopTodoSent } from './end-todos.ts';
import { observesClipboard } from './clipboard-evidence.ts';
import { DesktopDispatchReply } from './host-dispatch.ts';
import {
  desktopAllowed,
  desktopAllowedRow,
  desktopApps,
  desktopConsent,
  desktopRowTaskGrant,
  desktopTodosRead,
  liveDesktopTodos,
  workerPaysRead,
  type DesktopTodoRow,
} from './opt-in.ts';
const LegacyWindow = z.object({
  snapshot_id: z.string(),
  ui_tree_revision: z.undefined().optional(),
});
const Refusal = z.object({
  ok: z.literal(false),
  decision: z.literal('refused'),
  reason: z.string(),
  bundle_id: z.string().optional(),
  dispatched: z.literal(false),
  clipboard: z.literal('unverifiable').optional(),
});
const Result = z.union([DesktopDispatchReply.extend({ ok: z.boolean() }), Refusal]);
const refuse = (reason: string) => ({
  reason: { ok: false, decision: 'refused', reason, dispatched: false },
});
type Binding = { todo: string; worker: string; workDir: string; apps: string[] };
type Facts = {
  todo: DesktopTodoRow | null;
  worker: string;
  workDir: string | null;
  finished?: boolean;
  ambiguous?: boolean;
  consentOutdated?: boolean;
};

export function decideDesktopCall(facts: Facts) {
  if (!facts.todo && facts.ambiguous) return refuse('todo_ambiguous');
  if (!facts.todo && facts.consentOutdated) return refuse('desktop_consent_outdated');
  if (!facts.todo && facts.finished) return refuse('todo_not_active');
  if (!facts.todo || !facts.workDir) return refuse('desktop_not_enabled');
  return {
    value: {
      todo: facts.todo.id,
      worker: facts.worker,
      workDir: facts.workDir,
      apps: withBrowserHelpers(desktopApps(facts.todo).map((bundleId) => ({ bundleId }))).map(
        (app) => app.bundleId
      ),
    },
  };
}

export function createDesktopCallOperation(
  db: Database,
  options: {
    getSession: (id: string) => Pick<Session, 'workspacePath' | 'worktree' | 'status'> | null;
    dataDir?: string;
    onQueued?: DesktopQueued;
  }
) {
  const gateway = gatewayFor(db);
  const call = (superpipe({})('desktop.call') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) =>
        caller.source === 'mcp' &&
        !!caller.sessionId &&
        !!caller.role &&
        caller.role !== 'neo' &&
        caller.principal === undefined
          ? caller.desktopTurn === null || caller.desktopTurn?.stopped
            ? refuse('turn_stopped')
            : { value: caller.sessionId! }
          : refuse('desktop_worker_only'),
      'caller',
      'result:outcome'
    )
    .pipe(
      (worker: string) => gateway.run(desktopTodosRead, { worker, includeActive: true }),
      'outcome',
      'rows'
    )
    .pipe(
      (worker: string, allRows: DesktopTodoRow[]): Facts => {
        const rows = allRows.filter((row) => row.worker === worker);
        const session = options.getSession(worker);
        const todo = desktopAllowed(rows, worker);
        const active = rows.filter((row) => row.active);
        const doing = active.filter((row) => row.doing);
        const eligible = doing.length ? doing : rows.filter((row) => row.open);
        return {
          todo,
          ambiguous: !doing.length && active.filter(desktopAllowedRow).length > 1,
          consentOutdated: eligible.some(
            (row) => desktopConsent(row) === 'desktop_consent_outdated'
          ),
          finished: !todo && !active.length && rows.some((row) => row.finished),
          worker,
          workDir: session?.worktree?.worktreePath ?? session?.workspacePath ?? null,
        };
      },
      ['outcome', 'rows'],
      'facts'
    )
    .pipe(decideDesktopCall, 'facts', 'result:outcome')
    .pipe(
      async ({ tool }: z.infer<typeof Input>, binding: Binding) => {
        if (DESKTOP_TOOL_NAMES.has(tool)) return { value: binding };
        const build = await readDesktopAppBuild(options.dataDir ?? getDataDir());
        return build?.driverTools?.some(({ name }) => name === tool)
          ? { value: binding }
          : refuse('tool_not_allowed');
      },
      ['input', 'outcome'],
      'result:outcome'
    )
    .pipe(
      (binding: Binding) => {
        noteDesktopTodoSent(binding.todo);
        return gateway.run(desktopTodosRead, { worker: binding.worker, includeActive: true });
      },
      'outcome',
      'liveRows'
    )
    .pipe(
      async (
        input: z.infer<typeof Input>,
        binding: Binding,
        caller: OperationCaller,
        liveRows: DesktopTodoRow[]
      ) => {
        const scope: WorkerActionScope = {
          dataDir: options.dataDir ?? getDataDir(),
          todo: liveRows.find((row) => row.id === binding.todo),
          workDir: binding.workDir,
          liveTodos: liveDesktopTodos(liveRows, options.getSession),
          humanPays: false,
          onQueued: options.onQueued,
          recordAudit: (entry) =>
            gateway.run(desktopCallAuditWrite, {
              ...entry,
              agentName: caller.agentName,
              spaceId: caller.spaceId,
            }),
        };
        const request = {
          ...binding,
          onQueued: options.onQueued,
          todos: scope.liveTodos,
          taskGrant: desktopRowTaskGrant(scope.todo),
          tool: input.tool,
          arguments: input.args,
          effect: input.effect,
          turn: caller.desktopTurn ?? undefined,
        };
        const card =
          input.effect === 'payment' ? await gateway.run(workerPaysRead, binding.todo) : null;
        if (!card) return { value: { scope, request } };
        const { snapshot } = card.action;
        const approved = snapshot && 'window' in snapshot ? snapshot.payment : undefined;
        if (
          !approved?.amount ||
          (!approved.address && !approved.payee.length) ||
          !['click', 'press_key'].includes(input.tool) ||
          input.args.repeatable ||
          input.args.action !== undefined ||
          input.args.x !== undefined ||
          input.args.y !== undefined ||
          (input.args.button && input.args.button !== 'left') ||
          (input.tool === 'press_key' && (input.args.key !== 'Return' || input.args.modifiers)) ||
          typeof input.args.element_token !== 'string'
        )
          return refuse('payment_not_verified');
        const read = await readWorkerActionSnapshot(
          { ...card.action, payment: undefined, call: input },
          scope
        );
        if (typeof read === 'string') return refuse(read);
        if (!('token' in read)) return refuse('payment_not_verified');
        const shown = read.snapshot.payment;
        if (!shown?.amount) return refuse('payment_not_verified');
        if (
          !isDeepStrictEqual(
            { ...approved, button: shown.button, address: shown.address },
            shown
          ) ||
          URL.parse(approved.address ?? '')?.origin !== URL.parse(shown.address ?? '')?.origin
        )
          return { reason: { ...refuse('action_needs_card').reason, bundle_id: card.action.app } };
        if ((await gateway.run(workerPaysRead, binding.todo))?.id !== card.id)
          return refuse('payment_changed');
        return {
          value: {
            scope,
            request: {
              ...request,
              apps: read.plan.apps,
              arguments: {
                ...input.args,
                session: read.session,
                element_token: read.token,
                ui_tree_revision: read.revision,
              },
              approvedCard: card.id,
              cardKind: 'payment',
              cardCompare: 'view',
              paymentFacts: shown,
            },
          },
        };
      },
      ['input', 'outcome', 'caller', 'liveRows'],
      'result:outcome'
    )
    .pipe(
      ({
        scope,
        request,
      }: {
        scope: WorkerActionScope;
        request: Parameters<typeof dispatchAuditedDesktopCall>[1];
      }) => dispatchAuditedDesktopCall(scope.dataDir, request, scope.recordAudit),
      'outcome',
      'reply'
    )
    .pipe(
      (reply: z.infer<typeof DesktopDispatchReply>, input: z.infer<typeof Input>) => {
        const ok = reply.decision === 'allowed' && reply.reason === null;
        if (
          ok &&
          input.tool === 'get_window_state' &&
          LegacyWindow.safeParse(reply.structuredContent).success
        )
          return {
            ...reply,
            ok,
            content: [
              {
                type: 'text',
                text: 'This window read lacks ui_tree_revision. Approval cards require HyperNeo Desktop 0.68.0 or later. Report the missing revision to Neo. If Desktop is outdated, ask for an update before reading the window again.',
              },
              ...(reply.content ?? []),
            ],
          };
        return { ...reply, ok };
      },
      ['reply', 'input'],
      'outcome'
    )
    .endAsync('outcome');
  return defineOperation({
    name: 'desktop.call',
    description:
      'Run a desktop action for this in-process session’s approved todo, on an app the human approved for its ask. Only a worker session can call it; Neo gets desktop_worker_only and has no switch to turn it on.',
    inputSchema: Input,
    resultSchema: Result,
    policy: { safetyClass: 'mutate' },
    execute: async (input, caller) => {
      const reply = (await call(input, caller)) as z.infer<typeof Result>;
      if (observesClipboard(input.tool) && reply.clipboard === undefined) {
        return { ...reply, clipboard: 'unverifiable' as const };
      }
      return reply;
    },
  });
}
