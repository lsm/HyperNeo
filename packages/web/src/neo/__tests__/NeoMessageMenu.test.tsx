import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listNeoMessageMenuActions,
  NeoMessageMenu,
  neoMessageMenuActions,
  requireNeoMessageMenuText,
  useNeoMessageMenu,
} from '../NeoMessageMenu.tsx';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('neoMessageMenuActions', () => {
  it('offers nothing for a message with no text and Reply only where replies work', () => {
    expect(neoMessageMenuActions({ hasText: true, canReply: true })).toEqual([
      'select',
      'copy',
      'reply',
    ]);
    expect(neoMessageMenuActions({ hasText: true, canReply: false })).toEqual(['select', 'copy']);
    expect(neoMessageMenuActions({ hasText: false, canReply: true })).toEqual([]);
  });

  it('offers Archive chat only for a message linked to a chat', () => {
    expect(neoMessageMenuActions({ hasText: true, canReply: true, canArchive: true })).toEqual([
      'select',
      'copy',
      'reply',
      'archive',
    ]);
    expect(neoMessageMenuActions({ hasText: true, canReply: false, canArchive: false })).toEqual([
      'select',
      'copy',
    ]);
  });
});

describe('useNeoMessageMenu', () => {
  function Probe() {
    const menu = useNeoMessageMenu();
    return (
      <div data-testid="message" {...menu.bind}>
        {menu.at && (
          <NeoMessageMenu at={menu.at} actions={['copy']} onPick={() => {}} onClose={menu.close} />
        )}
      </div>
    );
  }

  it('leaves right-click to the browser without opening message actions', () => {
    render(<Probe />);
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 10,
      clientY: 10,
    });
    fireEvent(screen.getByTestId('message'), event);
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('cancels a touch-derived context menu without opening custom actions itself', () => {
    render(<Probe />);
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'sourceCapabilities', { value: { firesTouchEvents: true } });
    fireEvent(screen.getByTestId('message'), event);
    expect(event.defaultPrevented).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each([
    ['source capabilities', { sourceCapabilities: { firesTouchEvents: true } }],
    ['pointer type', { pointerType: 'touch' }],
    ['last touch fallback', {}],
  ])(
    'suppresses the native touch menu using %s without replacing long-press actions',
    (_, fields) => {
      vi.useFakeTimers();
      render(<Probe />);
      const message = screen.getByTestId('message');
      fireEvent.touchStart(message, { touches: [{ clientX: 5, clientY: 5 }] });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      fireEvent.touchEnd(message);
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      for (const [key, value] of Object.entries(fields)) {
        Object.defineProperty(event, key, { value });
      }
      fireEvent(message, event);
      expect(event.defaultPrevented).toBe(true);
      expect(screen.getByRole('menu', { name: 'Message actions' })).toBeTruthy();
    }
  );

  it.each([
    ['mouse source capabilities', { sourceCapabilities: { firesTouchEvents: false } }, null],
    ['mouse pointer type', { pointerType: 'mouse' }, null],
    ['pen pointer type', { pointerType: 'pen' }, null],
    ['mouse fallback', {}, 'mouse'],
    ['keyboard fallback', {}, 'keyboard'],
  ])('preserves the native menu after touch using %s', (_, fields, input) => {
    render(<Probe />);
    const message = screen.getByTestId('message');
    fireEvent.touchStart(message, { touches: [{ clientX: 5, clientY: 5 }] });
    fireEvent.touchEnd(message);
    if (input === 'mouse') fireEvent.pointerDown(message, { pointerType: 'mouse' });
    if (input === 'keyboard') fireEvent.keyDown(message, { key: 'ContextMenu' });
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    for (const [key, value] of Object.entries(fields)) {
      Object.defineProperty(event, key, { value });
    }
    fireEvent(message, event);
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens on a long press and not on a short tap, and closes on Escape', () => {
    vi.useFakeTimers();
    render(<Probe />);
    const message = screen.getByTestId('message');
    fireEvent.touchStart(message, { touches: [{ clientX: 5, clientY: 5 }] });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    fireEvent.touchEnd(message);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.touchStart(message, { touches: [{ clientX: 5, clientY: 5 }] });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByRole('menu', { name: 'Message actions' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('requireNeoMessageMenuText', () => {
  it('turns away a message with no text', () => {
    expect(requireNeoMessageMenuText({ hasText: false, canReply: true })).toEqual({
      reason: [],
    });
  });
});

describe('listNeoMessageMenuActions', () => {
  it('always offers select and copy, then reply when allowed', () => {
    expect(listNeoMessageMenuActions({ hasText: true, canReply: true })).toEqual([
      'select',
      'copy',
      'reply',
    ]);
  });
});

describe('NeoMessageMenu', () => {
  it('moves with the arrow keys, Home and End, and returns focus when it closes', () => {
    const message = document.createElement('div');
    message.tabIndex = -1;
    document.body.append(message);
    const { unmount } = render(
      <NeoMessageMenu
        at={{ x: 1, y: 1 }}
        actions={['select', 'copy', 'reply']}
        onPick={() => {}}
        onClose={() => {}}
        returnFocus={() => message}
      />
    );
    const items = screen.getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: 'End' });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2], { key: 'Home' });
    expect(document.activeElement).toBe(items[0]);
    unmount();
    expect(document.activeElement).toBe(message);
    message.remove();
  });
});
