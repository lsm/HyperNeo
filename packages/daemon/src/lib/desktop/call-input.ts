import { z } from 'zod';
import catalog from './tool-catalog.json' with { type: 'json' };

export const DesktopEffect = z
  .enum(['continue', 'payment', 'send', 'delete', 'account'])
  .describe(
    'The effect you expect from this input. A consent or terms checkbox is continue only when it prepares a known later submission. A checkbox that saves consent immediately or has no clear later Submit requires approval with account. Final acceptance or submission is account unless it pays, sends or deletes. Cancelling an order is delete.'
  );
const arm = (tool: { name: string; description: string; inputSchema: unknown }) =>
  z
    .object({
      tool: z.literal(tool.name).describe(tool.description),
      args: z.fromJSONSchema(tool.inputSchema as z.core.JSONSchema.JSONSchema) as z.ZodType<
        Record<string, unknown>
      >,
      effect: DesktopEffect.optional(),
    })
    .strict();
const [first, ...rest] = catalog.map(arm);
export const DESKTOP_TOOL_NAMES = new Set(catalog.map(({ name }) => name));
const DriverCall = z.strictObject({
  tool: z
    .string()
    .refine((name) => !DESKTOP_TOOL_NAMES.has(name), { abort: true })
    .describe('A tool the installed desktop driver adds.'),
  args: z.record(z.string(), z.unknown()),
  effect: DesktopEffect.optional(),
});
export const DesktopCallInput = z.union([
  z.discriminatedUnion('tool', [first, ...rest]),
  DriverCall,
]);
