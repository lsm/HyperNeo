import type { Session } from '@hyperneo/shared';
import { randomUUID } from 'node:crypto';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { McpAuditLogRepository } from '../../storage/repositories/mcp-audit-log-repository.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { getDataDir } from '../data-dir.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { withBrowserHelpers } from './app-scope.ts';
import { DesktopDispatchReply, dispatchDesktopCall } from './host-dispatch.ts';
import {
  desktopAllowed,
  desktopAllowedRow,
  desktopApps,
  desktopConsent,
  readDesktopTodos,
  type DesktopTodoRow,
} from './opt-in.ts';
import catalog from './tool-catalog.json' with { type: 'json' };

const arm = (tool: { name: string; description: string; inputSchema: unknown }) =>
  z
    .object({
      tool: z.literal(tool.name).describe(tool.description),
      args: z.fromJSONSchema(tool.inputSchema as z.core.JSONSchema.JSONSchema) as z.ZodType<
        Record<string, unknown>
      >,
    })
    .strict();
const [first, ...rest] = catalog.map(arm);
const Input = z.discriminatedUnion('tool', [first, ...rest]);
const Refusal = z.object({
  ok: z.literal(false),
  decision: z.literal('refused'),
  reason: z.string(),
  dispatched: z.literal(false),
});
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
      apps: withBrowserHelpers(desktopApps(facts.todo)),
    },
  };
}

const SECRET_SHAPE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[a-z]-[A-Za-z0-9-]{12,}|AKIA[A-Z0-9]{16})\b/;

function redactDesktopResult(reply: z.infer<typeof DesktopDispatchReply>) {
  const text = reply.content?.some(
    (block) =>
      block.type === 'text' && typeof block.text === 'string' && SECRET_SHAPE.test(block.text)
  );
  if (!text && !SECRET_SHAPE.test(JSON.stringify(reply.structuredContent ?? null))) return reply;
  return {
    ...reply,
    content: [
      { type: 'text', text: 'Desktop observation redacted because it contains a possible secret.' },
    ],
    structuredContent: undefined,
  };
}

export function createDesktopCallOperation(
  db: Database,
  options: {
    getSession: (id: string) => Pick<Session, 'workspacePath' | 'worktree' | 'status'> | null;
    dataDir?: string;
  }
) {
  const audit = new McpAuditLogRepository(db);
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
      (worker: string): Facts => {
        const session = options.getSession(worker);
        const rows = readDesktopTodos(db, worker);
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
      'outcome',
      'facts'
    )
    .pipe(decideDesktopCall, 'facts', 'result:outcome')
    .pipe(
      (input: z.infer<typeof Input>, binding: Binding, caller: OperationCaller) =>
        dispatchDesktopCall(options.dataDir ?? getDataDir(), {
          worker: binding.worker,
          workDir: binding.workDir,
          apps: binding.apps,
          todo: binding.todo,
          todos: readDesktopTodos(db)
            .filter(
              (row) =>
                desktopAllowedRow(row) &&
                ['active', 'paused'].includes(options.getSession(row.worker)?.status ?? '')
            )
            .map((row) => row.id),
          tool: input.tool,
          arguments: input.args,
          callId: randomUUID(),
          turn: caller.desktopTurn ?? undefined,
        }),
      ['input', 'outcome', 'caller'],
      'reply'
    )
    .pipe(
      (
        input: z.infer<typeof Input>,
        binding: Binding,
        reply: z.infer<typeof DesktopDispatchReply>,
        caller: OperationCaller
      ) => {
        audit.createEntry({
          sessionId: binding.worker,
          agentName: caller.agentName,
          spaceId: caller.spaceId,
          toolName: 'desktop.call',
          paramsSummary: JSON.stringify({
            todo: binding.todo,
            session: binding.worker,
            tool: input.tool,
            app: reply.bundle_id,
            class: reply.class,
            decision: reply.decision,
            reason: reply.reason,
            dispatched: reply.dispatched,
          }),
        });
        return {
          ...redactDesktopResult(reply),
          ok: reply.decision === 'allowed' && reply.reason === null,
        };
      },
      ['input', 'outcome', 'reply', 'caller'],
      'outcome'
    )
    .endAsync('outcome');
  return defineOperation({
    name: 'desktop.call',
    description:
      'Run a desktop action for this in-process session’s approved todo, on an app the human approved for its ask. Only a worker session can call it; Neo gets desktop_worker_only and has no switch to turn it on.',
    inputSchema: Input,
    resultSchema: z.union([DesktopDispatchReply.extend({ ok: z.boolean() }), Refusal]),
    policy: { safetyClass: 'mutate' },
    execute: call,
  });
}
