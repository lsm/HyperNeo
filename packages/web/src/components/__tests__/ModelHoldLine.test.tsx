import { cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { navigateToSettings } from '../../lib/router.ts';
import { ModelHoldLine } from '../ModelHoldLine.tsx';

vi.mock('../../lib/router.ts', () => ({
  navigateToSettings: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ModelHoldLine', () => {
  it('asks to sign in again and opens the provider login', () => {
    const app = render(
      <ModelHoldLine hold={{ provider: 'anthropic', reason: 'login', since: 1 }} />
    );
    expect(app.container.textContent).toBe('Claude needs you to sign in again · Sign in');
    fireEvent.click(app.getByRole('button', { name: 'Sign in' }));
    expect(navigateToSettings).toHaveBeenCalledWith('providers');
  });

  it.each([
    ['overloaded', 'Claude is overloaded · retrying'],
    ['server_error', 'The Claude model server failed · retrying'],
  ] as const)('shows a %s hold as one line without a sign-in button', (reason, text) => {
    const app = render(<ModelHoldLine hold={{ provider: 'anthropic', reason, since: 1 }} />);
    expect(app.container.textContent).toBe(text);
    expect(app.queryByRole('button')).toBeNull();
  });
});
