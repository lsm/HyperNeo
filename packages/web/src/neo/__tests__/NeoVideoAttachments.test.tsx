import { createHash } from 'node:crypto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { signal } from '@preact/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionStore } from '../../lib/session-store.ts';
import { NeoComposer } from '../NeoComposer.tsx';
import { readNeoAttachment, restoreNeoImages } from '../neo-attachments.ts';

const sendMessage = vi.hoisted(() => vi.fn());
vi.mock('../NeoPreferences.tsx', () => ({ NeoPreferences: () => null }));
vi.mock('../NeoVoice.tsx', () => ({ NeoVoice: () => null }));
vi.mock('../../lib/state.ts', () => ({
  connectionState: { value: 'connected', subscribe: () => () => {} },
  reconnectAttemptCount: { value: 0, subscribe: () => () => {} },
}));

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const mp4Bytes = new Uint8Array([
  0,
  0,
  0,
  24,
  ...ascii('ftypisom'),
  0,
  0,
  0,
  0,
  ...ascii('isommp41'),
  ...ascii('payload'),
]);
const mp4Hash = createHash('sha256').update(mp4Bytes).digest('hex');
const mp4 = () => new File([mp4Bytes], 'clip.mp4', { type: 'video/mp4' });

class FakeUpload {
  static last: FakeUpload | null = null;
  upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
  status = 0;
  responseText = '';
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: unknown;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  onloadend: (() => void) | null = null;
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: unknown) {
    this.body = body;
    FakeUpload.last = this;
  }
  abort() {
    this.onabort?.();
    this.onloadend?.();
  }
  finish(status: number, responseText = '') {
    this.status = status;
    this.responseText = responseText;
    this.onload?.();
    this.onloadend?.();
  }
}

beforeEach(() => {
  FakeUpload.last = null;
  vi.stubGlobal('XMLHttpRequest', FakeUpload);
  sendMessage.mockReset();
  sendMessage.mockResolvedValue({ ok: true, requestId: 'r', messageId: 'r', created: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function composer(forSession = false, onError = vi.fn()) {
  const store = {
    sessionInfo: signal(null),
    isWorking: signal(false),
    error: signal(null),
    agentState: signal({ status: 'idle' }),
  } as unknown as SessionStore;
  return (
    <NeoComposer
      sessionId={crypto.randomUUID()}
      store={store}
      draft=""
      onDraft={vi.fn()}
      onError={onError}
      onTranscript={vi.fn()}
      onSend={sendMessage}
      forSession={forSession}
    />
  );
}

function pick(file: File) {
  fireEvent.change(screen.getByLabelText('Attach photos or files', { selector: 'input' }), {
    target: { files: [file] },
  });
}

describe('readNeoAttachment videos', () => {
  it('reads the container type and SHA-256 from the bytes, not the file name', async () => {
    expect(await readNeoAttachment(mp4(), true)).toMatchObject({
      kind: 'video',
      name: 'clip.mp4',
      uploaded: 0,
      video: { media_type: 'video/mp4', sha256: mp4Hash, size: mp4Bytes.length },
    });
    expect(
      await readNeoAttachment(
        new File(['not a video'], 'fake.mov', { type: 'video/quicktime' }),
        true
      )
    ).toBe('Use an MP4 or MOV video.');
    expect(await readNeoAttachment(mp4())).toContain('not supported');
  });
});

describe('Neo composer videos', () => {
  it('uploads a picked video with progress, holds send until done, then sends its reference', async () => {
    const onError = vi.fn();
    render(composer(false, onError));
    pick(mp4());
    await waitFor(() => expect(FakeUpload.last).not.toBeNull());
    const upload = FakeUpload.last!;
    expect(upload.method).toBe('PUT');
    expect(upload.url).toBe(`/api/attachments/${mp4Hash}`);
    expect(upload.headers['Content-Type']).toBe('video/mp4');
    upload.upload.onprogress?.({ loaded: mp4Bytes.length / 2 });
    await screen.findByText('Uploading 50%');
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    expect(onError).toHaveBeenCalledWith(
      'Your video is still uploading. Send again when it finishes.'
    );
    expect(sendMessage).not.toHaveBeenCalled();
    upload.upload.onprogress?.({ loaded: mp4Bytes.length });
    await screen.findByText('Uploading 96%');
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    expect(onError.mock.calls.filter(([message]) => message.startsWith('Your video'))).toHaveLength(
      2
    );
    expect(sendMessage).not.toHaveBeenCalled();
    upload.finish(204);
    await waitFor(() => expect(screen.queryByText('Uploading 96%')).toBeNull());
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith({
        sessionId: expect.any(String),
        text: '',
        images: [],
        videos: [
          { name: 'clip.mp4', size: mp4Bytes.length, media_type: 'video/mp4', sha256: mp4Hash },
        ],
      })
    );
  });

  it('reads files picked during an upload without waiting for it', async () => {
    render(composer());
    pick(mp4());
    await waitFor(() => expect(FakeUpload.last).not.toBeNull());
    pick(new File(['later'], 'later.txt', { type: 'text/plain' }));
    await screen.findByRole('button', { name: 'Remove later.txt' });
    expect(screen.getByText('Uploading 0%')).toBeTruthy();
  });

  it('drops the chip and reports the daemon refusal when an upload fails', async () => {
    const onError = vi.fn();
    render(composer(false, onError));
    pick(mp4());
    await waitFor(() => expect(FakeUpload.last).not.toBeNull());
    FakeUpload.last!.finish(413, 'Video exceeds size limit');
    await waitFor(() => expect(onError).toHaveBeenCalledWith('clip.mp4: Video exceeds size limit'));
    expect(screen.queryByRole('button', { name: 'Remove clip.mp4' })).toBeNull();
  });

  it('aborts the upload when the chip is removed', async () => {
    render(composer());
    pick(mp4());
    await waitFor(() => expect(FakeUpload.last).not.toBeNull());
    const abort = vi.spyOn(FakeUpload.last!, 'abort');
    fireEvent.click(screen.getByRole('button', { name: 'Remove clip.mp4' }));
    expect(abort).toHaveBeenCalled();
  });

  it('keeps videos out of a session composer', async () => {
    const onError = vi.fn();
    render(composer(true, onError));
    pick(mp4());
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('not supported'))
    );
    expect(FakeUpload.last).toBeNull();
  });
});

describe('restoreNeoImages videos', () => {
  it('restores uploaded videos as ready chips within the six-file limit', () => {
    const id = crypto.randomUUID();
    const video = { name: 'clip.mp4', size: 10, media_type: 'video/mp4' as const, sha256: mp4Hash };
    expect(restoreNeoImages(id, [], [video, video])).toBe(true);
    expect(
      restoreNeoImages(
        id,
        [],
        Array.from({ length: 5 }, () => video)
      )
    ).toBe(false);
  });
});
