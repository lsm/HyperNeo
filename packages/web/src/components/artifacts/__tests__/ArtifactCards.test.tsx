import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectionState } from '../../../lib/state.ts';
import { ArtifactCards } from '../ArtifactCards.tsx';

vi.mock('../../../lib/connection-manager.ts', () => ({
  connectionManager: { getHub: async () => ({}) },
}));
vi.mock('../../../lib/artifact-preview-client.ts', async (original) => ({
  ...(await original<typeof import('../../../lib/artifact-preview-client.ts')>()),
  readArtifactPreview: async (_hub: unknown, id: string) => ({
    state: 'ready',
    image: new Blob([id]),
  }),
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
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => 'blob:photo');
      static revokeObjectURL = vi.fn();
    }
  );
});
afterEach(() => {
  cleanup();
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
