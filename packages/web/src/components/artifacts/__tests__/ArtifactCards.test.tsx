import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { artifactPreviewStack, closeArtifactPreview } from '../../../lib/artifact-preview-store.ts';
import { connectionState } from '../../../lib/state.ts';
import { readArtifactPreview } from '../../../lib/artifact-preview-client.ts';
import { ArtifactCards } from '../ArtifactCards.tsx';

vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: { getHub: async () => ({}) },
}));
vi.mock('../../../lib/artifact-preview-client.ts', async (original) => ({
  ...(await original<typeof import('../../../lib/artifact-preview-client.ts')>()),
  readArtifactPreview: vi.fn(async (_hub: unknown, id: string) => ({
    state: 'ready',
    image: new Blob([id]),
  })),
}));

const before = {
  daemonId: 'd',
  artifactId: 'a',
  title: 'Before',
  kind: 'image' as const,
  byteLength: 1,
};
const after = { ...before, artifactId: 'b', title: 'After' };
const decode = vi.fn(async () => {});
const previous = connectionState.value;
beforeEach(() => {
  connectionState.value = 'connected';
  vi.stubGlobal(
    'Image',
    class {
      decode = decode;
    }
  );
  let next = 0;
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => `blob:photo-${++next}`);
      static revokeObjectURL = vi.fn();
    }
  );
});
afterEach(() => {
  cleanup();
  closeArtifactPreview();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  connectionState.value = previous;
});

it('pages through saved images in attachment order, skipping documents', async () => {
  render(
    <ArtifactCards
      artifacts={[before, { ...before, artifactId: 'c', kind: 'text', title: 'Notes' }, after]}
    />
  );
  expect(screen.getByRole('button', { name: 'Open preview: Notes' })).toBeTruthy();
  fireEvent.click(await screen.findByAltText('After'));
  expect(screen.getByRole('dialog', { name: 'After' }).textContent).toContain('2 / 2');
  fireEvent.keyDown(document, { key: 'ArrowLeft' });
  expect(screen.getByRole('dialog', { name: 'Before' }).textContent).toContain('1 / 2');
});

it('opens one saved image in the same lightbox', async () => {
  render(<ArtifactCards artifacts={[before]} />);
  fireEvent.click(await screen.findByAltText('Before'));
  expect(screen.getByRole('dialog', { name: 'Before' })).toBeTruthy();
});

it('keeps the preview link for an undecodable image alongside a working thumbnail', async () => {
  decode.mockRejectedValueOnce(new Error('Invalid image'));
  render(<ArtifactCards artifacts={[before, after]} />);
  fireEvent.click(await screen.findByAltText('After'));
  expect(screen.queryByText('2 / 2')).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByAltText('Before')).toBeNull();
  expect(screen.getByRole('button', { name: 'Open preview: Before' })).toBeTruthy();
});

it('keeps the gallery open through reconnect without recreating loaded URLs', async () => {
  render(<ArtifactCards artifacts={[before, after]} />);
  fireEvent.click(await screen.findByAltText('After'));
  act(() => {
    connectionState.value = 'reconnecting';
  });
  fireEvent.keyDown(document, { key: 'ArrowLeft' });
  expect(screen.getByRole('dialog', { name: 'Before' })).toBeTruthy();
  act(() => {
    connectionState.value = 'connected';
  });
  expect(screen.getByRole('dialog', { name: 'Before' })).toBeTruthy();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
});

it('loads only added images and releases only removed images', async () => {
  const { rerender, unmount } = render(<ArtifactCards artifacts={[before]} />);
  const first = await screen.findByAltText('Before');
  fireEvent.click(first);
  rerender(<ArtifactCards artifacts={[after, before]} />);
  await screen.findByAltText('After');
  expect(screen.getByRole('dialog', { name: 'Before' }).textContent).toContain('2 / 2');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.getByAltText('Before')).toBe(first);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  rerender(<ArtifactCards artifacts={[after]} />);
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:photo-1');
  unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
});

it('reads large images only when their gallery page opens', async () => {
  render(<ArtifactCards artifacts={[{ ...before, byteLength: 32 * 1024 * 1024 }, after]} />);
  fireEvent.click(await screen.findByAltText('After'));
  expect(readArtifactPreview).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('dialog', { name: 'After' }).textContent).toContain('2 / 2');
  fireEvent.keyDown(document, { key: 'ArrowLeft' });
  expect(await screen.findByAltText('Before')).toBeTruthy();
  expect(readArtifactPreview).toHaveBeenCalledTimes(2);
});

it('keeps the original file preview accessible after the thumbnail loads', async () => {
  render(<ArtifactCards artifacts={[before]} />);
  await screen.findByAltText('Before');
  fireEvent.click(screen.getByRole('button', { name: 'Open preview: Before' }));
  expect(artifactPreviewStack.value.at(-1)).toEqual({ kind: 'artifact', artifactId: 'a' });
});

it('recovers a transient thumbnail failure without reconnecting or changing the list', async () => {
  vi.mocked(readArtifactPreview).mockResolvedValueOnce({ state: 'daemon_unavailable' });
  render(<ArtifactCards artifacts={[before]} />);
  fireEvent.click(await screen.findByAltText('Before'));
  expect(screen.getByRole('dialog', { name: 'Before' })).toBeTruthy();
  expect(readArtifactPreview).toHaveBeenCalledTimes(2);
});

it('does not retry a revoked image when loading its neighbor', async () => {
  vi.mocked(readArtifactPreview).mockResolvedValueOnce({ state: 'revoked' });
  render(<ArtifactCards artifacts={[before, after]} />);
  await screen.findByAltText('After');
  expect(screen.getByRole('button', { name: 'Open preview: Before' })).toBeTruthy();
  expect(readArtifactPreview).toHaveBeenCalledTimes(2);
});
