import type { NeoQuestionAction, NeoQuestionActionSnapshot } from '@hyperneo/shared/types/neo-ask';
import { randomUUID } from 'node:crypto';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { CreateMcpAuditLogParams } from '../../storage/repositories/mcp-audit-log-repository.ts';
import { actionPoint, approvalSnapshot } from './approval-snapshot.ts';
import { dispatchAuditedDesktopCall } from './call-audit.ts';
import { DesktopCallInput } from './call-input.ts';
import { desktopApps, desktopConsent, type DesktopTodoRow } from './opt-in.ts';

const APPROVAL_HOST_BUDGET_MS = 5000;

export const WorkerActionSchema = z.strictObject({
  kind: z.enum(['payment', 'account', 'send', 'delete']),
  app: z.string().min(1),
  summary: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^\r\n\u2028\u2029]+$/),
  call: DesktopCallInput.refine(
    (call) => call.args.repeatable !== true && call.args.copy_step === undefined,
    {
      message: 'An action that needs approval cannot request repeat or copy tracking.',
    }
  ),
});
export type WorkerAction = z.infer<typeof WorkerActionSchema>;

export type WorkerActionScope = {
  todo: DesktopTodoRow | undefined;
  workDir: string | null;
  liveTodos: string[];
  dataDir: string;
  recordAudit: (entry: CreateMcpAuditLogParams) => Promise<void>;
};

function planActionRead(
  action: NeoQuestionAction,
  { todo, workDir, liveTodos }: WorkerActionScope,
  session: string,
  stored?: NeoQuestionActionSnapshot
) {
  if (!todo) return { reason: stored ? 'todo_not_active' : 'action_app_not_approved' };
  const app = desktopApps(todo).find((id) => id.toLowerCase() === action.app.toLowerCase());
  if (!app) return { reason: stored ? 'desktop_not_enabled' : 'action_app_not_approved' };
  const consent = desktopConsent(todo);
  if (consent) return { reason: consent };
  if (!workDir || !liveTodos.includes(todo.id)) return { reason: 'desktop_not_enabled' };
  const { tool, args } = action.call;
  const { element_token, pid, window_id, ui_tree_revision } = args;
  if (typeof element_token !== 'string' && !actionPoint(action.call))
    return { reason: 'action_target_required' };
  if (tool !== 'zoom' && typeof ui_tree_revision !== 'number')
    return { reason: 'action_ui_tree_revision_required' };
  if (typeof pid !== 'number' || typeof window_id !== 'number')
    return { reason: 'target_unverified' };
  return {
    value: {
      worker: todo.worker,
      workDir,
      apps: [app],
      todo: todo.id,
      todos: liveTodos,
      tool: 'get_window_state',
      arguments: {
        pid,
        window_id,
        session,
        tree_format: 'elements',
        max_elements: 600,
        ...(typeof element_token === 'string' &&
          !stored && {
            locate: { element_token, session: args.session },
          }),
      },
    },
  };
}

type ReadPlan = NonNullable<ReturnType<typeof planActionRead>['value']>;
type Reply = Awaited<ReturnType<typeof dispatchAuditedDesktopCall>>;
type SnapshotRead = NonNullable<ReturnType<typeof approvalSnapshot>['value']> & { plan: ReadPlan };

function reviewWindow(
  action: NeoQuestionAction,
  plan: ReadPlan,
  reply: Reply,
  stored?: NeoQuestionActionSnapshot
) {
  if (reply.reason) return { reason: reply.reason };
  if (reply.decision !== 'allowed') return { reason: 'target_unverified' };
  if (reply.bundle_id?.toLowerCase() !== action.app.toLowerCase())
    return { reason: stored ? 'app_not_in_todo_scope' : 'target_unverified' };
  const read = approvalSnapshot(reply.structuredContent, action.call, stored);
  return read.value ? { value: { ...read.value, plan } } : { reason: read.reason };
}

export const readWorkerActionSnapshot = (
  superpipe({})('desktop.readWorkerActionSnapshot') as PipelineAPI
)
  .input(['action', 'scope', 'stored', 'deadline'])
  .pipe(() => `hyperneo-approval-${randomUUID()}`, undefined, 'session')
  .pipe(planActionRead, ['action', 'scope', 'session', 'stored'], 'result:read')
  .pipe((plan: ReadPlan) => plan, 'read', 'plan')
  .pipe(
    (plan: ReadPlan, { dataDir, recordAudit }: WorkerActionScope, deadline?: number) =>
      dispatchAuditedDesktopCall(dataDir, { ...plan, deadline }, recordAudit, {
        bundle_id: plan.apps[0],
        class: 'observe',
      }),
    ['plan', 'scope', 'deadline'],
    'reply'
  )
  .pipe(reviewWindow, ['action', 'plan', 'reply', 'stored'], 'result:read')
  .endAsync('read') as (
  action: NeoQuestionAction,
  scope: WorkerActionScope,
  stored?: NeoQuestionActionSnapshot,
  deadline?: number
) => Promise<SnapshotRead | string>;

export async function prepareWorkerAction(
  action: NeoQuestionAction,
  approvedCard: string,
  readScope: () => Promise<WorkerActionScope>
) {
  if (!action.snapshot) return { refused: 'context_incomplete' };
  const deadline = performance.now() + APPROVAL_HOST_BUDGET_MS;
  const scope = await readScope();
  const read = await readWorkerActionSnapshot(action, scope, action.snapshot, deadline).catch(
    () => 'desktop_host_error'
  );
  if (typeof read === 'string') return { refused: read };
  const session = read.plan.arguments.session;
  const { value: plan, reason } = planActionRead(
    action,
    await readScope(),
    session,
    action.snapshot
  );
  if (!plan) return { refused: reason };
  if (plan.workDir !== read.plan.workDir) return { refused: 'target_changed' };
  if (performance.now() >= deadline) return { refused: 'desktop_host_error' };
  const { tool, args } = action.call;
  return {
    perform: () =>
      dispatchAuditedDesktopCall(
        scope.dataDir,
        {
          ...plan,
          tool,
          approvedCard,
          deadline,
          arguments: {
            ...args,
            ...(typeof args.element_token === 'string' && { element_token: read.token }),
            ...(tool !== 'zoom' && { ui_tree_revision: read.revision }),
            session,
          },
        },
        scope.recordAudit,
        { bundle_id: read.plan.apps[0], class: null }
      ),
  };
}
