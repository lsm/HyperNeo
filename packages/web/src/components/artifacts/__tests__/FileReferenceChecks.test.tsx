import { connectionState } from '../../../lib/state.ts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { MessageHub } from '@hyperneo/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { connectionManager } from '../../../lib/connection-manager.ts';
import { artifactPreviewStack, closeArtifactPreview } from '../../../lib/artifact-preview-store.ts';
import { LiveFilePreview } from '../LiveFilePreview.tsx';
import { FileReferenceCards } from '../FileReferenceCards.tsx';

const pic = (path: string) => ({
  id: `ref:${path}`,
  kind: 'image' as const,
  caption: null,
  source: path,
  byteLength: null,
  width: null,
  height: null,
  thumbnail: null,
  availability: 'unchecked' as const,
  reason: null,
});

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

it('explains the ambiguous owner refusal from an older daemon', async () => {
  connectionState.value = 'connected';
  const request = vi
    .fn()
    .mockRejectedValueOnce(
      Object.assign(new Error('maxBytes must be at least 1'), { code: 'INVALID_PARAMS' })
    )
    .mockResolvedValue({ accepted: false, reason: 'owner_unavailable' });
  const hub = { request } as unknown as MessageHub;
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue(hub);
  vi.spyOn(connectionManager, 'getHub').mockResolvedValue(hub);
  const source = { kind: 'todo' as const, id: 'legacy' };
  render(<FileReferenceCards text="/reports/old.md" source={source} />);
  fireEvent.click(await screen.findByText('Open preview'));
  render(<LiveFilePreview target={{ kind: 'reference', reference: '/reports/old.md', source }} />);
  await screen.findByText(
    "This file is on another computer, or its path doesn't say which folder it is in."
  );
});

it('reloads the open preview when the same file row is tapped again', async () => {
  connectionState.value = 'connected';
  let text = 'First content';
  const hub = {
    request: async (_method: string, { input }: { input: { maxBytes: number } }) => ({
      accepted: true,
      kind: 'text',
      version: text,
      byteLength: text.length,
      nextOffset: input.maxBytes ? text.length : 0,
      complete: Boolean(input.maxBytes),
      data: input.maxBytes ? btoa(text) : '',
    }),
  } as unknown as MessageHub;
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue(hub);
  vi.spyOn(connectionManager, 'getHub').mockResolvedValue(hub);
  function Pane() {
    const target = artifactPreviewStack.value.at(-1);
    return target?.kind === 'reference' ? <LiveFilePreview target={target} /> : null;
  }
  render(
    <>
      <FileReferenceCards text="/reports/a.txt" source={{ kind: 'todo', id: 't' }} />
      <Pane />
    </>
  );
  const row = await screen.findByRole('button', { name: 'Open current file: a.txt' });
  fireEvent.click(row);
  await screen.findByText(text);
  text = 'Edited content';
  fireEvent.click(row);
  await screen.findByText(text);
});

it('drops queued files when their last row disappears', async () => {
  connectionState.value = 'connected';
  const gate = Promise.withResolvers<void>();
  const paths: string[] = [];
  const request = async (_method: string, { input }: { input: { reference: string } }) => {
    paths.push(input.reference);
    await gate.promise;
    return { accepted: true, kind: 'text', byteLength: 1, version: 'v' };
  };
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  const source = { kind: 'todo' as const, id: 't' };
  const text = Array.from({ length: 6 }, (_, i) => `/reports/${i}.md`).join(' ');
  const view = render(<FileReferenceCards text={text} source={source} />);
  await waitFor(() => expect(paths).toHaveLength(4));
  view.rerender(<FileReferenceCards text="/reports/new.md" source={source} />);
  gate.resolve();
  await screen.findByText('Open preview');
  expect(paths.slice(4)).toEqual(['/reports/new.md']);
});

