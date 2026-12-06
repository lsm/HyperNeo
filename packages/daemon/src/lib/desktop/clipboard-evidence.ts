import { z } from 'zod';

export const CopyStep = z.string().regex(/^[a-z0-9_-]{1,40}$/);
export const CopySteps = z.array(CopyStep).min(1).max(20);
export const ClipboardStatus = z.object({
  change_count: z.number().int().nonnegative(),
  byte_length: z.number().int().nonnegative().nullable(),
  type: z.enum(['text', 'html', 'rtf', 'image', 'url', 'other']).nullable(),
});
export type CopyAttempt = { step: string; changed: number };
export type ClipboardEvidenceRead = (
  worker: string,
  recipient: string
) => readonly CopyAttempt[] | Promise<readonly CopyAttempt[]>;

export function unverifiedCopyStep(attempts: readonly CopyAttempt[], declared: readonly string[]) {
  const latest = new Map<string, number>();
  for (const { step, changed } of attempts) if (!latest.has(step)) latest.set(step, changed);
  return [...declared, ...latest.keys()].find((step) => latest.get(step) !== 1);
}
