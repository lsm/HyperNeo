import { z } from 'zod';

export const CopyStep = z.string().regex(/^[a-z0-9_-]{1,40}$/);
export const CopySteps = z.array(CopyStep).min(1).max(20);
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
export const provesClipboardCopy = (clipboard: z.infer<typeof ClipboardChange>) =>
  clipboard !== 'unverifiable' &&
  clipboard.changed &&
  clipboard.was_empty === true &&
  clipboard.type !== null &&
  (clipboard.byte_length ?? 0) > 0;

type CopyTask = { title: string; instruction: string | null; doneWhen: string | null };
export type CopyAttempt = { step: string | null; changed: number };
type ClipboardEvidence = { attempts: readonly CopyAttempt[]; task?: CopyTask };
export type ClipboardEvidenceRead = (
  worker: string,
  recipient: string
) => ClipboardEvidence | Promise<ClipboardEvidence>;

const CLIPBOARD_DESTINATION =
  /\b(?:copy|copied|copying|put|placed?|saved?)\b[^.!?\n]*\b(?:on|in|to|into|onto) (?:the )?(?:clipboard|pasteboard)\b|(?:\u590d\u5236|\u62f7\u8d1d)[^\n]*\u526a\u8d34\u677f/i;
const COPYABLE_VALUE =
  '(?:value|tracking number|reference number|confirmation number|link|url|selection|selected text|text)';
const COPY_VALUE = new RegExp(
  String.raw`\b(?:(?:copy|copied|copying)\s+(?:(?:the|this|that)\s+)?${COPYABLE_VALUE}` +
    String.raw`|${COPYABLE_VALUE}\s+(?:(?:was|is)\s+)?copied)\b(?!\s+(?:file|document)\b)` +
    String.raw`(?![^.!?\n]*\b(?:into|onto)\b|\s+to\s+(?:(?:a|an|the)\s+)?(?:file|folder|ticket|document)\b)`,
  'i'
);

function mentionsClipboardCopy(text: string) {
  return CLIPBOARD_DESTINATION.test(text) || COPY_VALUE.test(text);
}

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
    [task.title, task.instruction, task.doneWhen, report].some((text) =>
      mentionsClipboardCopy(text ?? '')
    ) &&
    !attempts.some(({ changed }) => changed === 1)
  ) {
    return 'No clipboard change verified for this todo.';
  }
}