it('checks visible files after reconnect before requests on the closed socket settle', async () => {
  connectionState.value = 'connected';
  const oldSocket = Promise.withResolvers<void>();
  const request = vi
    .fn()
    .mockImplementationOnce(() => oldSocket.promise)
    .mockImplementationOnce(() => oldSocket.promise)
    .mockImplementationOnce(() => oldSocket.promise)
    .mockImplementationOnce(() => oldSocket.promise)
    .mockResolvedValue({ accepted: true, kind: 'text', version: 'new', byteLength: 1 });
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  const text = Array.from({ length: 4 }, (_, i) => `/reports/${i}.md`).join(' ');
  try {
    render(<FileReferenceCards text={text} source={{ kind: 'todo', id: 't' }} />);
    await waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    connectionState.value = 'disconnected';
    await screen.findAllByText("This file can't be opened right now.");
    connectionState.value = 'connected';
    await waitFor(() => expect(screen.getAllByText('Open preview')).toHaveLength(4));
    expect(request).toHaveBeenCalledTimes(8);
  } finally {
    oldSocket.resolve();
  }
});

it('shows a thumbnail for a small picture and only dimensions for a larger one', async () => {
  connectionState.value = 'connected';
  const reads: string[] = [];
  const request = async (
    _method: string,
    { input }: { input: { mediaId: string; maxBytes: number } }
  ) => {
    const meta = { accepted: true, kind: 'image', version: 'v1', mediaType: 'image/png' };
    if (input.mediaId.endsWith('large.png'))
      return { ...meta, byteLength: 4194305, width: 2048, height: 1080 };
    if (input.maxBytes) reads.push(input.mediaId);
    return {
      ...meta,
      byteLength: 1,
      data: input.maxBytes ? 'YQ==' : '',
      nextOffset: 1,
      complete: true,
    };
  };
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  render(
    <FileReferenceCards
      text=""
      media={[pic('/reports/small.png'), pic('/reports/large.png')]}
      source={{ kind: 'todo', id: 't' }}
    />
  );
  await screen.findByText(/2048 × 1080/);
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: /Open current file: small.png/ }).querySelector('img')
    ).toBeTruthy()
  );
  expect(reads).toEqual(['ref:/reports/small.png']);
});

