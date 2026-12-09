// @ts-nocheck
import { signal } from '@preact/signals';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockAgentWorking = signal(false);

const draft = signal('');
const recorderState = { isRecording: true, cursor: null };
const voiceStop = vi.fn(async () => {
  recorderState.isRecording = false;
  return { audioBase64: 'aGk=', mimeType: 'audio/wav' };
});
const voiceCancel = vi.fn(async () => {
  recorderState.isRecording = false;
});
const transcribeRequest = vi.fn(async () => ({ text: 'hello world' }));
const hubRequest = vi.fn(async (method: string, ...rest: unknown[]) => {
  if (method === 'voice.transcribe') return transcribeRequest(method, ...rest);
  return {};
});

vi.mock('../../lib/state.ts', () => ({
  globalSettings: {
    value: { voice: { enabled: true, endpoint: 'https://asr.example.com/v1', model: 'whisper-1' } },
  },
  connectionState: { value: 'connected', subscribe: () => () => {} },
  get isAgentWorking() {
    return {
      get value() {
        return mockAgentWorking.value;
      },
    };
  },
}));

vi.mock('../../lib/toast.ts', () => ({
  toast: { error: vi.fn(), info: vi.fn() },
}));

vi.mock('../../hooks', () => ({
  isVoiceRecordingSupported: () => true,
  useVoiceRecorder: () => ({
    get isRecording() {
      return recorderState.isRecording;
    },
    get recordingCursor() {
      return recorderState.cursor;
    },
    get recordingSessionId() {
      return recorderState.cursor ? 's1' : null;
    },
    isStarting: false,
    durationLimitHit: false,
    start: vi.fn(async () => {
      recorderState.isRecording = true;
    }),
    stop: voiceStop,
    cancel: voiceCancel,
    setRecordingCursor: vi.fn(),
    getLevel: () => 0,
  }),
  useInputDraft: () => ({
    content: draft.value,
    setContent: (v: string) => {
      draft.value = v;
    },
    clear: () => {
      draft.value = '';
    },
    clearSubmitted: async (sessionId, expected) => {
      if (!expected.trim()) return;
      if (draft.value === expected) draft.value = '';
      await connectionManager.getHubIfConnected()?.request('session.clearInputDraftIf', {
        sessionId,
        expected,
      });
    },
    holdDraftAdoption: async (fn: () => Promise<unknown>) => fn(),
  }),
  useModelSwitcher: () => ({
    currentModel: 'mock-model',
    currentModelInfo: null,
    availableModels: [],
    switching: false,
    loading: false,
    switchModel: vi.fn(async () => {}),
  }),
  useModal: () => ({ isOpen: false, toggle: vi.fn(), close: vi.fn() }),
  useCommandAutocomplete: () => ({
    showAutocomplete: false,
    filteredCommands: [],
    selectedIndex: 0,
    handleSelect: vi.fn(),
    close: vi.fn(),
    handleKeyDown: vi.fn(() => false),
  }),
  useReferenceAutocomplete: () => ({
    showAutocomplete: false,
    results: [],
    selectedIndex: 0,
    searchQuery: '',
    handleSelect: vi.fn(),
    close: vi.fn(),
    handleKeyDown: vi.fn(() => false),
  }),
  useFileAttachments: () => ({
    attachments: [],
    fileInputRef: { current: null },
    handleFileSelect: vi.fn(),
    handleFileDrop: vi.fn(async () => {}),
    handleRemove: vi.fn(),
    clear: vi.fn(),
    restore: vi.fn(),
    openFilePicker: vi.fn(),
    getImagesForSend: vi.fn(() => undefined),
    handlePaste: vi.fn(),
  }),
  useInterrupt: () => ({ interrupting: false, handleInterrupt: vi.fn(async () => {}) }),
}));

vi.mock('../../lib/connection-manager', () => ({
  connectionManager: {
    getHubIfConnected: vi.fn(() => ({ request: hubRequest, onEvent: vi.fn(() => vi.fn()) })),
  },
}));

const enqueueTranscript = vi.hoisted(() => vi.fn());
const isPermanentAppendRefusal = vi.hoisted(() => vi.fn(() => false));
const removePendingTranscript = vi.hoisted(() => vi.fn());
vi.mock('../../lib/voice/voice-live-stream.ts', async () => {
  const { signal: liveSignal } = await import('@preact/signals');
  const liveStreamMock = {
    text: liveSignal(''),
    push: () => {},
    finish: vi.fn(async () => null),
    cancel: vi.fn(async () => {}),
  };
  return {
    liveStreamMock,
    VoiceLiveStream: vi.fn(function () {
      return liveStreamMock;
    }),
  };
});

vi.mock('../../lib/voice/voice-transcript-outbox.ts', () => ({
  enqueueTranscript,
  isPermanentAppendRefusal,
  removePendingTranscript,
}));

