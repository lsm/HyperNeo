import type { Session } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { withBrowserHelpers } from '@hyperneo/shared/types/neo-desktop-apps';
import { z } from 'zod';
import { McpAuditLogRepository } from '../../storage/repositories/mcp-audit-log-repository.ts';
import { desktopClipboardWrites } from '../../storage/repositories/desktop-clipboard-worker.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { getDataDir } from '../data-dir.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { neoMatterInputWrites } from '../../storage/repositories/neo-matter-input-worker.ts';
import { dispatchAuditedDesktopCall, type DesktopQueued } from './call-audit.ts';
import { DesktopCallInput as Input } from './call-input.ts';
import { noteDesktopTodoSent } from './end-todos.ts';
import { observesClipboard } from './clipboard-evidence.ts';
import { DesktopDispatchReply, isFormRead } from './host-dispatch.ts';
import {
  desktopAllowed,
  desktopAllowedRow,
  desktopApps,
  desktopConsent,
  desktopPayment,
  desktopRowTaskGrant,
  desktopTodosRead,
  liveDesktopTodos,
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
  form?: Readonly<{ worker: string; todo: string }>;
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
  const form = facts.form;
  if (form && (form.worker !== facts.worker || form.todo !== facts.todo.id))
    return refuse('todo_not_active');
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
  const audit = new McpAuditLogRepository(db);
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
      (worker: string, allRows: DesktopTodoRow[], caller: OperationCaller): Facts => {
        const rows = allRows.filter((row) => row.worker === worker);
        const session = options.getSession(worker);
        const todo = desktopAllowed(rows, worker);
        const active = rows.filter((row) => row.active);
        const doing = active.filter((row) => row.doing);
        const eligible = doing.length ? doing : rows.filter((row) => row.open);
        return {
          todo,
          form: caller.desktopTurn?.form,
          ambiguous: !doing.length && active.filter(desktopAllowedRow).length > 1,
          consentOutdated: eligible.some(
            (row) => desktopConsent(row) === 'desktop_consent_outdated'
          ),
          finished: !todo && !active.length && rows.some((row) => row.finished),
          worker,
          workDir: session?.worktree?.worktreePath ?? session?.workspacePath ?? null,
        };
      },
      ['outcome', 'rows', 'caller'],
      'facts'
    )
    .pipe(decideDesktopCall, 'facts', 'result:outcome')
    .pipe(
      (binding: Binding) => {
        noteDesktopTodoSent(binding.todo);
        return gateway.run(desktopTodosRead, { worker: binding.worker, includeActive: true });
      },
      'outcome',
      'liveRows'
    )
    .pipe(
      (
        input: z.infer<typeof Input>,
        binding: Binding,
        caller: OperationCaller,
        rows: DesktopTodoRow[],
        liveRows: DesktopTodoRow[]
      ) =>
        dispatchAuditedDesktopCall(
          options.dataDir ?? getDataDir(),
          {
            ...binding,
            onQueued: options.onQueued,
            todos: liveDesktopTodos(liveRows, options.getSession),
            taskGrant: desktopRowTaskGrant(rows.find((row) => row.id === binding.todo)),
            payment: desktopPayment(
              rows.find((row) => row.id === binding.todo),
              ({ matter, bundles }) =>
                gateway.call(neoMatterInputWrites, 'markMatterPaymentSeen', matter, bundles)
            ),
            tool: input.tool,
            arguments:
              isFormRead(caller) && input.tool === 'get_window_state'
                ? {
                    ...input.args,
                    tree_format: process.platform === 'win32' ? 'both' : 'elements',
                    include_screenshot: false,
                  }
                : input.tool === 'get_window_state' &&
                    caller.desktopTurn?.matchesForm(binding.todo, input.args)
                  ? { ...input.args, tree_format: 'both' }
                  : input.args,
            effect: input.effect ?? 'continue',
            turn: caller.desktopTurn ?? undefined,
          },
          (entry, copyId) => {
            const row = { ...entry, agentName: caller.agentName, spaceId: caller.spaceId };
            if (copyId) return gateway.call(desktopClipboardWrites, 'record', row, copyId);
            audit.createEntry(row);
          }
        ),
      ['input', 'outcome', 'caller', 'rows', 'liveRows'],
      'reply'
    )
    .pipe(
      async (
        reply: z.infer<typeof DesktopDispatchReply>,
        input: z.infer<typeof Input>,
        caller: OperationCaller,
        binding: Binding
      ) => {
        const turn = caller.desktopTurn;
        if (
          input.tool === 'get_window_state' &&
          !isFormRead(caller) &&
          turn?.matchesForm(binding.todo, input.args)
        ) {
          const { worker, todo } = binding;
          const live = async () => {
            const row = desktopAllowed(await gateway.run(desktopTodosRead, { worker }), worker);
            return row?.id === todo && desktopApps(row).some((id) => id === reply.bundle_id);
          };
          const hints = (await live())
            ? await turn.formHints(options.dataDir ?? getDataDir(), caller, reply)
            : undefined;
          const state = z
            .looseObject({ elements: z.unknown().optional() })
            .safeParse(reply.structuredContent).data;
          if (state) {
            delete state.elements;
            reply = { ...reply, structuredContent: state };
          }
          if (hints?.length && (await live()) && !turn.stopped)
            reply = {
              ...reply,
              content: [
                ...(reply.content ?? []),
                { type: 'text', text: `Empty fields in this revision: ${hints.join(', ')}` },
              ],
            };
        }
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
      ['reply', 'input', 'caller', 'outcome'],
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
