import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { OAuthModal } from '../OAuthModal.tsx';

const device = { userCode: 'ABCD-1234', verificationUri: 'https://example.test/verify' };
const authUrl = 'https://example.test/auth';

function show(props: Partial<Parameters<typeof OAuthModal>[0]>) {
  const handlers = { onCancel: vi.fn(), onComplete: vi.fn() };
  render(<OAuthModal providerName="Example" {...handlers} {...props} />);
  return handlers;
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

describe('OAuthModal', () => {
  const openWindow = vi.fn(() => null);
  const writeText = vi.fn();

  beforeEach(() => {
    openWindow.mockClear();
    writeText.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('open', openWindow);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('copies the device code and opens the page in one click', async () => {
    show(device);
    expect(screen.getByRole('dialog', { name: 'Sign in to Example' })).toBeTruthy();
    expect(screen.getByText('ABCD-1234')).toBeTruthy();
    expect(screen.getByText(/Waiting for you/)).toBeTruthy();
    expect(openWindow).not.toHaveBeenCalled();

    fireEvent.click(button('Copy code and open page'));

    expect(writeText).toHaveBeenCalledWith('ABCD-1234');
    expect(openWindow).toHaveBeenCalledWith(
      device.verificationUri,
      '_blank',
      'noopener,noreferrer'
    );
    expect(await screen.findByText(/Code copied/)).toBeTruthy();
  });

  it('still opens the page when the code cannot be copied', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    show(device);
    fireEvent.click(button('Copy code and open page'));

    await waitFor(() => expect(openWindow).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/Code copied/)).toBeNull();
  });

  it('links to the page for use on another device', () => {
    show({ ...device, authUrl });

    expect(screen.getByRole('link').getAttribute('href')).toBe(device.verificationUri);
    expect(screen.queryByRole('button', { name: 'Open sign-in page' })).toBeNull();
  });

  it('opens the sign-in page only on a click, and asks for no code it cannot use', () => {
    show({ authUrl });
    expect(openWindow).not.toHaveBeenCalled();

    fireEvent.click(button('Open sign-in page'));

    expect(openWindow).toHaveBeenCalledWith(authUrl, '_blank', 'noopener,noreferrer');
    expect(screen.queryByLabelText('Code from the page')).toBeNull();
    expect(screen.getByText(/Waiting for you/)).toBeTruthy();
  });

  it('finishes with the pasted code', async () => {
    const onSubmitCallback = vi.fn(async () => ({ success: true }));
    const { onComplete } = show({ authUrl, onSubmitCallback });
    expect(button('Finish').disabled).toBe(true);
    expect(screen.queryByText(/Waiting for you/)).toBeNull();

    fireEvent.input(screen.getByLabelText('Code from the page'), { target: { value: ' a#b ' } });
    fireEvent.click(button('Finish'));

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(onSubmitCallback).toHaveBeenCalledWith('a#b');
  });

  it('says why a pasted code was refused', async () => {
    const error = 'The pasted code does not match the current login flow.';
    const { onComplete } = show({
      authUrl,
      onSubmitCallback: async () => ({ success: false, error }),
    });
    fireEvent.input(screen.getByLabelText('Code from the page'), { target: { value: 'old' } });
    fireEvent.click(button('Finish'));

    expect((await screen.findByRole('alert')).textContent).toBe(error);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it.each([
    ['Cancel', () => fireEvent.click(button('Cancel'))],
    ['the close button', () => fireEvent.click(button('Close modal'))],
    ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
  ])('cancels once with %s', (_name, leave) => {
    const { onCancel } = show({ authUrl });
    leave();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
