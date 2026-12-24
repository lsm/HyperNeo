import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { NEO_PAIRED_DAEMON } from '@hyperneo/prompts';
import { DesktopEffect } from '../desktop/call-input.ts';
import desktopCatalog from '../desktop/tool-catalog.json' with { type: 'json' };
import { DESKTOP_MCP_SERVER_NAME, DESKTOP_OPERATION_TOOLS } from '../desktop/worker-profile.ts';
import { WorkerActionSchema } from '../desktop/worker-action.ts';
import { DesktopSiteRequest } from '../desktop/app-scope.ts';
import { CopySteps } from '../desktop/clipboard-evidence.ts';
import { OPERATIONS_MCP_SERVER_NAME } from '../mcp/built-in-servers.ts';
import { PlanCheckReportSchema } from '../messaging/message-send.ts';
import { PlanBreakdownSteps } from '../neo/plan-breakdown.ts';
import {
  createOperationMcpHandler,
  OperationMcpInvocationSchema,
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
];

const WorkerReport = z.strictObject({
  app: z.never().optional(),
  summary: z.never().optional(),
  call: z.never().optional(),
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
  copySteps: CopySteps.optional().describe(
    'IDs of completed copy steps marked on desktop actions.'
  ),
  question: z
    .strictObject({
      title: z.string().trim().min(1).max(80),
      options: z.array(z.string().trim().min(1).max(80)).min(2).max(6),
      language: z.enum(['en', 'zh-Hans']),
      action: WorkerActionSchema.optional(),
      site: DesktopSiteRequest.optional(),
    })
    .optional(),
});

export function registerOperationMcpTools(
  register: RegisterOperationTool,
  ...[
    registry,
    resolveCaller,
    recordRefusal,
    descriptionRole,
    reportTarget,
    fullDesktopSnapshots,
  ]: OperationMcpRegistration
) {
  const invoke = createOperationMcpHandler(
    registry,
    resolveCaller,
    recordRefusal,
    fullDesktopSnapshots
  );
  if (descriptionRole === 'desktop' || descriptionRole === 'worker') {
    register(
      'report',
      'Send a result, question or blocker for the assigned task. For a plan verdict, include check with the step IDs. For a breakdown, include steps with zero-based after indexes.',
      descriptionRole === 'desktop'
        ? WorkerReport.shape
        : WorkerReport.omit({ copySteps: true }).shape,
      async (args) => {
        const { kind, text, question, check, steps, copySteps, harder, remaining } =
          WorkerReport.parse(args);
        const target = await reportTarget?.();
        if (!target || (question && kind !== 'question' && kind !== 'blocked')) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Report needs an active task and a valid kind.' }],
          };
        }
        const receipt = await invoke({
          name: 'message.send',
          input: {
            to: target.to,
            kind,
            text,
            ...(harder ? { harder: target.todoId } : {}),
            ...(check ? { check } : {}),
            ...(steps ? { steps } : {}),
            ...(remaining ? { remaining: { todoId: target.todoId, items: remaining } } : {}),
            ...(copySteps ? { copySteps } : {}),
            ...(question ? { question: { ...question, todoId: target.todoId } } : {}),
          },
        });
        const result = JSON.parse(receipt.content[0].text);
        return result?.kind === 'accepted' || result?.kind === 'recorded'
          ? { content: [{ type: 'text', text: 'Report received.' }] }
          : {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: result?.reason || 'Report was not delivered.',
                },
              ],
            };
      }
    );
  }
  if (descriptionRole === 'desktop') {
    for (const { name, description, inputSchema } of desktopCatalog) {
      const schema = z.fromJSONSchema(
        inputSchema as unknown as z.core.JSONSchema.JSONSchema
      ) as z.ZodObject;
      const shape = {
        ...schema.shape,
        ...('window_id' in schema.shape && { delivery_mode: z.never().optional() }),
        effect: DesktopEffect.optional(),
      };
      register(name, description, shape, (input) => {
        const { effect, ...args } = input as Record<string, unknown>;
        return invoke({ name: 'desktop.call', input: { tool: name, args, effect } });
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
    invoke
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