const putVoiceRecord = vi.hoisted(() => vi.fn(async () => true));
const deleteVoiceRecord = vi.hoisted(() => vi.fn(async () => true));
const listVoiceRecords = vi.hoisted(() => vi.fn(async () => []));
vi.mock('../../lib/voice/voice-audio-store.ts', () => ({
  appendVoiceCaptureBlock: async () => true,
  deleteVoiceCapture: async () => true,
  listVoiceCaptureBlocks: async () => [],
  putVoiceRecord,
  deleteVoiceRecord,
  listVoiceRecords,
}));

import { connectionManager } from '../../lib/connection-manager.ts';
import { toast } from '../../lib/toast.ts';
import { liveStreamMock } from '../../lib/voice/voice-live-stream.ts';
import MessageInput from '../MessageInput';

describe('MessageInput — recording UI', () => {
  beforeEach(() => {
    cleanup();
    mockAgentWorking.value = false;
    draft.value = '';
    recorderState.isRecording = true;
    recorderState.cursor = null;
    voiceStop.mockClear();
    voiceCancel.mockClear();
    transcribeRequest.mockClear();
    hubRequest.mockReset().mockImplementation(async (method: string, ...rest: unknown[]) => {
      if (method === 'voice.transcribe') return transcribeRequest(method, ...rest);
      return {};
    });
    enqueueTranscript.mockReset().mockReturnValue(true);
    removePendingTranscript.mockClear();
    putVoiceRecord.mockReset().mockImplementation(async () => true);
    deleteVoiceRecord.mockReset().mockImplementation(async () => true);
    listVoiceRecords.mockReset().mockImplementation(async () => []);
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.info).mockClear();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0)
    );
    vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
    vi.mocked(connectionManager.getHubIfConnected)
      .mockReset()
      .mockImplementation(() => ({ request: hubRequest, onEvent: vi.fn(() => vi.fn()) }));
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    });
  });

  it('reports the four-minute capture limit when recording stops', async () => {
    voiceStop.mockResolvedValueOnce({
      audioBase64: 'aGk=',
      mimeType: 'audio/wav',
      hitDurationLimit: true,
    });
    render(<MessageInput sessionId="s1" onSend={vi.fn(async () => true)} />);
    fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        'Voice recording stopped at 4 minutes — transcribing…'
      )
    );
  });

  afterEach(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    vi.unstubAllGlobals();
  });

  it('shows the waveform body with Cancel, Stop and Send while recording', () => {
    const { container } = render(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    expect(container.querySelector('[data-testid="voice-recording-panel"]')).toBeTruthy();
    expect(container.querySelector('textarea')).toBeNull();

    expect(screen.getByLabelText('Cancel recording')).toBeTruthy();
    expect(screen.getByLabelText('Stop recording and transcribe')).toBeTruthy();
    expect(screen.getByLabelText('Stop, transcribe and send')).toBeTruthy();
    expect(screen.queryByTestId('send-button')).toBeNull();
  });

  it('shows the draft read-only above the waveform and restores it untouched when recording ends', () => {
    draft.value = 'Fictional draft about lunch';
    const { container, rerender } = render(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    expect(container.querySelector('textarea')).toBeNull();
    const shown = screen.getByTestId('voice-recording-draft');
    expect(shown.textContent).toBe('Fictional draft about lunch');
    expect(shown.getAttribute('aria-readonly')).toBe('true');
    expect(shown.tabIndex).toBe(0);
    expect(screen.getByTestId('voice-recording-panel')).toBeTruthy();

    recorderState.isRecording = false;
    rerender(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    expect(screen.queryByTestId('voice-recording-draft')).toBeNull();
    expect(container.querySelector('textarea')?.value).toBe('Fictional draft about lunch');
    expect(draft.value).toBe('Fictional draft about lunch');
  });

  it('focuses the draft after recording on desktop but leaves the touch keyboard closed', () => {
    draft.value = 'Fictional draft about lunch';
    const { container, rerender } = render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
    recorderState.isRecording = false;
    rerender(<MessageInput sessionId="s1" onSend={vi.fn()} />);
    expect(document.activeElement).toBe(container.querySelector('textarea'));

    window.matchMedia = vi.fn().mockReturnValue({ matches: true });
    recorderState.isRecording = true;
    rerender(<MessageInput sessionId="s1" onSend={vi.fn()} />);
    recorderState.isRecording = false;
    rerender(<MessageInput sessionId="s1" onSend={vi.fn()} />);
    expect(document.activeElement).not.toBe(container.querySelector('textarea'));
  });

  it('puts the caret after a restored draft so dictation appends to it', () => {
    recorderState.isRecording = false;
    draft.value = 'Fictional draft about lunch';
    const { container } = render(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    expect(container.querySelector('textarea')?.selectionStart).toBe(
      'Fictional draft about lunch'.length
    );
  });

  it('restores the editor and locks the mic while transcribing', async () => {
    recorderState.isRecording = false;
    draft.value = 'Fictional draft about lunch';
    const { container, rerender } = render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
    const idleHeight = container.querySelector('textarea')?.style.height;

    recorderState.isRecording = true;
    rerender(<MessageInput sessionId="s1" onSend={vi.fn()} />);
    expect(screen.getByTestId('voice-recording-draft').style.height).toBe(idleHeight);
    expect(screen.queryByTestId('voice-transcribing-placeholder')).toBeNull();

    let finish: (value: { text: string }) => void = () => {};
    transcribeRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Stop recording and transcribe' }));
    await screen.findByTestId('voice-transcribing');
    expect(screen.queryByTestId('voice-recording-panel')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start voice input' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Transcribing' }).disabled).toBe(
      true
    );
    expect(container.querySelector('textarea')?.value).toBe('Fictional draft about lunch');
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    finish({ text: 'hello world' });
    await screen.findByRole('button', { name: 'Start voice input' });
    expect(screen.queryByTestId('voice-transcribing')).toBeNull();
  });

  it('cancels a transcription and drops its late transcript', async () => {
    draft.value = 'Fictional draft about lunch';
    let finish: (value: { text: string }) => void = () => {};
    transcribeRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop recording and transcribe' }));
    await screen.findByTestId('voice-transcribing');
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel transcription' }));
    await screen.findByRole('button', { name: 'Start voice input' });
    expect(screen.queryByTestId('voice-transcribing')).toBeNull();
    expect(hubRequest).toHaveBeenCalledWith('voice.transcribe.cancel', {
      transcriptionId: expect.any(String),
    });
    await act(async () => {
      finish({ text: 'late words' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(draft.value).toBe('Fictional draft about lunch');
  });

  it('shows live text at the cursor while recording and keeps the streamed transcript', async () => {
    recorderState.isRecording = false;
    liveStreamMock.text.value = '';
    liveStreamMock.finish.mockResolvedValueOnce({ text: 'hello world' });
    draft.value = 'Deploy to staging tonight';
    const { rerender } = render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start voice input' }));
    await waitFor(() => expect(recorderState.isRecording).toBe(true));
    rerender(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    act(() => {
      liveStreamMock.text.value = 'hello';
    });
    expect(screen.getByTestId('voice-interim-text').textContent).toBe('hello');
    expect(screen.getByTestId('voice-recording-draft').textContent).toContain(
      'Deploy to staging tonight'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Stop recording and transcribe' }));
    await waitFor(() => expect(draft.value).toBe('Deploy to staging tonight hello world'));
    expect(liveStreamMock.finish).toHaveBeenCalledTimes(1);
    expect(transcribeRequest).not.toHaveBeenCalled();
  });

  it('cancels the live stream when the recording is cancelled', async () => {
    liveStreamMock.cancel.mockClear();
    recorderState.isRecording = false;
    const { rerender } = render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start voice input' }));
    await waitFor(() => expect(recorderState.isRecording).toBe(true));
    rerender(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel recording' }));

    expect(liveStreamMock.cancel).toHaveBeenCalledTimes(1);
    expect(voiceCancel).toHaveBeenCalled();
  });

  it('leaves the caret right after a transcript that replaced the selection', async () => {
    draft.value = 'Deploy to staging tonight';
    recorderState.cursor = { start: 10, end: 17 };
    voiceStop.mockImplementationOnce(async () => {
      recorderState.isRecording = false;
      return { audioBase64: 'aGk=', mimeType: 'audio/wav', peakLevel: 0.5 };
    });
    const { container } = render(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Stop recording and transcribe' }));

    await waitFor(() => expect(draft.value).toBe('Deploy to hello world tonight'));
    await waitFor(() =>
      expect(container.querySelector('textarea')?.selectionStart).toBe(
        'Deploy to hello world'.length
      )
    );
  });

  it('marks the selected text the transcript will replace', () => {
    draft.value = 'Deploy to staging tonight';
    recorderState.cursor = { start: 10, end: 17 };
    render(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    expect(screen.getByTestId('voice-recording-selection').textContent).toBe('staging');
    expect(screen.getByTestId('voice-recording-draft').textContent).toBe(
      'Deploy to staging tonight'
    );
  });

  it('shows only the waveform when there is no draft', () => {
    draft.value = '';
    render(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    expect(screen.queryByTestId('voice-recording-draft')).toBeNull();
    expect(screen.getByTestId('voice-recording-panel')).toBeTruthy();
  });

  it('Send stops, transcribes and auto-submits the transcript', async () => {
    const onSend = vi.fn(async () => {});
    const { container } = render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));

    await waitFor(() => expect(voiceStop).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello world', undefined, 'immediate'));
  });

  it('sends the stopped recording with its captured draft and locks the mic until then', async () => {
    let release;
    transcribeRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    let delivered: (value: boolean) => void = () => {};
    const onSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          delivered = resolve;
        })
    );
    draft.value = 'First draft';
    recorderState.cursor = { start: 11, end: 11 };
    const view = render(<MessageInput sessionId="s1" onSend={onSend} />);
    fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledOnce());
    const draftEditor = view.container.querySelector('textarea');
    expect(screen.getByRole('button', { name: 'Send message' }).disabled).toBe(true);
    fireEvent.keyDown(draftEditor, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.input(draftEditor, { target: { value: 'New draft' } });
    expect(screen.queryByRole('button', { name: 'Start voice input' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Transcribing' }).disabled).toBe(
      true
    );

    release({ text: 'first transcript' });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend).toHaveBeenCalledWith('First draft first transcript', undefined, 'immediate');
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel transcription' }).disabled
      ).toBe(true)
    );
    delivered(true);
    await screen.findByRole('button', { name: 'Start voice input' });
    expect(draft.value).toBe('New draft');
  });

  it('delivers the transcript as a sent message (send) when the composer unmounts mid-transcription', async () => {
    let resolveTranscribe!: (value: { text: string }) => void;
    transcribeRequest.mockReturnValueOnce(
      new Promise<{ text: string }>((resolve) => {
        resolveTranscribe = resolve;
      })
    );

    const onSend = vi.fn(async () => true);
    draft.value = 'note:';
    const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveTranscribe({ text: 'hello world' });

    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith('hello world note:', undefined, 'immediate')
    );
    await waitFor(() => {
      const clearCall = hubRequest.mock.calls.find(([m]) => m === 'session.clearInputDraftIf');
      expect(clearCall).toBeTruthy();
      expect(clearCall[1]).toEqual({ sessionId: 's1', expected: 'note:' });
    });
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Voice transcript sent'));
  });

  it('retains the transcript in the pending draft instead of sending when the composer is at the character limit', async () => {
    let resolveTranscribe!: (value: { text: string }) => void;
    transcribeRequest.mockReturnValueOnce(
      new Promise<{ text: string }>((resolve) => {
        resolveTranscribe = resolve;
      })
    );

    const onSend = vi.fn(async () => true);
    draft.value = 'x'.repeat(100_000);
    const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveTranscribe({ text: 'hello world' });

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        'Composer draft is full — voice transcript saved to the session draft'
      )
    );
    const stageCall = hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft');
    expect(stageCall).toBeTruthy();
    expect(stageCall[1]).toEqual(expect.objectContaining({ sessionId: 's1', text: 'hello world' }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('stages the transcript (stay) into the pending draft field when the composer unmounts mid-transcription', async () => {
    let resolveTranscribe!: (value: { text: string }) => void;
    transcribeRequest.mockReturnValueOnce(
      new Promise<{ text: string }>((resolve) => {
        resolveTranscribe = resolve;
      })
    );

    const onSend = vi.fn(async () => {});
    const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop recording and transcribe'));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveTranscribe({ text: 'hello world' });

    await waitFor(() => {
      const stageCall = hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft');
      expect(stageCall).toBeTruthy();
      expect(stageCall[1]).toEqual(
        expect.objectContaining({ sessionId: 's1', text: 'hello world' })
      );
    });
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith('Voice transcript saved to the session draft')
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it('parks the transcript in the durable outbox when staging needs a dead socket', async () => {
    let resolveTranscribe!: (value: { text: string }) => void;
    transcribeRequest.mockReturnValueOnce(
      new Promise<{ text: string }>((resolve) => {
        resolveTranscribe = resolve;
      })
    );

    const onSend = vi.fn(async () => true);
    const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop recording and transcribe'));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    vi.mocked(connectionManager.getHubIfConnected).mockReturnValue(null);
    resolveTranscribe({ text: 'hello world' });

    await waitFor(() =>
      expect(enqueueTranscript).toHaveBeenCalledWith('s1', 'hello world', expect.any(String))
    );
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        'Voice transcript saved — will be delivered when reconnected'
      )
    );
    expect(hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft')).toBeFalsy();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('warns honestly when the outbox could only keep the transcript in memory', async () => {
    let resolveTranscribe!: (value: { text: string }) => void;
    transcribeRequest.mockReturnValueOnce(
      new Promise<{ text: string }>((resolve) => {
        resolveTranscribe = resolve;
      })
    );
    enqueueTranscript.mockReturnValue(false);

    const onSend = vi.fn(async () => true);
    const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop recording and transcribe'));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    vi.mocked(connectionManager.getHubIfConnected).mockReturnValue(null);
    resolveTranscribe({ text: 'hello world' });

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        'Voice transcript kept in this tab — reconnect before closing it'
      )
    );
  });

  it('enqueues an AMBIGUOUS staging timeout (append may have committed) even while reconnected', async () => {
    let resolveTranscribe!: (value: { text: string }) => void;
    transcribeRequest.mockReturnValueOnce(
      new Promise<{ text: string }>((resolve) => {
        resolveTranscribe = resolve;
      })
    );

    const onSend = vi.fn(async () => true);
    const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop recording and transcribe'));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    hubRequest.mockImplementation(async (method: string) => {
      if (method === 'voice.transcribe') return transcribeRequest(method);
      throw new Error('Request timeout: session.appendVoiceDraft (10000ms)');
    });
    resolveTranscribe({ text: 'hello world' });

    await waitFor(() =>
      expect(enqueueTranscript).toHaveBeenCalledWith('s1', 'hello world', expect.any(String))
    );
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        'Voice transcript saved — will be delivered when reconnected'
      )
    );
  });

  it('surfaces a failure toast (not a false "sent") when the unmounted delivery fails', async () => {
    let resolveTranscribe!: (value: { text: string }) => void;
    transcribeRequest.mockReturnValueOnce(
      new Promise<{ text: string }>((resolve) => {
        resolveTranscribe = resolve;
      })
    );
    const onSend = vi.fn(async () => {
      throw new Error('boom');
    });
    const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveTranscribe({ text: 'hello world' });

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        'Voice send failed — transcript saved to the session draft'
      )
    );
    const stageCall = hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft');
    expect(stageCall).toBeTruthy();
    expect(stageCall[1]).toEqual(expect.objectContaining({ sessionId: 's1', text: 'hello world' }));
    const clearCall = hubRequest.mock.calls.find(([m]) => m === 'session.clearInputDraftIf');
    expect(clearCall).toBeFalsy();
  });

  it('still delivers through the captured onSend when the hub is disconnected', async () => {
    let resolveTranscribe!: (value: { text: string }) => void;
    transcribeRequest.mockReturnValueOnce(
      new Promise<{ text: string }>((resolve) => {
        resolveTranscribe = resolve;
      })
    );

    const onSend = vi.fn(async () => true);
    const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    vi.mocked(connectionManager.getHubIfConnected).mockReturnValue(null);
    resolveTranscribe({ text: 'hello world' });

    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello world', undefined, 'immediate'));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Voice transcript sent'));
    expect(hubRequest.mock.calls.find(([m]) => m === 'session.clearInputDraftIf')).toBeFalsy();
  });

  it('Cancel discards the recording without transcribing', async () => {
    const onSend = vi.fn(async () => {});
    render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Cancel recording'));

    await waitFor(() => expect(voiceCancel).toHaveBeenCalledTimes(1));
    expect(voiceStop).not.toHaveBeenCalled();
    expect(transcribeRequest).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('agent running: Queue + Steer replace Send, and no agent stop button appears', () => {
    mockAgentWorking.value = true;
    render(<MessageInput sessionId="s1" onSend={vi.fn()} />);

    expect(screen.getByLabelText('Stop recording and transcribe')).toBeTruthy();
    expect(screen.getByLabelText('Stop, transcribe and queue')).toBeTruthy();
    expect(screen.getByLabelText('Stop, transcribe and steer')).toBeTruthy();
    expect(screen.queryByLabelText('Stop, transcribe and send')).toBeNull();
    expect(screen.queryByLabelText('Stop generation')).toBeNull();
  });

  it('Queue stops, transcribes and defers the transcript to the next turn', async () => {
    mockAgentWorking.value = true;
    const onSend = vi.fn(async () => {});
    render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop, transcribe and queue'));

    await waitFor(() => expect(voiceStop).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello world', undefined, 'defer'));
  });

  it('composers without deferred delivery hide Queue (voice and typed), keeping Steer', () => {
    mockAgentWorking.value = true;
    render(<MessageInput sessionId="s1" onSend={vi.fn()} supportsQueueDelivery={false} />);

    expect(screen.queryByLabelText('Stop, transcribe and queue')).toBeNull();
    expect(screen.getByLabelText('Stop, transcribe and steer')).toBeTruthy();
    expect(screen.queryByTestId('queue-button')).toBeNull();
  });

  it('whitespace-only transcripts show the no-speech toast and do not send', async () => {
    transcribeRequest.mockResolvedValueOnce({ text: '  \n ' });
    const onSend = vi.fn(async () => {});
    render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));

    await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith('No speech detected in that recording')
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(draft.value).toBe('');
    expect(deleteVoiceRecord).toHaveBeenCalledWith(expect.any(String));
  });

  it('consumes the record after a successful insert even when durable persistence failed', async () => {
    putVoiceRecord.mockResolvedValue(false);
    const onSend = vi.fn(async () => {});
    render(<MessageInput sessionId="s1" onSend={onSend} />);

    fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));

    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello world', undefined, 'immediate'));
    expect(deleteVoiceRecord).toHaveBeenCalledWith(expect.any(String));
  });

  describe('stop-and-transcribe outcome branches', () => {
    it('hands the recording to the reconnect outbox when the hub is disconnected at stop', async () => {
      vi.mocked(connectionManager.getHubIfConnected).mockReturnValue(null);
      const onSend = vi.fn(async () => true);
      render(<MessageInput sessionId="s1" onSend={onSend} />);

      fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));

      await waitFor(() => expect(voiceStop).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(putVoiceRecord).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 's1', audioBase64: 'aGk=' })
        )
      );
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          'Voice recording saved — transcript will be restored to the draft when reconnected'
        )
      );
      expect(transcribeRequest).not.toHaveBeenCalled();
      expect(voiceCancel).not.toHaveBeenCalled();
      expect(deleteVoiceRecord).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(enqueueTranscript).not.toHaveBeenCalled();
      expect(hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft')).toBeFalsy();
    });

    it('keeps the recording for resend after transient transcribe failures exhaust retries', async () => {
      for (let i = 0; i < 6; i++)
        transcribeRequest.mockRejectedValueOnce(new Error('ASR unavailable'));
      const onSend = vi.fn(async () => true);
      render(<MessageInput sessionId="s1" onSend={onSend} />);

      vi.useFakeTimers();
      try {
        fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
        await vi.advanceTimersByTimeAsync(140_000);
        expect(transcribeRequest).toHaveBeenCalledTimes(6);
        expect(voiceStop).toHaveBeenCalledTimes(1);
        expect(voiceCancel).not.toHaveBeenCalled();
        expect(putVoiceRecord).toHaveBeenCalledTimes(1);
        expect(deleteVoiceRecord).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith('ASR unavailable'));
        await vi.waitFor(() =>
          expect(toast.info).toHaveBeenCalledWith('Voice recording saved for resend')
        );
        expect(onSend).not.toHaveBeenCalled();
        expect(enqueueTranscript).not.toHaveBeenCalled();
        expect(hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft')).toBeFalsy();
      } finally {
        vi.useRealTimers();
      }
    });

    it('saves silent audio (peakLevel below 0.001) for resend without transcribing', async () => {
      voiceStop.mockResolvedValueOnce({
        audioBase64: 'aGk=',
        mimeType: 'audio/wav',
        peakLevel: 0.0004,
      });
      const onSend = vi.fn(async () => true);
      render(<MessageInput sessionId="s1" onSend={onSend} />);

      fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'No microphone signal detected — recording saved for resend'
        )
      );
      expect(putVoiceRecord).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 's1', audioBase64: 'aGk=', peakLevel: 0.0004 })
      );
      expect(transcribeRequest).not.toHaveBeenCalled();
      expect(voiceCancel).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(enqueueTranscript).not.toHaveBeenCalled();
      expect(draft.value).toBe('');
    });

    it('saves the recording for resend when the session changes during transcription', async () => {
      let resolveTranscribe!: (value: { text: string }) => void;
      transcribeRequest.mockReturnValueOnce(
        new Promise<{ text: string }>((resolve) => {
          resolveTranscribe = resolve;
        })
      );

      const onSend = vi.fn(async () => true);
      const { rerender } = render(<MessageInput sessionId="s1" onSend={onSend} />);

      fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
      await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
      rerender(<MessageInput sessionId="s2" onSend={onSend} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
      resolveTranscribe({ text: 'hello world' });

      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          'Recording target changed — recording saved for resend'
        )
      );
      expect(putVoiceRecord).toHaveBeenCalledTimes(1);
      expect(deleteVoiceRecord).not.toHaveBeenCalled();
      expect(draft.value).toBe('');
      expect(onSend).not.toHaveBeenCalled();
      expect(voiceCancel).not.toHaveBeenCalled();
      expect(hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft')).toBeFalsy();
      expect(enqueueTranscript).not.toHaveBeenCalled();
    });

    it('parks an unmounted send in the durable outbox when draft staging is refused', async () => {
      let resolveTranscribe!: (value: { text: string }) => void;
      transcribeRequest.mockReturnValueOnce(
        new Promise<{ text: string }>((resolve) => {
          resolveTranscribe = resolve;
        })
      );

      const onSend = vi.fn(async () => false);
      const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

      fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
      await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
      unmount();
      await new Promise((resolve) => setTimeout(resolve, 0));
      hubRequest.mockImplementation(async (method: string) => {
        if (method === 'voice.transcribe') return transcribeRequest(method);
        throw new Error('socket closed mid-request');
      });
      resolveTranscribe({ text: 'hello world' });

      await waitFor(() =>
        expect(enqueueTranscript).toHaveBeenCalledWith('s1', 'hello world', expect.any(String))
      );
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          'Voice transcript saved — will be delivered when reconnected'
        )
      );
      const stageCall = hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft');
      expect(stageCall).toBeTruthy();
      const outboxId = enqueueTranscript.mock.calls[0]?.[2];
      expect(outboxId).toEqual(expect.any(String));
      expect(stageCall[1]).toEqual(
        expect.objectContaining({
          sessionId: 's1',
          text: 'hello world',
          dedupId: outboxId,
        })
      );
      expect(hubRequest.mock.calls.find(([m]) => m === 'session.clearInputDraftIf')).toBeFalsy();
      expect(deleteVoiceRecord).toHaveBeenCalledWith(expect.any(String));
    });

    it('keeps an unmounted send only in this tab when the outbox write is not durable', async () => {
      let resolveTranscribe!: (value: { text: string }) => void;
      transcribeRequest.mockReturnValueOnce(
        new Promise<{ text: string }>((resolve) => {
          resolveTranscribe = resolve;
        })
      );
      enqueueTranscript.mockReturnValue(false);

      const onSend = vi.fn(async () => false);
      const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

      fireEvent.click(screen.getByLabelText('Stop, transcribe and send'));
      await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
      unmount();
      await new Promise((resolve) => setTimeout(resolve, 0));
      hubRequest.mockImplementation(async (method: string) => {
        if (method === 'voice.transcribe') return transcribeRequest(method);
        throw new Error('socket closed mid-request');
      });
      resolveTranscribe({ text: 'hello world' });

      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          'Voice transcript kept in this tab — reconnect before closing it'
        )
      );
      expect(enqueueTranscript).toHaveBeenCalledWith('s1', 'hello world', expect.any(String));
      expect(hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft')).toBeTruthy();
      expect(deleteVoiceRecord).not.toHaveBeenCalled();
      expect(removePendingTranscript).toHaveBeenCalledWith(expect.any(String));
    });

    it('keeps the recording for manual resend when draft staging is permanently refused', async () => {
      let resolveTranscribe!: (value: { text: string }) => void;
      transcribeRequest.mockReturnValueOnce(
        new Promise<{ text: string }>((resolve) => {
          resolveTranscribe = resolve;
        })
      );

      const onSend = vi.fn(async () => true);
      const { unmount } = render(<MessageInput sessionId="s1" onSend={onSend} />);

      fireEvent.click(screen.getByLabelText('Stop recording and transcribe'));
      await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
      unmount();
      await new Promise((resolve) => setTimeout(resolve, 0));
      isPermanentAppendRefusal.mockReturnValueOnce(true);
      hubRequest.mockImplementation(async (method: string) => {
        if (method === 'voice.transcribe') return transcribeRequest(method);
        throw new Error('Session not found: s1');
      });
      resolveTranscribe({ text: 'hello world' });

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Voice transcript could not be delivered — recording saved for resend'
        )
      );
      expect(hubRequest.mock.calls.find(([m]) => m === 'session.appendVoiceDraft')).toBeTruthy();
      expect(enqueueTranscript).not.toHaveBeenCalled();
      expect(deleteVoiceRecord).not.toHaveBeenCalled();
    });
  });

  describe('pending audio chip', () => {
    beforeEach(() => {
      recorderState.isRecording = false;
    });

    it('keeps Resend locked while the microphone is recording', async () => {
      recorderState.isRecording = true;
      listVoiceRecords.mockResolvedValue([
        {
          id: 'r1',
          sessionId: 's1',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.5,
          createdAt: Date.now(),
        },
      ]);
      render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('pending-voice-audio-tray')).toBeTruthy());

      const resend = screen.getByLabelText<HTMLButtonElement>('Resend voice recording');
      expect(resend.disabled).toBe(true);
      fireEvent.click(resend);
      expect(transcribeRequest).not.toHaveBeenCalled();
    });

    it('lists pending records for the current session with Resend and Delete', async () => {
      listVoiceRecords.mockResolvedValue([
        {
          id: 'r1',
          sessionId: 's1',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.5,
          createdAt: Date.now(),
        },
        {
          id: 'r2',
          sessionId: 's2',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.5,
          createdAt: Date.now(),
        },
      ]);
      render(<MessageInput sessionId="s1" onSend={vi.fn()} />);

      await waitFor(() => expect(screen.getByTestId('pending-voice-audio-tray')).toBeTruthy());
      expect(screen.getAllByLabelText('Resend voice recording')).toHaveLength(1);
      expect(screen.getAllByLabelText('Delete voice recording')).toHaveLength(1);
    });

    it('Resend re-runs transcription from the persisted record and consumes it on success', async () => {
      listVoiceRecords.mockResolvedValue([
        {
          id: 'r1',
          sessionId: 's1',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.5,
          createdAt: Date.now(),
        },
      ]);
      render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('pending-voice-audio-tray')).toBeTruthy());

      fireEvent.click(screen.getByLabelText('Resend voice recording'));

      await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
      expect(voiceStop).not.toHaveBeenCalled();
      const transcribeCall = hubRequest.mock.calls.find(([m]) => m === 'voice.transcribe');
      expect(transcribeCall[1]).toMatchObject({ audioBase64: 'aGk=' });
      await waitFor(() => expect(draft.value).toBe('hello world'));
      expect(deleteVoiceRecord).toHaveBeenCalledWith('r1');
    });

    it('Resend transcribes a silent saved recording instead of re-rejecting it', async () => {
      listVoiceRecords.mockResolvedValue([
        {
          id: 'r1',
          sessionId: 's1',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.0004,
          createdAt: Date.now(),
        },
      ]);
      render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('pending-voice-audio-tray')).toBeTruthy());

      fireEvent.click(screen.getByLabelText('Resend voice recording'));

      await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(draft.value).toBe('hello world'));
      expect(deleteVoiceRecord).toHaveBeenCalledWith('r1');
    });

    it('Resend keeps the recording when the composer draft cannot hold the transcript', async () => {
      draft.value = 'x'.repeat(100_000);
      listVoiceRecords.mockResolvedValue([
        {
          id: 'r1',
          sessionId: 's1',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.5,
          createdAt: Date.now(),
        },
      ]);
      render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('pending-voice-audio-tray')).toBeTruthy());

      fireEvent.click(screen.getByLabelText('Resend voice recording'));

      await waitFor(() => expect(transcribeRequest).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          'Composer draft is full — recording kept for resend'
        )
      );
      expect(deleteVoiceRecord).not.toHaveBeenCalled();
      expect(draft.value).toBe('x'.repeat(100_000));
    });

    it('Resend keeps the recording when voice configuration refuses transcription', async () => {
      transcribeRequest.mockRejectedValueOnce(new Error('Voice input is disabled'));
      listVoiceRecords.mockResolvedValue([
        {
          id: 'r1',
          sessionId: 's1',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.5,
          createdAt: Date.now(),
        },
      ]);
      render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('pending-voice-audio-tray')).toBeTruthy());

      fireEvent.click(screen.getByLabelText('Resend voice recording'));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Voice input is disabled'));
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith('Voice recording saved for resend')
      );
      expect(deleteVoiceRecord).not.toHaveBeenCalled();
    });

    it('Resend hands the record back to the outbox when disconnected', async () => {
      vi.mocked(connectionManager.getHubIfConnected).mockReturnValue(null);
      listVoiceRecords.mockResolvedValue([
        {
          id: 'r1',
          sessionId: 's1',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.5,
          createdAt: Date.now(),
        },
      ]);
      render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('pending-voice-audio-tray')).toBeTruthy());

      fireEvent.click(screen.getByLabelText('Resend voice recording'));

      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          'Voice recording kept — transcript will be restored to the draft when reconnected'
        )
      );
      expect(transcribeRequest).not.toHaveBeenCalled();
      expect(deleteVoiceRecord).not.toHaveBeenCalled();
    });

    it('locks the microphone while a resend is transcribing', async () => {
      recorderState.isRecording = false;
      let resolveTranscribe!: (value: { text: string }) => void;
      transcribeRequest.mockReturnValueOnce(
        new Promise<{ text: string }>((resolve) => {
          resolveTranscribe = resolve;
        })
      );
      listVoiceRecords.mockResolvedValue([
        {
          id: 'r1',
          sessionId: 's1',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.5,
          createdAt: Date.now(),
        },
      ]);
      render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('pending-voice-audio-tray')).toBeTruthy());

      fireEvent.click(screen.getByLabelText('Resend voice recording'));
      await waitFor(() => expect(transcribeRequest).toHaveBeenCalledOnce());
      expect(screen.queryByLabelText('Start voice input')).toBeNull();
      expect((screen.getByLabelText('Transcribing') as HTMLButtonElement).disabled).toBe(true);

      resolveTranscribe({ text: 'hello world' });
      await waitFor(() => expect(draft.value).toBe('hello world'));
      await waitFor(() => {
        expect((screen.getByLabelText('Start voice input') as HTMLButtonElement).disabled).toBe(
          false
        );
      });
    });

    it('Delete removes the persisted record', async () => {
      listVoiceRecords.mockResolvedValue([
        {
          id: 'r1',
          sessionId: 's1',
          audioBase64: 'aGk=',
          mimeType: 'audio/wav',
          peakLevel: 0.5,
          createdAt: Date.now(),
        },
      ]);
      render(<MessageInput sessionId="s1" onSend={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('pending-voice-audio-tray')).toBeTruthy());

      fireEvent.click(screen.getByLabelText('Delete voice recording'));

      await waitFor(() => expect(deleteVoiceRecord).toHaveBeenCalledWith('r1'));
    });
  });
});
