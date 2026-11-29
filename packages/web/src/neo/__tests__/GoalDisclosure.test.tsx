import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalJournal } from '../../components/SessionGoalJournal.tsx';
import { locale } from '../../lib/i18n/index.ts';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: { getHub: async () => ({ request }) },
}));
const goal: SessionGoal = {
  id: 'synthetic-goal',
  ownerSessionId: 'root',
  title: 'Synthetic goal',
  description: 'Synthetic definition',
  status: 'active',
  type: 'one_shot',
  priority: 'normal',
  metrics: {},
  doneTest: 'Synthetic done test',
  summary: '',
  worksNote: 'Synthetic worked',
  progress: 0,
  nextSteps: [],
  mandateRef: null,
  mandateRev: null,
  dailyRunLimit: 24,
  createdAt: 1,
  updatedAt: 2,
  completedAt: null,
  revision: 1,
};
beforeEach(() => {
  locale.value = 'en';
  request.mockReset().mockImplementation(async (_method, { name }) => {
    if (name === 'goal.journal.list')
      return {
        accepted: true,
        entries: [
          {
            id: 'entry',
            goalId: goal.id,
            createdAt: 1,
            done: 'Synthetic journal action',
            effect: 'Synthetic effect',
            worked: 'Synthetic worked',
            failed: 'Synthetic failed approach',
            evidence: [
              {
                kind: 'pr',
                ref: 'https://github.com/example/synthetic/pull/1',
                note: 'Synthetic evidence',
              },
            ],
          },
        ],
      };
    throw new Error(`Unexpected operation ${name}`);
  });
});
afterEach(cleanup);

describe('Neo goal explicit disclosures', () => {
  it('leaves journal effects inert and keeps evidence links behind an explicit control', async () => {
    const { container } = render(<GoalJournal ownerSessionId="root" goalId={goal.id} explicit />);
    const effect = await screen.findByText('Synthetic effect');
    const entry = container.querySelector<HTMLDetailsElement>('[data-journal-entry]')!;
    fireEvent.click(effect);
    expect(entry.open).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'more — Synthetic effect' }));
    const evidence = within(entry).getByRole('link', { name: 'Synthetic evidence' });
    expect(evidence.getAttribute('href')).toBe('https://github.com/example/synthetic/pull/1');
    const less = screen.getByRole('button', { name: 'less — Synthetic effect' });
    expect(evidence.compareDocumentPosition(less) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByText('Synthetic journal action'));
    expect(entry.open).toBe(true);
    fireEvent.click(less);
    expect(entry.open).toBe(false);
  });
});
