import {
  act,
  cleanup as baseCleanup,
  render as baseRender,
  renderHook as baseRenderHook,
} from '@testing-library/preact/pure';
import { afterEach } from 'vitest';

export * from '@testing-library/preact/pure';

function flushingUnmount<T extends { unmount: () => boolean }>(view: T): T {
  const { unmount } = view;
  return {
    ...view,
    unmount: () => {
      let unmounted = false;
      act(() => {
        unmounted = unmount();
      });
      return unmounted;
    },
  };
}

export const render: typeof baseRender = (...args) => flushingUnmount(baseRender(...args));

export const renderHook: typeof baseRenderHook = (...args) =>
  flushingUnmount(baseRenderHook(...args));

export function cleanup(): void {
  act(() => baseCleanup());
}

afterEach(cleanup);
