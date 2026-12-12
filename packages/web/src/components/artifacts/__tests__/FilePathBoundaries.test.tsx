import { connectionState } from '../../../lib/state.ts';
import { connectionManager } from '../../../lib/connection-manager.ts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';
import vectors from '../../../../../shared/tests/fixtures/file-path-boundaries.json';
import { FileReferenceCards } from '../FileReferenceCards.tsx';
import { artifactPreviewStack, closeArtifactPreview } from '../../../lib/artifact-preview-store.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  closeArtifactPreview();
});
it.each(vectors)('renders exactly the readable paths in $text', async ({ text, paths }) => {
  connectionState.value = 'connected';
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request: vi.fn().mockResolvedValue({ accepted: true }),
  } as never);
  render(
    <FileReferenceCards
      text={text}
      source={{ kind: 'publication', id: 'synthetic' }}
      ownerHome={null}
    />
  );
  const cards = screen.queryAllByRole('button');
  expect(cards.map((card) => card.getAttribute('title'))).toEqual(paths);
  await waitFor(() =>
    expect(screen.queryAllByRole('button', { name: /^Open current file:/ })).toHaveLength(
      paths.length
    )
  );
  for (const [index, path] of paths.entries()) {
    fireEvent.click(cards[index]);
    expect(artifactPreviewStack.value.at(-1)).toMatchObject({
      kind: 'reference',
      reference: path,
      source: { kind: 'publication', id: 'synthetic' },
    });
  }
});
