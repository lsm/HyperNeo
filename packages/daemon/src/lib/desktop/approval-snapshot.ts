import type { NeoQuestionAction, NeoQuestionActionSnapshot } from '@hyperneo/shared/types/neo-ask';
import { z } from 'zod';

const Origin = z.object({ x: z.number(), y: z.number() });
const Frame = Origin.extend({ w: z.number(), h: z.number() });
const Row = z.object({
  role: z.string(),
  subrole: z.string().optional(),
  depth: z.number().int().nonnegative().catch(-1),
  frame: Frame.optional(),
  label: z.string().optional(),
  value: z.string().optional(),
  walk_order: z.number().int(),
  scroll_path: z.array(z.number().int()).default([]),
});
export const DesktopApprovalSnapshot = z.strictObject({
  window: z.string(),
  view: z
    .strictObject({
      origin: z.string().nullable(),
      path: z.string().nullable().optional(),
      fields: z.array(z.string()),
      values: z.array(z.string()),
      section: z.array(z.string()),
      alone: z.boolean().optional(),
    })
    .optional(),
  deleteItem: Row.pick({ role: true, label: true, value: true })
    .extend({ dialogs: z.tuple([]) })
    .optional(),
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
  nodes_visited: z.number().int().optional(),
  nodes_pending: z.number().int().optional(),
  degraded: z.boolean().optional(),
  pid: z.number(),
  window_id: z.number(),
  window_title: z.string().default(''),
  window_bounds: Origin,
  screenshot_scale: z.number().positive(),
  ui_tree_revision: z.number().int().nonnegative(),
  located: z.number().int().optional(),
  elements: z.array(
    Row.extend({
      element_token: z.string().optional(),
      web_origin: z.string().optional(),
      web_path: z.string().optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      placeholder: z.string().optional(),
      automation_id: z.string().optional(),
    })
  ),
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

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

function lookalikes(
  window: Window,
  elements: Element[],
  { role, label }: Snapshot['target'],
  section?: string[]
) {
  const found = elements.filter(
    (element) =>
      element.role === role &&
      element.label === label &&
      same(cardView(window, element).section, section)
  );
  return { found, places: new Set(found.map((row) => frameAt(row, window).join())).size };
}

function matchTarget(stored: Snapshot, window: Window, elements: Element[], byLabel: boolean) {
  const { target, view } = stored;
  const { role, label, at } = target;
  const placed = (element: Element) => same(frameAt(element, window), at);
  const matches = elements.filter(
    (element) => element.role === role && element.label === label && (byLabel || placed(element))
  );
  if (!matches.length || (matches.length === 1 && (view?.alone || !byLabel))) return matches[0];
  const { found, places } = lookalikes(window, elements, target, view?.section);
  if (view?.alone && places < 2) return found[0] ?? null;
  return (
    found.find((element) => placed(element) && same(contextRows(window, element), stored.rows)) ??
    null
  );
}

function contextRows(window: Window, target: Element) {
  return [...window.elements, ...window.observations]
    .sort((left, right) => left.walk_order - right.walk_order)
    .filter(
      ({ role, scroll_path }) =>
        FIELDS.has(role) ||
        (role === 'AXStaticText' &&
          scroll_path.every((id, index) => id === target.scroll_path[index]))
    )
    .map(({ role, label, value }) => ({ role, label, value }));
}

const CHOICES = new Set(['AXRadioButton', 'AXCheckBox', 'AXPopUpButton', 'AXMenuButton']);

function cardView(window: Window, target: Element): NonNullable<Snapshot['view']> {
  const rows: (Element | Window['observations'][number])[] = [
    ...window.elements,
    ...window.observations,
  ].sort((left, right) => left.walk_order - right.walk_order);
  const at = rows.indexOf(target);
  const text = (row: (typeof rows)[number]) =>
    row.role === 'AXStaticText' ? [row.value ?? row.label ?? ''] : [];
  const span = (depth: number) => {
    let start = at;
    let end = at;
    while (start > 0 && rows[start - 1].depth > depth) start--;
    while (end < rows.length - 1 && rows[end + 1].depth > depth) end++;
    return [start, end + 1];
  };
  const [, ownEnd] = span(target.depth);
  let section: string[] = [];
  for (let depth = target.depth - 1; depth >= 0 && !section.length; depth--) {
    const [start, end] = span(depth);
    section = [...rows.slice(start, at), ...rows.slice(ownEnd, end)].flatMap(text);
  }
  const fields = window.elements.filter(({ role }) => FIELDS.has(role));
  return {
    origin: target.web_origin ?? null,
    path: target.web_path ?? null,
    fields: fields.map(
      (row) => row.title ?? row.description ?? row.placeholder ?? row.automation_id ?? ''
    ),
    values: rows
      .filter(({ role }) => FIELDS.has(role) || CHOICES.has(role))
      .map(({ value }) => value ?? ''),
    section,
  };
}

export const CARD_VIEW_KINDS = new Set<NeoQuestionAction['kind']>([
  'payment',
  'step',
  'unclear',
  'account',
  'delete',
]);

export function sameActionCard(kind: NeoQuestionAction['kind'], stored: Snapshot, fresh: Snapshot) {
  const { view } = stored;
  if (!view || !fresh.view) return false;
  return (
    stored.window === fresh.window &&
    stored.target.role === fresh.target.role &&
    stored.target.label === fresh.target.label &&
    view.origin === fresh.view.origin &&
    (view.path ?? null) === (fresh.view.path ?? null) &&
    same(view.fields, fresh.view.fields) &&
    same(view.section, fresh.view.section) &&
    (kind === 'step' ||
      kind === 'unclear' ||
      (same(view.values, fresh.view.values) && same(stored.deleteItem, fresh.deleteItem)))
  );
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

type Confirm = NonNullable<NeoQuestionAction['confirm']>;
const dialogs = new Set(['AXSheet', 'AXDialog', 'AXSystemDialog']);

function dialogTree(window: Window) {
  const rows = [...window.elements, ...window.observations].sort(
    (a, b) => a.walk_order - b.walk_order
  );
  if (
    window.degraded ||
    window.nodes_pending ||
    window.nodes_visited !== rows.length ||
    rows.filter((row) => row.role === 'AXWindow').length !== 1 ||
    rows.some(
      ({ walk_order, depth, role }, i) =>
        walk_order !== i ||
        depth < 0 ||
        depth > (rows[i - 1]?.depth ?? -1) + 1 ||
        !role.startsWith('AX') ||
        role === 'AXUnknown'
    )
  )
    return;
  return {
    rows,
    containers: rows.filter((row) => dialogs.has(row.role) || dialogs.has(row.subrole ?? '')),
  };
}

const ROWS = new Set(['AXRow', 'AXGroup']);
type Tree = NonNullable<ReturnType<typeof dialogTree>>;
type TreeRow = Tree['rows'][number];

function inside(tree: Tree, owner: TreeRow) {
  const after = tree.rows.slice(owner.walk_order + 1);
  const end = after.findIndex((row) => row.depth <= owner.depth);
  return end < 0 ? after : after.slice(0, end);
}

function showsItem(tree: Tree, owner: TreeRow, item: string, skip: TreeRow[] = []) {
  const matches = tree.rows.filter(
    (row) => (row.label === item || row.value === item) && !skip.includes(row)
  );
  return matches.length === 1 && (owner === matches[0] || inside(tree, owner).includes(matches[0]));
}

function deleteItem(window: Window, target: Element, confirm: Confirm) {
  const tree = dialogTree(window);
  if (!tree || tree.containers.length) return;
  for (const list of [confirm.texts, confirm.buttons])
    if (list.length > 6 || list.some((text) => text.length > 200)) return;
  const own = inside(tree, target);
  let depth = target.depth;
  for (const owner of tree.rows.slice(0, target.walk_order).reverse()) {
    if (owner.depth >= depth) continue;
    depth = owner.depth;
    const rows = inside(tree, owner);
    if (showsItem(tree, owner, confirm.item)) {
      const item = window.elements.find((row) => row === owner);
      const twins = rows.filter((row) => row.role === target.role && row.label === target.label);
      const f = item?.frame;
      const t = target.frame;
      const holds =
        f && f.x <= t.x && f.y <= t.y && f.x + f.w >= t.x + t.w && f.y + f.h >= t.y + t.h;
      return ROWS.has(owner.role) && item?.element_token && holds && twins.length === 1
        ? item
        : undefined;
    }
    const text = rows.some((row) => row.role === 'AXStaticText' && !own.includes(row));
    if (owner.role === 'AXRow' || owner.label || owner.value || (owner.frame && text)) return;
  }
}

export function dialogButton(
  structured: unknown,
  action: NeoQuestionAction,
  item: Window['elements'][number]
) {
  const window = Window.safeParse(structured).data;
  const { confirm, call } = action;
  if (!confirm || !window || hitLimit(structured) !== undefined) return;
  if (window.pid !== call.args.pid || window.window_id !== call.args.window_id) return;
  const tree = dialogTree(window);
  if (!tree || tree.containers.length !== 1) return;
  const original = window.elements.find((row) => row.walk_order === window.located);
  if (
    original?.role !== item.role ||
    original.label !== item.label ||
    original.value !== item.value
  )
    return;
  const [dialog] = tree.containers;
  const root = tree.rows.slice(0, dialog.walk_order).findLast((row) => row.depth === 0);
  if (!dialog.depth || root?.role !== 'AXWindow') return;
  const children = tree.rows.slice(dialog.walk_order + 1);
  const end = children.findIndex((row) => row.depth <= dialog.depth);
  const contents = end < 0 ? children : children.slice(0, end);
  if (!showsItem(tree, original, confirm.item, [dialog, ...contents])) return;
  const texts = contents.filter((row) => row.role === 'AXStaticText');
  const buttons = contents.filter((row) => row.role === 'AXButton');
  if (
    texts.length + buttons.length !== contents.length ||
    texts.some((row) => row.value && row.label && row.label !== row.value) ||
    JSON.stringify(texts.map((row) => row.value ?? row.label)) !== JSON.stringify(confirm.texts) ||
    JSON.stringify(buttons.map((row) => row.label)) !== JSON.stringify(confirm.buttons) ||
    new Set(confirm.buttons).size !== buttons.length
  )
    return;
  const press = buttons.find((row) => row.label === confirm.press);
  const token = window.elements.find((row) => row === press)?.element_token;
  if (token) return { element_token: token, ui_tree_revision: window.ui_tree_revision };
}

export function approvalSnapshot(
  structured: unknown,
  call: Call,
  stored?: Snapshot,
  confirm?: Confirm,
  byLabel = false
) {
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
    ? matchTarget(stored, window, elements, byLabel)
    : tokenCall
      ? elements.find((row) => row.walk_order === window.located)
      : point;
  if (target === null) return { reason: 'target_unverified' };
  if (!target || (!tokenCall && !byLabel && target !== point))
    return { reason: stored ? 'target_changed' : 'target_unverified' };
  const rows = contextRows(window, target);
  const item = confirm && deleteItem(window, target, confirm);
  if (
    stored &&
    !byLabel &&
    confirm &&
    (!item ||
      item.role !== stored.deleteItem?.role ||
      item.label !== stored.deleteItem.label ||
      item.value !== stored.deleteItem.value)
  )
    return { reason: 'context_changed' };
  const view = cardView(window, target);
  const shown = {
    role: target.role,
    label: target.label,
    at: frameAt(target, window),
    scroll_path: target.scroll_path,
  };
  const snapshot: Snapshot = {
    ...(item && {
      deleteItem: { role: item.role, label: item.label, value: item.value, dialogs: [] },
    }),
    window: window.window_title,
    view: { ...view, alone: lookalikes(window, elements, shown, view.section).places < 2 },
    target: shown,
    rows,
  };
  if (stored && !byLabel && (stored.window !== snapshot.window || !same(stored.rows, rows)))
    return { reason: 'context_changed' };
  return {
    value: { snapshot, item, token: target.element_token, revision: window.ui_tree_revision },
  };
}
