import type { NeoQuestionActionSnapshot } from '@hyperneo/shared/types/neo-ask';
import { describe, expect, test } from 'vitest';
import {
  approvalSnapshot,
  dialogButton,
  sameActionCard,
} from '../../../../src/lib/desktop/approval-snapshot.ts';

const call = {
  tool: 'click',
  args: { pid: 42, window_id: 7, element_token: 's00000005:1', ui_tree_revision: 5 },
};
const pageText = Array.from({ length: 400 }, (_, index) => ({
  role: 'AXStaticText',
  label: `Page paragraph ${index}`,
  walk_order: index + 3,
  scroll_path: [1],
}));
const dialogWindow = {
  pid: 42,
  window_id: 7,
  window_title: 'Synthetic page',
  window_bounds: { x: 100, y: 200, width: 600, height: 400 },
  screenshot_scale: 2,
  ui_tree_revision: 6,
  located: 2,
  truncated: false,
  elements: [
    {
      role: 'AXButton',
      label: 'Confirm',
      walk_order: 2,
      scroll_path: [0],
      element_token: 's00000006:1',
      frame: { x: 300, y: 400, w: 80, h: 20 },
    },
  ],
  observations: [
    { role: 'AXStaticText', label: 'Dialog text', walk_order: 1, scroll_path: [0] },
    ...pageText,
  ],
};
const withoutRowOrder = ({ walk_order: _order, ...row }: (typeof dialogWindow.observations)[0]) =>
  row;

describe('approvalSnapshot', () => {
  test('keeps the dialog and its button when a long page was read completely', () => {
    expect(approvalSnapshot(dialogWindow, call).value?.snapshot).toEqual({
      window: 'Synthetic page',
      view: { origin: null, path: null, fields: [], values: [], section: [], alone: true },
      target: { role: 'AXButton', label: 'Confirm', at: [200, 200, 80, 20], scroll_path: [0] },
      rows: [{ role: 'AXStaticText', label: 'Dialog text' }],
    });
  });

  test.each([
    [{ truncated: true, truncation_reason: 'node_budget' }, 'node_budget'],
    [{ truncated: true, truncation_reason: 'timeout' }, 'timeout'],
    [{ truncated: true }, 'truncated'],
    [{ truncated: true, truncation_reason: '' }, ''],
    [{ depth_truncated: true }, 'depth_truncated'],
    [{ observations_truncated: true }, 'observations_truncated'],
    [
      { degraded_reason: 'ax_window_unresolved: no tree', observations: undefined },
      'ax_window_unresolved',
    ],
  ])('refuses an incomplete read and names the limit: %o', (limit, name) => {
    expect(approvalSnapshot({ ...dialogWindow, ...limit }, call)).toEqual({
      reason: `context_incomplete: ${name}`,
    });
  });

  test('names the field an older desktop driver does not send', () => {
    const older = {
      ...dialogWindow,
      elements: [],
      observations: dialogWindow.observations.map(withoutRowOrder),
    };
    expect(approvalSnapshot(older, call)).toEqual({
      reason: 'context_incomplete: unreadable walk_order',
    });
  });

  test('refuses a reply with no window in it', () => {
    expect(approvalSnapshot(undefined, call)).toEqual({
      reason: 'context_incomplete: unreadable window',
    });
  });
});

const confirm = {
  item: 'Project Alpha',
  texts: ['Delete Project Alpha?'],
  buttons: ['Cancel', 'Yes'],
  press: 'Yes',
};
const root = { role: 'AXWindow', depth: 0, walk_order: 0 };
const item = {
  role: 'AXRow',
  label: confirm.item,
  depth: 1,
  walk_order: 1,
  scroll_path: [],
  element_token: 's00000006:0',
  frame: { x: 100, y: 400, w: 300, h: 40 },
};
const target = { ...dialogWindow.elements[0], depth: 2, label: 'DELETE' };
const list = { ...dialogWindow, nodes_visited: 3, elements: [item, target], observations: [root] };

