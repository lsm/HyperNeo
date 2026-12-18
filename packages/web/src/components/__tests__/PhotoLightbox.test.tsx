import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { MessageHub } from '@hyperneo/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { galleryPage } from '../../lib/live-file-client.ts';
import { connectionState } from '../../lib/state.ts';
import { PhotoLightbox } from '../PhotoLightbox.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('shows a video page and the source with Copy under More', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
  const photos = [
    { label: 'a.png', src: 'data:image/png;base64,AA==' },
    {
      label: 'clip.mp4',
      kind: 'video' as const,
      source: '/work/clip.mp4',
      load: async () => new Blob(['v']),
    },
  ];
  render(<PhotoLightbox label="a.png" photos={photos} startIndex={1} onClose={() => {}} />);
  expect(await screen.findByLabelText('clip.mp4', { selector: 'video' })).toBeTruthy();
  expect(screen.queryByText('/work/clip.mp4')).toBeNull();
  fireEvent.click(screen.getByText('More'));
  expect(screen.getByText('/work/clip.mp4')).toBeTruthy();
  fireEvent.click(screen.getByTitle('Copy'));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('/work/clip.mp4'));
});

it('reads a media page by its media ID, not its path', async () => {
  connectionState.value = 'connected';
  const request = vi.fn().mockResolvedValue({ accepted: false, reason: 'missing' });
  const source = { kind: 'todo' as const, id: 't1' };
  const page = galleryPage(
    { request } as unknown as MessageHub,
    {
      kind: 'reference',
      source,
      reference: '/shots/a.png',
      mediaId: 'ref:/shots/a.png',
    },
    'a.png'
  );
  await expect(page.load(new AbortController().signal)).rejects.toThrow('missing');
  expect(request.mock.calls[0][1].input).toEqual({
    sourceMessageOrCard: source,
    mediaId: 'ref:/shots/a.png',
    offset: 0,
    maxBytes: 0,
  });
});

it('moves Tab focus onto the video controls', async () => {
  const focus = vi.spyOn(HTMLVideoElement.prototype, 'focus').mockImplementation(() => {});
  const photos = [
    { label: 'clip.mp4', kind: 'video' as const, load: async () => new Blob(['v']) },
    { label: 'b.png', src: 'data:image/png;base64,AA==' },
  ];
  render(<PhotoLightbox label="clip.mp4" photos={photos} onClose={() => {}} />);
  await screen.findByLabelText('clip.mp4', { selector: 'video' });
  fireEvent.keyDown(document, { key: 'Tab' });
  expect(focus).toHaveBeenCalledTimes(1);
});

it('leaves arrow keys and swipes on a video to its own controls', async () => {
  const photos = [
    { label: 'clip.mp4', kind: 'video' as const, load: async () => new Blob(['v']) },
    { label: 'b.png', src: 'data:image/png;base64,AA==' },
  ];
  render(<PhotoLightbox label="clip.mp4" photos={photos} onClose={() => {}} />);
  const video = await screen.findByLabelText('clip.mp4', { selector: 'video' });
  fireEvent.keyDown(video, { key: 'ArrowRight' });
  const touch = (x: number) => ({ clientX: x, clientY: 0 }) as Touch;
  fireEvent.touchStart(video, { touches: [touch(200)] });
  fireEvent.touchEnd(video, { changedTouches: [touch(20)] });
  expect(screen.getByText('1 / 2')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'ArrowRight' });
  await screen.findByText('2 / 2');
});
