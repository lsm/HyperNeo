import { z } from 'zod';
import catalog from './tool-catalog.json' with { type: 'json' };

export const DesktopEffect = z
  .enum(['continue', 'payment', 'send', 'delete', 'account'])
  .describe(
    'The effect you expect from this click, key press or code entry. Accepting terms is account; cancelling an order is delete.'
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
export const DesktopCallInput = z.discriminatedUnion('tool', [first, ...rest]);
