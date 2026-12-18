vi.mock('../NeoGoals.tsx', () => ({ NeoGoals: () => null }));
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { signal } from '@preact/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionStore } from '../../lib/session-store.ts';
import { NeoComposer } from '../NeoComposer.tsx';
import { NeoLive } from '../NeoLive.tsx';
import {
  readNeoAttachment,
  attachmentMessage,
  restoreNeoImages,
  neoSentWords,
} from '../neo-attachments.ts';

const sendMessage = vi.hoisted(() => vi.fn());
const useNeoMock = vi.hoisted(() => vi.fn());
vi.mock('../../components/SessionSchedules.tsx', () => ({ SessionSchedules: () => null }));
vi.mock('../useNeo.ts', () => ({ useNeo: useNeoMock }));
vi.mock('../NeoConversation.tsx', () => ({ NeoConversation: () => null }));
vi.mock('../../islands/ToastContainer.tsx', () => ({ default: () => null }));
vi.mock('../../hooks/useInterrupt.ts', () => ({
  useInterrupt: () => ({ handleInterrupt: vi.fn(), interrupting: false }),
}));
vi.mock('../NeoPreferences.tsx', () => ({ NeoPreferences: () => null }));
vi.mock('../NeoVoice.tsx', () => ({ NeoVoice: () => null }));
vi.mock('../../lib/state.ts', () => ({
  connectionState: { value: 'connected', subscribe: () => () => {} },
  reconnectAttemptCount: { value: 0, subscribe: () => () => {} },
}));
beforeEach(() => {
  sendMessage.mockReset();
  sendMessage.mockResolvedValue({
    ok: true,
    requestId: 'request',
    messageId: 'request',
    created: true,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function gifBytes(images: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4 * 1024 * 1024);
  out.set([71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 0, 0, 0]);
  let at = 13;
  for (let n = 0; n < images; n++) {
    out.set([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 1, 0x55, 0], at);
    at += 14;
  }
  out[at] = 0x3b;
  return out;
}

function composer(
  sessionId = crypto.randomUUID(),
  onError = vi.fn(),
  onAttachError?: (message: string) => void
) {
  const store = {
    sessionInfo: signal(null),
    isWorking: signal(false),
    error: signal(null),
    agentState: signal({ status: 'idle' }),
  } as unknown as SessionStore;
  return (
    <NeoComposer
      sessionId={sessionId}
      store={store}
      draft=""
      onDraft={vi.fn()}
      onError={onError}
      onAttachError={onAttachError}
      onTranscript={vi.fn()}
      onSend={sendMessage}
    />
  );
}
async function attach(
  file = new File(['# Hello\nA file, not a typed message.'], 'notes.md', { type: 'text/markdown' })
) {
  fireEvent.change(screen.getByLabelText('Attach photos or files', { selector: 'input' }), {
    target: { files: [file] },
  });
  await screen.findByRole('button', { name: `Remove ${file.name}` });
}

describe('Neo attachments', () => {
  it('accepts drops on the header, not just the composer, without navigating away', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    const id = crypto.randomUUID();
    useNeoMock.mockReturnValue({
      sessionId: id,
      snapshot: { projects: [], work: [] },
      error: null,
      setError: vi.fn(),
      open: vi.fn(),
      send: sendMessage,
      store: {
        sessionInfo: signal({ metadata: {} }),
        sdkMessages: signal([]),
        messagesLoaded: signal(true),
        activeSessionId: signal(id),
        loadErrorKind: signal(null),
        agentState: signal({ status: 'idle' }),
        error: signal(null),
        hasMoreMessages: signal(false),
        isWorking: signal(false),
      },
    });
    render(<NeoLive />);
    const header = screen.getByRole('banner');
    const dataTransfer = {
      types: ['Files'],
      files: [new File(['Dropped file'], 'drop.txt', { type: 'text/plain' })],
    };
    const drag = (type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      fireEvent(header, event);
      return event;
    };
    drag('dragenter');
    expect(screen.getByText('Drop photos or files here')).toBeTruthy();
    drag('dragleave');
    expect(screen.queryByText('Drop photos or files here')).toBeNull();
    drag('dragenter');
    expect(drag('drop').defaultPrevented).toBe(true);
    await screen.findByRole('button', { name: 'Remove drop.txt' });
    expect(screen.queryByText('Drop photos or files here')).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled
    ).toBe(false);
    vi.unstubAllGlobals();
  });
  it('keeps an attachment failure visible while another read is still running', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new Error('decode');
      })
    );
    const id = crypto.randomUUID();
    useNeoMock.mockReturnValue({
      sessionId: id,
      snapshot: { projects: [], work: [] },
      error: null,
      setError: vi.fn(),
      open: vi.fn(),
      send: sendMessage,
      store: {
        sessionInfo: signal({ metadata: {} }),
        sdkMessages: signal([]),
        messagesLoaded: signal(true),
        activeSessionId: signal(id),
        loadErrorKind: signal(null),
        agentState: signal({ status: 'idle' }),
        error: signal(null),
        hasMoreMessages: signal(false),
        isWorking: signal(false),
      },
    });
    render(<NeoLive />);
    const header = screen.getByRole('banner');
    const drop = (file: File) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
      fireEvent(header, event);
    };
    const slow = new File(['slow'], 'slow.txt', { type: 'text/plain' });
    let finish!: (text: string) => void;
    slow.text = () => new Promise<string>((resolve) => (finish = resolve));
    drop(slow);
    drop(new File([new Uint8Array(4 * 1024 * 1024)], 'big.png', { type: 'image/png' }));
    await screen.findByText(/big\.png/);
    finish('slow');
    await screen.findByRole('button', { name: 'Remove slow.txt' });
    expect(screen.getByText(/big\.png/)).toBeTruthy();
    vi.unstubAllGlobals();
  });
  it('reads supported photos and text while rejecting unsupported, oversized and binary files', async () => {
    expect(
      await readNeoAttachment(new File(['hello'], 'note.txt', { type: 'text/plain' }))
    ).toMatchObject({ kind: 'text', text: 'hello' });
    expect(
      await readNeoAttachment(new File(['photo'], 'photo.png', { type: 'image/png' }))
    ).toMatchObject({ kind: 'image', image: { media_type: 'image/png', data: 'cGhvdG8=' } });
    expect(
      await readNeoAttachment(new File(['pdf'], 'file.pdf', { type: 'application/pdf' }))
    ).toContain('not supported');
    expect(
      await readNeoAttachment(
        new File(['x'.repeat(128 * 1024 + 1)], 'large.txt', { type: 'text/plain' })
      )
    ).toContain('128 KB');
    await expect(
      readNeoAttachment(new File(['a\0b'], 'binary.txt', { type: 'text/plain' }))
    ).rejects.toThrow('UTF-8');
  });
  it('shrinks a photo over the size limit instead of refusing it', async () => {
    const draw = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 4000, height: 3000, close: vi.fn() }))
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillRect: vi.fn(),
      drawImage: draw,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
      this: HTMLCanvasElement,
      callback
    ) {
      callback(new Blob(['x'.repeat(this.width > 2000 ? 5 * 1024 * 1024 : 1024)]));
    });
    const big = new File([new Uint8Array(4 * 1024 * 1024)], 'screen.png', { type: 'image/png' });
    const result = await readNeoAttachment(big);
    if (typeof result === 'string') throw new Error(result);
    expect(result).toMatchObject({ kind: 'image', image: { media_type: 'image/jpeg' } });
    expect(result.kind === 'image' && result.image.data.length).toBeLessThan(3.75 * 1024 * 1024);
    expect(draw).toHaveBeenCalled();
    vi.restoreAllMocks();
  });
  it('explains what to do when a photo over the limit cannot be shrunk', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new Error('decode');
      })
    );
    const big = new File([new Uint8Array(4 * 1024 * 1024)], 'screen.png', { type: 'image/png' });
    await expect(readNeoAttachment(big)).rejects.toThrow(/screen\.png.*too large.*smaller/i);
  });
  it('refuses an unsupported image type over the limit and shrinks a still GIF', async () => {
    const bmp = new File([new Uint8Array(4 * 1024 * 1024)], 'big.bmp', { type: 'image/bmp' });
    expect(await readNeoAttachment(bmp)).toContain('Only images are supported');
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 100, height: 100, close: vi.fn() }))
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
      callback(new Blob(['small']))
    );
    const noise = gifBytes(1);
    noise.set([3, 0x21, 0xf9, 0x04, 0, 0x3b], 24);
    const still = new File([noise], 'still.gif', { type: 'image/gif' });
    expect(await readNeoAttachment(still)).toMatchObject({
      kind: 'image',
      image: { media_type: 'image/jpeg' },
    });
    vi.restoreAllMocks();
  });
  it('refuses an animated image over the limit instead of flattening it', async () => {
    const createImageBitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    const frames = gifBytes(2);
    const gif = new File([frames], 'loop.gif', { type: 'image/gif' });
    await expect(readNeoAttachment(gif)).rejects.toThrow(/loop\.gif.*animat/i);
    const head = new TextEncoder().encode('RIFF....WEBPVP8X');
    const webp = new Uint8Array(4 * 1024 * 1024);
    webp.set(head);
    webp[20] = 0x02;
    await expect(
      readNeoAttachment(new File([webp], 'loop.webp', { type: 'image/webp' }))
    ).rejects.toThrow(/animat/i);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });
  it('refuses an animated PNG whose animation chunk follows a large metadata chunk', async () => {
    const createImageBitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    const png = new Uint8Array(4 * 1024 * 1024);
    const view = new DataView(png.buffer);
    png.set([137, 80, 78, 71, 13, 10, 26, 10]);
    view.setUint32(8, 13);
    png.set(new TextEncoder().encode('IHDR'), 12);
    view.setUint32(33, 100 * 1024);
    png.set(new TextEncoder().encode('tEXt'), 37);
    const next = 33 + 12 + 100 * 1024;
    view.setUint32(next, 8);
    png.set(new TextEncoder().encode('acTL'), next + 4);
    await expect(
      readNeoAttachment(new File([png], 'loop.png', { type: 'image/png' }))
    ).rejects.toThrow(/animat/i);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });
  it('reports an unshrinkable photo through the attachment channel, not the connection error', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new Error('decode');
      })
    );
    const onError = vi.fn();
    const onAttachError = vi.fn();
    render(composer(undefined, onError, onAttachError));
    fireEvent.change(screen.getByLabelText('Attach photos or files', { selector: 'input' }), {
      target: {
        files: [new File([new Uint8Array(4 * 1024 * 1024)], 'big.png', { type: 'image/png' })],
      },
    });
    await waitFor(() =>
      expect(onAttachError).toHaveBeenCalledWith(expect.stringMatching(/big\.png/))
    );
    expect(onError).not.toHaveBeenCalled();
  });
  it('preserves Markdown fences inside a text attachment', async () => {
    const file = await readNeoAttachment(
      new File(['```js\nhello\n```'], 'example.md', { type: 'text/markdown' })
    );
    expect(typeof file).toBe('object');
    if (typeof file === 'string') throw new Error(file);
    expect(attachmentMessage('', [file])).toContain('````text\n```js\nhello\n```\n````');
  });
  it('opens the picker and sends files without any typed message', async () => {
    const onError = vi.fn();
    render(composer(undefined, onError));
    const input = screen.getByLabelText('Attach photos or files', { selector: 'input' });
    const click = vi.spyOn(input, 'click');
    fireEvent.click(screen.getByRole('button', { name: 'Attach photos or files' }));
    expect(click).toHaveBeenCalled();
    fireEvent.change(input, {
      target: {
        files: [
          new File(['# Hello\nA file, not a typed message.'], 'notes.md', {
            type: 'text/markdown',
          }),
        ],
      },
    });
    await waitFor(() => {
      expect(onError.mock.calls).toEqual([]);
      expect(screen.queryByRole('button', { name: 'Remove notes.md' })).not.toBeNull();
    });
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith({
        sessionId: expect.any(String),
        text: expect.stringContaining('A file, not a typed message.'),
        images: [],
      })
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Remove notes.md' })).toBeNull()
    );
  });
  it('sends photo-only messages through the existing image payload', async () => {
    render(composer());
    await attach(new File(['photo'], 'photo.png', { type: 'image/png' }));
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith({
        sessionId: expect.any(String),
        text: 'Attached files',
        images: [{ data: 'cGhvdG8=', media_type: 'image/png' }],
      })
    );
  });
  it('captures photo thumbnails and whole file chips in message order without changing payloads', async () => {
    render(composer());
    await attach(new File(['first'], 'a.png', { type: 'image/png' }));
    await attach(new File(['Hello'], 'b.txt', { type: 'text/plain' }));
    await attach(new File(['second'], 'c.png', { type: 'image/png' }));
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    input.getBoundingClientRect = () => new DOMRect(20, 780, 300, 52);
    const chips = [...screen.getByRole('list', { name: 'Attachments' }).children];
    chips.forEach((chip, index) => {
      chip.getBoundingClientRect = () => new DOMRect(20 + index * 100, 700, 140, 56);
      const image = chip.querySelector('img');
      if (image) image.getBoundingClientRect = () => new DOMRect(20 + index * 100, 708, 40, 40);
    });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    const [payload, origin] = sendMessage.mock.calls[0];
    expect(payload.images.map((image: { data: string }) => image.data)).toEqual([
      'Zmlyc3Q=',
      'c2Vjb25k',
    ]);
    expect(payload.text).toContain('Hello');
    expect(payload.media).toBeUndefined();
    expect(
      origin.media.map((item: { target: string; from: DOMRect }) => [
        item.target,
        item.from.x,
        item.from.width,
        item.from.height,
      ])
    ).toEqual([
      ['photo-0', 20, 40, 40],
      ['file-0', 120, 140, 56],
      ['photo-1', 220, 40, 40],
    ]);
    expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull();
  });

  it('clears attachments on send and isolates drafts across conversation remounts', async () => {
    const id = crypto.randomUUID();
    const view = render(composer(id));
    await attach();
    sendMessage.mockResolvedValueOnce({ ok: false, reason: 'Try again' });
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    await waitFor(() => expect(sendMessage).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Remove notes.md' })).toBeNull();
    await attach();
    view.unmount();
    const other = render(composer());
    expect(screen.queryByRole('button', { name: 'Remove notes.md' })).toBeNull();
    other.unmount();
    render(composer(id));
    fireEvent.click(screen.getByRole('button', { name: 'Remove notes.md' }));
    expect(screen.queryByRole('button', { name: 'Remove notes.md' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send message' })).toBeNull();
    fireEvent.focusIn(screen.getByRole('textbox', { name: 'Message Neo' }));
    const send = await screen.findByRole('button', { name: 'Send message' });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    await attach();
    expect((send as HTMLButtonElement).disabled).toBe(false);
  });
  it('does not clear a new attachment added while sending or submit twice', async () => {
    let accept: () => void = () => {};
    sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          accept = () =>
            resolve({ ok: true, requestId: 'request', messageId: 'request', created: true });
        })
    );
    render(composer());
    await attach();
    const form = screen.getByRole('textbox').closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await attach(new File(['later'], 'later.txt', { type: 'text/plain' }));
    accept();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Remove notes.md' })).toBeNull()
    );
    expect(screen.getByRole('button', { name: 'Remove later.txt' })).toBeTruthy();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('restoreNeoImages', () => {
  const photo = { data: 'cGhvdG8=', media_type: 'image/png' as const };
  it('restores photos within the limit and refuses past six files', () => {
    const id = crypto.randomUUID();
    expect(restoreNeoImages(id, [photo, photo])).toBe(true);
    expect(
      restoreNeoImages(
        id,
        Array.from({ length: 5 }, () => photo)
      )
    ).toBe(false);
    expect(restoreNeoImages(id, [photo])).toBe(true);
  });
});

describe('sent photo words', () => {
  it.each([
    ['Attached files', true, ''],
    ['Attached files', false, 'Attached files'],
    [' Attached files ', true, ' Attached files '],
    ['The lamp flickers', true, 'The lamp flickers'],
    ['', true, ''],
  ])('shows %j with photos=%s as %j', (text, photos, words) => {
    expect(neoSentWords(text, photos)).toBe(words);
  });
});