describe('approvalSnapshot', () => {
  test('only binds a delete to its innermost named row', () => {
    expect(approvalSnapshot(list, call, undefined, confirm).value?.item?.element_token).toBe(
      item.element_token
    );
    const inner = {
      ...item,
      walk_order: 2,
      depth: 2,
      label: 'Project Beta',
      element_token: 's00000006:2',
      frame: target.frame,
    };
    const nestedTarget = { ...target, depth: 3, walk_order: 3 };
    const nested = {
      ...list,
      located: nestedTarget.walk_order,
      nodes_visited: 4,
      elements: [item, inner, nestedTarget],
    };
    const read = approvalSnapshot(nested, call, undefined, confirm);
    expect(read.value?.token).toBe(target.element_token);
    expect(read.value?.snapshot.deleteItem).toBeUndefined();
  });

  test('binds a delete to the web-table row group that holds the button and the item text', () => {
    const group = { role: 'AXGroup', scroll_path: [] };
    const button = (walk_order: number, depth: number, y: number) => ({
      ...target,
      walk_order,
      depth,
      element_token: `s00000006:${walk_order}`,
      frame: { x: 300, y, w: 80, h: 20 },
    });
    const row = (walk_order: number, y: number) => ({
      ...group,
      depth: 2,
      walk_order,
      element_token: `s00000006:${walk_order}`,
      frame: { x: 100, y, w: 400, h: 40 },
    });
    const rowA = row(2, 390);
    const rowB = row(6, 430);
    const table = {
      ...dialogWindow,
      nodes_visited: 9,
      elements: [rowA, button(5, 4, 400), rowB, button(8, 3, 440)],
      observations: [
        root,
        { ...group, depth: 1, walk_order: 1 },
        { role: 'AXStaticText', depth: 3, walk_order: 3, value: confirm.item, scroll_path: [] },
        { ...group, depth: 3, walk_order: 4 },
        { role: 'AXStaticText', depth: 3, walk_order: 7, value: 'Project Beta', scroll_path: [] },
      ],
    };
    const own = approvalSnapshot({ ...table, located: 5 }, call, undefined, confirm);
    expect(own.value?.item?.element_token).toBe(rowA.element_token);
    expect(own.value?.snapshot.deleteItem).toEqual({ role: 'AXGroup', dialogs: [] });
    const other = approvalSnapshot({ ...table, located: 8 }, call, undefined, confirm);
    expect(other.value?.token).toBe('s00000006:8');
    expect(other.value?.snapshot.deleteItem).toBeUndefined();
  });

  test('stops at the nearest framed row group that shows other text', () => {
    const frame = { x: 100, y: 380, w: 500, h: 100 };
    const list = {
      ...dialogWindow,
      nodes_visited: 6,
      located: 5,
      elements: [
        { role: 'AXGroup', depth: 1, walk_order: 1, element_token: 's00000006:1', frame },
        {
          role: 'AXGroup',
          depth: 2,
          walk_order: 3,
          element_token: 's00000006:3',
          frame: { ...frame, y: 390, h: 40 },
        },
        { ...target, depth: 3, walk_order: 5 },
      ],
      observations: [
        root,
        { role: 'AXStaticText', depth: 2, walk_order: 2, value: confirm.item },
        { role: 'AXStaticText', depth: 3, walk_order: 4, value: 'Project Beta' },
      ],
    };
    const read = approvalSnapshot(list, call, undefined, confirm);
    expect(read.value?.token).toBe(target.element_token);
    expect(read.value?.snapshot.deleteItem).toBeUndefined();
  });

  test('stops at a named group between the button and the item row', () => {
    const outer = {
      role: 'AXGroup',
      label: confirm.item,
      depth: 1,
      walk_order: 1,
      scroll_path: [],
      element_token: 's00000006:1',
      frame: { x: 100, y: 380, w: 500, h: 100 },
    };
    const inner = {
      ...outer,
      label: 'Project Beta',
      depth: 2,
      walk_order: 2,
      element_token: 's00000006:2',
      frame: { x: 100, y: 390, w: 500, h: 40 },
    };
    const nested = {
      ...dialogWindow,
      nodes_visited: 4,
      located: 3,
      elements: [outer, inner, { ...target, depth: 3, walk_order: 3 }],
      observations: [root],
    };
    const read = approvalSnapshot(nested, call, undefined, confirm);
    expect(read.value?.token).toBe(target.element_token);
    expect(read.value?.snapshot.deleteItem).toBeUndefined();
  });

  test('leaves a plain card if the driver omitted a visited container', () => {
    const read = approvalSnapshot({ ...list, nodes_visited: 4 }, call, undefined, confirm);
    expect(read.value?.token).toBe(target.element_token);
    expect(read.value?.snapshot.deleteItem).toBeUndefined();
  });
});

