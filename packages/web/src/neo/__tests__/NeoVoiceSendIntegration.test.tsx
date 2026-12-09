import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { signal } from '@preact/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionStore } from '../../lib/session-store.ts';
import { NeoComposer } from '../NeoComposer.tsx';
import { NeoVoice } from '../NeoVoice.tsx';
import type { NeoQuote } from '../neo-intake.ts';
import type { NeoPreviewReference } from '@hyperneo/shared/types/neo-preview-context';
import { resetVoiceAudioOutbox } from '../../lib/voice/voice-audio-outbox.ts';

type IntakeInput = {
  sessionId: string;
  requestId: string;
  content: unknown;
  previewContext?: { artifactId: string; snapshot: string };
};

const voice = vi.hoisted(() => ({ recording: true, stop: vi.fn() }));
vi.mock('../useNeoVoiceSettings.ts', () => ({ useNeoVoiceSettings: () => true }));
vi.mock('../../hooks/useVoiceRecorder.ts', () => {
  const recording = signal(voice.recording);
  Object.defineProperty(voice, 'recording', {
    get: () => recording.value,
    set: (value: boolean) => {
      recording.value = value;
    },
    configurable: true,
  });
  return {
    isVoiceRecordingSupported: () => true,
    useVoiceRecorder: () => ({
      get isRecording() {
        return voice.recording;
      },
      isStarting: false,
      durationLimitHit: false,
      start: vi.fn(),
      stop: voice.stop,
      cancel: vi.fn(),
      getLevel: () => 0,
      recordingStartedAt: null,
    }),
  };
});
vi.mock('../NeoPreferences.tsx', () => ({ NeoPreferences: () => null }));
const attachmentFiles = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock('../neo-attachments.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  useNeoAttachments: () => ({
    files: attachmentFiles.current,
    reading: 0,
    add: vi.fn(),
    remove: vi.fn(),
  }),
}));
vi.mock('../../hooks/useInterrupt.ts', () => ({
  useInterrupt: () => ({ handleInterrupt: vi.fn(), interrupting: false }),
}));
vi.mock('../../lib/state.ts', () => ({
  connectionState: { value: 'connected', subscribe: () => () => {} },
  systemState: { value: null },
}));

const hubRequest = vi.fn(
  async (method: string, payload?: unknown): Promise<Record<string, unknown>> => {
    if (method === 'operation.invoke') {
      const invocation = payload as { name: string; input: IntakeInput };
      if (invocation.name !== 'neo.message.send')
        throw new Error(`Unknown operation: ${invocation.name}`);
      const { requestId } = invocation.input;
      return {
        ok: true,
        requestId,
        messageId: requestId,
        created: true,
        ...(invocation.input.previewContext
          ? {
              previewContext: {
                ...invocation.input.previewContext,
                displayName: 'Saved A',
                state: 'available',
              },
            }
          : {}),
      };
    }
    if (method === 'voice.transcribe') return { text: 'spoken second' };
    if (method === 'voice.transcribe.cancel') return { ok: true };
    throw new Error(`No handler for method: ${method}`);
  }
);
const defaultHub = hubRequest.getMockImplementation()!;
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: {
    getHubIfConnected: () => ({ request: hubRequest }),
    getHub: async () => ({ request: hubRequest }),
  },
}));

const parked = vi.hoisted(() => ({ entries: [] as unknown[], fail: false }));
vi.mock('../../lib/voice/voice-transcript-outbox.ts', async (importOriginal) => ({
  ...(await importOriginal()),
  enqueueTranscript: (sessionId: string, text: string, id?: string) => {
    if (parked.fail) return false;
    parked.entries.push({ sessionId, text, id });
    return true;
  },
  removePendingTranscript: vi.fn(),
}));

const store = vi.hoisted(() => ({
  records: new Map<string, Record<string, unknown>>(),
  failUpgrade: false,
  puts: [] as Array<Record<string, unknown>>,
}));
vi.mock('../../lib/voice/voice-audio-store.ts', () => ({
  appendVoiceCaptureBlock: async () => true,
  deleteVoiceCapture: async () => true,
  listVoiceCaptureBlocks: async () => [],
  listVoiceRecords: async () => [...store.records.values()].map((r) => ({ ...r })),
  getVoiceRecord: async (id: string) => store.records.get(id) ?? null,
  putVoiceRecord: async (entry: Record<string, unknown>) => {
    if (store.failUpgrade && entry.intent === 'send') return false;
    store.puts.push({ ...entry });
    store.records.set(entry.id as string, { ...entry });
    return true;
  },
  deleteVoiceRecord: async (id: string) => store.records.delete(id),
}));

function makeStore(): SessionStore {
  return {
    sdkMessages: signal([]),
    agentState: signal({ status: 'idle' }),
    sessionInfo: signal({ metadata: {} }),
    hasMoreMessages: signal(false),
    error: signal(null),
    isWorking: signal(false),
    refresh: vi.fn(),
  } as unknown as SessionStore;
}

