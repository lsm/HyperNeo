import { signal } from '@preact/signals';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionStore } from '../../lib/session-store.ts';
import { resetVoiceAudioOutbox } from '../../lib/voice/voice-audio-outbox.ts';
import { NeoComposer } from '../NeoComposer.tsx';
import { NeoConversation } from '../NeoConversation.tsx';
import { useNeo } from '../useNeo.ts';

const voice = vi.hoisted(() => ({ recording: true, peakLevel: 0.5 }));
vi.mock('../useNeoVoiceSettings.ts', () => ({ useNeoVoiceSettings: () => true }));
vi.mock('../../hooks/useVoiceRecorder.ts', () => {
  const recording = signal(true);
  Object.defineProperty(voice, 'recording', {
    get: () => recording.value,
    set: (value: boolean) => {
      recording.value = value;
    },
  });
  return {
    isVoiceRecordingSupported: () => true,
    useVoiceRecorder: () => ({
      isRecording: recording.value,
      isStarting: false,
      durationLimitHit: false,
      start: vi.fn(),
      stop: async () => {
        recording.value = false;
        return { audioBase64: 'aGk=', mimeType: 'audio/wav', peakLevel: voice.peakLevel };
      },
      cancel: vi.fn(),
      getLevel: () => 0,
      recordingStartedAt: null,
    }),
  };
});
vi.mock('../NeoPreferences.tsx', () => ({ NeoPreferences: () => null }));
vi.mock('../../lib/state.ts', () => ({
  connectionState: { value: 'connected', subscribe: () => () => {} },
  systemState: { value: null },
}));

const daemon = vi.hoisted(() => ({
  transcribe: null as ((outcome: { text: string }) => void) | null,
  accept: null as ((receipt: object) => void) | null,
  sent: [] as Array<{ requestId: string; content: string }>,
}));
const request = vi.hoisted(() => vi.fn());
vi.mock('../../lib/connection-manager.ts', () => {
  const hub = {
    request,
    isConnected: () => true,
    onEvent: () => () => {},
    onConnection: () => () => {},
  };
  return { connectionManager: { getHub: async () => hub, getHubIfConnected: () => hub } };
});
vi.mock('../../lib/session-store.ts', () => ({
  SessionStore: class {
    async select() {}
    async destroy() {}
  },
}));
const records = vi.hoisted(() => new Map<string, { id: string }>());
vi.mock('../../lib/voice/voice-audio-store.ts', () => ({
  appendVoiceCaptureBlock: async () => true,
  deleteVoiceCapture: async () => true,
  listVoiceCaptureBlocks: async () => [],
  listVoiceRecords: async () => [...records.values()],
  getVoiceRecord: async (id: string) => records.get(id) ?? null,
  putVoiceRecord: async (entry: { id: string }) => {
    records.set(entry.id, { ...entry });
    return true;
  },
  deleteVoiceRecord: async (id: string) => records.delete(id),
}));

const store = {
  agentState: signal({ status: 'idle' }),
  sessionInfo: signal({ metadata: {} }),
  error: signal(null),
  isWorking: signal(false),
} as unknown as SessionStore;

function Page() {
  const neo = useNeo();
  if (!neo.sessionId) return null;
  return (
    <>
      <NeoConversation store={store} sessionId={neo.sessionId} pendingAsks={neo.pendingAsks} />
      <NeoComposer
        store={store}
        sessionId={neo.sessionId}
        draft="typed first"
        onDraft={vi.fn()}
        onError={vi.fn()}
        onTranscript={vi.fn()}
        onSend={vi.fn()}
      />
    </>
  );
}

const row = () => document.querySelector<HTMLElement>('[data-pending-ask]');
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));

beforeEach(() => {
  resetVoiceAudioOutbox();
  records.clear();
  daemon.transcribe = null;
  daemon.accept = null;
  daemon.sent.length = 0;
  voice.recording = true;
  voice.peakLevel = 0.5;
  request.mockImplementation((method: string, payload?: { name: string; input: never }) => {
    if (method === 'voice.transcribe')
      return new Promise((resolve) => {
        daemon.transcribe = resolve;
      });
    if (payload?.name === 'neo.message.send') {
      daemon.sent.push(payload.input);
      return new Promise((resolve) => {
        daemon.accept = resolve;
      });
    }
    return Promise.resolve({ ok: true, sessionId: 'neo:root', projects: [] });
  });
});
afterEach(() => {
  cleanup();
  resetVoiceAudioOutbox();
});

describe('a spoken message in the Neo conversation', () => {
  it('appears as soon as Send is pressed and updates in place until it is accepted', async () => {
    render(<Page />);
    await press('Stop recording and send the message');
    await waitFor(() => expect(daemon.transcribe).toBeTruthy());
    expect(row()?.textContent).toContain('typed first');
    expect(row()?.textContent).toContain('Transcribing…');
    const id = row()?.dataset.pendingAsk;

    await act(async () => daemon.transcribe?.({ text: 'spoken second' }));
    await waitFor(() => expect(daemon.accept).toBeTruthy());
    expect(daemon.sent).toMatchObject([{ requestId: id, content: 'typed first\nspoken second' }]);
    expect(row()?.dataset.pendingAsk).toBe(id);
    expect(row()?.textContent).toContain('spoken second');
    expect(row()?.textContent).not.toContain('Transcribing…');

    await act(async () =>
      daemon.accept?.({ ok: true, requestId: id, messageId: id, created: true })
    );
    await waitFor(() =>
      expect(row()?.querySelector('[aria-label="Message accepted"]')).toBeTruthy()
    );
    expect(document.querySelectorAll('[data-pending-ask]')).toHaveLength(1);
  });

  it('appears when Send is pressed while a stopped recording is still transcribing', async () => {
    render(<Page />);
    await press('Stop recording and keep the text as a draft');
    await waitFor(() => expect(daemon.transcribe).toBeTruthy());
    expect(row()).toBeNull();
    await press('Send message');
    expect(row()?.textContent).toContain('Transcribing…');
  });

  it('stays as a failed message while the recording can be sent again', async () => {
    render(<Page />);
    await press('Stop recording and send the message');
    await waitFor(() => expect(daemon.transcribe).toBeTruthy());
    await act(async () => daemon.transcribe?.({ text: 'spoken second' }));
    await waitFor(() => expect(daemon.accept).toBeTruthy());
    await act(async () => daemon.accept?.({ unexpected: true }));
    await waitFor(() => expect(row()?.querySelector('[aria-label^="Not sent"]')).toBeTruthy());
    expect(row()?.querySelector('[aria-label="Retry"]')).toBeNull();
    await press('Delete voice recording');
    await waitFor(() => expect(row()).toBeNull());
  });

  it('leaves when the transcription is cancelled or nothing was heard', async () => {
    render(<Page />);
    await press('Stop recording and send the message');
    await waitFor(() => expect(row()).toBeTruthy());
    await press('Cancel transcription');
    await waitFor(() => expect(row()).toBeNull());

    cleanup();
    voice.recording = true;
    voice.peakLevel = 0;
    render(<Page />);
    await press('Stop recording and send the message');
    await screen.findByRole('button', { name: 'Start voice input' });
    await waitFor(() => expect(row()).toBeNull());
  });
});
