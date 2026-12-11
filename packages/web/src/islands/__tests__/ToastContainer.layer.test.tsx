import { cleanup, render } from '@testing-library/preact';
import { afterEach, describe, expect, it } from 'vitest';
import ToastContainer from '../ToastContainer.tsx';
import { Modal } from '../../components/ui/Modal.tsx';
import { toast, toastsSignal } from '../../lib/toast.ts';

afterEach(() => {
  cleanup();
  toastsSignal.value = [];
});

const layer = (element: Element | null) =>
  Number(/(?:^|\s)z-\[?(\d+)\]?(?:\s|$)/.exec(element?.getAttribute('class') ?? '')?.[1]);

describe('ToastContainer', () => {
  it('stacks a toast above an open modal', () => {
    render(
      <>
        <ToastContainer />
        <Modal isOpen onClose={() => {}} title="All">
          body
        </Modal>
      </>
    );
    toast.success('Chat archived.');
    const modal = document.querySelector('[role="dialog"]')!.parentElement;
    const toasts = document.querySelector('.pointer-events-none.fixed');
    expect(layer(toasts)).toBeGreaterThan(layer(modal));
  });
});