function renderComposer(
  draft = 'typed first',
  quote?: NeoQuote,
  previewContext?: NeoPreviewReference
) {
  const current = signal(draft);
  const onDraft = vi.fn((value: string) => {
    current.value = value;
  });
  const onSend = vi.fn(
    async () => ({ ok: true, requestId: 'typed-1', messageId: 'typed-1', created: true }) as const
  );
  const onError = vi.fn();
  const onTranscript = vi.fn((text: string) => {
    current.value = [current.value, text].filter(Boolean).join('\n');
  });
  const onCancelQuote = vi.fn();
  const sessionStore = makeStore();
  const composer = (selectedQuote?: NeoQuote, selectedPreview = previewContext ?? null) => (
    <NeoComposer
      store={sessionStore}
      sessionId="neo-1"
      draft={current.value}
      onDraft={onDraft}
      onError={onError}
      onTranscript={onTranscript}
      onSend={onSend}
      quote={selectedQuote}
      previewContext={selectedPreview ?? undefined}
      onCancelQuote={onCancelQuote}
    />
  );
  const view = render(composer(quote));
  return {
    current,
    onDraft,
    onSend,
    onError,
    onTranscript,
    onCancelQuote,
    unmount: view.unmount,
    rerender: (selectedQuote?: NeoQuote, selectedPreview = previewContext ?? null) =>
      view.rerender(composer(selectedQuote, selectedPreview)),
  };
}

const reportedErrors = (onError: ReturnType<typeof vi.fn>) =>
  onError.mock.calls.map(([message]) => message).filter((message) => message !== '');

const buttonNamed = (name: string | RegExp) =>
  screen.getByRole('button', { name }) as HTMLButtonElement;
const stopControl = () => buttonNamed('Stop recording and keep the text as a draft');
const awaitRecordingComposer = () =>
  waitFor(() => expect(buttonNamed('Stop recording and send the message')).toBeTruthy());
const sendControl = () => buttonNamed('Stop recording and send the message');

const asks = () =>
  hubRequest.mock.calls.filter(
    ([method, payload]) =>
      method === 'operation.invoke' && (payload as { name: string }).name === 'neo.message.send'
  ) as Array<[string, { name: string; input: IntakeInput }]>;

beforeEach(() => {
  resetVoiceAudioOutbox();
  vi.clearAllMocks();
  hubRequest.mockReset().mockImplementation(defaultHub);
  store.records.clear();
  store.failUpgrade = false;
  store.puts.length = 0;
  parked.entries.length = 0;
  parked.fail = false;
  attachmentFiles.current = [];
  voice.recording = true;
  voice.stop.mockImplementation(async () => {
    voice.recording = false;
    return {
      audioBase64: 'aGk=',
      mimeType: 'audio/wav',
      peakLevel: 0.5,
      hitDurationLimit: false,
    };
  });
});
afterEach(async () => {
  cleanup();
  await Promise.resolve();
  resetVoiceAudioOutbox();
});