describe('dialogButton', () => {
  const action = {
    kind: 'delete',
    app: 'example',
    summary: 'Remove project',
    confirm,
    call,
  } as const;
  const dialog = { role: 'AXSheet', depth: 1, walk_order: 3 };
  const text = { role: 'AXStaticText', depth: 2, walk_order: 4, value: confirm.texts[0] };
  const cancel = {
    role: 'AXButton',
    label: 'Cancel',
    depth: 2,
    walk_order: 5,
    element_token: 's00000007:2',
  };
  const yes = { ...cancel, label: 'Yes', walk_order: 6, element_token: 's00000007:3' };
  const after = {
    ...list,
    ui_tree_revision: 7,
    located: 1,
    nodes_visited: 7,
    observations: [root, dialog, text],
    elements: [item, target, cancel, yes],
  };

  test('uses the new button token and revision only inside the matched dialog', () => {
    expect(dialogButton(after, action, item)).toEqual({
      element_token: yes.element_token,
      ui_tree_revision: 7,
    });
    expect(
      dialogButton(
        { ...after, elements: [item, target, cancel, { ...yes, depth: 1 }] },
        action,
        item
      )
    ).toBeUndefined();
  });

  test('rechecks the item text under an unnamed row group before confirming', () => {
    const group = {
      role: 'AXGroup',
      depth: 1,
      walk_order: 1,
      scroll_path: [],
      element_token: 's00000007:1',
    };
    const label = { role: 'AXStaticText', depth: 2, walk_order: 2, value: confirm.item };
    const rows = (value: string) => ({
      ...after,
      nodes_visited: 8,
      observations: [
        root,
        { ...label, value },
        { ...dialog, walk_order: 4 },
        { ...text, walk_order: 5 },
      ],
      elements: [
        group,
        { ...target, walk_order: 3 },
        { ...cancel, walk_order: 6 },
        { ...yes, walk_order: 7 },
      ],
    });
    expect(dialogButton(rows(confirm.item), action, group)).toEqual({
      element_token: yes.element_token,
      ui_tree_revision: 7,
    });
    expect(dialogButton(rows('Project Beta'), action, group)).toBeUndefined();
    const restated = {
      ...action,
      confirm: { ...confirm, texts: ['Delete project?', confirm.item] },
    };
    const named = rows(confirm.item);
    const lines = [
      { ...text, walk_order: 5, value: 'Delete project?' },
      { ...text, walk_order: 6, value: confirm.item },
    ];
    expect(
      dialogButton(
        {
          ...named,
          nodes_visited: 9,
          observations: [...named.observations.slice(0, 3), ...lines],
          elements: [
            group,
            { ...target, walk_order: 3 },
            { ...cancel, walk_order: 7 },
            { ...yes, walk_order: 8 },
          ],
        },
        restated,
        group
      )
    ).toEqual({ element_token: yes.element_token, ui_tree_revision: 7 });
  });

  test.each([
    { located: undefined },
    { located: 2 },
    {
      observations: [
        root,
        dialog,
        { ...text, value: 'Delete everything, including Project Alpha?' },
      ],
    },
    { observations: [root, dialog, { ...text, label: 'Delete all projects?' }] },
    { depth_truncated: true },
    { observations_truncated: true },
  ])('refuses a changed or incomplete dialog %o', (change) => {
    expect(dialogButton({ ...after, ...change }, action, item)).toBeUndefined();
  });
});

