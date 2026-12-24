import { z } from 'zod';

export const ClipboardStatus = z.object({
  change_count: z.number().int().nonnegative(),
  byte_length: z.number().int().nonnegative().nullable(),
  type: z.enum(['text', 'html', 'rtf', 'image', 'url', 'other']).nullable(),
});
export const ClipboardChange = z.union([
  ClipboardStatus.omit({ change_count: true }).extend({
    changed: z.boolean(),
    was_empty: z.boolean().optional(),
  }),
  z.literal('unverifiable'),
]);
export const observesClipboard = (tool: string) => tool === 'click' || tool === 'press_key';
