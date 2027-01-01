import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { NEO_PAIRED_DAEMON } from '@hyperneo/prompts';
import type { DesktopDriverTool } from '../desktop/app-build.ts';
import { DesktopEffect } from '../desktop/call-input.ts';
import desktopCatalog from '../desktop/tool-catalog.json' with { type: 'json' };
import { DESKTOP_MCP_SERVER_NAME, DESKTOP_OPERATION_TOOLS } from '../desktop/worker-profile.ts';
import { OPERATIONS_MCP_SERVER_NAME } from '../mcp/built-in-servers.ts';
import { PlanCheckReportSchema } from '../messaging/message-send.ts';
import { PlanBreakdownSteps } from '../neo/plan-breakdown.ts';
import {
  createOperationMcpHandler,
  OperationMcpInvocationSchema,
  type McpResult,
  type OperationRefusal,
} from './mcp-adapter.ts';
import type { CallerIdentity } from './caller.ts';
import { DescribeOperationInputSchema, ListOperationsInputSchema } from './discovery.ts';
import {
  resolveOperationRegistry,
  type OperationCallerRole,
  type OperationRegistrySource,
} from './registry.ts';
import { z } from 'zod';
import {
  NEO_RESIDENT_FAMILIES,
  residentOperation,
  residentToolDescription,
} from './resident-tools.ts';

type RegisterOperationTool = (
  name: string,
  description: string,
  schema: z.ZodRawShape,
  handler: ReturnType<typeof createOperationMcpHandler>
) => void;

type OperationMcpRegistration = [
  registry: OperationRegistrySource,
  resolveCaller: (operation: string) => CallerIdentity | Promise<CallerIdentity>,
  recordRefusal?: (refusal: OperationRefusal) => void | Promise<void>,
  descriptionRole?: OperationCallerRole | 'desktop' | 'worker' | 'neo_clone',
  reportTarget?: () =>
    | { to: string; todoId: string }
    | undefined
    | Promise<{ to: string; todoId: string } | undefined>,
  fullDesktopSnapshots?: () => boolean,
  driverTools?: readonly DesktopDriverTool[],
];

const Line = z.string().trim().min(1).max(80);
const WorkerReport = z.strictObject({
  kind: z.enum(['done', 'question', 'blocked', 'failed']),
  text: z.string().trim().min(1),
  harder: z
    .boolean()
    .optional()
    .describe(
      'With kind done, report work harder than sized. Only the next automatic start of this todo moves up one tier.'
    ),
  check: PlanCheckReportSchema.optional(),
  steps: PlanBreakdownSteps.optional(),
  remaining: z
    .array(z.string())
    .optional()
    .describe(
      'With kind done, when asked what remains: what is still not done, or [] when all of it is. Put the result in text.'
    ),
  question: z
    .strictObject({
      title: Line,
      options: z.array(Line).min(2).max(6),
      language: z.enum(['en', 'zh-Hans']),
    })
    .optional(),
});
const DesktopReport = WorkerReport.pick({ kind: true, text: true, remaining: true }).extend({
  question: Line.optional().describe('A short question the human must decide. Give options too.'),
  options: z.array(Line).min(2).max(6).optional().describe('The choices for question.'),
});
const DesktopAsk = z.strictObject({
  summary: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("What the refused input will do, in the human's language."),
});
const RefusedCall = z.object({
  reason: z.literal('action_needs_card'),
  bundle_id: z.string(),
  commitment: z.object({ card: z.string().nullable() }).optional(),
});
const DesktopInvocation = z.looseObject({
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  effect: z.unknown().optional(),
});
const READ_AND_RETRY = new Set([
  'action_target_required',
  'action_ui_tree_revision_required',
  'target_unverified',
]);
type WorkerAsk = { kind: string; app: string; call: { tool: string; args: object } };

