import type { NeoAskEntry, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import { cleanup, render } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { locale } from '../../lib/i18n/index.ts';
import { type NeoApprovalCard, useNeoApprovalBanner } from '../useNeoApprovalBanner.ts';
import { testAskEntry } from './neo-test-views.ts';

const invoke = vi.fn(async () => undefined);
const open = vi.fn<(card: NeoApprovalCard) => void>();

beforeEach(() => {
  locale.value = 'en';
  (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  invoke.mockClear();
  open.mockClear();
  delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

function question(id: string, summary?: string): NeoQuestionEntry & { askId: string } {
  return {
    askId: 'ask',
    id,
    text: `Question ${id}`,
    kind: 'choice',
    options: ['Approve', 'Decline'],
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
    createdAt: 1,
    ...(summary
      ? {
          action: {
            kind: 'payment',
            app: 'Safari',
            summary,
            call: { tool: 'click', args: {} },
          },
        }
      : {}),
  } as NeoQuestionEntry & { askId: string };
}

function Banner({ asks }: { asks: NeoAskEntry[] }) {
  useNeoApprovalBanner(asks, [], open);
  return null;
}

const asks = (...questions: (NeoQuestionEntry & { askId: string })[]) => [
  testAskEntry('ask', 'Parking', { questions }),
];

const clickBanner = (questionId: string) =>
  (
    window as Window & { __hyperneoOpenApprovalCard?: (id: string) => void }
  ).__hyperneoOpenApprovalCard?.(questionId);

it('posts one banner per new action card and each click opens its own card', () => {
  const view = render(<Banner asks={asks(question('old', 'Old step'))} />);
  expect(invoke).not.toHaveBeenCalled();

  view.rerender(
    <Banner
      asks={asks(
        question('old', 'Old step'),
        question('plain'),
        question('pay', 'PAY $200'),
        question('del', 'DELETE')
      )}
    />
  );
  expect(invoke.mock.calls).toEqual([
    ['plugin:approval|notify', { title: 'Approve: PAY $200', card: 'pay' }],
    ['plugin:approval|notify', { title: 'Approve: DELETE', card: 'del' }],
  ]);

  window.dispatchEvent(new Event('focus'));
  expect(open).not.toHaveBeenCalled();
  clickBanner('pay');
  clickBanner('del');
  clickBanner('pay');
  expect(open.mock.calls.map(([card]) => card.questionId)).toEqual(['pay', 'del', 'pay']);
  expect(open).toHaveBeenCalledWith({ questionId: 'pay', askId: 'ask', summary: 'PAY $200' });
});

it('stays quiet while the window has focus and ignores clicks on answered cards', () => {
  const view = render(<Banner asks={asks()} />);
  vi.mocked(document.hasFocus).mockReturnValue(true);
  view.rerender(<Banner asks={asks(question('pay', 'PAY $200'))} />);
  expect(invoke).not.toHaveBeenCalled();

  vi.mocked(document.hasFocus).mockReturnValue(false);
  view.rerender(<Banner asks={asks(question('pay', 'PAY $200'), question('del', 'DELETE'))} />);
  expect(invoke).toHaveBeenCalledTimes(1);
  view.rerender(<Banner asks={asks(question('pay', 'PAY $200'))} />);
  clickBanner('del');
  expect(open).not.toHaveBeenCalled();
});
