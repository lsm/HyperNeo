import { z } from 'zod';
import type { CreateMcpAuditLogParams } from '../../storage/repositories/mcp-audit-log-repository.ts';
import { dispatchAuditedDesktopCall } from './call-audit.ts';
import { DesktopCallInput } from './call-input.ts';
import { desktopApps, desktopConsent, type DesktopTodoRow } from './opt-in.ts';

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

function planActionRead(
  action: WorkerAction,
  todo: DesktopTodoRow | undefined,
  workDir: string | null
) {
  const app = todo && desktopApps(todo).find((id) => id.toLowerCase() === action.app.toLowerCase());
  if (!todo || !app) return { reason: 'action_app_not_approved' };
  const consent = desktopConsent(todo);
  if (consent) return { reason: consent };
  if (!workDir) return { reason: 'desktop_not_enabled' };
  const { tool, args } = action.call;
  const { element_token, pid, window_id, ui_tree_revision, session } = args;
  const [x, y] =
    tool === 'drag'
      ? [args.from_x, args.from_y]
      : tool === 'zoom'
        ? [args.x1, args.y1]
        : [args.x, args.y];
  if (typeof element_token !== 'string' && (typeof x !== 'number' || typeof y !== 'number'))
    return { reason: 'action_target_required' };
  if (
    typeof pid !== 'number' ||
    typeof window_id !== 'number' ||
    (tool !== 'zoom' && typeof ui_tree_revision !== 'number')
  )
    return { reason: 'target_unverified' };
  return {
    value: {
      worker: todo.worker,
      workDir,
      apps: [app],
      todo: todo.id,
      tool: 'get_window_state',
      arguments: { pid, window_id, session, tree_format: 'elements' },
    },
  };
}

export async function readWorkerActionTarget(
  action: WorkerAction,
  todo: DesktopTodoRow | undefined,
  workDir: string | null,
  liveTodos: string[],
  dataDir: string,
  recordAudit: (entry: CreateMcpAuditLogParams) => Promise<void>
) {
  const read = planActionRead(action, todo, workDir);
  if (!read.value) return read.reason;
  const binding = read.value;
  const reply = await dispatchAuditedDesktopCall(
    dataDir,
    { ...binding, todos: liveTodos },
    recordAudit,
    { bundle_id: binding.apps[0], class: 'observe' }
  );
  if (reply.reason) return reply.reason;
  return reply.decision === 'allowed' && reply.bundle_id?.toLowerCase() === action.app.toLowerCase()
    ? null
    : 'target_unverified';
}
