import { connectionState } from '../../../lib/state.ts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { MessageHub } from '@hyperneo/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { connectionManager } from '../../../lib/connection-manager.ts';
import { artifactPreviewStack, closeArtifactPreview } from '../../../lib/artifact-preview-store.ts';
import { FileReferenceCards } from '../FileReferenceCards.tsx';

afterEach(() => {
  cleanup();
  closeArtifactPreview();
  vi.restoreAllMocks();
});

it('checks the named file and opens a previously missing file on retry', async () => {
  connectionState.value = 'connected';
  const request = vi
    .fn()
    .mockResolvedValueOnce({ accepted: false, reason: 'missing' })
    .mockResolvedValueOnce({ accepted: true, kind: 'text', version: 'new', byteLength: 2 });
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  const source = { kind: 'question' as const, id: 'card' };
  render(<FileReferenceCards text="/reports/later.md" source={source} />);
  expect(screen.getByText('Checking…')).toBeTruthy();
  fireEvent.click(
    await screen.findByText(
      "This file isn't there. It hasn't been made yet, or it was moved or deleted."
    )
  );
  await screen.findByText('Open preview');
  expect(request.mock.calls.map(([, payload]) => payload)).toEqual(
    Array(2).fill({
      name: 'file.reference.read',
      input: {
        sourceMessageOrCard: source,
        reference: '/reports/later.md',
        offset: 0,
        maxBytes: 0,
      },
    })
  );
  expect(artifactPreviewStack.value.at(-1)).toMatchObject({
    source,
    reference: '/reports/later.md',
  });
});

it('shares checks for duplicate rows and admits a fifth file after a check finishes', async () => {
  connectionState.value = 'connected';
  const pending: (() => void)[] = [];
  const request = vi.fn(
    () =>
      new Promise((resolve) =>
        pending.push(() => resolve({ accepted: true, kind: 'text', version: 'v', byteLength: 1 }))
      )
  );
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  const source = { kind: 'publication' as const, id: 'p' };
  const text = Array.from({ length: 5 }, (_, i) => `/reports/${i}.md`).join(' ');
  render(
    <>
      <FileReferenceCards text={text} source={source} />
      <FileReferenceCards text="/reports/0.md" source={source} />
    </>
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(4));
  expect(screen.getAllByText('Checking…')).toHaveLength(6);
  pending.shift()?.();
  await waitFor(() => expect(request).toHaveBeenCalledTimes(5));
  pending.forEach((resolve) => resolve());
  await waitFor(() => expect(screen.getAllByText('Open preview')).toHaveLength(6));
});

it('opens normally when the daemon rejects the zero-byte request', async () => {
  connectionState.value = 'connected';
  const request = vi
    .fn()
    .mockRejectedValue(
      Object.assign(new Error('maxBytes must be at least 1'), { code: 'INVALID_PARAMS' })
    );
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  render(<FileReferenceCards text="/reports/old.md" source={{ kind: 'todo', id: 't' }} />);
  fireEvent.click(await screen.findByText('Open preview'));
  expect(artifactPreviewStack.value.at(-1)).toMatchObject({ reference: '/reports/old.md' });
});
