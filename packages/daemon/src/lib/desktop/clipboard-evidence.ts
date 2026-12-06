import { z } from 'zod';

export const CopyStep = z.string().regex(/^[a-z0-9_-]{1,40}$/);
export const CopySteps = z.array(CopyStep).min(1).max(20);
export const ClipboardStatus = z.object({
  change_count: z.number().int().nonnegative(),
  byte_length: z.number().int().nonnegative().nullable(),
  type: z.enum(['text', 'html', 'rtf', 'image', 'url', 'other']).nullable(),
});
export const ClipboardChange = z.union([
  ClipboardStatus.omit({ change_count: true }).extend({ changed: z.boolean() }),
  z.literal('unverifiable'),
]);
export const observesClipboard = (tool: string) => tool === 'click' || tool === 'press_key';

type CopyTask = { title: string; instruction: string | null; doneWhen: string | null };
export type CopyAttempt = { step: string | null; changed: number };
type ClipboardEvidence = { attempts: readonly CopyAttempt[]; task?: CopyTask };
export type ClipboardEvidenceRead = (
  worker: string,
  recipient: string
) => ClipboardEvidence | Promise<ClipboardEvidence>;

const COPY_REQUEST =
  /\b(?:copied|copying)\b|(?:^|[.!?:;\n]\s*|\b(?:and|then|to|please)\s+)copy\b(?!\s+(?:of|edits?|editing)\b)|\b(?:click|press|select|choose)\s+(?:the\s+)?["'`]?copy\b|\b(?:put|place|save)\b[^.!?\n]*\b(?:on|in|to) the clipboard\b|\u590d\u5236|\u62f7\u8d1d/i;
const COPY_CLAIM =
  /\b(?:copied|copy (?:is )?(?:complete|completed|done|verified)|(?:on|in|to) the clipboard)\b|\u5df2(?:\u590d\u5236|\u62f7\u8d1d)|(?:\u590d\u5236|\u62f7\u8d1d)(?:\u6210\u529f|\u5b8c\u6210)/i;

export function requireVerifiedCopy(
  { attempts, task }: ClipboardEvidence,
  declared: readonly string[],
  report: string
) {
  const latest = new Map<string, number>();
  for (const { step, changed } of attempts) {
    if (step && !latest.has(step)) latest.set(step, changed);
  }
  const step = [...declared, ...latest.keys()].find((step) => latest.get(step) !== 1);
  if (step) return `No clipboard change verified for copy step ${step}.`;
  if (
    task &&
    (COPY_REQUEST.test([task.title, task.instruction, task.doneWhen].join('\n')) ||
      COPY_CLAIM.test(report)) &&
    !attempts.some(({ changed }) => changed === 1)
  ) {
    return 'No clipboard change verified for this todo.';
  }
}