describe('NeoComposer and NeoVoice send integration', () => {
  it('keeps a new transcription active when a cancelled response finishes later', async () => {
    const releases: Array<(value: Record<string, unknown>) => void> = [];
    hubRequest.mockImplementation(async (method, payload) => {
      if (method === 'voice.stream.start') return { streamId: 'batch-stream', via: 'batch' };
      if (method === 'voice.stream.cancel') return { ok: true };
      return method === 'voice.transcribe'
        ? new Promise((resolve) => releases.push(resolve))
        : defaultHub(method, payload);
    });
    const view = renderComposer('keep typed words');
    await awaitRecordingComposer();
    fireEvent.click(stopControl());
    await waitFor(() => expect(releases).toHaveLength(1));
    fireEvent.click(buttonNamed('Cancel transcription'));
    await screen.findByRole('button', { name: 'Start voice input' });
    fireEvent.click(buttonNamed('Start voice input'));
    act(() => {
      voice.recording = true;
    });
    await awaitRecordingComposer();
    fireEvent.click(stopControl());
    await waitFor(() => expect(releases).toHaveLength(2));
    await act(async () => {
      releases[0]({ text: 'cancelled old words' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId('voice-transcribing')).toBeTruthy();
    expect(view.onTranscript).not.toHaveBeenCalled();
    releases[1]({ text: 'new words' });
    await waitFor(() => expect(view.onTranscript).toHaveBeenCalledExactlyOnceWith('new words'));
    expect(view.current.value).toBe('keep typed words\nnew words');
    expect(asks()).toHaveLength(0);
  });

  it('disables cancellation after the completed transcript is being delivered', async () => {
    let finishDelivery: () => void = () => {};
    hubRequest.mockImplementation(async (method, payload) => {
      if (method === 'operation.invoke')
        await new Promise<void>((resolve) => {
          finishDelivery = resolve;
        });
      return defaultHub(method, payload);
    });
    const view = renderComposer();
    await awaitRecordingComposer();
    fireEvent.click(sendControl());
    await waitFor(() => expect(asks()).toHaveLength(1));
    expect(buttonNamed('Cancel transcription').disabled).toBe(true);
    finishDelivery();
    await waitFor(() => expect(view.current.value).toBe(''));
  });

  it('rejects cancellation when delivery starts before disabled controls render', async () => {
    let finishDelivery: () => void = () => {};
    let releaseTranscript: (value: { text: string }) => void = () => {};
    let sendFromComposer: ((intent: 'draft' | 'send') => void) | null = null;
    const onSendVoice = vi.fn(() => {
      expect(buttonNamed('Cancel transcription').disabled).toBe(false);
      fireEvent.click(buttonNamed('Cancel transcription'));
      return new Promise<{ kind: 'accepted' }>((resolve) => {
        finishDelivery = () => resolve({ kind: 'accepted' });
      });
    });
    render(
      <NeoVoice
        sessionId="neo-1"
        connected
        draftText=""
        onTranscript={vi.fn()}
        onSendVoice={onSendVoice}
        onError={vi.fn()}
        onPhase={vi.fn()}
        onSendHandle={(send) => {
          sendFromComposer = send;
        }}
      />
    );
    await waitFor(() => expect(sendFromComposer).toBeTypeOf('function'));
    sendFromComposer!('send');
    await waitFor(() => expect(onSendVoice).toHaveBeenCalledOnce());
    await waitFor(() => expect(buttonNamed('Cancel transcription').disabled).toBe(true));
    finishDelivery();
    await screen.findByRole('button', { name: 'Start voice input', exact: true });
    hubRequest.mockImplementation(async (method, payload) => {
      if (method === 'voice.transcribe')
        return new Promise((resolve) => {
          releaseTranscript = resolve;
        });
      return defaultHub(method, payload);
    });
    await act(async () => {
      voice.recording = true;
    });
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Stop recording and keep the text as a draft',
        exact: true,
      })
    );
    await screen.findByTestId('voice-transcribing');
    expect(buttonNamed('Cancel transcription').disabled).toBe(false);
    fireEvent.click(buttonNamed('Cancel transcription'));
    await screen.findByRole('button', { name: 'Start voice input', exact: true });
    releaseTranscript({ text: 'discarded words' });
  });

  it.each(['draft', 'send', 'upgrade'] as const)(
    'cancels pending %s transcription without inserting or sending its late result',
    async (intent) => {
      let release: (value: Record<string, unknown>) => void = () => {};
      hubRequest.mockImplementation(async (method, payload) =>
        method === 'voice.transcribe'
          ? new Promise((resolve) => {
              release = resolve;
            })
          : defaultHub(method, payload)
      );
      const view = renderComposer('keep typed words');
      await awaitRecordingComposer();
      fireEvent.click(intent === 'send' ? sendControl() : stopControl());
      await waitFor(() =>
        expect(hubRequest.mock.calls.some(([method]) => method === 'voice.transcribe')).toBe(true)
      );
      if (intent === 'upgrade') {
        fireEvent.click(buttonNamed('Send message'));
        await waitFor(() => expect([...store.records.values()][0]?.intent).toBe('send'));
      }
      const cancel = buttonNamed('Cancel transcription');
      expect(cancel.disabled).toBe(false);
      fireEvent.click(cancel);
      await screen.findByRole('button', { name: 'Start voice input' });
      await waitFor(() => expect(store.records.size).toBe(0));
      expect(view.current.value).toBe('keep typed words');
      const upload = hubRequest.mock.calls.find(
        ([method]) => method === 'voice.transcribe'
      )?.[1] as { transcriptionId?: string };
      expect(upload.transcriptionId).toEqual(expect.any(String));
      expect(
        hubRequest.mock.calls.filter(([method]) => method === 'voice.transcribe.cancel')
      ).toEqual([['voice.transcribe.cancel', { transcriptionId: upload.transcriptionId }]]);
      await act(async () => {
        release({ text: 'late cancelled words' });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(view.onTranscript).not.toHaveBeenCalled();
      expect(asks()).toHaveLength(0);
      expect(view.current.value).toBe('keep typed words');
      expect(reportedErrors(view.onError)).toEqual([]);
    }
  );
  it.each([
    ['quote', false],
    ['quote', true],
    ['attachment', false],
    ['attachment', true],
  ] as const)(
    'does not settle a partial voice retry around %s framing (Preview: %s)',
    async (framing, bound) => {
      voice.recording = false;
      const original: NeoPreviewReference = {
        artifactId: 'report-a',
        snapshot: 'a'.repeat(64),
        displayName: 'Saved A',
        state: 'available',
      };
      store.records.set('unsettled', {
        id: 'unsettled',
        sessionId: 'neo-1',
        audioBase64: 'aGk=',
        mimeType: 'audio/wav',
        peakLevel: 0.5,
        createdAt: Date.now(),
        intent: 'send',
        sendDraft: 'typed first',
        ...(bound ? { previewContext: original } : {}),
      });
      if (framing === 'attachment')
        attachmentFiles.current = [{ id: 'f1', kind: 'text', name: 'notes.txt', text: 'hi' }];
      const quote: NeoQuote | undefined =
        framing === 'quote'
          ? { author: 'Neo', text: 'Earlier answer', anchor: 'source' }
          : undefined;
      const { current, onSend, onTranscript, onError } = renderComposer('typed first', quote);
      fireEvent.click(await screen.findByTestId('resend-voice-audio'));
      await waitFor(() =>
        expect(reportedErrors(onError)).toContain(
          'Could not send that recording. It is saved below so you can retry.'
        )
      );
      expect(asks()).toHaveLength(0);
      expect(store.records.has('unsettled')).toBe(true);
      expect(store.records.get('unsettled')?.sendText).toBeUndefined();
      expect(current.value).toBe('typed first');
      expect(onSend).not.toHaveBeenCalled();
      expect(onTranscript).not.toHaveBeenCalled();
      if (framing === 'quote')
        expect(screen.getByRole('region', { name: /^Replying to/ }).textContent).toContain(
          'Earlier answer'
        );
      else expect(screen.getByText('notes.txt')).toBeTruthy();
    }
  );
  it.each([false, true])(
    'clears sent text after unbinding unless newer text exists: %s',
    async (newer) => {
      voice.recording = false;
      const original: NeoPreviewReference = {
        artifactId: 'report-a',
        snapshot: 'a'.repeat(64),
        displayName: 'Saved A',
        state: 'available',
      };
      store.records.set('bound-unset', {
        id: 'bound-unset',
        sessionId: 'neo-1',
        audioBase64: 'aGk=',
        mimeType: 'audio/wav',
        peakLevel: 0.5,
        createdAt: Date.now(),
        intent: 'send',
        sendDraft: 'typed first',
        sendText: 'typed first\nspoken second',
        previewContext: original,
      });
      let complete!: () => void;
      const gate = new Promise<void>((done) => {
        complete = done;
      });
      hubRequest.mockImplementation(async (method, payload) => {
        if (method === 'operation.invoke') await gate;
        return defaultHub(method, payload);
      });
      const { current, onDraft, rerender } = renderComposer('typed first', undefined, original);
      rerender(undefined, null);
      fireEvent.click(await screen.findByTestId('resend-voice-audio'));
      await waitFor(() => expect(asks()).toHaveLength(1));
      if (newer) {
        current.value = 'Newer text';
        rerender(undefined, null);
      }
      complete();
      await waitFor(() => expect(store.records.size).toBe(0));
      expect(asks()[0][1].input.previewContext).toEqual({
        artifactId: original.artifactId,
        snapshot: original.snapshot,
      });
      expect(current.value).toBe(newer ? 'Newer text' : '');
      if (newer) expect(onDraft).not.toHaveBeenCalledWith('');
    }
  );
  it.each([false, true])(
    'retries the saved Preview rather than current binding, refused first: %s',
    async (refused) => {
      voice.recording = false;
      const original: NeoPreviewReference = {
        artifactId: 'report-a',
        snapshot: 'a'.repeat(64),
        displayName: 'Saved A',
        state: 'available',
      };
      store.records.set('saved-preview', {
        id: 'saved-preview',
        sessionId: 'neo-1',
        audioBase64: 'aGk=',
        mimeType: 'audio/wav',
        peakLevel: 0.5,
        createdAt: Date.now(),
        intent: 'send',
        sendDraft: 'typed first',
        sendText: 'typed first\nspoken second',
        previewContext: original,
      });
      const { current, onDraft } = renderComposer('typed first', undefined, {
        ...original,
        artifactId: 'report-b',
        snapshot: 'b'.repeat(64),
        displayName: 'Current B',
      });
      if (refused) hubRequest.mockResolvedValueOnce({ ok: false, reason: 'Preview unavailable' });
      fireEvent.click(await screen.findByTestId('resend-voice-audio'));
      if (refused) {
        await waitFor(() =>
          expect(store.records.get('saved-preview')?.sendRefusal).toBe('Preview unavailable')
        );
        expect(parked.entries).toEqual([]);
        await waitFor(() => expect(screen.getByText(/Saved A.*Preview unavailable/)).toBeTruthy());
        await waitFor(() =>
          expect((screen.getByTestId('resend-voice-audio') as HTMLButtonElement).disabled).toBe(
            false
          )
        );
        hubRequest.mockImplementation(defaultHub);
        fireEvent.click(screen.getByTestId('resend-voice-audio'));
      }
      await waitFor(() => expect(store.records.size).toBe(0));
      for (const call of asks())
        expect(call[1].input).toMatchObject({
          requestId: 'saved-preview',
          content: 'typed first\nspoken second',
          previewContext: { artifactId: original.artifactId, snapshot: original.snapshot },
        });
      expect(asks()).toHaveLength(refused ? 2 : 1);
      expect(current.value).toBe('typed first');
      expect(onDraft).not.toHaveBeenCalledWith('');
      expect(screen.getByText(/To Neo.*Current B/)).toBeTruthy();
    }
  );
  it('Stop keeps quoted speech as a draft until the ordinary Send', async () => {
    const quote: NeoQuote = { author: 'Neo', text: 'Earlier answer', anchor: 'source' };
    const { current, onTranscript, onSend, rerender } = renderComposer('typed first', quote);
    const stop = await screen.findByRole('button', {
      name: 'Stop recording and keep the text as a draft',
    });
    fireEvent.click(stop);
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith('spoken second'));
    expect(asks()).toHaveLength(0);
    expect(onSend).not.toHaveBeenCalled();
    expect(current.value).toBe('typed first\nspoken second');
    rerender(quote);
    const input = await screen.findByRole('textbox', { name: 'Message Neo' });
    expect(input).toHaveProperty('value', 'typed first\nspoken second');
    expect(screen.getByRole('region', { name: /^Replying to/ }).textContent).toContain(
      'Earlier answer'
    );
    fireEvent.click(buttonNamed('Send message'));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith({
      sessionId: 'neo-1',
      text: 'typed first\nspoken second',
      images: [],
      quote: { author: 'Neo', text: 'Earlier answer', anchor: 'source' },
    });
    expect(asks()).toHaveLength(0);
    expect(onTranscript).toHaveBeenCalledTimes(1);
  });

  it('resumes ordinary voice send after cancelling the quote while recording', async () => {
    const { onSend, onTranscript, onCancelQuote, rerender } = renderComposer('typed first', {
      author: 'Neo',
      text: 'Earlier answer',
      anchor: 'source',
    });
    await awaitRecordingComposer();
    fireEvent.click(buttonNamed('Remove reply'));
    expect(onCancelQuote).toHaveBeenCalledTimes(1);
    rerender();
    await awaitRecordingComposer();
    expect(screen.queryByRole('region', { name: /^Replying to/ })).toBeNull();
    fireEvent.click(sendControl());
    await waitFor(() => expect(asks()).toHaveLength(1));
    expect(asks()[0][1].input.content).toBe('typed first\nspoken second');
    expect(onSend).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
  });
  it('the existing Send control is the only send affordance and is enabled while recording', async () => {
    renderComposer();
    await awaitRecordingComposer();
    expect(sendControl().disabled).toBe(false);
    expect(screen.getAllByRole('button', { name: /send/i })).toHaveLength(1);
    expect(stopControl().disabled).toBe(false);
  });

  it('keeps Send available and removes the recording controls during transcription', async () => {
    let releaseTranscribe: (value: Record<string, unknown>) => void = () => {};
    hubRequest.mockImplementation(async (method: string) => {
      if (method === 'voice.transcribe')
        return new Promise((resolve) => {
          releaseTranscribe = resolve;
        });
      if (method === 'operation.invoke')
        return { ok: true, requestId: 'rec-1', messageId: 'rec-1', created: true };
      throw new Error(`No handler for method: ${method}`);
    });
    const { onSend } = renderComposer();

    await awaitRecordingComposer();
    fireEvent.click(sendControl());
    await waitFor(() =>
      expect(hubRequest.mock.calls.some(([method]) => method === 'voice.transcribe')).toBe(true)
    );
    expect(buttonNamed('Send message').disabled).toBe(false);
    expect(
      screen.queryByRole('button', {
        name: 'Stop recording and keep the text as a draft',
      })
    ).toBeNull();
    fireEvent.click(buttonNamed('Send message'));

    releaseTranscribe({ text: 'spoken second' });
    await waitFor(() => expect(asks()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asks()).toHaveLength(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('resending a persisted payload is not re-combined with the draft still in the box', async () => {
    hubRequest.mockImplementation(async (method: string) => {
      if (method === 'operation.invoke') throw new Error('Request timeout: operation.invoke');
      if (method === 'voice.transcribe') return { text: 'spoken second' };
      if (method === 'voice.transcribe.cancel') return { ok: true };
      throw new Error(`No handler for method: ${method}`);
    });
    const { onError } = renderComposer();

    await awaitRecordingComposer();
    fireEvent.click(sendControl());
    await waitFor(() => expect(asks()).toHaveLength(1));
    const requestId = asks()[0]?.[1].input.requestId as string;
    expect(store.records.get(requestId)?.sendText).toBe('typed first\nspoken second');
    expect(store.records.size).toBe(1);

    hubRequest.mockImplementation(defaultHub);
    fireEvent.click(await screen.findByTestId('resend-voice-audio'));

    await waitFor(() => expect(asks()).toHaveLength(2));
    expect(asks()[1]?.[1].input).toEqual(asks()[0]?.[1].input);
    expect(reportedErrors(onError)).not.toContain(
      'That recording already has a different message queued.'
    );
    await waitFor(() => expect(store.records.size).toBe(0));
  });

  it.each([false, true])(
    'keeps a newer draft when retrying an older voice payload (quoted: %s)',
    async (quoted) => {
      hubRequest.mockImplementation(async (method: string, payload?: unknown) => {
        if (method === 'operation.invoke') throw new Error('Request timeout: operation.invoke');
        return defaultHub(method, payload);
      });
      const { current, onDraft, rerender } = renderComposer();
      await awaitRecordingComposer();
      fireEvent.click(sendControl());
      await screen.findByTestId('resend-voice-audio');
      const original = asks()[0][1].input;
      expect(store.records.get(original.requestId)?.sendText).toBe('typed first\nspoken second');
      current.value = 'new reply';
      rerender(quoted ? { author: 'Neo', text: 'New source', anchor: 'new-source' } : undefined);
      hubRequest.mockImplementation(defaultHub);
      fireEvent.click(screen.getByTestId('resend-voice-audio'));
      await waitFor(() => expect(store.records.size).toBe(0));
      expect(asks()).toHaveLength(2);
      expect(asks()[1][1].input).toEqual(original);
      expect(current.value).toBe('new reply');
      if (quoted) {
        expect(screen.getByRole('region', { name: /^Replying to/ }).textContent).toContain(
          'New source'
        );
      } else {
        expect(screen.queryByRole('region', { name: /^Replying to/ })).toBeNull();
      }
      expect(onDraft).not.toHaveBeenCalledWith('');
    }
  );

  it.each(['quote', 'unmount'])(
    'keeps the typed draft after %s during an accepted voice request',
    async (change) => {
      let accept: () => void = () => {};
      hubRequest.mockImplementation(async (method: string, payload?: unknown) => {
        if (method !== 'operation.invoke') return defaultHub(method, payload);
        const { input } = payload as { input: IntakeInput };
        return new Promise((resolve) => {
          accept = () =>
            resolve({
              ok: true,
              requestId: input.requestId,
              messageId: input.requestId,
              created: true,
            });
        });
      });
      const { current, onDraft, rerender, unmount } = renderComposer();
      await awaitRecordingComposer();
      fireEvent.click(sendControl());
      await waitFor(() => expect(asks()).toHaveLength(1));
      expect(asks()[0][1].input.content).toBe('typed first\nspoken second');
      if (change === 'quote') {
        rerender({ author: 'Neo', text: 'Selected while sending', anchor: 'new-source' });
      } else {
        unmount();
      }
      accept();
      await waitFor(() => expect(store.records.size).toBe(0));
      expect(asks()).toHaveLength(1);
      expect(current.value).toBe('typed first');
      if (change === 'quote') {
        expect(screen.getByRole('region', { name: /^Replying to/ }).textContent).toContain(
          'Selected while sending'
        );
      }
      expect(onDraft).not.toHaveBeenCalledWith('');
    }
  );

  it('Stop keeps staged attachments and the transcript in the draft without sending', async () => {
    attachmentFiles.current = [{ id: 'f1', kind: 'text', name: 'notes.txt', text: 'hi' }];
    const { onTranscript, onError } = renderComposer();
    await waitFor(() => expect(stopControl().disabled).toBe(false));
    fireEvent.click(stopControl());
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith('spoken second'));
    expect(asks()).toHaveLength(0);
    expect(reportedErrors(onError)).toEqual([]);
  });

  it('persists the typed draft at record creation, before transcription finishes', async () => {
    let releaseTranscribe: (value: Record<string, unknown>) => void = () => {};
    hubRequest.mockImplementation(async (method: string) => {
      if (method === 'voice.transcribe')
        return new Promise((resolve) => {
          releaseTranscribe = resolve;
        });
      if (method === 'operation.invoke')
        return { ok: true, requestId: 'rec-1', messageId: 'rec-1', created: true };
      throw new Error(`No handler for method: ${method}`);
    });
    renderComposer();

    await awaitRecordingComposer();
    fireEvent.click(sendControl());

    await waitFor(() => expect(store.records.size).toBe(1));
    const record = [...store.records.values()][0];
    expect(record?.intent).toBe('send');
    expect(record?.sendDraft).toBe('typed first');
    expect(record?.sendText).toBeUndefined();
    expect(asks()).toHaveLength(0);

    releaseTranscribe({ text: 'spoken second' });
    await waitFor(() => expect(asks()).toHaveLength(1));
    expect(asks()[0]?.[1].input.content).toBe('typed first\nspoken second');
  });

  it('sends the typed draft plus the transcript under the durable record id', async () => {
    const { onSend, onDraft, onError } = renderComposer();

    await awaitRecordingComposer();
    fireEvent.click(sendControl());

    await waitFor(() => expect(asks()).toHaveLength(1));
    const requestId = asks()[0]?.[1].input.requestId;
    expect(requestId).toBeTruthy();
    expect(asks()[0]?.[1].input).toEqual({
      sessionId: 'neo-1',
      requestId,
      content: 'typed first\nspoken second',
    });
    expect(hubRequest.mock.calls.map(([method]) => method)).not.toContain('neo.message.send');
    expect(onSend).not.toHaveBeenCalled();
    expect(store.records.size).toBe(0);
    await waitFor(() => expect(onDraft).toHaveBeenCalledWith(''));
    expect(reportedErrors(onError)).toEqual([]);
  });

  it('persists the send payload before the first attempt so a retry is identical', async () => {
    renderComposer();
    await awaitRecordingComposer();
    fireEvent.click(sendControl());

    await waitFor(() => expect(asks()).toHaveLength(1));
    const persisted = store.puts.find((entry) => entry.sendText !== undefined);
    expect(persisted?.sendText).toBe('typed first\nspoken second');
    expect(persisted?.intent).toBe('send');
  });

  it('parks the transcript, then removes the record, on an explicit refusal', async () => {
    hubRequest.mockImplementation(async (method: string) => {
      if (method === 'operation.invoke')
        return { ok: false, reason: 'Open a Neo conversation before sending.' };
      if (method === 'voice.transcribe') return { text: 'spoken second' };
      if (method === 'voice.transcribe.cancel') return { ok: true };
      throw new Error(`No handler for method: ${method}`);
    });
    const { onError, onDraft } = renderComposer();

    await awaitRecordingComposer();
    fireEvent.click(sendControl());

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith('Open a Neo conversation before sending.')
    );
    expect(parked.entries).toEqual([
      { sessionId: 'neo-1', text: 'typed first\nspoken second', id: expect.any(String) },
    ]);
    await waitFor(() => expect(store.records.size).toBe(0));
    expect(onDraft).not.toHaveBeenCalledWith('');
  });

  it('retains the recording and parks nothing when the receipt cannot be read', async () => {
    hubRequest.mockImplementation(async (method: string) => {
      if (method === 'operation.invoke') return { ok: true, requestId: 'someone-else' };
      if (method === 'voice.transcribe') return { text: 'spoken second' };
      if (method === 'voice.transcribe.cancel') return { ok: true };
      throw new Error(`No handler for method: ${method}`);
    });
    const { onError } = renderComposer();

    await awaitRecordingComposer();
    fireEvent.click(sendControl());

    await waitFor(() => expect(reportedErrors(onError)).toHaveLength(1));
    expect(parked.entries).toEqual([]);
    expect(store.records.size).toBe(1);
  });

  it('retains the recording when parking the transcript is not durable', async () => {
    parked.fail = true;
    hubRequest.mockImplementation(async (method: string) => {
      if (method === 'operation.invoke') return { ok: false, reason: 'Session archived.' };
      if (method === 'voice.transcribe') return { text: 'spoken second' };
      if (method === 'voice.transcribe.cancel') return { ok: true };
      throw new Error(`No handler for method: ${method}`);
    });
    renderComposer();

    await awaitRecordingComposer();
    fireEvent.click(sendControl());

    await waitFor(() => expect(store.records.size).toBe(1));
    expect(parked.entries).toEqual([]);
  });

  it('keeps the recording when the send cannot be confirmed', async () => {
    hubRequest.mockImplementation(async (method: string) => {
      if (method === 'operation.invoke') throw new Error('Request timeout: operation.invoke');
      if (method === 'voice.transcribe') return { text: 'spoken second' };
      if (method === 'voice.transcribe.cancel') return { ok: true };
      throw new Error(`No handler for method: ${method}`);
    });
    const { onError } = renderComposer();

    await awaitRecordingComposer();
    fireEvent.click(sendControl());

    await waitFor(() => expect(asks()).toHaveLength(1));
    await waitFor(() => expect(reportedErrors(onError)).toHaveLength(1));
    expect(store.records.size).toBe(1);
  });

  it('Stop stages the transcript as a draft and never sends', async () => {
    const { onSend, onTranscript } = renderComposer();

    fireEvent.click(
      screen.getByRole('button', { name: 'Stop recording and keep the text as a draft' })
    );

    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith('spoken second'));
    expect(asks()).toHaveLength(0);
    expect(onSend).not.toHaveBeenCalled();
    expect(store.records.size).toBe(0);
  });
});

describe('Send during recording captures the whole composition', () => {
  it.each(['plain', 'quote', 'image', 'file', 'quote-image', 'quote-file', 'quote-image-file'])(
    '%s submits once after the held transcript without leaving a draft',
    async (composition) => {
      let release: (value: Record<string, unknown>) => void = () => {};
      hubRequest.mockImplementation(async (method, payload) =>
        method === 'voice.transcribe'
          ? new Promise((resolve) => {
              release = resolve;
            })
          : defaultHub(method, payload)
      );
      if (composition.includes('image'))
        attachmentFiles.current.push({
          id: 'photo1',
          kind: 'image',
          name: 'photo.png',
          image: { data: 'aGk=', media_type: 'image/png' },
        });
      if (composition.includes('file'))
        attachmentFiles.current.push({
          id: 'file1',
          kind: 'text',
          name: 'notes.txt',
          text: 'file words',
        });
      const quote = composition.includes('quote')
        ? {
            author: 'Neo' as const,
            anchor: 'source',
            text: 'quoted words',
            replyTo: { kind: 'message' as const, id: 'source', excerpt: 'quoted words' },
          }
        : undefined;
      const view = renderComposer('typed first', quote);
      await waitFor(() => expect(stopControl().disabled).toBe(false));
      fireEvent.submit(document.querySelector('form')!);
      await waitFor(() =>
        expect(hubRequest.mock.calls.some(([method]) => method === 'voice.transcribe')).toBe(true)
      );
      expect(asks()).toHaveLength(0);
      release({ text: 'spoken second' });
      await waitFor(() => expect(asks()).toHaveLength(1));
      const input = asks()[0][1].input;
      expect(JSON.stringify(input.content)).toContain('typed first\\nspoken second');
      if (composition.includes('quote')) expect(input).toHaveProperty('replyTo', quote?.replyTo);
      if (composition.includes('file'))
        expect(JSON.stringify(input.content)).toContain('file words');
      if (composition.includes('image')) expect(JSON.stringify(input.content)).toContain('aGk=');
      expect(view.onTranscript).not.toHaveBeenCalled();
      expect(view.current.value).toBe('');
    }
  );
});

describe('Send accepted while final transcription is pending', () => {
  it.each(['plain', 'empty', 'attachment', 'reply', 'preview', 'photo'] as const)(
    'sends the completed %s composition once without another tap',
    async (staged) => {
      let release: (value: Record<string, unknown>) => void = () => {};
      hubRequest.mockImplementation(async (method: string, payload?: unknown) => {
        if (method === 'voice.transcribe')
          return new Promise((resolve) => {
            release = resolve;
          });
        return defaultHub(method, payload);
      });
      if (staged === 'attachment')
        attachmentFiles.current = [
          { id: 'file1', kind: 'text', name: 'notes.txt', text: 'original attachment' },
        ];
      if (staged === 'photo')
        attachmentFiles.current = [
          {
            id: 'photo1',
            kind: 'image',
            name: 'photo.png',
            image: { data: 'aGk=', media_type: 'image/png' },
          },
        ];
      const quote =
        staged === 'reply'
          ? {
              author: 'Neo' as const,
              text: 'quoted words',
              anchor: 'source',
              replyTo: {
                kind: 'message' as const,
                id: 'source',
                author: 'neo' as const,
                excerpt: 'quoted words',
              },
            }
          : undefined;
      const preview =
        staged === 'preview'
          ? {
              artifactId: 'saved',
              snapshot: 'a'.repeat(64),
              displayName: 'Saved',
              state: 'available' as const,
            }
          : undefined;
      const view = renderComposer(staged === 'empty' ? '' : 'typed first', quote, preview);
      await waitFor(() => expect(stopControl().disabled).toBe(false));
      fireEvent.click(stopControl());
      await waitFor(() =>
        expect(hubRequest.mock.calls.some(([method]) => method === 'voice.transcribe')).toBe(true)
      );
      fireEvent.click(buttonNamed('Send message'));
      fireEvent.click(buttonNamed('Send message'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(asks()).toHaveLength(0);
      release({ text: 'spoken second' });
      await waitFor(() => expect(asks()).toHaveLength(1));
      const input = asks()[0][1].input;
      expect(JSON.stringify(input.content)).toContain(
        (staged === 'empty' ? 'spoken second' : 'typed first\nspoken second').replaceAll(
          '\n',
          '\\n'
        )
      );
      if (staged === 'attachment')
        expect(input.content).toBe(
          'typed first\nspoken second\n\n### Attached file: notes.txt\n\n```text\noriginal attachment\n```'
        );
      if (staged === 'reply') expect(input).toHaveProperty('replyTo', quote?.replyTo);
      if (staged === 'preview')
        expect(input.previewContext).toEqual({ artifactId: 'saved', snapshot: 'a'.repeat(64) });
      if (staged === 'photo') expect(JSON.stringify(input.content)).toContain('aGk=');
      expect(view.onTranscript).not.toHaveBeenCalled();
      expect(view.onSend).not.toHaveBeenCalled();
      await waitFor(() => expect(store.records.size).toBe(0));
    }
  );
});

it('keeps a pending Send snapshot when later text or quote changes', async () => {
  let release: (value: Record<string, unknown>) => void = () => {};
  hubRequest.mockImplementation(async (method, payload) =>
    method === 'voice.transcribe'
      ? new Promise((resolve) => {
          release = resolve;
        })
      : defaultHub(method, payload)
  );
  const view = renderComposer('accepted words');
  await waitFor(() => expect(stopControl().disabled).toBe(false));
  fireEvent.click(stopControl());
  await waitFor(() =>
    expect(hubRequest.mock.calls.some(([method]) => method === 'voice.transcribe')).toBe(true)
  );
  fireEvent.click(buttonNamed('Send message'));
  await waitFor(() => expect([...store.records.values()][0]?.intent).toBe('send'));
  view.current.value = 'later words';
  view.rerender({ author: 'Neo', anchor: 'later', text: 'later quote' });
  release({ text: 'final words' });
  await waitFor(() => expect(asks()).toHaveLength(1));
  expect(asks()[0][1].input.content).toBe('accepted words\nfinal words');
  expect(view.current.value).toBe('later words');
  expect(view.onCancelQuote).not.toHaveBeenCalled();
});

it('keeps typed text and reports an ASR failure after a pending Send tap', async () => {
  let reject: (cause: Error) => void = () => {};
  hubRequest.mockImplementation(async (method, payload) =>
    method === 'voice.transcribe'
      ? new Promise((_resolve, refuse) => {
          reject = refuse;
        })
      : defaultHub(method, payload)
  );
  const view = renderComposer('keep typed words');
  await waitFor(() => expect(stopControl().disabled).toBe(false));
  fireEvent.click(stopControl());
  await waitFor(() =>
    expect(hubRequest.mock.calls.some(([method]) => method === 'voice.transcribe')).toBe(true)
  );
  fireEvent.click(buttonNamed('Send message'));
  await waitFor(() => expect([...store.records.values()][0]?.intent).toBe('send'));
  reject(new Error('Voice transcription failed with HTTP 401'));
  await waitFor(() => expect(reportedErrors(view.onError).length).toBeGreaterThan(0));
  expect(asks()).toHaveLength(0);
  expect(view.current.value).toBe('keep typed words');
  expect(view.onTranscript).not.toHaveBeenCalled();
});

it('keeps the audio and reports a failed durable pending Send upgrade', async () => {
  let release: (value: Record<string, unknown>) => void = () => {};
  hubRequest.mockImplementation(async (method, payload) =>
    method === 'voice.transcribe'
      ? new Promise((resolve) => {
          release = resolve;
        })
      : defaultHub(method, payload)
  );
  const view = renderComposer('keep these words');
  await waitFor(() => expect(stopControl().disabled).toBe(false));
  fireEvent.click(stopControl());
  await waitFor(() =>
    expect(hubRequest.mock.calls.some(([method]) => method === 'voice.transcribe')).toBe(true)
  );
  store.failUpgrade = true;
  fireEvent.click(buttonNamed('Send message'));
  release({ text: 'final words' });
  await waitFor(() =>
    expect(
      reportedErrors(view.onError).some((text) => text.includes('Could not save the send request'))
    ).toBe(true)
  );
  expect(asks()).toHaveLength(0);
  expect(store.records.size).toBe(1);
  expect(view.current.value).toBe('keep these words');
});

it.each([false, true])(
  'tray retry preserves the accepted full composition before sendText exists (Preview: %s)',
  async (bound) => {
    voice.recording = false;
    const quote: NeoQuote = {
      author: 'Neo',
      text: 'accepted quote',
      anchor: 'accepted-source',
      replyTo: { kind: 'message', id: 'accepted-source', author: 'neo', excerpt: 'accepted quote' },
    };
    const preview: NeoPreviewReference = {
      artifactId: 'accepted-preview',
      snapshot: 'a'.repeat(64),
      displayName: 'Accepted Preview',
      state: 'available',
    };
    const context = {
      suffix: '### Attached file: accepted.txt\n\n```text\naccepted file words\n```',
      attachmentIds: ['accepted-file', 'accepted-photo'],
      images: [{ data: 'aGk=', media_type: 'image/png' }],
      quote,
    };
    store.records.set('retry-context', {
      id: 'retry-context',
      sessionId: 'neo-1',
      audioBase64: 'aGk=',
      mimeType: 'audio/wav',
      peakLevel: 0.5,
      createdAt: Date.now(),
      intent: 'send',
      sendDraft: 'accepted typed words',
      sendContext: context,
      ...(bound ? { previewContext: preview } : {}),
    });
    attachmentFiles.current = [
      { id: 'accepted-file', kind: 'text', name: 'accepted.txt', text: 'accepted file words' },
    ];
    const view = renderComposer(
      'newer draft',
      { author: 'Neo', text: 'newer quote', anchor: 'newer-source' },
      bound ? { ...preview, artifactId: 'newer-preview' } : undefined
    );
    fireEvent.click(await screen.findByTestId('resend-voice-audio'));
    await waitFor(() => expect(asks()).toHaveLength(1));
    const input = asks()[0][1].input;
    expect(input.requestId).toBe('retry-context');
    expect(input.content).toEqual([
      { type: 'text', text: 'accepted typed words\nspoken second\n\n' + context.suffix },
      { type: 'image', source: { type: 'base64', data: 'aGk=', media_type: 'image/png' } },
    ]);
    expect(input).toHaveProperty('replyTo', quote.replyTo);
    if (bound)
      expect(input.previewContext).toEqual({
        artifactId: preview.artifactId,
        snapshot: preview.snapshot,
      });
    expect(store.puts[0].sendContext).toEqual(context);
    await waitFor(() => expect(store.records.size).toBe(0));
    expect(view.current.value).toBe('newer draft');
    expect(view.onCancelQuote).not.toHaveBeenCalled();
  }
);
