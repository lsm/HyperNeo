import { describe, expect, test } from 'vitest';
import { approvalSnapshot } from '../../../../src/lib/desktop/approval-snapshot.ts';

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