const site = 'https://clinic.example';
const text = (walk_order: number, depth: number, label: string) => ({
  role: 'AXStaticText',
  label,
  walk_order,
  depth,
});
const booking = ({
  timer = 'Offer ends in 09:59',
  when = 'Tue 3 Feb, 10:00',
  email = 'ada@example.com',
  reminder = '0',
  origin = site,
  path = '/book',
  x = 300,
  twin = false,
} = {}) => ({
  ...dialogWindow,
  located: 5,
  nodes_visited: 7,
  elements: [
    {
      role: 'AXTextField',
      title: 'Email',
      label: 'Email',
      value: email,
      depth: 4,
      walk_order: 1,
      element_token: 's00000006:1',
      web_origin: origin,
      frame: { x: 300, y: 300, w: 200, h: 20 },
    },
    {
      role: 'AXCheckBox',
      label: 'Remind me',
      value: reminder,
      depth: 5,
      walk_order: 4,
      element_token: 's00000006:4',
      web_origin: origin,
      frame: { x: 300, y: 360, w: 20, h: 20 },
    },
    {
      role: 'AXButton',
      label: 'Confirm',
      depth: 5,
      walk_order: 5,
      element_token: 's00000006:5',
      web_origin: origin,
      web_path: path,
      frame: { x, y: 400, w: 80, h: 20 },
    },
    ...(twin
      ? [
          {
            role: 'AXButton',
            label: 'Confirm',
            depth: 5,
            walk_order: 7,
            element_token: 's00000006:7',
            web_origin: origin,
            frame: { x: 300, y: 500, w: 80, h: 20 },
          },
        ]
      : []),
  ],
  observations: [
    text(0, 3, timer),
    text(2, 5, when),
    text(3, 5, 'Example Clinic, Main Street'),
    text(6, 6, 'Confirm'),
  ],
});
const read = (window: unknown, stored?: NeoQuestionActionSnapshot) =>
  approvalSnapshot(window, call, stored, undefined, !!stored);
const card = (window: unknown = booking()) => read(window).value?.snapshot;

describe('approvalSnapshot', () => {
  test('records the origin, field labels, choices and the text around the target', () => {
    expect(card()?.view).toEqual({
      origin: site,
      path: '/book',
      fields: ['Email'],
      values: ['ada@example.com', '0'],
      section: ['Tue 3 Feb, 10:00', 'Example Clinic, Main Street'],
      alone: true,
    });
  });

  test('finds a moved target by role and label, and beside a second one by its text', () => {
    const stored = card()!;
    expect(read(booking({ x: 320 }), stored).value?.token).toBe('s00000006:5');
    expect(read(booking({ twin: true }), stored).value?.token).toBe('s00000006:5');
    expect(read(booking({ twin: true, when: 'Wed 4 Feb, 09:00' }), stored)).toEqual({
      reason: 'target_unverified',
    });
  });
});

describe('sameActionCard', () => {
  test('keeps a step card when only a timer, a field value or the position changes', () => {
    const stored = card()!;
    const fresh = read(
      booking({ timer: 'Offer ends in 08:12', email: 'b@example.com', x: 320 }),
      stored
    );
    expect(sameActionCard('step', stored, fresh.value!.snapshot)).toBe(true);
  });

  test.each([
    ['the booking time', { when: 'Wed 4 Feb, 09:00' }],
    ['the site', { origin: 'https://other.example' }],
    ['the page path', { path: '/reschedule' }],
  ])('closes a step card when %s changes', (_name, change) => {
    const stored = card()!;
    const fresh = read(booking(change), stored);
    expect(sameActionCard('step', stored, fresh.value!.snapshot)).toBe(false);
  });

  test.each(['account', 'delete'] as const)(
    'closes a %s card when a field value or a choice changes',
    (kind) => {
      const stored = card()!;
      for (const change of [{ email: 'b@example.com' }, { reminder: '1' }]) {
        const fresh = read(booking(change), stored);
        expect(sameActionCard(kind, stored, fresh.value!.snapshot)).toBe(false);
      }
      const timer = read(booking({ timer: 'Offer ends in 08:12' }), stored);
      expect(sameActionCard(kind, stored, timer.value!.snapshot)).toBe(true);
    }
  );

  test('keeps a card recorded before the page path when the driver sends none', () => {
    const { path: _path, ...view } = card(booking())!.view!;
    const stored = { ...card()!, view };
    const fresh = { ...card()!, view: { ...view, path: null } };
    expect(sameActionCard('step', stored, fresh)).toBe(true);
  });

  test('closes a card recorded before the view existed', () => {
    const { view: _view, ...stored } = card()!;
    expect(sameActionCard('step', stored, card()!)).toBe(false);
  });
});

