import { z } from 'zod';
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
export const DesktopCallInput = z.discriminatedUnion('tool', [first, ...rest]);
