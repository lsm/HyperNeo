import type { NeoQuestionAction, NeoQuestionActionSnapshot } from '@hyperneo/shared/types/neo-ask';
import { z } from 'zod';

const Origin = z.object({ x: z.number(), y: z.number() });
const Frame = Origin.extend({ w: z.number(), h: z.number() });
const Row = z.object({
  role: z.string(),
  label: z.string().optional(),
  value: z.string().optional(),
  walk_order: z.number().int(),
  scroll_path: z.array(z.number().int()).default([]),
});
export const DesktopApprovalSnapshot = z.strictObject({
  window: z.string(),
  target: Row.pick({ role: true, label: true }).extend({
    at: z.array(z.number().int()).length(4),
    scroll_path: z.array(z.number().int()),
  }),
  rows: z.array(Row.pick({ role: true, label: true, value: true })),
});
const Limits = z.object({
  truncated: z.boolean().optional(),
  truncation_reason: z.string().optional(),
  depth_truncated: z.boolean().optional(),
  observations_truncated: z.boolean().optional(),
  degraded_reason: z.string().optional(),
});
const Window = z.object({
  pid: z.number(),
  window_id: z.number(),
  window_title: z.string().default(''),
  window_bounds: Origin,
  screenshot_scale: z.number().positive(),
  ui_tree_revision: z.number().int().nonnegative(),
  located: z.number().int().optional(),
  elements: z.array(Row.extend({ frame: Frame.optional(), element_token: z.string().optional() })),
  observations: z.array(Row),
});
type Window = z.infer<typeof Window>;
type Element = Window['elements'][number] & { frame: z.infer<typeof Frame>; element_token: string };
type Snapshot = NeoQuestionActionSnapshot;
type Call = NeoQuestionAction['call'];

const frameAt = ({ frame }: Element, { window_bounds: origin }: Window) =>
  [frame.x - origin.x, frame.y - origin.y, frame.w, frame.h].map(Math.round);

export function actionPoint({ args, tool }: Call): [number, number] | undefined {
  const [x, y] =
    tool === 'drag'
      ? [args.from_x, args.from_y]
      : tool === 'zoom'
        ? [args.x1, args.y1]
        : [args.x, args.y];
  return typeof x === 'number' && typeof y === 'number' ? [x, y] : undefined;
}

function pointTarget(call: Call, window: Window, elements: Element[]) {
  const point = actionPoint(call);
  if (!point) return undefined;
  const x = point[0] / window.screenshot_scale + window.window_bounds.x;
  const y = point[1] / window.screenshot_scale + window.window_bounds.y;
  const area = ({ frame }: Element) => frame.w * frame.h;
  const [smallest, next] = elements
    .filter(
      ({ frame }) => x >= frame.x && x < frame.x + frame.w && y >= frame.y && y < frame.y + frame.h
    )
    .sort((left, right) => area(left) - area(right));
  return smallest && (!next || area(smallest) < area(next)) ? smallest : undefined;
}

function matchTarget(stored: Snapshot['target'], window: Window, elements: Element[]) {
  const matches = elements.filter(
    (element) =>
      element.role === stored.role &&
      element.label === stored.label &&
      frameAt(element, window).every((part, index) => part === stored.at[index])
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function hitLimit(structured: unknown) {
  const { data: read, error } = Limits.safeParse(structured);
  if (!read) return unreadable(error);
  if (read.degraded_reason) return read.degraded_reason.split(':', 1)[0];
  if (read.truncated) return read.truncation_reason ?? 'truncated';
  if (read.depth_truncated) return 'depth_truncated';
  return read.observations_truncated ? 'observations_truncated' : undefined;
}

const unreadable = ({ issues }: z.ZodError) =>
  `unreadable ${issues[0].path.findLast((part) => typeof part === 'string') ?? 'window'}`;

const FIELDS = new Set(['AXTextField', 'AXTextArea', 'AXComboBox']);

export function approvalSnapshot(structured: unknown, call: Call, stored?: Snapshot) {
  const limit = hitLimit(structured);
  if (limit !== undefined) return { reason: `context_incomplete: ${limit}` };
  const { data: window, error } = Window.safeParse(structured);
  if (!window) return { reason: `context_incomplete: ${unreadable(error)}` };
  if (window.pid !== call.args.pid || window.window_id !== call.args.window_id)
    return { reason: stored ? 'target_changed' : 'target_unverified' };
  const elements = window.elements.filter(
    (row): row is Element =>
      !!row.frame && row.frame.w > 0 && row.frame.h > 0 && !!row.element_token
  );
  const tokenCall = typeof call.args.element_token === 'string';
  const point = tokenCall ? undefined : pointTarget(call, window, elements);
  const target = stored
    ? matchTarget(stored.target, window, elements)
    : tokenCall
      ? elements.find((row) => row.walk_order === window.located)
      : point;
  if (!target || (!tokenCall && target !== point))
    return { reason: stored ? 'target_changed' : 'target_unverified' };
  const rows = [...window.elements, ...window.observations]
    .sort((left, right) => left.walk_order - right.walk_order)
    .filter(
      ({ role, scroll_path }) =>
        FIELDS.has(role) ||
        (role === 'AXStaticText' &&
          scroll_path.every((id, index) => id === target.scroll_path[index]))
    )
    .map(({ role, label, value }) => ({ role, label, value }));
  const snapshot: Snapshot = {
    window: window.window_title,
    target: {
      role: target.role,
      label: target.label,
      at: frameAt(target, window),
      scroll_path: target.scroll_path,
    },
    rows,
  };
  if (
    stored &&
    (stored.window !== snapshot.window || JSON.stringify(stored.rows) !== JSON.stringify(rows))
  )
    return { reason: 'context_changed' };
  return { value: { snapshot, token: target.element_token, revision: window.ui_tree_revision } };
}
