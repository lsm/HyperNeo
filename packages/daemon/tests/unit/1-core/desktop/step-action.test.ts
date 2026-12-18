import { describe, expect, it } from 'vitest';
import { WorkerActionSchema } from '../../../../src/lib/desktop/worker-action.ts';

const first = {
  tool: 'click',
  label: 'Book now',
  page: 'Search',
  leadsTo: 'Available lots',
};
const action = {
  kind: 'step',
  app: 'com.google.Chrome',
  summary: 'Find parking',
  plan: {
    site: 'https://example.org',
    steps: [
      first,
      {
        ...first,
        tool: 'press_key',
        label: 'Card Holder Name:',
        page: 'Details',
        leadsTo: 'Autofill',
      },
    ],
  },
  call: {
    tool: 'click',
    args: {
      pid: 42,
      window_id: 7,
      element_token: 's00000005:9',
      ui_tree_revision: 5,
    },
  },
};
const accepts = (steps: unknown[]) =>
  WorkerActionSchema.safeParse({ ...action, plan: { ...action.plan, steps } }).success;

describe('WorkerActionSchema', () => {
  it('accepts up to five contextual navigation inputs', () => {
    expect(accepts(action.plan.steps)).toBe(true);
    expect(accepts(Array(5).fill(first))).toBe(true);
    expect(accepts(Array(6).fill(first))).toBe(false);
    expect(accepts([])).toBe(false);
  });

  it.each(['Book now', 'Confirm', 'Submit', 'Accept'])('requires context for %s', (label) => {
    expect(accepts([{ ...first, label }])).toBe(true);
    expect(accepts([{ ...first, label, page: ' ' }])).toBe(false);
    expect(accepts([{ ...first, label, leadsTo: undefined }])).toBe(false);
  });

  it.each([
    'Book and pay',
    'PAY $200',
    'Buy',
    'Purchase',
    'Place order',
    'Delete',
    'Remove',
    'Send',
    'Transfer',
    'Final submit',
    'Confirm order',
    'Submit payment',
  ])('rejects %s anywhere in the plan', (label) => {
    expect(accepts([first, { ...first, label }])).toBe(false);
  });
});
