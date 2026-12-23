import type { GoalSummary, MessageHub } from '@hyperneo/shared';
import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { options } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NeoGoals } from '../NeoGoals.tsx';
import { followActivity } from '../../lib/activity-store.ts';
import { locale } from '../../lib/i18n/index.ts';
const request = vi.hoisted(() => vi.fn());
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: { getHub: async () => ({ request }) },
}));
const now = Date.now();
const card = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
  id,
  matterId: 'ask-offsite',
  text,
  kind: 'reply',
  options: null,
  multiple: false,
  noLabel: null,
  yesLabel: null,
  todos: [],
  state: 'open',
  answer: null,
  answeredBy: null,
  answeredAt: null,
  retiredReason: null,
  replacedBy: null,
  createdAt: now - 60_000,
  ...extra,
});
const cards: Record<string, ReturnType<typeof card>> = {
  'card-venue-reopened': card('card-venue-reopened', 'Which of the three venues do we take?', {
    kind: 'choice',
    options: ['Lisbon Hall', 'Porto Loft'],
  }),
  'q-date': card('q-date', 'Which week?'),
};
const planner = { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' };
const base: SessionGoal = {
  id: 'base',
  ownerSessionId: 'root',
  title: 'Base',
  description: '',
  status: 'active',
  type: 'one_shot',
  priority: 'normal',
  metrics: {},
  doneTest: null,
  summary: '',
  worksNote: null,
  progress: 0,
  nextSteps: [],
  mandateRef: null,
  mandateRev: null,
  dailyRunLimit: 24,
  createdAt: 1,
  updatedAt: 2,
  completedAt: null,
  revision: 1,
  planner,
  sink: { id: 'neo.todo', settings: {} },
};
type State = {
  summary?: GoalSummary;
  place: string | null;
  questions: {
    id: string;
    text: string;
    askedAt: number;
    answeredAt: number | null;
    answer: string | null;
    cardId?: string | null;
  }[];
  rounds: {
    id: string;
    number: number;
    startedAt: number;
    outcome: string | null;
    note: string;
  }[];
  steps: {
    id: string;
    roundId: string | null;
    sinkRef: string | null;
    title: string;
    status: 'open' | 'settled';
    working: boolean;
    note: string;
    outcome: string | null;
    handoff: string | null;
  }[];
};
const round = (id: string, number: number, outcome: string | null, note = '', at = now) => ({
  id,
  number,
  startedAt: at,
  outcome,
  note,
});
const step = (
  id: string,
  roundId: string,
  title: string,
  extra: Partial<State['steps'][number]> = {}
) => ({
  id,
  roundId,
  sinkRef: `todo-${id}`,
  title,
  status: 'open' as const,
  working: true,
  note: '',
  outcome: null,
  handoff: null,
  ...extra,
});
let goals: SessionGoal[];
let states: Record<string, State>;
const initialLocale = locale.value;
let goalRows = 0;
const priorDiffed = options.diffed;
options.diffed = (vnode) => {
  if (typeof vnode.type === 'function' && vnode.type.name === 'GoalListRow') goalRows++;
  priorDiffed?.(vnode);
};
beforeEach(() => {
  locale.value = 'en';
  goals = [
    { ...base, id: 'offsite', title: 'Book the June offsite' },
    {
      ...base,
      id: 'users',
      title: 'Ten paying users',
      description: 'Ten cafés pay for the ordering app this quarter.',
      doneTest: 'ten invoices are paid',
      metrics: { invoices: 3 },
      progress: 30,
      summary: 'Lisbon first. Three cafés paid after a demo.',
    },
    { ...base, id: 'tax', title: 'Clear the tax paperwork', updatedAt: now },
    { ...base, id: 'jlpt', title: 'Pass JLPT N4', status: 'paused' },
    { ...base, id: 'old', title: 'Ship the beta', status: 'completed' },
    { ...base, id: 'gone', title: 'Learn the cello', status: 'archived' },
  ];
  states = {
    offsite: {
      place: 'human',
      questions: [
        {
          id: 'q-venue',
          text: 'Which of the three venues do we take?',
          askedAt: now - 60_000,
          answeredAt: null,
          answer: null,
          cardId: 'card-venue-reopened',
        },
      ],
      rounds: [round('o3', 3, 'ask', '', now - 1_200_000)],
      steps: [],
    },
    users: {
      place: 'wait',
      questions: [
        {
          id: 'q-city',
          text: 'Which city first?',
          askedAt: now - 7_000_000,
          answeredAt: now - 6_000_000,
          answer: 'Lisbon',
        },
      ],
      rounds: [
        round('u4', 4, 'step', 'Pair a demo link with each email.', now - 3_600_000),
        round('u3', 3, 'ask', 'Need the first city.', now - 7_200_000),
        round('u2', 2, 'wait', 'Demos are booked.\nWaiting: Book 5 demos', now - 9_000_000),
        round('u1', 1, 'none', '', now - 10_000_000),
      ],
      steps: [
        step('s-email', 'u4', 'Email 20 cafés in Lisbon', { note: 'Waiting for replies' }),
        step('s-offer', 'u4', 'Write the offer page', { working: false, note: 'Drafting' }),
        step('s-demos', 'u2', 'Book 5 demos', {
          status: 'settled',
          working: false,
          outcome: 'done',
          handoff: 'Five demos booked; three converted.',
        }),
      ],
    },
    tax: { place: 'thinking', questions: [], rounds: [round('t7', 7, null)], steps: [] },
    jlpt: {
      place: null,
      questions: [],
      rounds: [round('j12', 12, 'wait', '', now - 1e9)],
      steps: [],
    },
    old: { place: null, questions: [], rounds: [round('b9', 9, 'complete')], steps: [] },
    gone: { place: null, questions: [], rounds: [], steps: [] },
  };
  request.mockReset().mockImplementation(async (_method, { name, input }) => {
    if (name === 'goal.session.list') return { accepted: true, goals };
    if (name === 'goal.session.get') {
      const goal =
        input.goalId === 'external'
          ? { ...base, id: 'external', title: 'Outside goal', ownerSessionId: 'elsewhere' }
          : goals.find((item) => item.id === input.goalId);
      return goal ? { accepted: true, goal } : { accepted: false, reason: 'goal_not_found' };
    }
    if (name === 'goal.state.get') return { accepted: true, ...states[input.goalId] };
    if (name === 'goal.session.update') return { accepted: true };
    if (name === 'neo.matter.read') {
      const found = cards[input.questionId];
      return found
        ? { ok: true, entry: { questions: [found] } }
        : { ok: false, reason: 'not_found' };
    }
    throw new Error(`Unexpected operation ${name}`);
  });
});
afterEach(() => {
  cleanup();
  locale.value = initialLocale;
});
const group = (name: RegExp) => screen.getByRole('region', { name });
describe('NeoGoals list', () => {
  it('shows the same measured result and local check time in the list and detail', async () => {
    const until = now + 86400000;
    states.tax.summary = {
      next: { kind: 'waiting_time', until, note: '' },
      reading: {
        observed: 'Six invoices verified',
        verdict: 'near',
        from: [1],
        roundId: 't7',
        endedAt: now,
      },
    };
    render(<NeoGoals sessionId="root" />);
    const row = (await screen.findByText('Clear the tax paperwork')).closest('article')!;
    const time = new Date(until).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' });
    expect(row.textContent).toContain('Six invoices verified');
    expect(row.textContent).toContain('Next check: ' + time);
    expect(row.textContent).not.toContain('Round 7');
    fireEvent.click(within(row).getByRole('button'));
    expect(screen.getByText('Six invoices verified')).toBeTruthy();
    expect(screen.getByText('Next check: ' + time)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Now' })).toBeNull();
  });

  it('loads cited reports on demand and rejects a response for a newer round', async () => {
    const reading = {
      observed: 'Six invoices verified',
      verdict: 'near' as const,
      from: [2],
      roundId: 't7',
      endedAt: now,
    };
    states.tax.summary = { next: { kind: 'thinking' }, reading };
    states.tax.steps.push(
      step('invoice', 't6', 'Compare deposits', {
        status: 'settled',
        working: false,
        outcome: 'done',
        handoff: 'Later revision',
      })
    );
    const onOpenTodo = vi.fn();
    render(<NeoGoals sessionId="root" onOpenTodo={onOpenTodo} />);
    const row = (await screen.findByText('Clear the tax paperwork')).closest('article')!;
    fireEvent.click(within(row).getByRole('button'));
    expect(request.mock.calls.some(([, data]) => data.input.includeSources)).toBe(false);
    const reports = (roundId: string) => ({
      accepted: true,
      summary: {
        reading: {
          ...reading,
          roundId,
          sources: [
            { seq: 2, stepId: 'invoice', at: now, outcome: 'done', handoff: 'Bank export matched' },
          ],
        },
      },
    });
    request.mockResolvedValueOnce(reports('t8'));
    fireEvent.click(screen.getByText('Step reports'));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByText('Bank export matched')).toBeNull();
    request.mockResolvedValueOnce(reports('t7'));
    fireEvent.click(retry);
    expect(await screen.findByText('Bank export matched')).toBeTruthy();
    expect(request.mock.calls.at(-1)?.[1].input).toEqual({ goalId: 'tax', includeSources: true });
    fireEvent.click(screen.getByRole('button', { name: 'Open the todo — Compare deposits' }));
    expect(onOpenTodo).toHaveBeenCalledWith('todo-invoice');
    fireEvent.click(screen.getByText('Step reports'));
    expect(screen.queryByText('Bank export matched')).toBeNull();
  });

  it('opens a linked goal owned elsewhere without adding it to the root list', async () => {
    states.external = { ...states.tax };
    render(<NeoGoals sessionId="root" initialGoalId="external" />);
    expect(await screen.findByRole('heading', { name: 'Outside goal' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to goals' }));
    expect(await screen.findByText('Ten paying users')).toBeTruthy();
    expect(screen.queryByText('Outside goal')).toBeNull();
  });

  it('keeps the ordinary list available for a missing link', async () => {
    render(<NeoGoals sessionId="root" initialGoalId="unknown" />);
    expect(await screen.findByText('This goal is no longer available.')).toBeTruthy();
    expect(await screen.findByText('Ten paying users')).toBeTruthy();
  });

  it('opens the linked goal directly and returns to the full list', async () => {
    const link = { sessionId: 'root', initialGoalId: 'tax' };
    render(<NeoGoals {...link} />);
    const back = await screen.findByRole('button', { name: 'Back to goals' });
    expect(screen.getByRole('heading', { name: 'Clear the tax paperwork' })).toBeTruthy();
    expect(screen.queryByText('Ten paying users')).toBeNull();
    fireEvent.click(back);
    expect(await screen.findByText('Ten paying users')).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Open goal Clear the tax paperwork' })
    );
  });

  it('returns to a linked finished goal without hiding it behind the group toggle', async () => {
    render(<NeoGoals sessionId="root" initialGoalId="gone" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Back to goals' }));
    const row = await screen.findByRole('button', { name: 'Open goal Learn the cello' });
    expect(document.activeElement).toBe(row);
  });

  it('uses the actual running step and does not invent a percentage', async () => {
    states.users.summary = {
      next: { kind: 'working', stepId: 's-offer', title: 'Write the offer page', count: 1 },
      reading: null,
    };
    render(<NeoGoals sessionId="root" />);
    const row = (await screen.findByText('Ten paying users')).closest('article')!;
    expect(row.textContent).toContain('1 step running · Write the offer page');
    expect(row.textContent).toContain('No measurement yet');
    expect(row.textContent).not.toContain('30%');
  });

  it('shows only the current decision first even when an older question exists', async () => {
    states.offsite.questions.push({
      id: 'date',
      cardId: 'q-date',
      text: 'Which week?',
      askedAt: now,
      answer: null,
      answeredAt: null,
    });
    states.offsite.summary = {
      next: { kind: 'needs_answer', questionId: 'date', cardId: 'q-date', remaining: 1 },
      reading: null,
    };
    render(<NeoGoals sessionId="root" />);
    const row = (await screen.findByText('Book the June offsite')).closest('article')!;
    expect(row.querySelector('[data-ask-question="q-date"]')).toBeTruthy();
    expect(row.textContent).toContain('+1 more');
    expect(row.querySelector('[data-ask-question="card-venue-reopened"]')).toBeNull();
  });

  it('keeps a missing action out of Needs you even with another open card', async () => {
    states.offsite.summary = {
      next: { kind: 'needs_answer', questionId: 'q-venue', cardId: 'missing', remaining: 0 },
      reading: null,
    };
    render(<NeoGoals sessionId="root" />);
    await screen.findByText('Book the June offsite');
    expect(screen.queryByRole('region', { name: /^Needs you/ })).toBeNull();
    expect(screen.getByText('Restoring the question')).toBeTruthy();
  });

  it('keeps a held question out of Needs you on an older server', async () => {
    const open = cards['card-venue-reopened']!;
    cards[open.id] = card(open.id, open.text, { heldAt: now });
    try {
      render(<NeoGoals sessionId="root" />);
      await screen.findByText('Book the June offsite');
      expect(screen.queryByRole('region', { name: /^Needs you/ })).toBeNull();
      expect(screen.queryByText('Needs your answer')).toBeNull();
      expect(screen.queryByText(open.text)).toBeNull();
    } finally {
      cards[open.id] = open;
    }
  });

  it('identifies limited status on older servers', async () => {
    render(<NeoGoals sessionId="root" />);
    const row = (await screen.findByText('Ten paying users')).closest('article')!;
    expect(row.textContent).toContain('Limited status');
    expect(row.textContent).not.toMatch(/Round|30%|step running|Waiting on/);
    expect(within(row).queryByTestId('goal-dot')).toBeNull();
  });

  it('groups goals by what the human should do and reads goals, their state and open cards', async () => {
    render(<NeoGoals sessionId="root" />);
    await screen.findByText('Book the June offsite');
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'goal.session.list',
      input: { ownerSessionId: 'root', includeClosed: true },
    });
    const names = new Set(request.mock.calls.map(([, data]) => data.name));
    expect([...names].sort()).toEqual(['goal.session.list', 'goal.state.get', 'neo.matter.read']);
    expect(request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.matter.read',
      input: { questionId: 'card-venue-reopened' },
    });
    expect(within(group(/^Needs you/)).getByText('Book the June offsite')).toBeTruthy();
    const progress = group(/^In progress/);
    expect(
      within(progress)
        .getAllByRole('button', { name: /^Open goal/ })
        .map((row) => row.getAttribute('aria-label'))
    ).toEqual(['Open goal Clear the tax paperwork', 'Open goal Ten paying users']);
    expect(within(group(/^Paused/)).getByText('Paused by you')).toBeTruthy();
    expect(screen.queryByText('Ship the beta')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Finished (2)' }));
    expect(screen.getByText('Ship the beta')).toBeTruthy();
    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.getByText('Stopped')).toBeTruthy();
  });
  it('shows the waiting step and its reason when no step is running', async () => {
    states.users.summary = {
      next: {
        kind: 'waiting_step',
        stepId: 'reply',
        title: 'Confirm the order',
        note: 'Awaiting a signature',
      },
      reading: null,
    };
    render(<NeoGoals sessionId="root" />);
    expect(
      await screen.findByText('Waiting on Confirm the order: Awaiting a signature')
    ).toBeTruthy();
  });
  it('keeps a decision visible while another step runs', async () => {
    states.offsite.steps.push(step('budget', 'o3', 'Check the budget'));
    render(<NeoGoals sessionId="root" />);
    const row = (await screen.findByText('Book the June offsite')).closest('article')!;
    expect(within(row).getByText('Needs your answer')).toBeTruthy();
    expect(within(row).queryByText(/step running/)).toBeNull();
  });
  it('keeps paused and ended rows out of Needs you while questions are still visible to the server', async () => {
    goals = goals.filter((goal) => goal.status !== 'active');
    for (const goal of goals) states[goal.id].questions = states.offsite.questions;
    render(<NeoGoals sessionId="root" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Finished (2)' }));
    expect(screen.getByText('Paused by you')).toBeTruthy();
    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.getByText('Stopped')).toBeTruthy();
    expect(screen.queryByRole('region', { name: /^Needs you/ })).toBeNull();
    expect(screen.queryByText('Needs your answer')).toBeNull();
  });
  it('a goal that needs the human shows its card inline and answers through it', async () => {
    states.offsite.questions.push({
      id: 'q-date',
      text: 'Which week?',
      askedAt: now,
      answeredAt: null,
      answer: null,
      cardId: null,
    });
    const onAnswer = vi.fn(async () => {});
    const onReply = vi.fn();
    render(<NeoGoals sessionId="root" onAnswer={onAnswer} onReply={onReply} />);
    const row = await waitFor(
      () =>
        within(group(/^Needs you/))
          .getByRole('button', { name: 'Open goal Book the June offsite' })
          .closest('article')!
    );
    await within(row).findByText('Which of the three venues do we take?');
    expect(row.textContent).toContain('Needs your answer');
    expect(row.lastElementChild?.textContent).toBe('+1 more');
    expect(row.textContent).not.toContain('Which week?');
    expect(within(row).queryByRole('textbox')).toBeNull();
    expect(within(row).queryByRole('button', { name: 'Open the card' })).toBeNull();
    const reads = request.mock.calls.filter(([, data]) => data.name === 'goal.state.get').length;
    fireEvent.click(within(row).getByRole('button', { name: /Porto Loft/ }));
    expect(onAnswer).toHaveBeenCalledWith('card-venue-reopened', ['Porto Loft']);
    await waitFor(() =>
      expect(
        request.mock.calls.filter(([, data]) => data.name === 'goal.state.get').length
      ).toBeGreaterThan(reads)
    );
    fireEvent.click(within(row).getByRole('button', { name: 'Reply in chat' }));
    expect(onReply).toHaveBeenCalledWith(expect.objectContaining({ id: 'card-venue-reopened' }));
    expect(screen.queryByRole('button', { name: 'Back to goals' })).toBeNull();
  });
  it('does not infer a decision before the first round', async () => {
    goals = [{ ...base, id: 'fresh', title: 'Fresh goal' }];
    states = { fresh: { place: 'think', questions: [], rounds: [], steps: [] } };
    render(<NeoGoals sessionId="root" />);
    const row = (await screen.findByRole('button', { name: 'Open goal Fresh goal' })).closest(
      'article'
    )!;
    expect(row.textContent).not.toMatch(/Deciding|Starting round/);
    fireEvent.click(within(row).getByRole('button'));
    expect(screen.getByText('Limited status')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Now' })).toBeNull();
  });
  it('a goal without a planner says it is not running, not that a round starts', async () => {
    goals = [{ ...base, id: 'legacy', title: 'Legacy goal', planner: null }];
    states = { legacy: { place: null, questions: [], rounds: [], steps: [] } };
    render(<NeoGoals sessionId="root" />);
    const row = (await screen.findByRole('button', { name: 'Open goal Legacy goal' })).closest(
      'article'
    )!;
    expect(row.textContent).toContain('Not running: it has no planner');
    expect(row.textContent).not.toContain('Starting round 1');
    expect(row.textContent).not.toContain('Deciding the next step');
  });
  it('shows the empty view, and Finished under it when only finished goals exist', async () => {
    goals = [];
    const { unmount } = render(<NeoGoals sessionId="root" />);
    await screen.findByText('No goals yet');
    expect(
      screen.getByText(
        'Tell Neo something you want to reach over time. It works on it in steps and asks you when a decision is yours.'
      )
    ).toBeTruthy();
    unmount();
    goals = [{ ...base, id: 'old', title: 'Ship the beta', status: 'completed' }];
    render(<NeoGoals sessionId="root" />);
    await screen.findByText('No goals yet');
    expect(screen.getByRole('button', { name: 'Finished (1)' })).toBeTruthy();
  });
  it('localizes the groups', async () => {
    locale.value = 'zh-Hans';
    render(<NeoGoals sessionId="root" />);
    await screen.findByText('Book the June offsite');
    expect(screen.getByRole('region', { name: /^需要你/ })).toBeTruthy();
    expect(screen.getByRole('region', { name: /^进行中/ })).toBeTruthy();
  });
  it('does not read for an unopened session', async () => {
    const { container } = render(<NeoGoals sessionId={null} />);
    await act(async () => {});
    expect(container.textContent).toBe('');
    expect(request).not.toHaveBeenCalled();
  });
});
describe('NeoGoals goal page', () => {
  it.each([0, 3, 5])('counts settled and queued work against a %i-step limit', async (limit) => {
    goals.find((goal) => goal.id === 'users')!.stepLimit = limit;
    render(<NeoGoals sessionId="root" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open goal Ten paying users' }));
    expect(screen.getByText(`Steps remaining: ${limit === 5 ? 2 : 0} of ${limit}`)).toBeTruthy();
  });

  it('opens a goal with Now, Aim, Summary and History, and goes back to the list', async () => {
    const onOpenTodo = vi.fn();
    render(<NeoGoals sessionId="root" onOpenTodo={onOpenTodo} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open goal Ten paying users' }));
    expect(screen.getByRole('heading', { name: 'Ten paying users' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: /^Needs you/ })).toBeNull();
    expect(screen.queryByText(/Steps remaining:/)).toBeNull();
    const nowSection = screen.getByRole('region', { name: 'Now' });
    expect(nowSection.textContent).toContain('Email 20 cafés in Lisbon');
    expect(nowSection.textContent).toContain('Waiting for replies');
    fireEvent.click(within(nowSection).getAllByRole('button', { name: /^Open the todo/ })[0]!);
    expect(onOpenTodo).toHaveBeenCalledWith('todo-s-email');
    const aim = screen.getByRole('region', { name: 'Aim' });
    expect(aim.textContent).toContain('Ten cafés pay for the ordering app this quarter.');
    expect(aim.textContent).toContain('Done when: ten invoices are paid');
    expect(within(aim).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('30');
    expect(screen.getByRole('region', { name: 'Summary' }).textContent).toContain('Lisbon first.');
    const history = screen.getByRole('region', { name: 'History' });
    expect(
      within(history)
        .getAllByRole('button', { name: /^Round/ })
        .map((row) => row.textContent?.replace(/\s+/g, ' '))
    ).toEqual([
      expect.stringContaining('Round 4Started 2 steps'),
      expect.stringContaining('Round 3Asked you: Which city first? → Lisbon'),
      expect.stringContaining('Round 2Waited on Book 5 demos'),
      expect.stringContaining('Round 1Ended without a decision'),
    ]);
    const lists = request.mock.calls.filter(([, data]) => data.name === 'goal.session.list').length;
    fireEvent.click(screen.getByRole('button', { name: 'Back to goals' }));
    await screen.findByRole('region', { name: /^Needs you/ });
    await waitFor(() =>
      expect(
        request.mock.calls.filter(([, data]) => data.name === 'goal.session.list').length
      ).toBeGreaterThan(lists)
    );
  });
  it('expands one round at a time, and a settled step to its handoff', async () => {
    render(<NeoGoals sessionId="root" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open goal Ten paying users' }));
    const history = screen.getByRole('region', { name: 'History' });
    const [r4, , r2] = within(history).getAllByRole('button', { name: /^Round/ });
    fireEvent.click(r4!);
    expect(history.textContent).toContain('Pair a demo link with each email.');
    fireEvent.click(r2!);
    expect(history.textContent).not.toContain('Pair a demo link with each email.');
    expect(history.textContent).toContain('Demos are booked.');
    expect(history.textContent).not.toContain('Five demos booked; three converted.');
    fireEvent.click(within(history).getByRole('button', { name: /^Book 5 demos/ }));
    expect(history.textContent).toContain('Five demos booked; three converted.');
  });
  it('pauses, resumes and stops a goal from its menu', async () => {
    render(<NeoGoals sessionId="root" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open goal Ten paying users' }));
    fireEvent.click(screen.getByRole('button', { name: 'Goal actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pause' }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('operation.invoke', {
        name: 'goal.session.update',
        input: { ownerSessionId: 'root', goalId: 'users', status: 'paused' },
      })
    );
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Goal actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop' }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('operation.invoke', {
        name: 'goal.session.update',
        input: { ownerSessionId: 'root', goalId: 'users', status: 'archived' },
      })
    );
  });
  it('a paused goal offers Resume, and a goal page in Needs you shows every open card', async () => {
    states.offsite.questions.push({
      id: 'q-date',
      text: 'Which week?',
      askedAt: now,
      answeredAt: null,
      answer: null,
      cardId: null,
    });
    const onReply = vi.fn();
    render(<NeoGoals sessionId="root" onAnswer={async () => {}} onReply={onReply} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open goal Pass JLPT N4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Goal actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Resume' }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('operation.invoke', {
        name: 'goal.session.update',
        input: { ownerSessionId: 'root', goalId: 'jlpt', status: 'active' },
      })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Back to goals' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open goal Book the June offsite' }));
    await screen.findByText('Which week?');
    expect(screen.getByText('Which of the three venues do we take?')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Now' })).toBeNull();
    const replies = screen.getAllByRole('button', { name: 'Reply in chat' });
    expect(replies).toHaveLength(2);
    fireEvent.click(replies[1]!);
    expect(onReply).toHaveBeenCalledWith(expect.objectContaining({ id: 'q-date' }));
  });
});
describe('NeoGoals refresh', () => {
  const hubEvents = new Map<string, (event: unknown) => void>();
  let connection: (state: string) => void = () => {};
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const reads = (name: string) =>
    request.mock.calls.filter(([, data]) => data?.name === name).length;
  async function follow(markKinds: string[]) {
    followActivity({
      request: async () => ({ cursor: 'a', events: [], marks: [], markKinds, more: false }),
      joinChannel: async () => {},
      leaveChannel: async () => {},
      onEvent: (method: string, listener: (event: unknown) => void) => {
        hubEvents.set(method, listener);
        return () => hubEvents.delete(method);
      },
      onConnection: (listener: (state: string) => void) => {
        connection = listener;
        return () => {};
      },
    } as unknown as MessageHub);
    await act(async () => connection('connected'));
    await tick(0);
  }
  afterEach(() => vi.useRealTimers());

  it('does not poll when the daemon marks goals, and re-reads on goal.changed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await follow(['goal']);
    render(<NeoGoals sessionId="root" />);
    await screen.findByText('Book the June offsite');
    request.mockClear();
    await tick(120_000);
    expect(request).not.toHaveBeenCalled();

    goals = [...goals, { ...base, id: 'fresh', title: 'Plan the launch' }];
    states.fresh = { place: 'thinking', questions: [], rounds: [], steps: [] };
    await act(async () =>
      hubEvents.get('work.activity')?.({
        from: 'a',
        cursor: 'b',
        events: [],
        marks: [{ kind: 'goal.changed', goalId: 'fresh', at: 1 }],
      })
    );
    await screen.findByText('Plan the launch');
    expect(reads('goal.session.list')).toBe(1);
  });

  it('restores a delivered card without reloading the goal list', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await follow(['goal']);
    states.offsite.summary = { next: { kind: 'recovering' }, reading: null };
    render(<NeoGoals sessionId="root" />);
    await screen.findByText('Restoring the question');
    request.mockClear();
    states.offsite.summary = {
      next: {
        kind: 'needs_answer',
        questionId: 'q-venue',
        cardId: 'card-venue-reopened',
        remaining: 0,
      },
      reading: null,
    };
    await act(async () => hubEvents.get('neo.changed')?.({}));
    await screen.findByText('Which of the three venues do we take?');
    expect(reads('goal.session.list')).toBe(0);
    expect(reads('goal.state.get')).toBe(1);
  });

  it.each(['goal', 'card'])('keeps a retired card hidden when %s finishes first', async (first) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await follow(['goal']);
    render(<NeoGoals sessionId="root" />);
    const open = cards['card-venue-reopened']!;
    await screen.findByText(open.text);
    const goal = Promise.withResolvers<void>();
    const card = Promise.withResolvers<void>();
    const read = request.getMockImplementation()!;
    let count = 0;
    request.mockImplementation(async (...args) => {
      const result = await read(...args);
      if (args[1].name === 'neo.matter.read') {
        count++;
        if (count === 1) await goal.promise;
        if (count === 2) await card.promise;
      }
      return result;
    });
    goals = goals.map((g) => (g.id === 'offsite' ? { ...g, title: 'New venue' } : g));
    await act(async () =>
      hubEvents.get('work.activity')?.({
        from: 'a',
        cursor: 'b',
        events: [],
        marks: [{ kind: 'goal.changed', goalId: 'offsite', at: 1 }],
      })
    );
    await waitFor(() => expect(count).toBe(1));
    cards[open.id] = { ...open, state: 'answered' };
    try {
      await act(async () => hubEvents.get('neo.changed')?.({}));
      await waitFor(() => expect(count).toBe(2));
      await act(async () => (first === 'goal' ? goal : card).resolve());
      await act(async () => (first === 'goal' ? card : goal).resolve());
      await screen.findByText('New venue');
      await waitFor(() => expect(screen.queryByText(open.text)).toBeNull());
      expect(count).toBe(3);
    } finally {
      cards[open.id] = open;
    }
  });

  it('re-reads only the cards on neo.changed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await follow(['goal']);
    render(<NeoGoals sessionId="root" />);
    await screen.findByText('Which of the three venues do we take?');
    request.mockClear();
    const open = cards['card-venue-reopened']!;
    cards['card-venue-reopened'] = { ...open, state: 'answered' };
    try {
      await act(async () => hubEvents.get('neo.changed')?.({}));
      await waitFor(() =>
        expect(screen.queryByText('Which of the three venues do we take?')).toBeNull()
      );
      expect(reads('neo.matter.read')).toBeGreaterThan(0);
      expect(reads('goal.session.list')).toBe(0);
    } finally {
      cards['card-venue-reopened'] = open;
    }
  });

  it('re-renders only the goal rows whose facts changed on a refresh', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await follow(['goal']);
    render(<NeoGoals sessionId="root" />);
    await screen.findByText('Which of the three venues do we take?');
    goalRows = 0;
    await act(async () => hubEvents.get('neo.changed')?.({}));
    await waitFor(() => expect(reads('neo.matter.read')).toBeGreaterThan(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(goalRows).toBe(0);
    const open = cards['card-venue-reopened']!;
    cards['card-venue-reopened'] = { ...open, state: 'answered' };
    try {
      await act(async () => hubEvents.get('neo.changed')?.({}));
      await waitFor(() =>
        expect(screen.queryByText('Which of the three venues do we take?')).toBeNull()
      );
      expect(goalRows).toBe(1);
    } finally {
      cards['card-venue-reopened'] = open;
    }
  });

  it('keeps the 30 s refresh when the daemon does not mark goals', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await follow([]);
    render(<NeoGoals sessionId="root" />);
    await screen.findByText('Book the June offsite');
    request.mockClear();
    await tick(30_000);
    await waitFor(() => expect(reads('goal.session.list')).toBe(1));
  });
});