it('finishes an open picture preview after its card unmounts during the read', async () => {
  connectionState.value = 'connected';
  const content = Promise.withResolvers<void>();
  const request = vi.fn(async (_method: string, { input }: { input: { maxBytes: number } }) => {
    if (input.maxBytes) await content.promise;
    return {
      accepted: true,
      kind: 'image',
      mediaType: 'image/png',
      version: 'v1',
      byteLength: 1,
      data: input.maxBytes ? 'YQ==' : '',
      nextOffset: input.maxBytes ? 1 : 0,
      complete: Boolean(input.maxBytes),
    };
  });
  const hub = { request } as unknown as MessageHub;
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue(hub);
  vi.spyOn(connectionManager, 'getHub').mockResolvedValue(hub);
  const source = { kind: 'todo' as const, id: 't' };
  const row = render(<FileReferenceCards text="/reports/map.png" source={source} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Open current file: map.png' }));
  const target = artifactPreviewStack.value.at(-1);
  if (target?.kind !== 'reference') throw new Error('Picture did not open');
  render(<LiveFilePreview target={target} />);
  try {
    await waitFor(() =>
      expect(request.mock.calls.filter(([, { input }]) => !input.maxBytes)).toHaveLength(2)
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    row.unmount();
  } finally {
    content.resolve();
  }
  expect(await screen.findByRole('img', { name: 'map.png' })).toBeTruthy();
});

it('keeps picture order and checks access again before showing a cached neighbor', async () => {
  connectionState.value = 'connected';
  let removed = false;
  const request = async (
    _method: string,
    { input }: { input: { mediaId?: string; reference?: string; maxBytes: number } }
  ) => {
    if (removed && input.mediaId?.endsWith('first.png'))
      return { accepted: false, reason: 'missing' };
    return {
      accepted: true,
      kind: input.mediaId ? 'image' : 'text',
      version: 'v',
      byteLength: 1,
      mediaType: 'image/png',
      nextOffset: 1,
      complete: true,
      data: 'YQ==',
    };
  };
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  render(
    <FileReferenceCards
      text="/reports/notes.txt"
      media={[pic('/reports/first.png'), pic('/reports/last.png')]}
      source={{ kind: 'todo', id: 't' }}
    />
  );
  await screen.findByAltText('first.png');
  fireEvent.click(await screen.findByAltText('last.png'));
  await waitFor(() =>
    expect(screen.getByRole('dialog').querySelector('img')?.alt).toBe('last.png')
  );
  expect(screen.getByText('2 / 2')).toBeTruthy();
  removed = true;
  fireEvent.click(screen.getByRole('button', { name: 'Previous photo' }));
  await waitFor(() =>
    expect(screen.getByRole('dialog').textContent).toContain("This file isn't there.")
  );
  expect(screen.getByText('1 / 2')).toBeTruthy();
  expect(screen.getByRole('dialog').querySelector('img')).toBeNull();
});

it('keeps an earlier retry out of the gallery and closes the gallery across reconnect', async () => {
  connectionState.value = 'connected';
  const retry = Promise.withResolvers<{
    accepted: true;
    kind: 'text';
    version: string;
    byteLength: number;
  }>();
  let missing = true;
  const request = async (_method: string, { input }: { input: { reference?: string } }) => {
    if (input.reference?.endsWith('.txt')) {
      if (missing) return { accepted: false, reason: 'missing' };
      return retry.promise;
    }
    return {
      accepted: true,
      kind: 'image',
      mediaType: 'image/png',
      version: 'v',
      byteLength: 1,
      nextOffset: 1,
      complete: true,
      data: 'YQ==',
    };
  };
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  render(
    <FileReferenceCards
      text="/reports/result.txt"
      media={[pic('/reports/a.png'), pic('/reports/b.png')]}
      source={{ kind: 'todo', id: 't' }}
    />
  );
  await screen.findByAltText('a.png');
  await screen.findByAltText('b.png');
  missing = false;
  fireEvent.click(await screen.findByText(/This file isn't there/));
  fireEvent.click(screen.getByAltText('b.png'));
  await screen.findByRole('dialog');
  retry.resolve({ accepted: true, kind: 'text', version: 'v', byteLength: 1 });
  await screen.findByRole('button', { name: 'Open current file: result.txt' });
  expect(artifactPreviewStack.value).toHaveLength(0);
  connectionState.value = 'disconnected';
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  connectionState.value = 'connected';
  await screen.findByAltText('a.png');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('leaves saved attachments to the artifact cards instead of reading them as live files', () => {
  connectionState.value = 'connected';
  const request = vi.fn();
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  const saved = { ...pic('artifact-1'), id: 'saved:artifact-1' };
  const view = render(
    <FileReferenceCards text="" media={[saved]} source={{ kind: 'todo', id: 't' }} />
  );
  expect(view.container.querySelector('li')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('waits for a tap before reading audio and reflects revoked access in the conversation', async () => {
  connectionState.value = 'connected';
  const request = vi
    .fn()
    .mockResolvedValueOnce({
      accepted: true,
      kind: 'audio',
      mediaType: 'audio/wav',
      version: 'v1',
      byteLength: 44,
    })
    .mockResolvedValueOnce({ accepted: false, reason: 'missing' });
  vi.spyOn(connectionManager, 'getHubIfConnected').mockReturnValue({
    request,
  } as unknown as MessageHub);
  const source = { kind: 'publication' as const, id: 'reply' };
  render(<FileReferenceCards text="[Listen](/samples/take.wav)" source={source} />);
  const play = await screen.findByRole('button', { name: 'take.wav' });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][1].input.maxBytes).toBe(0);
  fireEvent.click(play);
  await screen.findByText(/This file isn't there/);
  expect(request.mock.calls[1][1]).toMatchObject({
    name: 'file.reference.read',
    input: {
      sourceMessageOrCard: source,
      reference: '/samples/take.wav',
      offset: 0,
      maxBytes: 262144,
    },
  });
  expect(document.querySelector('audio')).toBeNull();
});
