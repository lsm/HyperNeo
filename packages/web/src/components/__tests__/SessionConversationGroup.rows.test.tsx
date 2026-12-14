import type { Session } from '@hyperneo/shared';
import { signal } from '@preact/signals';
import { options } from 'preact';
import { act, cleanup, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

const sessions = vi.hoisted(() => ({ list: undefined as unknown }));
vi.mock('../../lib/state.ts', () => ({
  get sessions() {
    return sessions.list;
  },
}));

const list = signal<Session[]>([]);
sessions.list = list;

const { SessionConversationGroup } = await import('../SessionConversationGroup.tsx');

let rows = 0;
const prior = options.diffed;
options.diffed = (vnode) => {
  if (typeof vnode.type === 'function' && vnode.type.name === 'SessionListItem') rows++;
  prior?.(vnode);
};
afterEach(cleanup);

const session = (index: number): Session =>
  ({
    id: `chat-${index}`,
    title: `Chat ${index}`,
    status: 'active',
    workspacePath: null,
    createdAt: '2026-05-16T12:00:00.000Z',
    lastActiveAt: '2026-05-16T12:00:00.000Z',
    metadata: { messageCount: 2 },
  }) as Session;

const click = () => {};
const archive = () => {};
const noChildren: Session[] = [];
function Rows() {
  return (
    <div>
      {list.value.map((item) => (
        <SessionConversationGroup
          key={item.id}
          session={item}
          childSessions={noChildren}
          onSessionClick={click}
          onArchive={archive}
        />
      ))}
    </div>
  );
}

describe('SessionConversationGroup', () => {
  it('re-renders only the changed row when one of 200 sessions updates', async () => {
    list.value = Array.from({ length: 200 }, (_, index) => session(index));
    render(<Rows />);
    expect(screen.getByText('Chat 199')).toBeTruthy();
    rows = 0;
    await act(() => {
      list.value = list.value.map((item) =>
        item.id === 'chat-7' ? { ...item, title: 'Chat 7 renamed' } : item
      );
    });
    expect(screen.getByText('Chat 7 renamed')).toBeTruthy();
    expect(rows).toBe(1);
  });
});