const garage = ({
  clock = 'Session ends in 09:59',
  revision = 6,
  plates = ['ABC 1001', 'ABC 1002', 'ABC 1003'],
  path = '/vehicles',
} = {}) => {
  const rows: Record<string, unknown>[] = [];
  const add = (role: string, depth: number, more: object = {}) =>
    rows.push({ role, depth, walk_order: rows.length, scroll_path: [], ...more });
  const remove = (depth: number, index: number) =>
    add('AXButton', depth, {
      label: 'DELETE',
      element_token: `s${revision}:${rows.length}`,
      web_origin: site,
      web_path: path,
      frame: { x: 900, y: 300 + index * 50, w: 64, h: 35 },
    });
  add('AXStaticText', 1, { value: clock });
  add('AXTable', 1);
  plates.forEach((plate, index) => {
    add('AXRow', 2);
    add('AXCell', 3);
    add('AXStaticText', 4, { value: plate });
    add('AXCell', 3);
    remove(4, index);
  });
  add('AXColumn', 2);
  plates.forEach((_plate, index) => {
    add('AXCell', 3);
    remove(4, index);
  });
  return {
    pid: 42,
    window_id: 7,
    window_title: 'Vehicles',
    window_bounds: { x: 0, y: 0 },
    screenshot_scale: 2,
    ui_tree_revision: revision,
    located: 6,
    elements: rows.filter((row) => row.element_token),
    observations: rows.filter((row) => !row.element_token),
  };
};

describe('approvalSnapshot', () => {
  test('follows one of several identical buttons by the row it sits in', () => {
    const stored = card(garage())!;
    expect(stored.view?.section).toEqual(['ABC 1001']);
    for (let second = 1; second < 6; second++) {
      const page = garage({ clock: `Session ends in 09:5${9 - second}`, revision: 6 + second });
      const fresh = read(page, stored).value;
      expect(fresh).toMatchObject({ token: `s${6 + second}:6`, revision: 6 + second });
      expect(sameActionCard('delete', stored, fresh!.snapshot)).toBe(true);
    }
    const moved = garage({ plates: ['ABC 1000', 'ABC 1001', 'ABC 1002'] });
    expect(read(moved, stored).value?.token).toBe('s6:11');
  });

  test('takes a button listed under both its row and its column as one', () => {
    const stored = card(garage({ plates: ['ABC 1001'] }))!;
    const fresh = garage({ plates: ['ABC 1001'], clock: 'Session ends in 09:58', revision: 7 });
    expect(read(fresh, stored).value?.token).toBe('s7:6');
  });

  test('loses the button when its row or its page is gone', () => {
    const stored = card(garage())!;
    expect(read(garage({ plates: ['ABC 1002', 'ABC 1003'] }), stored)).toEqual({
      reason: 'target_unverified',
    });
    const elsewhere = read(garage({ path: '/tags' }), stored).value!;
    expect(sameActionCard('delete', stored, elsewhere.snapshot)).toBe(false);
  });

  test('tells rows with the same text apart only while the page text stands still', () => {
    const plates = ['ABC 1001', 'ABC 1001', 'ABC 1003'];
    const stored = card(garage({ plates }))!;
    expect(read(garage({ plates, revision: 9 }), stored).value?.token).toBe('s9:6');
    expect(read(garage({ plates: ['ABC 1001', 'ABC 1001'] }), stored)).toEqual({
      reason: 'target_unverified',
    });
  });

  test.each([
    ['its twin stays among other rows', ['ABC 1001', 'ABC 1003']],
    ['its twin is the only row left', ['ABC 1001']],
  ])('does not take the surviving twin when a row with the same text goes: %s', (_name, left) => {
    const stored = card(garage({ plates: ['ABC 1001', 'ABC 1001', 'ABC 1003'] }))!;
    expect(stored.view?.alone).toBe(false);
    expect(read(garage({ plates: left, revision: 7 }), stored)).toEqual({
      reason: 'target_unverified',
    });
  });

  test('does not take a single surviving button for one that had a twin', () => {
    const two = garage({ plates: ['ABC 1001', 'ABC 1001'] });
    const rowsOnly = (page: ReturnType<typeof garage>) => ({
      ...page,
      elements: page.elements.slice(0, page.elements.length / 2),
    });
    const stored = card(rowsOnly(two))!;
    expect(read(rowsOnly(garage({ plates: ['ABC 1001'] })), stored)).toEqual({
      reason: 'target_unverified',
    });
  });
});
