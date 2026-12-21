import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import {
  EndpointEditor,
  type EditorState,
  editorToConfig,
  existingToEditor,
  makeModelDraft,
  testCustomEndpoint,
} from '../CustomEndpointEditor.tsx';

const { probe, navigateToSettings } = vi.hoisted(() => ({
  probe: vi.fn(),
  navigateToSettings: vi.fn(),
}));
vi.mock('../../../lib/router.ts', () => ({ navigateToSettings }));
vi.mock('../../../lib/api-helpers.ts', () => ({
  testCustomEndpointConnection: probe,
}));

describe('custom endpoint editor connection test', () => {
  beforeEach(() => {
    probe.mockReset().mockResolvedValue({
      success: true,
      message: 'Reached daemon-only fixture',
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch (CORS)')));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reports a successful daemon probe when the browser cannot access the endpoint', async () => {
    const state = existingToEditor({
      id: 'fixture',
      name: 'Fixture',
      baseUrl: 'http://daemon-only/v1',
      models: [{ id: 'fixture-model' }],
    });
    await expect(testCustomEndpoint(state)).resolves.toEqual({
      success: true,
      message: 'Reached daemon-only fixture',
    });
  });

  it('tests the unsaved Anthropic key, URL and header overrides', async () => {
    const state = existingToEditor({
      id: 'fixture',
      name: 'Fixture',
      type: 'anthropic-messages',
      baseUrl: 'http://old.invalid',
      models: [{ id: 'fixture-model' }],
    });
    state.baseUrl = ' http://daemon-only/v1/messages ';
    state.apiKey = ' synthetic-key ';
    state.headersText = 'anthropic-version: 2099-01-01\nX-Fixture: synthetic';
    await testCustomEndpoint(state);
    expect(probe).toHaveBeenCalledWith({
      baseUrl: 'http://daemon-only/v1/messages',
      type: 'anthropic-messages',
      apiKey: 'synthetic-key',
      headers: { 'anthropic-version': '2099-01-01', 'X-Fixture': 'synthetic' },
    });
  });

  it('refuses invalid header input without contacting the endpoint', async () => {
    const state = existingToEditor({
      id: 'fixture',
      name: 'Fixture',
      baseUrl: 'http://daemon-only',
      models: [{ id: 'fixture-model' }],
    });
    state.headersText = 'invalid header';
    expect((await testCustomEndpoint(state)).success).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });
});

function Editor({
  initial,
  ...props
}: { initial: EditorState } & Partial<Parameters<typeof EndpointEditor>[0]>) {
  const [state, setState] = useState(initial);
  return (
    <EndpointEditor
      state={state}
      existingIds={[]}
      onChange={setState}
      onSave={vi.fn()}
      onClose={vi.fn()}
      saving={false}
      onTest={vi.fn()}
      testing={false}
      onFetchModels={vi.fn()}
      fetchingModels={false}
      fetchedModels={null}
      fetchModelsError={null}
      {...props}
    />
  );
}

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;

describe('EndpointEditor', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const blank = (): EditorState => ({
    ...existingToEditor({
      id: 'lmstudio',
      name: 'LM Studio',
      baseUrl: 'http://localhost:1234/v1',
      models: [],
    }),
    mode: 'create',
  });

  it('opens inline in the page and collapses with Cancel, the close button or Escape', () => {
    const onClose = vi.fn();
    render(<Editor initial={blank()} onClose={onClose} />);

    expect(screen.queryByRole('dialog')).toBeNull();
    const panel = screen.getByRole('region', { name: 'Add LM Studio' });
    expect(panel.contains(document.activeElement)).toBe(true);
    fireEvent.click(button('Cancel'));
    fireEvent.click(button('Close'));
    fireEvent.keyDown(screen.getByLabelText('Server address'), {
      key: 'Escape',
    });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('can test the connection before any model is chosen', () => {
    const onTest = vi.fn();
    render(<Editor initial={blank()} onTest={onTest} />);

    expect(screen.getByText('Choose at least one model')).toBeTruthy();
    expect(button('Add').disabled).toBe(true);
    fireEvent.click(button('Test connection'));
    expect(onTest).toHaveBeenCalled();

    fireEvent.input(screen.getByLabelText('Server address'), {
      target: { value: 'localhost' },
    });
    expect(button('Test connection').disabled).toBe(true);
  });

  it('adds and removes found models with one click each', () => {
    const fetchedModels = [{ id: 'a', name: 'Model A' }, { id: 'b' }];
    render(<Editor initial={blank()} fetchedModels={fetchedModels} />);

    fireEvent.click(screen.getByRole('checkbox', { name: /Model A/ }));
    expect(button('Remove Model A')).toBeTruthy();
    expect(button('Add').disabled).toBe(false);

    fireEvent.click(button('Select all'));
    expect(button('Remove b')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Remove/ })).toHaveLength(2);

    fireEvent.click(button('Remove Model A'));
    expect((screen.getByRole('checkbox', { name: /Model A/ }) as HTMLInputElement).checked).toBe(
      false
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'b' }));
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
  });

  it('says so when the server lists no models', () => {
    render(<Editor initial={blank()} fetchedModels={[]} />);
    expect(screen.getByText('This server listed no models. Add one by hand.')).toBeTruthy();
  });

  it('opens a model added by hand and keeps its options closed for found ones', () => {
    render(
      <Editor
        initial={{
          ...blank(),
          models: [makeModelDraft('openai-chat', { id: 'a' })],
        }}
      />
    );
    expect(screen.queryByLabelText('Model id')).toBeNull();

    fireEvent.click(button('Add by hand'));
    fireEvent.input(screen.getByLabelText('Model id'), {
      target: { value: 'b' },
    });

    expect(button('Remove b')).toBeTruthy();
    expect(button('Add').disabled).toBe(false);
    fireEvent.click(button('Remove a'));
    expect((screen.getByLabelText('Model id') as HTMLInputElement).value).toBe('b');
  });

  it('opens Advanced when the internal id is taken', () => {
    render(
      <Editor
        initial={{
          ...blank(),
          models: [makeModelDraft('openai-chat', { id: 'a' })],
        }}
        existingIds={['lmstudio']}
      />
    );
    expect(screen.getByText('Another server already uses this internal id')).toBeTruthy();
    expect(screen.getByText('Advanced').closest('details')?.open).toBe(true);
    expect(button('Add').disabled).toBe(true);
  });

  it('keeps technical settings in closed Advanced and links to the main default', () => {
    const state = existingToEditor({
      id: 'fixture',
      name: 'Fixture',
      baseUrl: 'http://example.test',
      models: [{ id: 'model-a' }],
      defaultModelId: 'model-a',
    });
    render(<Editor initial={state} />);
    expect(screen.getByText('Advanced').closest('details')?.open).toBe(false);
    expect((screen.getByLabelText(/names none/) as HTMLSelectElement).value).toBe('model-a');

    fireEvent.click(button('Sessions & Clients'));
    expect(navigateToSettings).toHaveBeenCalledWith('sessions');
  });
});

describe('editing a custom endpoint', () => {
  it('keeps a model named-effort capability when the endpoint is saved again', () => {
    const config = {
      id: 'local-llama',
      type: 'anthropic-messages' as const,
      name: 'Local llama',
      baseUrl: 'http://127.0.0.1:8080',
      models: [{ id: 'bonsai', capabilities: { namedEffort: true } }],
    };
    expect(editorToConfig(existingToEditor(config)).models).toEqual(config.models);
  });
});