function refusedAsk(
  tool: string,
  { repeatable: _repeat, delivery_mode: _mode, ...args }: Record<string, unknown>,
  effect: unknown,
  outcome: unknown
): WorkerAsk | undefined {
  const refused = RefusedCall.safeParse(outcome).data;
  if (!refused) return;
  const kind = tool.startsWith('clipboard_')
    ? 'clipboard'
    : (refused.commitment?.card ?? (effect === 'continue' ? undefined : effect));
  if (typeof kind === 'string') return { kind, app: refused.bundle_id, call: { tool, args } };
}

export function registerOperationMcpTools(
  register: RegisterOperationTool,
  ...[
    registry,
    resolveCaller,
    recordRefusal,
    descriptionRole,
    reportTarget,
    fullDesktopSnapshots,
    driverTools = [],
  ]: OperationMcpRegistration
) {
  const invoke = createOperationMcpHandler(
    registry,
    resolveCaller,
    recordRefusal,
    fullDesktopSnapshots
  );
  const reply = (text: string): McpResult => ({ content: [{ type: 'text', text }] });
  const failure = (text: string) => ({ isError: true, ...reply(text) });
  const send = async (message: (todoId: string) => Record<string, unknown>) => {
    const target = await reportTarget?.();
    if (!target) return failure('Report needs an active task and a valid kind.');
    const receipt = await invoke({
      name: 'message.send',
      input: { to: target.to, ...message(target.todoId) },
    });
    const result = JSON.parse(receipt.content[0].text);
    return result?.kind === 'accepted' || result?.kind === 'recorded'
      ? reply('Report received.')
      : failure(result?.reason || 'Report was not delivered.');
  };
  const asks = (kind: string) => kind === 'question' || kind === 'blocked';
  if (descriptionRole === 'worker')
    register(
      'report',
      'Send a result, question or blocker for the assigned task. For a plan verdict, include check with the step IDs. For a breakdown, include steps with zero-based after indexes.',
      WorkerReport.shape,
      async (args) => {
        const { harder, remaining, question, ...rest } = WorkerReport.parse(args);
        if (question && !asks(rest.kind))
          return failure('Report needs an active task and a valid kind.');
        return send((todoId) => ({
          ...rest,
          ...(harder ? { harder: todoId } : {}),
          ...(remaining ? { remaining: { todoId, items: remaining } } : {}),
          ...(question ? { question: { ...question, todoId } } : {}),
        }));
      }
    );
  let refused: WorkerAsk | undefined;
  const callDesktop = async (call: z.infer<typeof DesktopInvocation>) => {
    const receipt = await invoke({ name: 'desktop.call', input: call });
    const result = JSON.parse(receipt.content[0].text);
    const ask = refusedAsk(call.tool, call.args, call.effect, result);
    if (ask || (result?.dispatched && result.class !== 'observe')) refused = ask;
    return receipt;
  };
  if (descriptionRole === 'desktop' || descriptionRole === 'worker')
    register(
      'ask_permission',
      'Ask the human to approve the input that was just refused with action_needs_card. On approval HyperNeo runs the input once, except for payments, which you must recheck and complete yourself.',
      DesktopAsk.shape,
      async (args) => {
        const summary = DesktopAsk.parse(args).summary.replace(/\s+/g, ' ');
        const action = refused;
        if (!action)
          return failure('Nothing to approve. Try the input first; ask only if it is refused.');
        if (action.kind === 'step')
          return failure(
            'No approval can cover this input. Try it once more with its effect stated and an element_token. If it is refused again, report blocked: name the button and ask the human to press it.'
          );
        const receipt = await send((todoId) => ({
          kind: 'question',
          text: summary,
          question: {
            todoId,
            title: summary.slice(0, 80).trim(),
            options: ['Approve', "Don't approve"],
            action: { ...action, summary },
          },
        }));
        if (!('isError' in receipt)) {
          refused = undefined;
          return receipt;
        }
        const reason = receipt.content[0].text;
        return READ_AND_RETRY.has(reason)
          ? failure(
              `${reason}: no request was sent. Read the window, do the input again with the element_token and ui_tree_revision from that read, then ask again. If its target is gone, bring it back first.`
            )
          : receipt;
      }
    );
  if (descriptionRole === 'desktop') {
    register(
      'report',
      'Send Neo a message about the assigned task: a result, question or blocker.',
      DesktopReport.shape,
      async (args) => {
        const { kind, text, remaining, question, options } = DesktopReport.parse(args);
        if (!question !== !options || (question && !asks(kind)))
          return failure('Give question and options together, with kind question or blocked.');
        return send((todoId) => ({
          kind,
          text,
          ...(remaining ? { remaining: { todoId, items: remaining } } : {}),
          ...(question ? { question: { todoId, title: question, options } } : {}),
        }));
      }
    );
    for (const { name, description, inputSchema } of [...desktopCatalog, ...driverTools]) {
      const schema = z.fromJSONSchema(
        inputSchema as unknown as z.core.JSONSchema.JSONSchema
      ) as z.ZodObject;
      const shape = {
        ...('window_id' in schema.shape && { delivery_mode: z.never().optional() }),
        ...schema.shape,
        effect: DesktopEffect.optional(),
      };
      register(name, description, shape, async (input) => {
        const { effect, ...args } = input as Record<string, unknown>;
        return callDesktop({ tool: name, args, effect });
      });
    }
    const operations = resolveOperationRegistry(registry);
    for (const [name, operation] of Object.entries(DESKTOP_OPERATION_TOOLS)) {
      const definition = operations.get(operation);
      if (!definition) continue;
      register(
        name,
        definition.description,
        (definition.inputSchema as z.ZodObject).shape,
        (args) => invoke({ name: operation, input: args })
      );
    }
    return;
  }
  const neo = descriptionRole === 'neo' || descriptionRole === 'neo_clone';
  const discovery = neo
    ? 'operations.list {prefix,cursor?}; operations.describe {name}. message.send acceptance means durable mailbox persistence, not an agent reply.'
    : 'operations.list discovers others; operations.describe {name} returns full schemas.';
  register(
    'invoke',
    neo
      ? `${discovery} ${NEO_PAIRED_DAEMON}`
      : `Invoke {name,input}. ${discovery} message.send acceptance means durable mailbox persistence, not an agent reply.`,
    OperationMcpInvocationSchema.shape,
    descriptionRole === 'worker'
      ? (args) => {
          const call = OperationMcpInvocationSchema.parse(args);
          const desktop = DesktopInvocation.safeParse(call.input).data;
          return call.name === 'desktop.call' && desktop ? callDesktop(desktop) : invoke(call);
        }
      : invoke
  );
  if (descriptionRole === 'worker') {
    register(
      'operations_list',
      'List available operations. Use query to filter by keywords or all to include the full catalog.',
      ListOperationsInputSchema.pick({ all: true, query: true }).shape,
      (input) => invoke({ name: 'operations.list', input })
    );
    register(
      'operations_describe',
      'Describe an operation and its input and result schemas.',
      DescribeOperationInputSchema.shape,
      (input) => invoke({ name: 'operations.describe', input })
    );
  }
  if (neo) {
    const operations = resolveOperationRegistry(registry);
    for (const family of NEO_RESIDENT_FAMILIES) {
      if (
        descriptionRole === 'neo_clone' &&
        (family.name === 'neo_publish' || family.name === 'neo_speech')
      )
        continue;
      const schema =
        family.actions.length === 1
          ? z.object({ input: z.looseObject({}), action: z.never().optional() })
          : z.object({ action: z.enum(family.actions), input: z.looseObject({}) });
      const run = async (args: unknown) => {
        const { action, input } = schema.parse(args);
        return invoke({ name: residentOperation(family, action ?? family.actions[0]), input });
      };
      register(family.name, residentToolDescription(family, operations), schema.shape, run);
    }
  }
}

export function createOperationMcpServer(...registration: OperationMcpRegistration) {
  const tools: NonNullable<Parameters<typeof createSdkMcpServer>[0]['tools']> = [];
  registerOperationMcpTools((...args) => tools.push(tool(...args)), ...registration);
  return createSdkMcpServer({
    name: registration[3] === 'desktop' ? DESKTOP_MCP_SERVER_NAME : OPERATIONS_MCP_SERVER_NAME,
    tools,
  });
}
