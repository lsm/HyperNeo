import type { NeoAskEntry, NeoTodoEntry } from '@hyperneo/shared/types/neo-ask';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/preact';
import { options } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { locale } from '../../lib/i18n/index.ts';
import { NeoAskTodos } from '../NeoAskTodos.tsx';
import { neoNow } from '../neo-time.ts';

const todo = (i: number, patch: Partial<NeoTodoEntry> = {}): NeoTodoEntry =>
  ({
    id: `t${i}`,
    desktopApps: [{ bundleId: 'com.google.Chrome', name: 'Chrome' }],
    askId: 'ask',
    position: i,
    priority: 'normal',
    dependsOn: null,
    title: `Todo ${i} fix the list in packages/web/src/neo/NeoLive.tsx`,
    doneWhen: 'PR merged',
    check: null,
    instruction: 'Do it',
    named: null,
    state: i % 3 === 0 ? 'doing' : 'todo',
    reason: null,
    blockedReason: null,
    nextAction: null,
    blockedBy: null,
    replacedBy: null,
    addedAfterStart: false,
    approvedAt: null,
    approvalQuestionId: null,
    report: null,
    evidence: null,
    createdAt: 1,
    updatedAt: 1,
    startedAt: null,
    finishedAt: null,
    status: `Working on /tmp/report-${i}.md`,
    link: `claude://session/${i}`,
    remoteLink: null,
    worker: { adapter: 'claude-desktop', id: `w${i}`, label: `worker ${i}`, daemon: null },
    ...patch,
  }) as NeoTodoEntry;
const entry = (todos: NeoTodoEntry[]): NeoAskEntry =>
  ({
    ask: {
      id: 'ask',
      projectId: null,
      parentId: null,
      sessionId: 'neo',
      originMessageId: null,
      topic: null,
      title: 'Big card',
      request: 'x',
      status: 'open',
      outcome: null,
      createdAt: 1,
      updatedAt: 1,
      settledAt: null,
    },
    state: 'todo',
    todos,
    doneCount: 0,
    questions: [],
  }) as NeoAskEntry;

let rows = 0;
const prior = options.diffed;
options.diffed = (vnode) => {
  if (typeof vnode.type === 'function' && vnode.type.name === 'TodoRow') rows++;
  prior?.(vnode);
};
beforeEach(() => {
  locale.value = 'en';
  sessionStorage.clear();
});
afterEach(cleanup);

const view = (value: NeoAskEntry) => (
  <NeoAskTodos
    entry={value}
    onAnswer={() => {}}
    onOpen={() => {}}
    onControl={async () => {}}
    onDesktopControl={() => {}}
  />
);

const renders = (run: () => void) => {
  rows = 0;
  run();
  return rows;
};

describe('NeoAskTodos row rendering', () => {
  it('re-renders only the todo rows whose data changed', () => {
    const todos = Array.from({ length: 200 }, (_, i) => todo(i));
    let app!: ReturnType<typeof render>;
    expect(renders(() => (app = render(view(entry(todos)))))).toBe(50);
    expect(renders(() => app.rerender(view(entry(todos))))).toBe(0);
    expect(
      renders(() => {
        neoNow.value = neoNow.peek() + 30_000;
        app.rerender(view(entry(todos)));
      })
    ).toBe(0);
    expect(renders(() => app.rerender(view(entry(structuredClone(todos)))))).toBe(0);
    const changed = todos.map((item, i) => (i === 5 ? { ...item, status: 'new status' } : item));
    expect(renders(() => app.rerender(view(entry(changed))))).toBe(1);
    expect(app.container.querySelector('[data-ask-todo="t5"]')?.textContent).toContain(
      'new status'
    );
  });

  it('shows the daemon display title and a tile for the todo media', () => {
    const media = {
      id: 'ref:/tmp/shot.png',
      kind: 'image' as const,
      caption: 'Shot',
      source: '/tmp/shot.png',
      byteLength: null,
      width: null,
      height: null,
      thumbnail: null,
      availability: 'unavailable' as const,
      reason: 'external_link',
    };
    const patch = {
      title: 'Check /tmp/shot.png',
      display: { title: 'Check Shot' },
      media: [media],
    };
    const app = render(view(entry([todo(1, patch)])));
    const row = app.container.querySelector('[data-ask-todo="t1"]') as HTMLElement;
    expect(row.textContent).toContain('Check Shot');
    expect(row.textContent).not.toContain('Check /tmp/shot.png');
    expect(within(row).getByRole('button', { name: /^Shot ·/ })).toBeTruthy();
  });

  it('shows a long list 50 rows at a time and always includes the focused todo', () => {
    const todos = Array.from({ length: 200 }, (_, i) => todo(i));
    const app = render(view(entry(todos)));
    const shown = () => app.container.querySelectorAll('[data-ask-todo]').length;
    expect(shown()).toBe(50);
    fireEvent.click(app.getByRole('button', { name: '150 more todos — show' }));
    expect(shown()).toBe(100);
    app.rerender(
      <NeoAskTodos entry={entry(todos)} focusedItem={{ todoId: 't180' }} onAnswer={() => {}} />
    );
    expect(app.container.querySelector('[data-ask-todo="t180"]')).not.toBeNull();
    fireEvent.click(app.getByRole('button', { name: '19 more todos — show' }));
    expect(shown()).toBe(200);
    expect(app.queryByRole('button', { name: /more todos/ })).toBeNull();
  });

  it('moves focus to the first revealed todo when the last page opens', async () => {
    const todos = Array.from({ length: 80 }, (_, i) => todo(i));
    const app = render(view(entry(todos)));
    const more = app.getByRole('button', { name: '30 more todos — show' });
    more.focus();
    fireEvent.click(more);
    await waitFor(() =>
      expect(document.activeElement).toBe(app.container.querySelector('[data-ask-todo="t50"]'))
    );
    expect(app.queryByRole('button', { name: /more todos/ })).toBeNull();
  });

  it('keeps earlier rows expanded when another row is expanded', () => {
    const value = {
      ...entry([todo(1, { report: 'one' }), todo(2, { report: 'two' })]),
      summary: undefined,
    };
    const app = render(view(value));
    const toggle = (id: string) =>
      fireEvent.click(
        within(app.container.querySelector(`[data-ask-todo="${id}"]`) as HTMLElement).getByRole(
          'button',
          {
            name: /Show details|Hide details/,
          }
        )
      );
    toggle('t1');
    toggle('t2');
    expect(app.container.querySelectorAll('[aria-expanded="true"]')).toHaveLength(2);
  });

  it('loads the next page from the scroll panel and keeps focus when the button goes away', async () => {
    const observers: { callback: IntersectionObserverCallback; root: Element | null }[] = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback, init?: IntersectionObserverInit) {
          observers.push({ callback, root: (init?.root as Element | null) ?? null });
        }
        observe() {}
        disconnect() {}
      }
    );
    try {
      const todos = Array.from({ length: 80 }, (_, i) => todo(i));
      const app = render(
        <div data-scroll-panel style={{ overflowY: 'auto' }}>
          {view(entry(todos))}
        </div>
      );
      const panel = app.container.querySelector('[data-scroll-panel]');
      const more = app.getByRole('button', { name: '30 more todos — show' });
      const observer = observers.at(-1)!;
      expect(observer.root).toBe(panel);
      more.focus();
      act(() => {
        observer.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver
        );
      });
      await waitFor(() =>
        expect(document.activeElement).toBe(app.container.querySelector('[data-ask-todo="t50"]'))
      );
      expect(app.queryByRole('button', { name: /more todos/ })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
